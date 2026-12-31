/**
 * Root `mj.*` Proxy `get` trap helpers.
 */

import { toSnakeCaseKey } from '../../utils/snake-case-key.js'
import { METHOD_ALIASES } from '../api-constants.js'
import {
    API_GROUP_METHODS,
    API_OWN_KEYS,
    LAZY_TOP_LEVEL_METHOD_NAMES,
    getCanonicalHelpGroups,
    getOrBuildWorkerMethodsMeta,
    wrapPromise,
    attachMethodIntrospection,
    createFactoryFnProxy,
    createUnknownGroupRejectionProxy,
} from '../proxy-helpers.js'
import { wrapResult } from '../worker-result-proxy.js'
import { READONLY_MUTATION_TRAPS } from './result-proxy-aliases.js'

export const FACTORY_METHOD_NAMES = new Set([
    'getInstance', 'get_instance', 'createInstance', 'create_instance',
    'getClient', 'get_client', 'createClient', 'create_client',
    'initClient', 'init_client', 'initInstance', 'init_instance',
    'getJournal', 'get_journal', 'loadJournal', 'load_journal',
    'loadMemory', 'load_memory', 'getDatabase', 'get_database',
    'getDb', 'get_db', 'connectToDatabase', 'connect_to_database',
    'openDatabase', 'open_database', 'init', 'initialize',
    'connect', 'open', 'default',
])

// [INVARIANT] Kept in parity with canonical kebab-case prompt names in `src/auth/scope-map.ts`
// (verified by `tests/unit/prompt-scope-registry-parity.test.ts`). Must stay zero-dep for `dist/worker-script.js`.
export const KNOWN_PROMPT_NAMES: ReadonlySet<string> = new Set([
    // READ prompts (+ 'briefing' alias)
    'load-briefing', 'briefing', 'session-summary', 'create-entry', 'update-entry',
    'prepare-standup', 'prepare-retro', 'weekly-digest', 'goal-tracker',
    'commit', 'quickcommit', 'issue-commander', 'pr-commander', 'actions-failure-digest',
    'project-status-summary', 'project-milestone-tracker', 'pr-summary',
    'code-review-prep', 'pr-retrospective', 'adversarial-plan-review',
    'adversarial-audit-code-quality', 'adversarial-audit-comments',
    'adversarial-audit-security', 'adversarial-audit-performance',
    'adversarial-audit-seo', 'adversarial-audit-skill', 'adversarial-build-skill',
    'maintain-code-map',
    // TEAM prompts
    'team-session-summary', 'create-team-entry', 'update-team-entry',
    // ADMIN prompts
    'project-setup', 'optimize-journal', 'cms-rem-supervisor', 'onboard-audit',
])

export interface ApiRootTrapContext {
    api: Record<string, unknown>
    concreteApiKeys?: readonly string[] | undefined
    methods: Record<string, string[]>
    schemas: Record<string, Record<string, string>> | undefined
    readonlyMode: boolean | undefined
    healingEnabled?: boolean | undefined
    topLevelMethods?: readonly string[] | undefined
    topLevelSet?: ReadonlySet<string> | undefined
    resolveLazyTopLevel?: ((methodName: string) => unknown) | undefined
    resolveLazyGroup?: ((groupName: string) => unknown) | undefined
    resolveLazyVirtual?: ((prop: string, cache: Map<string, unknown>) => unknown) | undefined
    groupSet?: ReadonlySet<string> | undefined
    virtualKeySet?: ReadonlySet<string> | undefined
    rootRef?: { current?: Record<string, unknown> } | undefined
    createMethodProxyFn: (
        groupName: string,
        methodName: string,
        schemaFallbackKey?: string
    ) => (...args: unknown[]) => Promise<unknown>
    resolveFallbackSchema: (
        schemas: Record<string, Record<string, string>> | undefined,
        group: string,
        key: string,
        resolvedKey: string
    ) => string | undefined
}

function resolveStaticRootAlias(
    _target: Record<string, unknown>,
    prop: string,
    getGroup: (groupName: string) => unknown,
    getVirtual: (prop: string) => unknown,
    rootObj: Record<string, unknown>
): { hit: true; value: unknown } | { hit: false } {
    if (prop === 'gitApi') return { hit: true, value: getGroup('git') }
    if (prop === 'graph' || prop === 'rel' || prop === 'relations' || prop === 'relationship') {
        return { hit: true, value: getGroup('relationships') ?? rootObj }
    }
    if (prop === 'journal' || prop === 'memory' || prop === 'entries' || prop === 'entry') {
        return { hit: true, value: getGroup('core') ?? rootObj }
    }
    if (prop === 'schema') return { hit: true, value: getVirtual('schema') }
    if (prop === 'projects' || prop === 'project') return { hit: true, value: getVirtual('projects') }
    if (prop === 'tags' || prop === 'tag') return { hit: true, value: getVirtual('tags') }
    if (prop === 'system') return { hit: true, value: getVirtual('system') }
    if (prop === 'context') return { hit: true, value: getVirtual('context') }
    if (prop === 'getContext' || prop === 'get_context') return { hit: true, value: getVirtual('getContext') }
    if (prop === 'sqlite' || prop === 'sqlite3' || prop === 'db') return { hit: true, value: rootObj }
    // [INVARIANT] Returning undefined prevents Promise/async-return thenable assimilation from falling through to unknown-group rejection.
    if (prop === 'then') return { hit: true, value: undefined }
    return { hit: false }
}

function resolveDynamicMethodAlias(ctx: ApiRootTrapContext, prop: string): unknown {
    // [BOUNDARY] Restrict 'team' group resolution to explicit `team_`/`team[A-Z]` prefixes so unprefixed aliases cannot silently route to the team DB.
    const isExplicitTeamProp = prop.startsWith('team_') || /^team[A-Z]/.test(prop)
    const snakeKey = toSnakeCaseKey(prop)

    for (const [g, groupAliases] of Object.entries(METHOD_ALIASES)) {
        if (g === 'team' && !isExplicitTeamProp) continue
        if (groupAliases !== undefined && Object.hasOwn(groupAliases, prop)) {
            const canonicalCamel = groupAliases[prop]
            if (canonicalCamel === undefined) continue
            const canonicalSnake = toSnakeCaseKey(canonicalCamel)
            if (Object.hasOwn(ctx.methods, g) && ctx.methods[g]?.includes(canonicalSnake) === true) {
                return ctx.createMethodProxyFn(g, canonicalSnake)
            }
        }
    }

    const foundGroup = Object.keys(ctx.methods).find(
        (g) => (g !== 'team' || isExplicitTeamProp) && ctx.methods[g]?.includes(snakeKey)
    )
    return foundGroup !== undefined ? ctx.createMethodProxyFn(foundGroup, snakeKey) : undefined
}

function resolveReadonlyOrUnknownRoot(ctx: ApiRootTrapContext, prop: string): unknown {
    if (ctx.readonlyMode === true) {
        const topSchema = ctx.resolveFallbackSchema(ctx.schemas, '_topLevel', prop, prop)
        if (topSchema !== undefined) {
            const roReason = `🛠️ AUTONOMOUS HEALING: Operation '${prop}' is blocked in readonly mode. Read operations only.`
            const roFn = (..._args: unknown[]): Promise<unknown> =>
                wrapPromise(
                    Promise.resolve(
                        wrapResult({
                            success: false,
                            error: roReason,
                            code: 'VALIDATION_ERROR',
                            category: 'validation',
                            recoverable: true,
                        })
                    ),
                    prop
                )
            attachMethodIntrospection(roFn, '_topLevel', prop, () => topSchema, roReason)
            return roFn
        }
    }

    const available = getCanonicalHelpGroups(ctx.methods).join(', ')
    let reason = `Group or property '${prop}' is not found on 'mj'. Available groups: ${available}. Use mj.help() for more info.`
    const normalized = prop.replace(/^mj_/, '').replace(/_/g, '-')
    const isPrompt =
        KNOWN_PROMPT_NAMES.has(normalized) ||
        KNOWN_PROMPT_NAMES.has(prop) ||
        KNOWN_PROMPT_NAMES.has(prop.replace(/^mj_/, ''))
    if (isPrompt) {
        reason = `'${prop}' is an MCP Prompt, not an MCP Tool. Code Mode cannot invoke MCP Prompts directly. Please use the 'get_prompt' tool (or your native MCP Prompts integration) outside of Code Mode to evaluate it, then use 'mj.core.createEntry' to save the result.`
    } else if (prop.startsWith('mj_')) {
        reason = `'${prop}' is not a valid root tool in Code Mode. Code Mode uses namespaced groups (e.g., 'mj.core.searchEntries'). Use 'mj.help()' to see available namespaces.`
    }
    return createUnknownGroupRejectionProxy(prop, reason)
}

export function resolveFallbackSchema(
    schemas: Record<string, Record<string, string>> | undefined,
    group: string,
    key: string,
    resolvedKey: string
): string | undefined {
    if (schemas === undefined) return undefined
    const groupSchemas = Object.hasOwn(schemas, group) ? schemas[group] : undefined
    if (groupSchemas !== undefined) {
        if (Object.hasOwn(groupSchemas, key) && groupSchemas[key] !== undefined) {
            return groupSchemas[key]
        }
        if (Object.hasOwn(groupSchemas, resolvedKey) && groupSchemas[resolvedKey] !== undefined) {
            return groupSchemas[resolvedKey]
        }
    }
    const snakeKey = toSnakeCaseKey(resolvedKey)
    if (
        groupSchemas !== undefined &&
        Object.hasOwn(groupSchemas, snakeKey) &&
        groupSchemas[snakeKey] !== undefined
    ) {
        return groupSchemas[snakeKey]
    }

    for (const gName of Object.keys(schemas)) {
        if (gName === '_topLevel') continue
        const gMap = schemas[gName]
        if (gMap === undefined) continue
        const teamSnake = `team_${snakeKey}`
        const found =
            (Object.hasOwn(gMap, key) ? gMap[key] : undefined) ??
            (Object.hasOwn(gMap, resolvedKey) ? gMap[resolvedKey] : undefined) ??
            (Object.hasOwn(gMap, snakeKey) ? gMap[snakeKey] : undefined) ??
            (Object.hasOwn(gMap, teamSnake) ? gMap[teamSnake] : undefined)
        if (found !== undefined) return found
    }
    const topSchemas = Object.hasOwn(schemas, '_topLevel') ? schemas['_topLevel'] : undefined
    if (topSchemas === undefined) return undefined
    return (
        (Object.hasOwn(topSchemas, key) ? topSchemas[key] : undefined) ??
        (Object.hasOwn(topSchemas, resolvedKey) ? topSchemas[resolvedKey] : undefined) ??
        (Object.hasOwn(topSchemas, snakeKey) ? topSchemas[snakeKey] : undefined)
    )
}

export function createApiRootGetTrap(
    ctx: ApiRootTrapContext
): (target: Record<string, unknown>, prop: string | symbol) => unknown {
    const resolvedGroups = new Map<string, unknown>()
    const resolvedVirtuals = new Map<string, unknown>()
    const getGroup = (groupName: string): unknown => {
        if (Object.hasOwn(ctx.api, groupName)) return ctx.api[groupName]
        if (resolvedGroups.has(groupName)) return resolvedGroups.get(groupName)
        if (ctx.resolveLazyGroup === undefined) return undefined
        const built = ctx.resolveLazyGroup(groupName)
        if (built !== undefined) {
            resolvedGroups.set(groupName, built)
        }
        return built
    }
    const getVirtual = (prop: string): unknown => {
        if (Object.hasOwn(ctx.api, prop)) return ctx.api[prop]
        if (resolvedVirtuals.has(prop)) return resolvedVirtuals.get(prop)
        if (ctx.resolveLazyVirtual === undefined) return undefined
        return ctx.resolveLazyVirtual(prop, resolvedVirtuals)
    }
    return (target, prop): unknown => {
        if (prop === LAZY_TOP_LEVEL_METHOD_NAMES) return ctx.topLevelMethods
        if (prop === API_OWN_KEYS) return ctx.concreteApiKeys ?? Object.keys(ctx.api)
        if (prop === API_GROUP_METHODS) return ctx.methods
        if (typeof prop === 'symbol') return undefined
        if (Object.hasOwn(target, prop)) return target[prop]
        if (ctx.virtualKeySet?.has(prop) === true) {
            const v = getVirtual(prop)
            if (v !== undefined) return v
        }
        if (ctx.groupSet?.has(prop) === true) {
            const built = getGroup(prop)
            if (built !== undefined) return built
        }
        if (
            ctx.topLevelSet?.has(prop) === true &&
            ctx.resolveLazyTopLevel !== undefined &&
            (ctx.healingEnabled !== false || prop === 'reportProgress')
        ) {
            return ctx.resolveLazyTopLevel(prop)
        }
        if (ctx.healingEnabled === false) return undefined
        const staticHit = resolveStaticRootAlias(target, prop, getGroup, getVirtual, ctx.rootRef?.current ?? target)
        if (staticHit.hit) return staticHit.value
        if (FACTORY_METHOD_NAMES.has(prop)) return createFactoryFnProxy(ctx.rootRef?.current ?? ctx.api)
        const dynamicMatch = resolveDynamicMethodAlias(ctx, prop)
        if (dynamicMatch !== undefined) return dynamicMatch
        return resolveReadonlyOrUnknownRoot(ctx, prop)
    }
}

function buildRootProxyHandler(
    getTrap: (target: Record<string, unknown>, prop: string | symbol) => unknown,
    rootOwnKeys: readonly string[],
    rootOwnKeysSet: ReadonlySet<string>,
    healingEnabled: boolean,
    topLevelSet: ReadonlySet<string>
): ProxyHandler<Record<string, unknown>> {
    return {
        ...READONLY_MUTATION_TRAPS,
        get: getTrap,
        has(target, prop): boolean {
            if (typeof prop === 'symbol') return Reflect.has(target, prop)
            return rootOwnKeysSet.has(prop)
        },
        ownKeys(target): (string | symbol)[] {
            if (!Object.isExtensible(target)) return Reflect.ownKeys(target)
            return [...rootOwnKeys]
        },
        preventExtensions(target): boolean {
            // [INVARIANT] Materialize missing `rootOwnKeys` before `Object.freeze(target)` to satisfy ES Proxy `preventExtensions`/`ownKeys` invariants.
            for (const key of rootOwnKeys) {
                if (!Object.hasOwn(target, key)) {
                    Object.defineProperty(target, key, {
                        configurable: true,
                        enumerable: true,
                        writable: false,
                        value: getTrap(target, key),
                    })
                }
            }
            Object.freeze(target)
            return true
        },
        getOwnPropertyDescriptor(target, prop): PropertyDescriptor | undefined {
            if (typeof prop === 'symbol') return Reflect.getOwnPropertyDescriptor(target, prop)
            if (!Object.isExtensible(target)) return Reflect.getOwnPropertyDescriptor(target, prop)
            if (!rootOwnKeysSet.has(prop)) return undefined
            if (topLevelSet.has(prop) && (healingEnabled || prop === 'reportProgress')) {
                return {
                    configurable: true,
                    enumerable: true,
                    get: () => getTrap(target, prop),
                }
            }
            return {
                configurable: true,
                enumerable: true,
                writable: false,
                value: getTrap(target, prop),
            }
        },
    }
}

export function wrapRootApiProxy(
    api: Record<string, unknown>,
    methods: Record<string, string[]>,
    schemas: Record<string, Record<string, string>> | undefined,
    readonlyMode: boolean | undefined,
    topLevelMethods: readonly string[],
    topLevelSet: ReadonlySet<string>,
    createMethodProxyFn: ApiRootTrapContext['createMethodProxyFn'],
    healingEnabled = true,
    resolveLazyGroup?: (groupName: string) => unknown,
    rootRef?: { current?: Record<string, unknown> },
    resolveLazyVirtual?: (prop: string, cache: Map<string, unknown>) => unknown
): Record<string, unknown> {
    const meta = getOrBuildWorkerMethodsMeta(methods)
    const cachedKeys = healingEnabled ? meta.rootProxyKeysHealing : meta.rootProxyKeysStrict
    const apiKeys = Object.keys(api)
    const hasAllAttached = cachedKeys.attachedKeys.every((k) => Object.hasOwn(api, k))
    const variant = hasAllAttached ? cachedKeys.withAttached : cachedKeys.bare
    const hasExtraApiKeys = apiKeys.some((k) => !variant.concreteKeySet.has(k))

    const groupSet = cachedKeys.groupSet
    const virtualKeySet = cachedKeys.virtualKeySet
    let concreteApiKeys: readonly string[]
    let rootOwnKeysSet: ReadonlySet<string>
    let rootOwnKeys: readonly string[]
    if (!hasExtraApiKeys) {
        concreteApiKeys = variant.concreteApiKeys
        rootOwnKeysSet = variant.rootOwnKeysSet
        rootOwnKeys = variant.rootOwnKeys
    } else {
        concreteApiKeys = Array.from(new Set([...apiKeys, ...variant.concreteApiKeys]))
        const mutableOwnKeys = new Set<string>(concreteApiKeys)
        for (const topMethod of topLevelMethods) {
            if (healingEnabled || topMethod === 'reportProgress') mutableOwnKeys.add(topMethod)
        }
        rootOwnKeysSet = mutableOwnKeys
        rootOwnKeys = Array.from(mutableOwnKeys)
    }

    const resolvedTopLevelCache = new Map<string, unknown>()
    const resolveLazyTopLevel = (methodName: string): unknown => {
        if (resolvedTopLevelCache.has(methodName)) return resolvedTopLevelCache.get(methodName)
        const fn = createMethodProxyFn('_topLevel', methodName)
        resolvedTopLevelCache.set(methodName, fn)
        return fn
    }

    const getTrap = createApiRootGetTrap({
        api,
        concreteApiKeys,
        methods,
        schemas,
        readonlyMode,
        healingEnabled,
        topLevelMethods,
        topLevelSet,
        resolveLazyTopLevel,
        resolveLazyGroup,
        resolveLazyVirtual,
        groupSet,
        virtualKeySet,
        rootRef,
        createMethodProxyFn,
        resolveFallbackSchema,
    })

    const proxy = new Proxy(
        api,
        buildRootProxyHandler(getTrap, rootOwnKeys, rootOwnKeysSet, healingEnabled, topLevelSet)
    )
    if (rootRef !== undefined) {
        rootRef.current = proxy
    }
    return proxy
}
