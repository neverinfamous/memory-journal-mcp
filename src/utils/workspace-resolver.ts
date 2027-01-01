import type { ProjectRegistryEntry, ToolHandlerConfig } from '../types/index.js'
import { ValidationError } from '../types/errors.js'
import {
    deepFreezeProjectRegistry,
    filterRegistryForNetworkTransport,
    stripRemovedNetworkDefaultScope,
} from './project-registry-guards.js'
import { getRequestContext } from './request-context.js'
import { buildAllowedRootsCacheKey } from './path-safety.js'
import { createNullProtoRecord, isRecord } from './type-guards.js'
import {
    isForbiddenProjectKey,
    isRegistryDeeplyFrozen,
    isUntaintedBlankString,
} from './workspace-registry-match.js'
import {
    findCanonicalRegistryKey,
    loadProjectRegistryFromConfig,
    type ResolutionInput,
    type ResolvedContext,
} from './workspace-resolver-registry.js'
import {
    clearActiveSessionProject,
    getActiveSessionProject,
    setActiveSessionProject,
} from './workspace-resolver-session.js'
import {
    parseConfiguredDefaultWs,
    registerActiveSessionReader,
    resolveOwnedConfigDefaultProject,
    resolveProjectContextWithRegistry,
    type WorkspaceResolverPureConfig,
} from './workspace-resolver-pure.js'

// [SIDE-EFFECT] Wires host session state into workspace-resolver-pure so the pure module stays worker-safe.
registerActiveSessionReader(getActiveSessionProject)

export { setActiveSessionProject, getActiveSessionProject, clearActiveSessionProject }
export {
    loadProjectRegistryFromConfig,
    PROJECT_KEYWORD_ALIASES,
    findCanonicalRegistryKey,
    cwdMatchesRegistryPath,
    resolveProjectNumberFromPath,
    resolveWorkspaceFromFilePath,
} from './workspace-resolver-registry.js'
export type { ResolutionInput, ResolvedContext } from './workspace-resolver-registry.js'

export type WorkspaceResolverConfig = WorkspaceResolverPureConfig & {
    allowedIoRoots?: readonly string[] | undefined
}

export function isNetworkTransportRuntime(runtime: unknown): boolean {
    return isRecord(runtime) && runtime['networkTransport'] === true
}

export function isEffectiveNetworkTransport(runtime?: unknown): boolean {
    return isNetworkTransportRuntime(runtime) || getRequestContext()?.networkTransport === true
}

function hasGetConfigMethod(val: unknown): val is { getConfig: () => unknown } {
    return isRecord(val) && 'getConfig' in val && typeof val['getConfig'] === 'function'
}

function isProjectRegistryEntryLike(val: unknown): val is ProjectRegistryEntry {
    return (
        isRecord(val) &&
        (val['path'] === undefined || typeof val['path'] === 'string') &&
        (val['project_number'] === undefined || typeof val['project_number'] === 'number')
    )
}

const FROZEN_REGISTRY_RECORD_CACHE = new WeakMap<object, Record<string, ProjectRegistryEntry>>()

function toProjectRegistryRecord(val: unknown): Record<string, ProjectRegistryEntry> | undefined {
    if (!isRecord(val)) return undefined
    const isFrozen = isRegistryDeeplyFrozen(val)
    if (isFrozen) {
        const cached = FROZEN_REGISTRY_RECORD_CACHE.get(val)
        if (cached !== undefined) return cached
    }
    const out = createNullProtoRecord<ProjectRegistryEntry>()
    for (const k in val) {
        if (!Object.hasOwn(val, k)) continue
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue
        const entry = val[k]
        if (isProjectRegistryEntryLike(entry)) {
            out[k] = entry
        }
    }
    const frozen = deepFreezeProjectRegistry(out)
    if (isFrozen) FROZEN_REGISTRY_RECORD_CACHE.set(val, frozen)
    return frozen
}

export function readRuntimeAllowedIoRoots(runtime?: unknown): readonly string[] | undefined {
    if (!isRecord(runtime)) return undefined
    const rawDbScope = runtime['dbScopeConfig']
    const dbScope = isRecord(rawDbScope) ? rawDbScope : undefined
    const rawRoots = dbScope?.['allowedIoRoots']
    return Array.isArray(rawRoots) && rawRoots.every((r): r is string => typeof r === 'string')
        ? rawRoots
        : undefined
}

function readFallbackLiveRegistry(runtime?: unknown): {
    registry: Record<string, ProjectRegistryEntry> | undefined
    allowedIoRoots: readonly string[] | undefined
    hasBound: boolean
} {
    const roots = isRecord(runtime) ? readRuntimeAllowedIoRoots(runtime) : undefined
    if (isRecord(runtime)) {
        const rawDbScope = runtime['dbScopeConfig']
        const dbScope = isRecord(rawDbScope) ? rawDbScope : undefined
        const mgr = runtime['configManager']
        if (hasGetConfigMethod(mgr)) {
            const cfg = mgr.getConfig()
            const brief = isRecord(cfg) && isRecord(cfg['briefingConfig']) ? cfg['briefingConfig'] : undefined
            const reg = toProjectRegistryRecord(brief?.['projectRegistry'])
            if (reg !== undefined) {
                return { registry: reg, allowedIoRoots: roots, hasBound: true }
            }
        }
        const briefReg = isRecord(dbScope?.['briefingConfig'])
            ? toProjectRegistryRecord(dbScope['briefingConfig']['projectRegistry'])
            : undefined
        const resolved = briefReg ?? toProjectRegistryRecord(dbScope?.['projectRegistry'])
        if (resolved !== undefined) {
            return { registry: resolved, allowedIoRoots: roots, hasBound: true }
        }
    }
    const reqCtx = getRequestContext()
    if (reqCtx?.hasProjectRegistry === true) {
        return { registry: reqCtx.projectRegistry, allowedIoRoots: roots, hasBound: true }
    }
    if (reqCtx?.projectRegistry !== undefined) {
        return { registry: reqCtx.projectRegistry, allowedIoRoots: roots, hasBound: true }
    }
    return { registry: undefined, allowedIoRoots: roots, hasBound: false }
}

/**
 * Resolve the effective `projectRegistry`, suppressing ambient host `loadProjectRegistryFromConfig()`
 * fallback and filtering entries against `allowedIoRoots` whenever `networkTransport` is active.
 */
export function resolveEffectiveProjectRegistry(
    rawRegistry: Record<string, ProjectRegistryEntry> | undefined,
    runtime?: unknown,
    allowedIoRoots?: readonly string[]
): Record<string, ProjectRegistryEntry> | undefined {
    const isNetwork = isEffectiveNetworkTransport(runtime)
    const fallback = rawRegistry === undefined ? readFallbackLiveRegistry(runtime) : undefined
    const effectiveRoots = isNetwork
        ? (allowedIoRoots ?? fallback?.allowedIoRoots ?? readRuntimeAllowedIoRoots(runtime) ?? [])
        : (allowedIoRoots ?? fallback?.allowedIoRoots ?? readRuntimeAllowedIoRoots(runtime))
    const candidate =
        rawRegistry ??
        fallback?.registry ??
        (isNetwork || fallback?.hasBound === true ? undefined : loadProjectRegistryFromConfig())
    return filterRegistryForNetworkTransport(candidate, isNetwork, effectiveRoots)
}

interface NetworkSanitizableScope {
    projectRegistry?: Record<string, ProjectRegistryEntry> | undefined
    defaultWorkspaceId?: string | undefined
    defaultProjectNumber?: number | undefined
    allowedIoRoots?: readonly string[] | undefined
    filterConfig?: unknown
    briefingConfig?: unknown
    codemodeInternalFullAccess?: unknown
    agentHealing?: unknown
    maxToolInputElements?: unknown
}

const SANITIZED_SCOPE_CACHE = new WeakMap<
    object,
    {
        cachedAt: number
        expiresAt: number
        rootsKey: string | undefined
        reg: unknown
        hasExplicitReg: boolean
        ws: string | undefined
        proj: number | undefined
        unchanged: boolean
        projectRegistry: NetworkSanitizableScope['projectRegistry']
        defaultWorkspaceId: string | undefined
        defaultProjectNumber: number | undefined
    }
>()
const SANITIZED_SCOPE_TTL_MS = 1000

/**
 * Filter `projectRegistry` against `allowedIoRoots` and strip paired out-of-sandbox
 * `defaultWorkspaceId` / `defaultProjectNumber` whenever network transport is active.
 */
export function sanitizeScopeConfigForNetwork<T extends NetworkSanitizableScope>(
    config: T,
    runtime?: unknown
): T
export function sanitizeScopeConfigForNetwork<T extends NetworkSanitizableScope>(
    config: T | undefined,
    runtime?: unknown
): T | undefined
export function sanitizeScopeConfigForNetwork(
    config: NetworkSanitizableScope | undefined,
    runtime?: unknown
): NetworkSanitizableScope | undefined {
    if (config === undefined || !isEffectiveNetworkTransport(runtime)) return config
    const effectiveRoots = config.allowedIoRoots ?? readRuntimeAllowedIoRoots(runtime) ?? []
    const rootsKey = buildAllowedRootsCacheKey(effectiveRoots)
    const hasExplicitReg = config.projectRegistry !== undefined
    const unfilteredRegistry =
        config.projectRegistry ?? readFallbackLiveRegistry(runtime).registry
    const isCacheable =
        unfilteredRegistry === undefined || isRegistryDeeplyFrozen(unfilteredRegistry)
    const now = Date.now()
    if (isCacheable) {
        const cached = SANITIZED_SCOPE_CACHE.get(config)
        if (
            cached !== undefined &&
            now >= cached.cachedAt &&
            now < cached.expiresAt &&
            cached.rootsKey === rootsKey &&
            cached.reg === unfilteredRegistry &&
            cached.hasExplicitReg === hasExplicitReg &&
            cached.ws === config.defaultWorkspaceId &&
            cached.proj === config.defaultProjectNumber
        ) {
            return cached.unchanged
                ? config
                : {
                      ...config,
                      projectRegistry: cached.projectRegistry,
                      defaultWorkspaceId: cached.defaultWorkspaceId,
                      defaultProjectNumber: cached.defaultProjectNumber,
                  }
        }
    }
    const effectiveRegistry = filterRegistryForNetworkTransport(
        unfilteredRegistry,
        true,
        effectiveRoots
    )
    const stripped = stripRemovedNetworkDefaultScope(
        unfilteredRegistry,
        effectiveRegistry,
        config.defaultWorkspaceId,
        config.defaultProjectNumber
    )
    const outRegistry = hasExplicitReg ? effectiveRegistry : undefined
    const unchanged =
        outRegistry === config.projectRegistry &&
        stripped.defaultWorkspaceId === config.defaultWorkspaceId &&
        stripped.defaultProjectNumber === config.defaultProjectNumber
    const out: NetworkSanitizableScope = unchanged
        ? config
        : {
              ...config,
              projectRegistry: outRegistry,
              defaultWorkspaceId: stripped.defaultWorkspaceId,
              defaultProjectNumber: stripped.defaultProjectNumber,
          }
    if (isCacheable) {
        SANITIZED_SCOPE_CACHE.set(config, {
            cachedAt: now,
            expiresAt: now + SANITIZED_SCOPE_TTL_MS,
            rootsKey,
            reg: unfilteredRegistry,
            hasExplicitReg,
            ws: config.defaultWorkspaceId,
            proj: config.defaultProjectNumber,
            unchanged,
            projectRegistry: outRegistry,
            defaultWorkspaceId: stripped.defaultWorkspaceId,
            defaultProjectNumber: stripped.defaultProjectNumber,
        })
    }
    return out
}

export function resolveProjectContext(
    input: ResolutionInput,
    config?: WorkspaceResolverConfig
): ResolvedContext {
    const isNetwork = isEffectiveNetworkTransport(config?.runtime)
    const scopedConfig = sanitizeScopeConfigForNetwork(config, config?.runtime)
    const effectiveRegistry = resolveEffectiveProjectRegistry(
        scopedConfig?.projectRegistry,
        config?.runtime,
        config?.allowedIoRoots
    )
    return resolveProjectContextWithRegistry(input, scopedConfig, effectiveRegistry, isNetwork)
}

/**
 * Resolves the effective workspace ID from available context.
 * Priority: explicit workspace_id (or '*') > project_number lookup > CWD registry match > active session scope > concrete config default > content/tags lookup > 'default'
 */
export function resolveWorkspaceId(
    explicitWorkspaceId: string | undefined,
    projectNumber: number | undefined,
    config?: WorkspaceResolverConfig,
    content?: string,
    tags?: string[]
): string {
    if (
        explicitWorkspaceId !== undefined &&
        explicitWorkspaceId.length <= 255 &&
        !/[\p{Cc}\u2028\u2029]/u.test(explicitWorkspaceId) &&
        explicitWorkspaceId.trim() === '*'
    ) {
        return '*'
    }
    const res = resolveProjectContext(
        {
            ...(explicitWorkspaceId !== undefined ? { workspace_id: explicitWorkspaceId } : {}),
            ...(projectNumber !== undefined ? { project_number: projectNumber } : {}),
            ...(content !== undefined ? { content } : {}),
            ...(tags !== undefined ? { tags } : {}),
        },
        config
    )
    return res.workspaceId
}

/**
 * Resolve CLI query `(workspaceId, projectNumber)` while keeping `requestedProject` separated
 * from `config.defaultProjectNumber` during `resolveWorkspaceId`, then propagating an
 * unclaimed `defaultProjectNumber` onto read queries when `workspaceId === 'default'`.
 */
export function resolveCliQueryScope(
    explicitWorkspaceId: string | undefined,
    requestedProject: number | undefined,
    config?: WorkspaceResolverConfig
): { workspaceId: string; projectNumber?: number } {
    const scopedCfg = sanitizeScopeConfigForNetwork(config, config?.runtime)
    const workspaceId = resolveWorkspaceId(explicitWorkspaceId, requestedProject, scopedCfg)
    if (requestedProject !== undefined) {
        return { workspaceId, projectNumber: requestedProject }
    }
    if (workspaceId.toLowerCase() === 'default' && scopedCfg?.defaultProjectNumber !== undefined) {
        const registry = resolveEffectiveProjectRegistry(
            scopedCfg.projectRegistry,
            scopedCfg.runtime,
            scopedCfg.allowedIoRoots
        )
        const safeProject = resolveOwnedConfigDefaultProject(
            parseConfiguredDefaultWs(scopedCfg),
            scopedCfg,
            workspaceId,
            registry
        )
        if (safeProject !== undefined) {
            return { workspaceId, projectNumber: safeProject }
        }
    }
    return { workspaceId }
}

/**
 * Resolve `(workspaceId, projectNumber)` together for startup and scheduled auto-prune,
 * rejecting wildcard `'*'` config defaults and conflicting `(workspaceId, projectNumber)` pairs
 * while preserving explicit `'default'` and unregistered explicit/default project numbers.
 */
export function resolveAutoPruneScope(
    defaultWorkspaceId: string | undefined,
    defaultProjectNumber: number | undefined,
    projectRegistry: ToolHandlerConfig['projectRegistry'],
    options?: {
        runtime?: WorkspaceResolverConfig['runtime']
        explicitWorkspace?: boolean
        allowedIoRoots?: readonly string[]
    }
): { workspaceId: string; projectNumber?: number } {
    const isNetwork = isEffectiveNetworkTransport(options?.runtime)
    const effectiveRegistry = resolveEffectiveProjectRegistry(
        projectRegistry,
        options?.runtime,
        options?.allowedIoRoots
    )
    const stripped = isNetwork
        ? stripRemovedNetworkDefaultScope(
              projectRegistry ?? readFallbackLiveRegistry(options?.runtime).registry,
              effectiveRegistry,
              defaultWorkspaceId,
              defaultProjectNumber
          )
        : { defaultWorkspaceId, defaultProjectNumber }
    const effDefaultWs = stripped.defaultWorkspaceId
    const effDefaultProj = stripped.defaultProjectNumber
    const trimmedWs = effDefaultWs?.trim()
    if (
        effDefaultWs !== undefined &&
        !isUntaintedBlankString(effDefaultWs) &&
        isForbiddenProjectKey(effDefaultWs)
    ) {
        const safeWs = (trimmedWs ?? '').replace(/[\p{Cc}\u2028\u2029]+/gu, '').slice(0, 64)
        throw new ValidationError(`Invalid auto-prune defaultWorkspaceId '${safeWs}'`)
    }
    const concreteDefaultWs =
        trimmedWs !== undefined && trimmedWs !== '' ? trimmedWs : undefined
    const scopeConfig: WorkspaceResolverConfig = {
        ...(concreteDefaultWs !== undefined ? { defaultWorkspaceId: concreteDefaultWs } : {}),
        ...(effDefaultProj !== undefined ? { defaultProjectNumber: effDefaultProj } : {}),
        ...(effectiveRegistry !== undefined ? { projectRegistry: effectiveRegistry } : {}),
        ...(options?.allowedIoRoots !== undefined ? { allowedIoRoots: [...options.allowedIoRoots] } : {}),
        ...(options?.runtime !== undefined ? { runtime: options.runtime } : { runtime: null }),
    }
    const resolved = resolveProjectContext(
        {
            ...(concreteDefaultWs !== undefined ? { workspace_id: concreteDefaultWs } : {}),
            ...(effDefaultProj !== undefined ? { project_number: effDefaultProj } : {}),
        },
        scopeConfig
    )
    const matchedKey = findCanonicalRegistryKey(resolved.workspaceId, effectiveRegistry)
    const canonicalWs =
        matchedKey ??
        (options?.explicitWorkspace !== true && resolved.workspaceId.toLowerCase() === 'default'
            ? 'default'
            : resolved.workspaceId)
    const regProj =
        effectiveRegistry !== undefined && Object.hasOwn(effectiveRegistry, canonicalWs)
            ? effectiveRegistry[canonicalWs]?.project_number
            : undefined
    const projectNumber = resolved.projectNumber ?? regProj
    return {
        workspaceId: canonicalWs,
        ...(projectNumber !== undefined ? { projectNumber } : {}),
    }
}
