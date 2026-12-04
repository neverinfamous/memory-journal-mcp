/**
 * Worker Sandbox Globals — builds the frozen `sandbox` object exposed to
 * `vm.createContext` with all top-level aliases, delegating wrappers, and shims.
 */

import { type SafeFsShim, pathShim, consoleShim, createPreparedStatementShim } from './node-shims.js'
import { API_OWN_KEYS, LAZY_GROUP_METHOD_NAMES, LAZY_TOP_LEVEL_METHOD_NAMES } from '../worker-api-proxy.js'
import { isCallable } from './result-proxy-aliases.js'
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
}

function createSafeTimerHelpers(
    activeTimers?: Set<NodeJS.Timeout>,
    executionLifecycle?: ExecutionLifecycleState
): {
    createSafeTimeout: (cb: (...args: unknown[]) => void, ms: number, ...args: unknown[]) => number
    clearSafeTimeout: (id: unknown) => void
} {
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
                cb(...cbArgs)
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
const DYNAMIC_GLOBAL_EVAL_RE = /\b(?:eval|Function)\b|(?:this|globalThis)\s*\[/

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
                    typeof target === 'object' && target !== null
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

function exposeLazyTopLevelMethods(
    sandbox: Record<string, unknown>,
    mjApi: Record<string, unknown>,
    rootKeySet: ReadonlySet<string> | undefined,
    lazyDescriptors: PropertyDescriptorMap,
    needAllBareGlobals: boolean,
    bareGlobalCode: string | undefined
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
        if (!needAllBareGlobals && bareGlobalCode !== undefined && !bareGlobalCode.includes(topMethod)) {
            continue
        }
        lazyDescriptors[topMethod] = makeLazyMethodDescriptor(mjApi, topMethod)
    }
}

function exposeApiMethodsOnSandbox(
    sandbox: Record<string, unknown>,
    mjApi: Record<string, unknown>,
    bareGlobalCode?: string
): void {
    const needAllBareGlobals =
        bareGlobalCode === undefined || DYNAMIC_GLOBAL_EVAL_RE.test(bareGlobalCode)
    const lazyDescriptors: PropertyDescriptorMap = {}
    const apiOwnKeysRaw = Reflect.get(mjApi, API_OWN_KEYS) as unknown
    const isCustomRootKeys = Array.isArray(apiOwnKeysRaw)
    const rootKeys: readonly unknown[] = isCustomRootKeys ? apiOwnKeysRaw : Object.keys(mjApi)
    const rootKeySet = isCustomRootKeys ? getCachedRootKeySet(apiOwnKeysRaw) : undefined
    for (const key of rootKeys) {
        if (typeof key !== 'string') continue
        const val = mjApi[key]
        if ((val === null || typeof val !== 'object') && typeof val !== 'function') continue
        const isTeamGroup = key === 'team'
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
                if (
                    !needAllBareGlobals &&
                    bareGlobalCode !== undefined &&
                    !bareGlobalCode.includes(groupMethod)
                ) {
                    continue
                }
                lazyDescriptors[groupMethod] = makeLazyMethodDescriptor(val, groupMethod)
            }
        } else {
            for (const groupMethod of Object.keys(val)) {
                if (groupMethod in sandbox || Object.hasOwn(lazyDescriptors, groupMethod)) continue
                if (isTeamGroup && !isAllowedTeamGlobal(groupMethod)) continue
                if (
                    !needAllBareGlobals &&
                    bareGlobalCode !== undefined &&
                    !bareGlobalCode.includes(groupMethod)
                ) {
                    continue
                }
                const fn = Reflect.get(val, groupMethod) as unknown
                if (typeof fn === 'function') sandbox[groupMethod] = fn
            }
        }
        if (
            typeof val === 'function' &&
            !(key in sandbox) &&
            !Object.hasOwn(lazyDescriptors, key)
        ) {
            sandbox[key] = val
        }
    }

    exposeLazyTopLevelMethods(
        sandbox,
        mjApi,
        rootKeySet,
        lazyDescriptors,
        needAllBareGlobals,
        bareGlobalCode
    )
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
    executionLifecycle?: ExecutionLifecycleState
): Record<string, unknown> {
    const { createSafeTimeout, clearSafeTimeout } = createSafeTimerHelpers(
        activeTimers,
        executionLifecycle
    )
    return {
        fetch: createFetchShim(),
        sleep: (ms: number) =>
            new Promise((resolve) => {
                createSafeTimeout(() => resolve(undefined), ms)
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
            createBlockedAndTimerGlobals(activeTimers, executionLifecycle)
        )
        return Object.freeze(sandbox)
    }
    Object.assign(
        sandbox,
        buildMemoryAndFactoryShims(shimMj, safeFsShim, updateMemoryFn),
        createChildProcessShims(),
        {
            ...helpGlobal,
            mj: shimMj,
            mcp: shimMj,
            __mcp: shimMj,
            __mcp_server: shimMj,
            __mcp_client: shimMj,
            execute: executeCodeFn,
            mj_execute_code: executeCodeFn,
            execute_code: executeCodeFn,
            executeCode: executeCodeFn,
            mjExecuteCode: executeCodeFn,
            core: shimMj,
            journal: shimMj,
            _journal: shimMj,
            services: mirrorProxy,
            kernel: mirrorProxy,
            path: frozenPathShim,
            __path: frozenPathShim,
            prepare: (sql?: string) =>
                createPreparedStatementShim(typeof sql === 'string' ? sql : '', shimMj),
            context: frozenContext,
            ctx: frozenContext,
            console: frozenConsoleShim,
            getConfig: (): Promise<unknown> => {
                const getConfigFn = shimMj['getConfig']
                return isCallable(getConfigFn)
                    ? Promise.resolve(getConfigFn())
                    : Promise.resolve({ dbPath: 'memory://internal' })
            },
            globalThis: shimMj,
        },
        createBlockedAndTimerGlobals(activeTimers, executionLifecycle)
    )

    exposeApiMethodsOnSandbox(sandbox, mjApi, options.bareGlobalCode)
    return Object.freeze(sandbox)
}
