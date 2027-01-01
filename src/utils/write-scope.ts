import {
    findCanonicalRegistryKey,
    isNetworkTransportRuntime,
    loadProjectRegistryFromConfig,
    readRuntimeAllowedIoRoots,
} from './workspace-resolver.js'
import { computeFilteredRegistryEntries } from './project-registry-guards.js'
import { buildAllowedRootsCacheKey } from './path-safety.js'
import { getRequestContext } from './request-context.js'
import type { ProjectRegistryEntry } from '../types/index.js'
import {
    concreteWorkspace,
    exactRegistryKey,
    hasInvalidRepoPathSegments,
    isForbiddenProjectKey,
    isRegistryDeeplyFrozen,
    isUntaintedBlankString,
    MAX_WORKSPACE_ID_LENGTH,
    PROJECT_KEY_CONTROL_CHAR_RE,
    sameWorkspaceScope,
    workspacesForProject,
    uniqueWorkspaceForProject,
    workspaceForProject,
    pairStoredScope,
    alignedProjectFilter,
    type ProjectRegistry,
} from './workspace-registry-match.js'

export function isDefaultWorkspaceName(value: unknown): boolean {
    return typeof value === 'string' && value.trim().toLowerCase() === 'default'
}

export {
    concreteWorkspace,
    exactRegistryKey,
    hasInvalidRepoPathSegments,
    isForbiddenProjectKey,
    isRegistryDeeplyFrozen,
    isUntaintedBlankString,
    MAX_WORKSPACE_ID_LENGTH,
    PROJECT_KEY_CONTROL_CHAR_RE,
    sameWorkspaceScope,
    workspacesForProject,
    uniqueWorkspaceForProject,
    workspaceForProject,
    pairStoredScope,
    alignedProjectFilter,
    type ProjectRegistry,
}

export interface RegistryScopeContext {
    runtime?: object | null | undefined
    allowedIoRoots?: readonly string[] | undefined
}

const WRITE_SCOPE_FILTER_TTL_MS = 1000
const WRITE_SCOPE_FILTER_CACHE = new WeakMap<
    object,
    {
        cachedAt: number
        expiresAt: number
        rootsKey: string
        keptAll: boolean
        frozenOut?: ProjectRegistry
    }
>()

function filterProjectRegistryEntries(
    registry: ProjectRegistry | undefined,
    allowedIoRoots: readonly string[] | undefined
): ProjectRegistry | undefined {
    if (registry === undefined || allowedIoRoots === undefined) return registry
    const rootsKey = buildAllowedRootsCacheKey(allowedIoRoots)
    const now = Date.now()
    const isFrozenInput = isRegistryDeeplyFrozen(registry)
    if (isFrozenInput) {
        const cached = WRITE_SCOPE_FILTER_CACHE.get(registry)
        if (cached?.rootsKey === rootsKey && now >= cached.cachedAt && now < cached.expiresAt) {
            if (cached.keptAll) return registry
            if (cached.frozenOut !== undefined) return cached.frozenOut
        }
    }
    const { keptAll, frozenOut } = computeFilteredRegistryEntries(registry, allowedIoRoots)
    if (isFrozenInput) {
        WRITE_SCOPE_FILTER_CACHE.set(registry, {
            cachedAt: now,
            expiresAt: now + WRITE_SCOPE_FILTER_TTL_MS,
            rootsKey,
            keptAll,
            ...(frozenOut !== undefined ? { frozenOut } : {}),
        })
    }
    return keptAll ? registry : frozenOut
}

// [BOUNDARY] Object context enforces allowedIoRoots on network transport; boolean only gates ambient fallback.
export function activeProjectRegistry(
    registry?: Record<string, ProjectRegistryEntry>,
    suppressOrContext?: boolean | RegistryScopeContext
): Record<string, ProjectRegistryEntry> | undefined
export function activeProjectRegistry(
    registry?: ProjectRegistry,
    suppressOrContext?: boolean | RegistryScopeContext
): ProjectRegistry | undefined
export function activeProjectRegistry(
    registry?: ProjectRegistry,
    suppressOrContext: boolean | RegistryScopeContext = false
): ProjectRegistry | undefined {
    const reqCtx = getRequestContext()
    if (typeof suppressOrContext === 'object' && suppressOrContext !== null) {
        const isNet =
            isNetworkTransportRuntime(suppressOrContext.runtime) ||
            reqCtx?.networkTransport === true
        if (isNet) {
            const allowedIoRoots =
                suppressOrContext.allowedIoRoots ??
                readRuntimeAllowedIoRoots(suppressOrContext.runtime)
            return filterProjectRegistryEntries(registry, allowedIoRoots ?? [])
        }
        if (registry !== undefined) return registry
        return reqCtx?.hasProjectRegistry === true ? undefined : loadProjectRegistryFromConfig()
    }
    const suppress =
        suppressOrContext ||
        reqCtx?.networkTransport === true ||
        reqCtx?.hasProjectRegistry === true
    if (registry !== undefined) return registry
    return suppress ? undefined : loadProjectRegistryFromConfig()
}

function effectiveDefaultWorkspace(
    cfg: { defaultWorkspaceId?: string | undefined } | undefined,
    registry: Record<string, ProjectRegistryEntry> | undefined
): string {
    const rawDefaultWs = cfg?.defaultWorkspaceId
    const trimmedWs = rawDefaultWs?.trim()
    const target =
        rawDefaultWs !== undefined &&
        trimmedWs !== undefined &&
        trimmedWs !== '' &&
        !isForbiddenProjectKey(rawDefaultWs)
            ? trimmedWs
            : 'default'
    return registry !== undefined ? (findCanonicalRegistryKey(target, registry) ?? target) : target
}

/**
 * Return `cfg.defaultProjectNumber` only when `canonicalWs` is the effective default
 * workspace (`cfg.defaultWorkspaceId`, or `'default'` when omitted) AND the project
 * number is not claimed by a different workspace in `registry`.
 */
export function resolveOwnedDefaultProjectNumber(
    cfg: { defaultWorkspaceId?: string | undefined; defaultProjectNumber?: number | undefined } | undefined,
    canonicalWs: string,
    registry: Record<string, ProjectRegistryEntry> | undefined
): number | undefined {
    const defaultProj = cfg?.defaultProjectNumber
    if (defaultProj === undefined) return undefined
    const effectiveDefaultWs = effectiveDefaultWorkspace(cfg, registry)
    if (!sameWorkspaceScope(effectiveDefaultWs, canonicalWs, registry)) {
        return undefined
    }
    try {
        const owner = workspaceForProject(defaultProj, registry)
        return owner === undefined || sameWorkspaceScope(owner, canonicalWs, registry)
            ? defaultProj
            : undefined
    } catch {
        return undefined
    }
}
