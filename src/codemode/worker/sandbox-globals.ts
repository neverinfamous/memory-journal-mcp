/**
 * Worker Sandbox Globals — builds the frozen `sandbox` object exposed to
 * `vm.createContext` with all top-level aliases, delegating wrappers, and shims.
 */

import { type SafeFsShim, pathShim, consoleShim, createPreparedStatementShim } from './node-shims.js'
import { API_GROUP_METHODS, API_OWN_KEYS, LAZY_GROUP_METHOD_NAMES, LAZY_TOP_LEVEL_METHOD_NAMES } from '../proxy-helpers.js'
import {
    ATTACHED_ROOT_FN_KEYS,
    VIRTUAL_ALIAS_TO_CANONICAL,
    VIRTUAL_NAMESPACE_LAZY_METHODS,
} from '../proxy-namespaces.js'
import { isCallable } from './result-proxy-aliases.js'
import { DYNAMIC_GLOBAL_EVAL_RE } from './script-and-metadata-cache.js'
import {
    buildMemoryAndFactoryShims,
    createChildProcessShims,
    createFetchShim,
    createSandboxProcessObject,
} from './sandbox-process-shims.js'

export interface ExecutionLifecycleState {
    ended: boolean
    postCloseActivity: boolean
    childCleanups?: Set<() => void>
}

export interface BuildSandboxGlobalsOptions {
    mjApi: Record<string, unknown>
    shimMj: Record<string, unknown>
    safeFsShim: SafeFsShim
    frozenContext: Record<string, unknown>
    executeCodeFn: (...args: unknown[]) => Promise<unknown>
    updateMemoryFn: (...args: unknown[]) => unknown
    activeTimers?: Set<NodeJS.Timeout>
    healingEnabled?: boolean | undefined
    executionLifecycle?: ExecutionLifecycleState
    readonly bareGlobalCode?: string
    readonly bareIdentSet?: ReadonlySet<string> | null
}

function createSafeTimerHelpers(
    activeTimers?: Set<NodeJS.Timeout>,
    executionLifecycle?: ExecutionLifecycleState
): {
    createSafeTimeout: (cb: (...args: unknown[]) => void, ms: number, ...args: unknown[]) => number
    clearSafeTimeout: (id: unknown) => void
} {
    const MAX_SANDBOX_TIMERS = 256
    const timerMap = new Map<number, NodeJS.Timeout>()
    let nextTimerId = 1
    const createSafeTimeout = (
        cb: (...args: unknown[]) => void,
        ms: number,
        ...args: unknown[]
    ): number => {
        if (typeof cb !== 'function') {
            throw new TypeError('setTimeout callback must be a function')
        }
        if (executionLifecycle?.ended === true) {
            executionLifecycle.postCloseActivity = true
            return 0
        }
        if (timerMap.size >= MAX_SANDBOX_TIMERS) {
            throw new RangeError(
                `Sandbox timer limit exceeded (maximum ${String(MAX_SANDBOX_TIMERS)} concurrent timers)`
            )
        }
        const id = nextTimerId++
        const delay = Number.isFinite(ms) ? Math.min(Math.max(0, ms), 30_000) : 0
        const handle = setTimeout(
            (...cbArgs: unknown[]) => {
                timerMap.delete(id)
                activeTimers?.delete(handle)
                if (executionLifecycle?.ended === true) {
                    executionLifecycle.postCloseActivity = true
                    return
                }
                try {
                    cb(...cbArgs)
                } catch {
                    // [BOUNDARY] Contain uncaught sandbox timer errors inside the callback so they do not crash the worker loop.
                }
            },
            delay,
            ...args
        )
        activeTimers?.add(handle)
        timerMap.set(id, handle)
        return id
    }
    const clearSafeTimeout = (id: unknown): void => {
        if (typeof id !== 'number') return
        const handle = timerMap.get(id)
        if (handle !== undefined) {
            clearTimeout(handle)
            timerMap.delete(id)
            activeTimers?.delete(handle)
        }
    }
    return { createSafeTimeout, clearSafeTimeout }
}

function isAllowedTeamGlobal(name: string): boolean {
    return name.startsWith('team_') || /^team[A-Z]/.test(name)
}

const TEAM_GLOBAL_METHODS_CACHE = new WeakMap<readonly unknown[], readonly string[]>()
const ROOT_KEY_SET_CACHE = new WeakMap<readonly unknown[], ReadonlySet<string>>()

function getCachedRootKeySet(rootKeys: readonly unknown[]): ReadonlySet<string> {
    const cached = ROOT_KEY_SET_CACHE.get(rootKeys)
    if (cached !== undefined) return cached
    const set = new Set<string>()
    for (const key of rootKeys) {
        if (typeof key === 'string') set.add(key)
    }
    ROOT_KEY_SET_CACHE.set(rootKeys, set)
    return set
}

function makeLazyMethodDescriptor(target: unknown, prop: string): PropertyDescriptor {
    let resolved: unknown
    let hasResolved = false
    return {
        enumerable: true,
        configurable: true,
        get(): unknown {
            if (!hasResolved) {
                resolved =
                    (typeof target === 'object' && target !== null) || typeof target === 'function'
                        ? Reflect.get(target, prop)
                        : undefined
                hasResolved = true
            }
            return resolved
        },
    }
}

function getTeamGlobalMethods(lazyNames: readonly unknown[]): readonly string[] {
    const cached = TEAM_GLOBAL_METHODS_CACHE.get(lazyNames)
    if (cached !== undefined) return cached
    const filtered: string[] = []
    for (const groupMethod of lazyNames) {
        if (typeof groupMethod === 'string' && isAllowedTeamGlobal(groupMethod)) {
            filtered.push(groupMethod)
        }
    }
    TEAM_GLOBAL_METHODS_CACHE.set(lazyNames, filtered)
    return filtered
}

function buildBareLookupPredicate(
    bareGlobalCode: string | undefined,
    cachedIdentSet?: ReadonlySet<string> | null
): ((name: string) => boolean) | undefined {
    if (cachedIdentSet !== undefined) {
        return cachedIdentSet === null ? undefined : (name: string): boolean => cachedIdentSet.has(name)
    }
    if (bareGlobalCode === undefined || DYNAMIC_GLOBAL_EVAL_RE.test(bareGlobalCode)) {
        return undefined
    }
    const tokenSet = new Set<string>()
    for (const match of bareGlobalCode.matchAll(/[A-Za-z_$][A-Za-z0-9_$]*/g)) {
        tokenSet.add(match[0])
    }
    return (name: string): boolean => tokenSet.has(name)
}

function hasAnyMatchedBareMethod(
    candidateMethods: readonly unknown[],
    sandbox: Record<string, unknown>,
    lazyDescriptors: PropertyDescriptorMap,
    bareFilter: (name: string) => boolean
): boolean {
    for (const m of candidateMethods) {
        if (typeof m === 'string' && !(m in sandbox) && !Object.hasOwn(lazyDescriptors, m) && bareFilter(m)) {
            return true
        }
    }
    return false
}

function shouldSkipUnreferencedRootKey(
    key: string,
    isTeamGroup: boolean,
    metaMethodsRaw: unknown,
    sandbox: Record<string, unknown>,
    lazyDescriptors: PropertyDescriptorMap,
    rootKeySet: ReadonlySet<string> | undefined,
    bareFilter: ((name: string) => boolean) | undefined
): boolean {
    if (bareFilter === undefined) return false
    if (Array.isArray(metaMethodsRaw)) {
        const candidates = isTeamGroup ? getTeamGlobalMethods(metaMethodsRaw) : metaMethodsRaw
        return !hasAnyMatchedBareMethod(candidates, sandbox, lazyDescriptors, bareFilter)
    }
    if (ATTACHED_ROOT_FN_KEYS.has(key)) return !bareFilter(key)
    if (Object.hasOwn(VIRTUAL_ALIAS_TO_CANONICAL, key)) {
        const canonical = VIRTUAL_ALIAS_TO_CANONICAL[key]
        return !bareFilter(key) && canonical !== undefined && rootKeySet?.has(canonical) === true
    }
    if (Object.hasOwn(VIRTUAL_NAMESPACE_LAZY_METHODS, key)) {
        const vMethods = VIRTUAL_NAMESPACE_LAZY_METHODS[key]
        if (!bareFilter(key) && vMethods !== undefined) {
            return !hasAnyMatchedBareMethod(vMethods, sandbox, lazyDescriptors, bareFilter)
        }
    }
    return false
}

function exposeLazyTopLevelMethods(
    sandbox: Record<string, unknown>,
    mjApi: Record<string, unknown>,
    rootKeySet: ReadonlySet<string> | undefined,
    lazyDescriptors: PropertyDescriptorMap,
    bareFilter: ((name: string) => boolean) | undefined
): void {
    const lazyTopLevel = Reflect.get(mjApi, LAZY_TOP_LEVEL_METHOD_NAMES) as unknown
    if (!Array.isArray(lazyTopLevel)) return
    for (const topMethod of lazyTopLevel) {
        if (
            typeof topMethod !== 'string' ||
            rootKeySet?.has(topMethod) === true ||
            topMethod in sandbox ||
            Object.hasOwn(lazyDescriptors, topMethod)
        ) {
            continue
        }
        if (bareFilter !== undefined && !bareFilter(topMethod)) {
            continue
        }
        lazyDescriptors[topMethod] = makeLazyMethodDescriptor(mjApi, topMethod)
    }
}

// [INVARIANT] Prunes unreferenced top-level globals only when DYNAMIC_GLOBAL_EVAL_RE does not match (disabled for eval/Function/globalThis/self/window/Reflect/this[...]).
function exposeApiMethodsOnSandbox(
    sandbox: Record<string, unknown>,
    mjApi: Record<string, unknown>,
    bareFilter: ((name: string) => boolean) | undefined
): void {
    const lazyDescriptors: PropertyDescriptorMap = {}
    const apiOwnKeysRaw = Reflect.get(mjApi, API_OWN_KEYS) as unknown
    const groupMethodsRaw = Reflect.get(mjApi, API_GROUP_METHODS) as unknown
    const groupMethodsMap =
        typeof groupMethodsRaw === 'object' && groupMethodsRaw !== null ? groupMethodsRaw : undefined
    const isCustomRootKeys = Array.isArray(apiOwnKeysRaw)
    const rootKeys: readonly unknown[] = isCustomRootKeys ? apiOwnKeysRaw : Object.keys(mjApi)
    const rootKeySet = isCustomRootKeys ? getCachedRootKeySet(apiOwnKeysRaw) : undefined
    exposeLazyTopLevelMethods(sandbox, mjApi, rootKeySet, lazyDescriptors, bareFilter)
    for (const key of rootKeys) {
        if (typeof key !== 'string') continue
        const isTeamGroup = key === 'team'
        const metaMethodsRaw =
            groupMethodsMap !== undefined && Object.hasOwn(groupMethodsMap, key)
                ? (Reflect.get(groupMethodsMap, key) as unknown)
                : undefined
        if (shouldSkipUnreferencedRootKey(key, isTeamGroup, metaMethodsRaw, sandbox, lazyDescriptors, rootKeySet, bareFilter)) {
            continue
        }
        const val = mjApi[key]
        if ((val === null || typeof val !== 'object') && typeof val !== 'function') continue
        const lazyNames = Reflect.get(val, LAZY_GROUP_METHOD_NAMES) as unknown
        if (Array.isArray(lazyNames)) {
            const namesToExpose = isTeamGroup ? getTeamGlobalMethods(lazyNames) : lazyNames
            for (const groupMethod of namesToExpose) {
                if (
                    typeof groupMethod !== 'string' ||
                    groupMethod in sandbox ||
                    Object.hasOwn(lazyDescriptors, groupMethod)
                ) {
                    continue
                }
                if (bareFilter !== undefined && !bareFilter(groupMethod)) {
                    continue
                }
                lazyDescriptors[groupMethod] = makeLazyMethodDescriptor(val, groupMethod)
            }
        } else {
            for (const groupMethod of Object.keys(val)) {
                if (groupMethod in sandbox || Object.hasOwn(lazyDescriptors, groupMethod)) continue
                if (isTeamGroup && !isAllowedTeamGlobal(groupMethod)) continue
                if (bareFilter !== undefined && !bareFilter(groupMethod)) {
                    continue
                }
                const fn = Reflect.get(val, groupMethod) as unknown
                if (typeof fn === 'function') sandbox[groupMethod] = fn
            }
        }
        if (
            typeof val === 'function' &&
            (bareFilter === undefined || bareFilter(key)) &&
            !(key in sandbox) &&
            !Object.hasOwn(lazyDescriptors, key)
        ) {
            sandbox[key] = val
        }
    }

    Object.defineProperties(sandbox, lazyDescriptors)
}

function createReadonlyMirrorProxy(target: Record<string, unknown>): Record<string, unknown> {
    return new Proxy(
        {},
        {
            isExtensible: (): boolean => true,
            preventExtensions: (): boolean => false,
            get: (): unknown => target,
            set: (): boolean => false,
            defineProperty: (): boolean => false,
            deleteProperty: (): boolean => false,
            setPrototypeOf: (): boolean => false,
        }
    )
}

function createBlockedAndTimerGlobals(
    activeTimers?: Set<NodeJS.Timeout>,
    executionLifecycle?: ExecutionLifecycleState,
    healingEnabled?: boolean
): Record<string, unknown> {
    const { createSafeTimeout, clearSafeTimeout } = createSafeTimerHelpers(
        activeTimers,
        executionLifecycle
    )
    return {
        fetch: healingEnabled === false ? undefined : createFetchShim(),
        sleep: (ms: number) =>
            new Promise((resolve) => {
                createSafeTimeout(() => {
                    resolve(undefined)
                }, ms)
            }),
        setTimeout: createSafeTimeout,
        clearTimeout: clearSafeTimeout,
        setInterval: undefined,
        setImmediate: undefined,
        process: createSandboxProcessObject(),
        require: undefined,
        __dirname: undefined,
        __filename: undefined,
        global: undefined,
        Proxy: undefined,
        Reflect: undefined,
        SharedArrayBuffer: undefined,
        Atomics: undefined,
        WebAssembly: undefined,
        FinalizationRegistry: undefined,
        WeakRef: undefined,
    }
}

/**
 * Builds and freezes the sandbox global object for `vm.createContext`.
 * When `targetSandbox` is provided (from a pre-warmed `vm.Context`), installs all
 * globals directly onto it before freezing.
 */
export function buildSandboxGlobals(
    options: BuildSandboxGlobalsOptions,
    targetSandbox?: Record<string, unknown>
): Record<string, unknown> {
    const {
        mjApi,
        shimMj,
        safeFsShim,
        frozenContext,
        executeCodeFn,
        updateMemoryFn,
        activeTimers,
        healingEnabled,
        executionLifecycle,
    } = options
    const frozenPathShim = pathShim
    const frozenConsoleShim = consoleShim
    const mirrorProxy = createReadonlyMirrorProxy(shimMj)
    const helpGlobal =
        shimMj['help'] !== undefined || mjApi['help'] !== undefined
            ? { help: shimMj['help'] ?? mjApi['help'] }
            : {}

    const sandbox: Record<string, unknown> = targetSandbox ?? {}
    if (healingEnabled === false) {
        Object.assign(
            sandbox,
            {
                ...helpGlobal,
                mj: shimMj,
                executeCode: executeCodeFn,
                context: frozenContext,
                console: frozenConsoleShim,
            },
            createBlockedAndTimerGlobals(activeTimers, executionLifecycle, false)
        )
        return Object.freeze(sandbox)
    }
    const bareFilter = buildBareLookupPredicate(options.bareGlobalCode, options.bareIdentSet)
    buildMemoryAndFactoryShims(shimMj, safeFsShim, updateMemoryFn, bareFilter, sandbox)
    Object.assign(sandbox, createChildProcessShims(), helpGlobal)
    assignSandboxAliases(
        sandbox,
        shimMj,
        mirrorProxy,
        executeCodeFn,
        frozenContext,
        frozenPathShim,
        frozenConsoleShim
    )
    Object.assign(sandbox, createBlockedAndTimerGlobals(activeTimers, executionLifecycle))

    exposeApiMethodsOnSandbox(sandbox, mjApi, bareFilter)
    return Object.freeze(sandbox)
}

const SANDBOX_MJ_KEYS = [
    'mj',
    'mcp',
    '__mcp',
    '__mcp_server',
    '__mcp_client',
    'core',
    'journal',
    '_journal',
    'globalThis',
] as const

const SANDBOX_EXEC_KEYS = [
    'execute',
    'mj_execute_code',
    'execute_code',
    'executeCode',
    'mjExecuteCode',
] as const

function assignSandboxAliases(
    sandbox: Record<string, unknown>,
    shimMj: Record<string, unknown>,
    mirrorProxy: unknown,
    executeCodeFn: (...args: unknown[]) => Promise<unknown>,
    frozenContext: Record<string, unknown>,
    frozenPathShim: unknown,
    frozenConsoleShim: unknown
): void {
    for (const k of SANDBOX_MJ_KEYS) sandbox[k] = shimMj
    for (const k of SANDBOX_EXEC_KEYS) sandbox[k] = executeCodeFn
    sandbox['services'] = mirrorProxy
    sandbox['kernel'] = mirrorProxy
    sandbox['path'] = frozenPathShim
    sandbox['__path'] = frozenPathShim
    sandbox['context'] = frozenContext
    sandbox['ctx'] = frozenContext
    sandbox['console'] = frozenConsoleShim
    sandbox['prepare'] = (sql?: string) =>
        createPreparedStatementShim(typeof sql === 'string' ? sql : '', shimMj)
    sandbox['getConfig'] = (): Promise<unknown> => {
        const getConfigFn = shimMj['getConfig']
        return isCallable(getConfigFn)
            ? Promise.resolve(getConfigFn())
            : Promise.resolve({ dbPath: 'memory://internal' })
    }
}
