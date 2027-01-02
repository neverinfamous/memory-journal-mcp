/**
 * Core Worker API Proxy Builder (bundle-neutral for `dist/worker-script.js`).
 *
 * Constructs the `mj.*` namespace proxy without importing host-side
 * argument-healing/normalization tables (`param-normalizer.ts`); callers on host or
 * tests may inject `interceptRpcArgs`, while worker execution leaves heavy healing to
 * the host RPC dispatcher (`worker-rpc-handler.ts`).
 */

import { createNullProtoRecord } from '../../utils/type-guards.js'
import { toSnakeCaseKey } from '../../utils/snake-case-key.js'
import { wrapResult } from '../worker-result-proxy.js'
import { METHOD_ALIASES } from '../constants/method-aliases.js'
import {
    API_OWN_KEYS,
    LAZY_GROUP_METHOD_NAMES,
    LAZY_TOP_LEVEL_METHOD_NAMES,
    type CachedGroupMeta,
    getCanonicalHelpGroups,
    getOrBuildWorkerMethodsMeta,
    formatAvailableMethodsPreview,
    wrapPromise,
    attachMethodIntrospection,
    createGetConfigInterceptor,
    createGetBriefingInterceptor,
    createReadResourceInterceptor,
} from '../proxy-helpers.js'
import {
    FORBIDDEN_PROXY_KEYS,
    createSchemaProxy,
    createProjectsProxy,
    createTagsProxy,
    createSystemProxy,
    createContextNamespaceProxy,
} from '../proxy-namespaces.js'
import { resolveFallbackSchema, wrapRootApiProxy } from './api-proxy-trap.js'
import { createContextProxy } from './namespace-shims.js'

export { API_OWN_KEYS, LAZY_GROUP_METHOD_NAMES, LAZY_TOP_LEVEL_METHOD_NAMES }

export type RpcArgInterceptor = (
    canonicalMethod: string,
    args: unknown[]
) => { args: unknown[] } | { error: Record<string, unknown> }

function getPropOrSnake(obj: unknown, snake: string, camel: string): unknown {
    if ((typeof obj === 'object' && obj !== null) || typeof obj === 'function') {
        return (Reflect.get(obj, snake) as unknown) ?? (Reflect.get(obj, camel) as unknown)
    }
    return undefined
}

interface GroupProxyContext {
    group: string
    methodNames: string[]
    methods: Record<string, string[]>
    methodToGroup: ReadonlyMap<string, string>
    schemas: Record<string, Record<string, string>> | undefined
    api: Record<string, unknown>
    readonlyMode: boolean | undefined
    healingEnabled: boolean
    createMethodProxyFn: (
        groupName: string,
        methodName: string,
        schemaFallbackKey?: string
    ) => (...args: unknown[]) => Promise<unknown>
}

function resolveCoreGroupRedirect(
    key: string,
    resolvedKey: string,
    api: Record<string, unknown>
): { matched: true; value: unknown } | { matched: false } {
    if (resolvedKey === 'projects' || resolvedKey === 'project' || key === 'projects' || key === 'project') {
        return { matched: true, value: api['projects'] }
    }
    // [INTENT] semantic_search / get_vector_index_stats / list_deleted_entries are `search`-group tools.
    if (resolvedKey === 'semanticSearch' || key === 'semantic_search') {
        return { matched: true, value: getPropOrSnake(api['search'], 'semantic_search', 'semanticSearch') }
    }
    if (resolvedKey === 'vectorStats' || key === 'vector_stats') {
        return { matched: true, value: getPropOrSnake(api['search'], 'get_vector_index_stats', 'getVectorIndexStats') }
    }
    if (resolvedKey === 'searchAuditLog' || key === 'search_audit_log') {
        return { matched: true, value: getPropOrSnake(api['admin'], 'search_audit_log', 'searchAuditLog') }
    }
    if (resolvedKey === 'listDeletedEntries' || key === 'list_deleted_entries') {
        return { matched: true, value: getPropOrSnake(api['search'], 'list_deleted_entries', 'listDeletedEntries') }
    }
    return { matched: false }
}

function createUnknownGroupMethodFallback(
    ctx: GroupProxyContext,
    key: string,
    resolvedKey: string
): (...args: unknown[]) => Promise<unknown> {
    const { group, methodNames, schemas, readonlyMode } = ctx
    const available = formatAvailableMethodsPreview(methodNames, group, key)
    const fallbackSchema = resolveFallbackSchema(schemas, group, key, resolvedKey)
    const hasSchemaCatalog = schemas !== undefined && Object.keys(schemas).length > 0
    // [INTENT] Only claim readonly-blocked when the operation exists in the schema catalog (or no catalog was supplied);
    // misspelled/non-existent methods (e.g. getGitHubIssues vs getGithubIssues) must report 'not found' with Available list.
    const reason =
        readonlyMode === true && (fallbackSchema !== undefined || !hasSchemaCatalog)
            ? `🛠️ AUTONOMOUS HEALING: Operation '${key}' is blocked in readonly mode. Read operations only.`
            : methodNames.length === 0
              ? `🛠️ AUTONOMOUS HEALING: Operation '${key}' is not available — this group has no methods (read-only mode?). Available: ${available}.`
              : `🛠️ AUTONOMOUS HEALING: Operation '${key}' is not found in group '${group}'. Available: ${available}.`
    const fallbackFn = (..._args: unknown[]): Promise<unknown> =>
        wrapPromise(
            Promise.resolve(
                wrapResult({
                    success: false,
                    error: reason,
                    code: 'VALIDATION_ERROR',
                    category: 'validation',
                    recoverable: true,
                })
            ),
            key
        )
    attachMethodIntrospection(
        fallbackFn,
        group,
        key,
        () => fallbackSchema ?? 'unknown',
        reason
    )
    return fallbackFn
}

function resolveGroupNamespaceProperty(
    ctx: GroupProxyContext,
    target: object,
    key: string,
    resolvedCache: Map<string, unknown>
): unknown {
    const cached = resolvedCache.get(key)
    if (cached !== undefined || resolvedCache.has(key)) return cached

    const resolved = computeGroupNamespaceProperty(ctx, target, key)
    if (resolvedCache.size < 256) {
        resolvedCache.set(key, resolved)
    }
    return resolved
}

function computeGroupNamespaceProperty(
    ctx: GroupProxyContext,
    target: object,
    key: string
): unknown {
    const { group, methods, methodToGroup, api, createMethodProxyFn } = ctx
    if (FORBIDDEN_PROXY_KEYS.has(key)) return undefined
    if (key in target) return Reflect.get(target, key) as unknown

    if (/[A-Z]/.test(key)) {
        const snakeKey = toSnakeCaseKey(key)
        if (snakeKey in target) return Reflect.get(target, snakeKey) as unknown
    }

    const aliases = ctx.healingEnabled && Object.hasOwn(METHOD_ALIASES, group) ? METHOD_ALIASES[group] : undefined
    let resolvedKey = key
    const aliasTarget = aliases !== undefined && Object.hasOwn(aliases, key) ? aliases[key] : undefined
    if (aliasTarget !== undefined) {
        const canonicalCamel = aliasTarget
        const canonicalSnake = toSnakeCaseKey(canonicalCamel)
        if (canonicalSnake in target) return Reflect.get(target, canonicalSnake) as unknown
        if (canonicalCamel in target) return Reflect.get(target, canonicalCamel) as unknown
        resolvedKey = canonicalCamel
    }

    if (ctx.healingEnabled && group === 'core') {
        const redirected = resolveCoreGroupRedirect(key, resolvedKey, api)
        if (redirected.matched) return redirected.value
    }

    if (ctx.healingEnabled) {
        if (resolvedKey === 'getConfig') return createGetConfigInterceptor()
        if (resolvedKey === 'getBriefing') return createGetBriefingInterceptor()
        if (resolvedKey === 'readResource') return createReadResourceInterceptor()
        if (resolvedKey === 'maintenanceUnavailable') {
            return (): Promise<Record<string, unknown>> =>
                Promise.resolve({
                    success: false,
                    error: 'Maintenance call is not available',
                    code: 'VALIDATION_ERROR',
                    category: 'validation',
                    recoverable: false,
                })
        }
    }
    if (resolvedKey === 'then') return undefined // [INVARIANT] Prevent Promise/async-return thenable assimilation.

    const snakeKey = /[A-Z]/.test(resolvedKey) ? toSnakeCaseKey(resolvedKey) : resolvedKey
    if (group === 'team') {
        const teamMethods = methods['team'] ?? []
        const teamSnakeKey = snakeKey.startsWith('team_') ? snakeKey : `team_${snakeKey}`
        if (teamMethods.includes(teamSnakeKey) && (ctx.healingEnabled || snakeKey.startsWith('team_'))) {
            return createMethodProxyFn('team', teamSnakeKey, resolvedKey)
        }
        if (teamMethods.includes(snakeKey)) {
            return createMethodProxyFn('team', snakeKey, resolvedKey)
        }
        return ctx.healingEnabled ? createUnknownGroupMethodFallback(ctx, key, resolvedKey) : undefined
    }

    const directGroup = methodToGroup.get(snakeKey)
    if (
        directGroup !== undefined &&
        directGroup !== 'team' &&
        (ctx.healingEnabled || directGroup === group)
    ) {
        return createMethodProxyFn(directGroup, snakeKey, resolvedKey)
    }
    if (ctx.healingEnabled && methods['_topLevel']?.includes(snakeKey)) {
        return createMethodProxyFn('_topLevel', snakeKey, resolvedKey)
    }

    return ctx.healingEnabled ? createUnknownGroupMethodFallback(ctx, key, resolvedKey) : undefined
}

function createGroupHelpFn(group: string, frozenMethods: readonly string[]): () => Promise<unknown> {
    const helpFn = (): Promise<unknown> => Promise.resolve({ group, methods: [...frozenMethods] })
    attachMethodIntrospection(
        helpFn,
        group,
        'help',
        () => '() => Promise<{ group: string, methods: string[] }>',
        `List available methods in group '${group}'.`
    )
    return helpFn
}

function createGroupNamespaceProxy(ctx: GroupProxyContext, meta: CachedGroupMeta): object {
    const { group, createMethodProxyFn } = ctx
    const { frozenMethods, methodSet, ownKeyList } = meta
    const resolvedCache = new Map<string, unknown>()
    const helpFn = createGroupHelpFn(group, frozenMethods)

    // [INVARIANT] Arrow target omits non-configurable own `prototype` so `has`/`ownKeys`/`getOwnPropertyDescriptor` can block `FORBIDDEN_PROXY_KEYS`.
    const groupCallable = (): void => {
        /* callable namespace target */
    }
    Object.defineProperty(groupCallable, 'help', { value: helpFn, enumerable: false, configurable: true, writable: true })
    Object.defineProperty(groupCallable, 'describe', { value: helpFn, enumerable: false, configurable: true, writable: true })
    Object.defineProperty(groupCallable, LAZY_GROUP_METHOD_NAMES, {
        value: frozenMethods,
        enumerable: false,
        configurable: false,
    })

    const resolveGroupMember = (target: object, prop: string): unknown => {
        if (FORBIDDEN_PROXY_KEYS.has(prop)) return undefined
        if (resolvedCache.has(prop)) return resolvedCache.get(prop)
        if (methodSet.has(prop)) {
            const fn = createMethodProxyFn(group, prop)
            resolvedCache.set(prop, fn)
            return fn
        }
        return resolveGroupNamespaceProperty(ctx, target, prop, resolvedCache)
    }

    return new Proxy(groupCallable, {
        ownKeys: () => ownKeyList,
        has: (target, prop): boolean =>
            typeof prop === 'string' && !FORBIDDEN_PROXY_KEYS.has(prop) && (methodSet.has(prop) || prop in target),
        getOwnPropertyDescriptor(target, prop): PropertyDescriptor | undefined {
            if (typeof prop === 'string' && FORBIDDEN_PROXY_KEYS.has(prop)) {
                return undefined
            }
            const targetDesc = Reflect.getOwnPropertyDescriptor(target, prop)
            if (targetDesc !== undefined && !targetDesc.configurable) {
                return targetDesc
            }
            if (typeof prop === 'string' && methodSet.has(prop)) {
                return {
                    enumerable: true,
                    configurable: true,
                    writable: false,
                    value: resolveGroupMember(target, prop),
                }
            }
            return targetDesc
        },
        apply(_target, _thisArg, _args: unknown[]): Promise<unknown> {
            const errPayload = {
                success: false,
                error: `Group '${group}' is a tool namespace, not a function. Available methods in '${group}': ${formatAvailableMethodsPreview(frozenMethods, group)}.`,
                code: 'VALIDATION_ERROR',
                category: 'validation',
                recoverable: true,
            }
            if (!ctx.healingEnabled) return Promise.resolve(errPayload)
            return wrapPromise(Promise.resolve(wrapResult(errPayload)), group)
        },
        get(target: object, prop: string | symbol): unknown {
            if (prop === LAZY_GROUP_METHOD_NAMES) return frozenMethods
            if (typeof prop === 'symbol') return undefined
            return resolveGroupMember(target, prop)
        },
        isExtensible: () => true,
        preventExtensions: () => false,
        set: () => false,
        defineProperty: () => false,
        deleteProperty: () => false,
        setPrototypeOf: () => false,
    })
}

function attachVirtualNamespaces(
    api: Record<string, unknown>,
    methods: Record<string, string[]>,
    healingEnabled: boolean,
    rootRef: { current?: Record<string, unknown> }
): void {
    api['help'] = () => {
        const groups = getCanonicalHelpGroups(methods)
        let totalMethods = 0
        for (const group of groups) totalMethods += methods[group]?.length ?? 0
        return Promise.resolve({
            groups,
            totalMethods,
            usage: 'Use mj.<group>.help() for group details. Use mj.<group>.<method>.schema() for parameter details.',
        })
    }
    api['describe'] = api['help']

    if (!healingEnabled) {
        return
    }

    const getRoot = (): Record<string, unknown> => rootRef.current ?? api
    api['getDatabase'] = getRoot
    api['get_database'] = getRoot
    api['getDb'] = getRoot
    api['get_db'] = getRoot
    api['connectToDatabase'] = getRoot
    api['openDatabase'] = getRoot
}

function formatRpcExecutionError(err: unknown): Record<string, unknown> {
    const isValidation = err instanceof Error && err.name === 'RangeError'
    return {
        success: false,
        error: err instanceof Error ? err.message : String(err),
        code: isValidation ? 'VALIDATION_ERROR' : 'EXECUTION_ERROR',
        category: isValidation ? 'validation' : 'internal',
        recoverable: true,
    }
}

function createMethodProxyFactory(
    schemas: Record<string, Record<string, string>> | undefined,
    invokeRpc: (group: string, method: string, args: unknown[]) => Promise<unknown>
): (groupName: string, methodName: string, schemaFallbackKey?: string) => (...args: unknown[]) => Promise<unknown> {
    return (groupName, methodName, schemaFallbackKey) => {
        const fn = (...args: unknown[]): Promise<unknown> => invokeRpc(groupName, methodName, args)
        attachMethodIntrospection(
            fn,
            groupName,
            methodName,
            () =>
                schemas?.[groupName]?.[methodName] ??
                (schemaFallbackKey !== undefined ? schemas?.[groupName]?.[schemaFallbackKey] : undefined) ??
                'unknown'
        )
        return fn
    }
}

function createVirtualPropResolver(
    methods: Record<string, string[]>,
    safeRpcCall: (group: string, method: string, args: unknown[]) => Promise<unknown>,
    invokeRpc: (group: string, method: string, args: unknown[]) => Promise<unknown>,
    contextObj: Record<string, unknown> | undefined,
    isAlreadyDeepFrozen: boolean,
    healingEnabled: boolean
): (prop: string, cache: Map<string, unknown>) => unknown {
    return (prop, cache) => {
        if (prop === 'schema') {
            const s = createSchemaProxy(safeRpcCall)
            cache.set('schema', s)
            return s
        }
        if (prop === 'context' || prop === 'getContext' || prop === 'get_context') {
            if (!healingEnabled) {
                if (prop !== 'context') return undefined
                const c = createContextProxy(contextObj, isAlreadyDeepFrozen, false)
                cache.set('context', c)
                return c
            }
            const ns = createContextNamespaceProxy(contextObj, isAlreadyDeepFrozen)
            cache.set('context', ns.contextProxy)
            cache.set('getContext', ns.getContextRpc)
            cache.set('get_context', ns.getContextRpc)
            return cache.get(prop)
        }
        if (prop === 'projects' || prop === 'project') {
            const p = createProjectsProxy(methods, invokeRpc)
            cache.set('projects', p)
            cache.set('project', p)
            return p
        }
        if (prop === 'tags' || prop === 'tag') {
            const t = createTagsProxy(methods, invokeRpc)
            cache.set('tags', t)
            cache.set('tag', t)
            return t
        }
        if (prop === 'system' || prop === 'adapters') {
            const sys = createSystemProxy(methods, invokeRpc)
            cache.set('system', sys)
            cache.set('adapters', sys)
            return sys
        }
        return undefined
    }
}

/**
 * Build the `mj.*` API proxy from method and schema lists without eagerly pulling host normalizers.
 */
export function buildWorkerApiProxyCore(
    rpcCall: (group: string, method: string, args: unknown[]) => Promise<unknown>,
    methods: Record<string, string[]>,
    schemas?: Record<string, Record<string, string>>,
    readonlyMode?: boolean,
    contextObj?: Record<string, unknown>,
    isAlreadyDeepFrozen = false,
    healingEnabled = true,
    interceptRpcArgs?: RpcArgInterceptor
): Record<string, unknown> {
    const api = createNullProtoRecord()
    const { methodToGroup, groups, topLevelMethods, topLevelSet } = getOrBuildWorkerMethodsMeta(methods)
    const safeRpcCall = (group: string, method: string, args: unknown[]): Promise<unknown> =>
        rpcCall(group, method, args).catch(formatRpcExecutionError)
    const invokeRpc = (g: string, m: string, args: unknown[]): Promise<unknown> => {
        try {
            if (!healingEnabled) {
                return safeRpcCall(g, m, args)
            }
            if (interceptRpcArgs === undefined) {
                return wrapPromise(safeRpcCall(g, m, args).then(wrapResult), m)
            }
            const canonicalMethod = METHOD_ALIASES[g]?.[m] ?? m
            const intercept = interceptRpcArgs(canonicalMethod, args)
            if ('error' in intercept) {
                return wrapPromise(Promise.resolve(wrapResult(intercept.error)), m)
            }
            return wrapPromise(safeRpcCall(g, m, intercept.args).then(wrapResult), m)
        } catch (err: unknown) {
            const formatted = formatRpcExecutionError(err)
            return healingEnabled
                ? wrapPromise(Promise.resolve(wrapResult(formatted)), m)
                : Promise.resolve(formatted)
        }
    }
    const createMethodProxyFn = createMethodProxyFactory(schemas, invokeRpc)
    const rootRef: { current?: Record<string, unknown> } = {}
    const resolveGroupProxy = (group: string): unknown => {
        const methodNames = methods[group]
        if (!Array.isArray(methodNames) || group === '_topLevel') return undefined
        const meta = groups.get(group)
        if (meta === undefined) return undefined
        return createGroupNamespaceProxy(
            { group, methodNames, methods, methodToGroup, schemas, api: rootRef.current ?? api, readonlyMode, healingEnabled, createMethodProxyFn },
            meta
        )
    }
    const resolveVirtualProp = createVirtualPropResolver(methods, safeRpcCall, invokeRpc, contextObj, isAlreadyDeepFrozen, healingEnabled)
    attachVirtualNamespaces(api, methods, healingEnabled, rootRef)
    return wrapRootApiProxy(api, methods, schemas, readonlyMode, topLevelMethods, topLevelSet, createMethodProxyFn, healingEnabled, resolveGroupProxy, rootRef, resolveVirtualProp)
}
