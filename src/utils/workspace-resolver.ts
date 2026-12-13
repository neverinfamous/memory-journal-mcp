import type { ToolHandlerConfig } from '../types/index.js'
import { ValidationError } from '../types/errors.js'
import { isForbiddenProjectKey } from './workspace-registry-match.js'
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

export type WorkspaceResolverConfig = WorkspaceResolverPureConfig

export function resolveProjectContext(
    input: ResolutionInput,
    config?: WorkspaceResolverConfig
): ResolvedContext {
    const fallbackRegistry =
        config?.projectRegistry === undefined ? loadProjectRegistryFromConfig() : undefined
    return resolveProjectContextWithRegistry(input, config, fallbackRegistry)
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
    const workspaceId = resolveWorkspaceId(explicitWorkspaceId, requestedProject, config)
    if (requestedProject !== undefined) {
        return { workspaceId, projectNumber: requestedProject }
    }
    if (workspaceId.toLowerCase() === 'default' && config?.defaultProjectNumber !== undefined) {
        const registry = config.projectRegistry ?? loadProjectRegistryFromConfig()
        const safeProject = resolveOwnedConfigDefaultProject(
            parseConfiguredDefaultWs(config),
            config,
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
    }
): { workspaceId: string; projectNumber?: number } {
    const effectiveRegistry = projectRegistry ?? loadProjectRegistryFromConfig()
    const trimmedWs = defaultWorkspaceId?.trim()
    if (trimmedWs !== undefined && trimmedWs !== '' && isForbiddenProjectKey(trimmedWs)) {
        throw new ValidationError(`Invalid auto-prune defaultWorkspaceId '${trimmedWs}'`)
    }
    const concreteDefaultWs =
        trimmedWs !== undefined && trimmedWs !== '' ? trimmedWs : undefined
    const scopeConfig: WorkspaceResolverConfig = {
        ...(concreteDefaultWs !== undefined ? { defaultWorkspaceId: concreteDefaultWs } : {}),
        ...(defaultProjectNumber !== undefined ? { defaultProjectNumber } : {}),
        ...(effectiveRegistry !== undefined ? { projectRegistry: effectiveRegistry } : {}),
        ...(options?.runtime !== undefined ? { runtime: options.runtime } : { runtime: null }),
    }
    const resolved = resolveProjectContext(
        {
            ...(concreteDefaultWs !== undefined ? { workspace_id: concreteDefaultWs } : {}),
            ...(defaultProjectNumber !== undefined ? { project_number: defaultProjectNumber } : {}),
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
