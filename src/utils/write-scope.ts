import {
    findCanonicalRegistryKey,
    loadProjectRegistryFromConfig,
} from './workspace-resolver.js'
import type { ProjectRegistryEntry } from '../types/index.js'
import {
    concreteWorkspace,
    exactRegistryKey,
    hasInvalidRepoPathSegments,
    isForbiddenProjectKey,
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

export {
    concreteWorkspace,
    exactRegistryKey,
    hasInvalidRepoPathSegments,
    isForbiddenProjectKey,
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

export function activeProjectRegistry(
    registry?: Record<string, ProjectRegistryEntry>,
    suppressConfigFallback?: boolean
): Record<string, ProjectRegistryEntry> | undefined
export function activeProjectRegistry(
    registry?: ProjectRegistry,
    suppressConfigFallback?: boolean
): ProjectRegistry | undefined
export function activeProjectRegistry(
    registry?: ProjectRegistry,
    suppressConfigFallback = false
): ProjectRegistry | undefined {
    if (registry !== undefined) return registry
    return suppressConfigFallback ? undefined : loadProjectRegistryFromConfig()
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
