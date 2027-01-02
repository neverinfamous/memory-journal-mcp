/**
 * Worker API Proxy Helpers — promise wrappers, introspection attachers,
 * and hallucination interceptors for `mj.*` API proxies.
 */

import { wrapResult } from './worker-result-proxy.js'
import { IMMUTABLE_PROXY_TRAPS } from './worker/result-proxy-aliases.js'

/**
 * Wraps a tool call Promise with a Proxy that gives actionable Autonomous Healing
 * errors when an agent forgets `await` and accesses properties or iterates directly.
 */
export function wrapPromise(promise: Promise<unknown>, methodName: string): Promise<unknown> {
    return new Proxy(promise, {
        ...IMMUTABLE_PROXY_TRAPS,
        get(target, prop): unknown {
            if (prop === 'then') return target.then.bind(target)
            if (prop === 'catch') return target.catch.bind(target)
            if (prop === 'finally') return target.finally.bind(target)
            if (typeof prop === 'string' && !['constructor', 'toString', 'valueOf', 'toJSON'].includes(prop)) {
                if (['prepare', 'exec', 'query', 'run'].includes(prop)) {
                    throw new Error(
                        `🛠️ AUTONOMOUS HEALING: Attempted to call database method '${prop}' on an unresolved Promise. In Code Mode, avoid direct database driver methods and use high-level mj.* API methods (e.g. mj.admin.updateEntry, mj.core.createEntry), or await the tool call.`
                    )
                }
                throw new Error(
                    `🛠️ AUTONOMOUS HEALING: Attempted to access property '${prop}' on a Promise object. Did you forget to 'await' the tool call? (e.g. const result = await mj.group.${methodName}(...))`
                )
            }
            if (prop === Symbol.iterator) {
                throw new Error(
                    `🛠️ AUTONOMOUS HEALING: Attempted to iterate over a Promise object. Did you forget to 'await' the tool call? (e.g. const [item] = await mj.group.${methodName}(...))`
                )
            }
            return Reflect.get(target, prop) as unknown
        },
    })
}

/**
 * Attaches `.schema()`, `.help()`, and `.describe()` introspection methods to a tool function.
 */
export function attachMethodIntrospection(
    targetFn: (...args: unknown[]) => unknown,
    group: string,
    methodName: string,
    getSchema: () => string,
    customDescription?: string
): void {
    const description =
        customDescription ??
        `Code Mode tool mj.${group}.${methodName}. Use mj.${group}.${methodName}.schema() to view parameter schema.`
    const getInfo = (): Promise<unknown> =>
        Promise.resolve({ name: methodName, group, schema: getSchema(), description })
    Object.assign(targetFn, {
        schema: (): Promise<string> => Promise.resolve(getSchema()),
        help: getInfo,
        describe: getInfo,
    })
}

/**
 * Interceptor for `getConfig()` hallucination.
 */
export function createGetConfigInterceptor(): () => Promise<unknown> {
    return () =>
        wrapPromise(
            Promise.resolve(
                wrapResult({
                    success: false,
                    error: 'Code Mode cannot directly read configuration via getConfig(). Use mj.admin.listProjects() to discover active projects, or update_configuration via direct MCP to change settings.',
                    code: 'VALIDATION_ERROR',
                    category: 'validation',
                    recoverable: true,
                })
            ),
            'getConfig'
        )
}

/**
 * Interceptor for `getBriefing()` hallucination.
 */
export function createGetBriefingInterceptor(): () => Promise<unknown> {
    return () =>
        wrapPromise(
            Promise.resolve(
                wrapResult({
                    success: false,
                    error: 'Code Mode cannot directly read the briefing resource via getBriefing(). Use mj.core.getRecentEntries() instead, or read the memory://briefing resource via standard MCP client requests outside of Code Mode.',
                    code: 'VALIDATION_ERROR',
                    category: 'validation',
                    recoverable: true,
                })
            ),
            'getBriefing'
        )
}

const RESOURCE_SUGGESTIONS: Record<string, string> = {
    'memory://recent': 'mj.core.getRecentEntries()',
    'memory://statistics': 'mj.analytics.getStatistics()',
    'memory://tags': 'mj.core.listTags()',
    'memory://significant': 'mj.search.searchEntries({ sort_by: "importance" })',
    'memory://insights': 'mj.analytics.getCrossProjectInsights()',
    'memory://agent-context': 'mj.analytics.getStatistics() or mj.admin.listProjects()',
    'memory://agent-id': 'mj.analytics.getStatistics() or mj.admin.listProjects()',
}

/**
 * Build URI-aware guidance error message for `readResource()` calls in Code Mode.
 */
export function formatReadResourceError(uri?: string): string {
    let hint = ''
    if (typeof uri === 'string') {
        const match = Object.entries(RESOURCE_SUGGESTIONS).find(
            ([k]) =>
                uri === k ||
                uri.startsWith(`${k}/`) ||
                uri.startsWith(`${k}?`) ||
                uri.startsWith(`${k}#`)
        )
        if (match !== undefined) hint = ` Try: ${match[1]}`
    }
    return `Code Mode cannot directly read MCP resources (e.g., memory://briefing) using readResource().${hint} Use the appropriate mj.* tools to query data, or read the resource via standard MCP client requests outside of Code Mode.`
}

/**
 * Interceptor for `readResource()` hallucination with URI-aware suggestions.
 */
export function createReadResourceInterceptor(): (uri?: string) => Promise<unknown> {
    return (uri?: string) =>
        wrapPromise(
            Promise.resolve(
                wrapResult({
                    success: false,
                    error: formatReadResourceError(uri),
                    code: 'VALIDATION_ERROR',
                    category: 'validation',
                    recoverable: true,
                })
            ),
            'readResource'
        )
}

const FORBIDDEN_FACTORY_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

/**
 * Creates a factory function proxy (e.g. `mj.getInstance()`, `new mj.getClient()`) that returns `api`.
 */
export function createFactoryFnProxy(api: Record<string, unknown>): object {
    const factoryFn = function (this: unknown, ..._args: unknown[]): unknown {
        return api
    }
    return new Proxy(factoryFn, {
        ...IMMUTABLE_PROXY_TRAPS,
        apply: () => api,
        construct: () => api,
        get(_t, p): unknown {
            if (p === 'then') return undefined
            if (p === 'name') return 'factoryFn'
            if (p === 'length') return 0
            if (p === 'bind' || p === 'call' || p === 'apply' || p === 'toString') {
                return Function.prototype[p].bind(factoryFn)
            }
            if (typeof p !== 'string' || FORBIDDEN_FACTORY_KEYS.has(p)) return undefined
            return api[p]
        },
    })
}

/**
 * Creates a rejection proxy when an unknown top-level group or property is accessed on `mj`.
 */
export function createUnknownGroupRejectionProxy(prop: string, reason: string): object {
    return new Proxy(() => undefined, {
        ...IMMUTABLE_PROXY_TRAPS,
        apply(): Promise<unknown> {
            return wrapPromise(
                Promise.resolve(
                    wrapResult({
                        success: false,
                        error: reason,
                        code: 'VALIDATION_ERROR',
                        category: 'validation',
                        recoverable: true,
                    })
                ),
                prop
            )
        },
        get(_t, subProp): unknown {
            if (typeof subProp === 'symbol' || subProp === 'then') return undefined
            const fullReason = `${reason} (Attempted to access 'mj.${prop}.${subProp}')`
            const subFn = (..._args: unknown[]): Promise<unknown> =>
                wrapPromise(
                    Promise.resolve(
                        wrapResult({
                            success: false,
                            error: fullReason,
                            code: 'VALIDATION_ERROR',
                            category: 'validation',
                            recoverable: true,
                        })
                    ),
                    `${prop}.${subProp}`
                )
            attachMethodIntrospection(subFn, prop, subProp, () => 'unknown', fullReason)
            return subFn
        },
    })
}

export const LAZY_GROUP_METHOD_NAMES = Symbol('lazyGroupMethodNames')
export const LAZY_TOP_LEVEL_METHOD_NAMES = Symbol('lazyTopLevelMethodNames')
export const API_OWN_KEYS = Symbol('apiOwnKeys')
export const API_GROUP_METHODS = Symbol('apiGroupMethods')

/**
 * [INVARIANT] Non-canonical virtual/alias/interceptor keys in `methods` that remain
 * RPC-authorized for direct access (`mj.export`, `mj.gitApi`, `mj.memory`, `mj.entries`,
 * `mj.Agent`) but must be excluded from `mj.help()` and unknown-group hints.
 * Keep synchronized with non-canonical object properties in `api/sandbox-bindings.ts`.
 */
export const NON_CANONICAL_HELP_GROUPS: ReadonlySet<string> = new Set([
    '_topLevel',
    'memory',
    'entries',
    'export',
    'gitApi',
    'Agent',
])

/**
 * Returns canonical tool group names from a Code Mode `methods` map.
 */
export function getCanonicalHelpGroups(methods: Record<string, string[]>): string[] {
    return Object.keys(methods).filter((g) => !NON_CANONICAL_HELP_GROUPS.has(g))
}

export interface CachedGroupMeta {
    frozenMethods: readonly string[]
    domainMethods: readonly string[]
    methodSet: ReadonlySet<string>
    ownKeyList: (string | symbol)[]
}

export interface CachedRootProxyKeyVariant {
    concreteApiKeys: readonly string[]
    concreteKeySet: ReadonlySet<string>
    rootOwnKeysSet: ReadonlySet<string>
    rootOwnKeys: readonly string[]
}

export interface CachedRootProxyKeys {
    groupNames: readonly string[]
    groupSet: ReadonlySet<string>
    virtualKeySet: ReadonlySet<string>
    attachedKeys: readonly string[]
    withAttached: CachedRootProxyKeyVariant
    bare: CachedRootProxyKeyVariant
}

export interface CachedWorkerMethodsMeta {
    methodToGroup: ReadonlyMap<string, string>
    groups: Map<string, CachedGroupMeta>
    topLevelMethods: readonly string[]
    topLevelSet: ReadonlySet<string>
    rootProxyKeysHealing: CachedRootProxyKeys
    rootProxyKeysStrict: CachedRootProxyKeys
}

const HEALING_VIRTUAL_KEYS: readonly string[] = [
    'schema',
    'projects',
    'project',
    'tags',
    'tag',
    'system',
    'adapters',
    'context',
    'getContext',
    'get_context',
]
const STRICT_VIRTUAL_KEYS: readonly string[] = ['schema', 'context']

export const STRICT_ATTACHED_API_KEYS: readonly string[] = Object.freeze(['help', 'describe'])
export const HEALING_ATTACHED_API_KEYS: readonly string[] = Object.freeze([
    'help',
    'describe',
    'getDatabase',
    'get_database',
    'getDb',
    'get_db',
    'connectToDatabase',
    'openDatabase',
])

function buildRootProxyKeyVariant(
    baseKeys: readonly string[],
    topLevelMethods: readonly string[],
    healingEnabled: boolean
): CachedRootProxyKeyVariant {
    const concreteApiKeys = Object.freeze(Array.from(new Set(baseKeys)))
    const concreteKeySet: ReadonlySet<string> = new Set(concreteApiKeys)
    const rootOwnKeysSet = new Set<string>(concreteApiKeys)
    for (const topMethod of topLevelMethods) {
        if (healingEnabled || topMethod === 'reportProgress') rootOwnKeysSet.add(topMethod)
    }
    const rootOwnKeys = Object.freeze(Array.from(rootOwnKeysSet))
    return { concreteApiKeys, concreteKeySet, rootOwnKeysSet, rootOwnKeys }
}

function buildCachedRootProxyKeys(
    groupNames: readonly string[],
    groupSet: ReadonlySet<string>,
    topLevelMethods: readonly string[],
    healingEnabled: boolean
): CachedRootProxyKeys {
    const virtualKeys = healingEnabled ? HEALING_VIRTUAL_KEYS : STRICT_VIRTUAL_KEYS
    const attachedKeys = healingEnabled ? HEALING_ATTACHED_API_KEYS : STRICT_ATTACHED_API_KEYS
    const virtualKeySet: ReadonlySet<string> = new Set(virtualKeys)
    return {
        groupNames,
        groupSet,
        virtualKeySet,
        attachedKeys,
        withAttached: buildRootProxyKeyVariant(
            [...attachedKeys, ...virtualKeys, ...groupNames],
            topLevelMethods,
            healingEnabled
        ),
        bare: buildRootProxyKeyVariant([...virtualKeys, ...groupNames], topLevelMethods, healingEnabled),
    }
}

const EMPTY_FROZEN_METHODS: readonly string[] = Object.freeze([])
const EMPTY_STRING_SET: ReadonlySet<string> = new Set()

const WORKER_METHODS_META_CACHE = new WeakMap<Record<string, string[]>, CachedWorkerMethodsMeta>()

// [INVARIANT] Must mirror own properties on groupCallable in worker/worker-api-proxy-core.ts (incl. non-configurable LAZY_GROUP_METHOD_NAMES) for ES Proxy ownKeys.
const BASE_CALLABLE_KEYS: readonly (string | symbol)[] = (() => {
    const fn = (): void => {
        /* base callable keys template */
    }
    Object.defineProperty(fn, 'help', { value: undefined, enumerable: false, configurable: true, writable: true })
    Object.defineProperty(fn, 'describe', { value: undefined, enumerable: false, configurable: true, writable: true })
    Object.defineProperty(fn, LAZY_GROUP_METHOD_NAMES, { value: undefined, enumerable: false, configurable: false })
    return Reflect.ownKeys(fn)
})()

export function getOrBuildWorkerMethodsMeta(methods: Record<string, string[]>): CachedWorkerMethodsMeta {
    const cached = WORKER_METHODS_META_CACHE.get(methods)
    if (cached !== undefined) return cached

    const methodToGroup = new Map<string, string>()
    const groups = new Map<string, CachedGroupMeta>()
    const groupNames: string[] = []
    let topLevelMethods = EMPTY_FROZEN_METHODS
    let topLevelSet = EMPTY_STRING_SET
    for (const [gName, mList] of Object.entries(methods)) {
        if (!Array.isArray(mList)) continue
        for (const mName of mList) {
            if (!methodToGroup.has(mName)) methodToGroup.set(mName, gName)
        }
        if (gName === '_topLevel') {
            topLevelMethods = Object.isFrozen(mList) ? mList : Object.freeze([...mList])
            topLevelSet = new Set(topLevelMethods)
        } else {
            groupNames.push(gName)
            const frozenMethods = Object.isFrozen(mList) ? mList : Object.freeze([...mList])
            const domainMethods = frozenMethods.filter(
                (m) => m !== 'help' && m !== 'describe' && !FORBIDDEN_FACTORY_KEYS.has(m)
            )
            groups.set(gName, {
                frozenMethods,
                domainMethods,
                methodSet: new Set(domainMethods),
                ownKeyList: Array.from(new Set<string | symbol>([...BASE_CALLABLE_KEYS, ...domainMethods])),
            })
        }
    }
    const frozenGroupNames = Object.freeze(groupNames)
    const groupSet: ReadonlySet<string> = new Set(frozenGroupNames)
    const built: CachedWorkerMethodsMeta = {
        methodToGroup,
        groups,
        topLevelMethods,
        topLevelSet,
        rootProxyKeysHealing: buildCachedRootProxyKeys(frozenGroupNames, groupSet, topLevelMethods, true),
        rootProxyKeysStrict: buildCachedRootProxyKeys(frozenGroupNames, groupSet, topLevelMethods, false),
    }
    WORKER_METHODS_META_CACHE.set(methods, built)
    return built
}

const DEFAULT_AVAILABLE_PREVIEW_LIMIT = 12
const SNAKE_SEGMENT_RE = /_([a-z0-9])/g
const UNDERSCORE_RE = /_/g
const toUpperChar = (_: string, ch: string): string => ch.toUpperCase()

/**
 * [INTENT] Build a concise, deduplicated, relevance-ranked preview of available
 * method names in a Code Mode group so unknown-method healing errors stay compact
 * while preserving likely typo matches.
 */
export function formatAvailableMethodsPreview(
    methodNames: readonly string[],
    group: string,
    queryKey?: string,
    maxItems = DEFAULT_AVAILABLE_PREVIEW_LIMIT
): string {
    if (methodNames.length === 0) return 'none'
    const camelSet = new Set<string>()
    for (const name of methodNames) {
        if (!name.includes('_')) camelSet.add(name)
    }
    const deduped: string[] = []
    const seen = new Set<string>()
    for (const name of methodNames) {
        if (seen.has(name)) continue
        if (name.includes('_')) {
            const camel = name.replace(SNAKE_SEGMENT_RE, toUpperChar)
            if (camelSet.has(camel)) continue
        }
        seen.add(name)
        deduped.push(name)
    }
    const ranked = queryKey !== undefined && queryKey.length > 0
        ? rankMethodCandidates(deduped, queryKey.toLowerCase())
        : deduped
    const limit = Number.isFinite(maxItems)
        ? Math.max(1, Math.trunc(maxItems))
        : DEFAULT_AVAILABLE_PREVIEW_LIMIT
    const shown = ranked.slice(0, limit)
    const remaining = ranked.length - shown.length
    return remaining > 0
        ? `${shown.join(', ')} (+${String(remaining)} more; call mj.${group}.help())`
        : shown.join(', ')
}

function rankMethodCandidates(candidates: readonly string[], lowerQuery: string): string[] {
    const exact: string[] = []
    const partial: string[] = []
    const rest: string[] = []
    const flatQuery = lowerQuery.replace(UNDERSCORE_RE, '')
    for (const name of candidates) {
        const lower = name.toLowerCase()
        const flat = lower.replace(UNDERSCORE_RE, '')
        if (lower === lowerQuery || (flatQuery.length > 0 && flat === flatQuery)) {
            exact.push(name)
        } else if (
            lower.includes(lowerQuery) ||
            (lower.length > 0 && lowerQuery.includes(lower)) ||
            (flatQuery.length > 0 && flat.includes(flatQuery))
        ) {
            partial.push(name)
        } else {
            rest.push(name)
        }
    }
    return [...exact, ...partial, ...rest]
}
