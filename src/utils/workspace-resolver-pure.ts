/**
 * [BOUNDARY] Pure in-memory `resolveProjectContextWithRegistry` implementation.
 * Must remain free of `fs`, `yaml`, `request-context`, and `registry-config-file` imports so
 * Code Mode worker modules (`dist/worker-script.js`) bundle zero external packages or ALS bindings.
 */

import type { ToolHandlerConfig } from '../types/index.js'
import { ValidationError } from '../types/errors.js'
import {
    findCanonicalRegistryKey,
    findWorkspaceByProjectNumber,
    isForbiddenProjectKey,
    isRegistryDeeplyFrozen,
    MAX_WORKSPACE_ID_LENGTH,
    matchRegistryByTagsOrContent,
    PROJECT_KEY_CONTROL_CHAR_RE,
    findBestMatchingPathEntry,
    sameWorkspaceScope,
    uniqueWorkspaceForProject,
    workspacesForProject,
    type RegistryEntry,
    type ResolutionInput,
    type ResolvedContext,
} from './workspace-registry-match.js'

export type WorkspaceResolverPureConfig = Omit<ToolHandlerConfig, 'runtime'> & {
    runtime?: ToolHandlerConfig['runtime'] | null
}

export interface SessionScope {
    workspaceId?: string
    projectNumber?: number
}

export type ActiveSessionReader = (
    runtime?: WorkspaceResolverPureConfig['runtime']
) => SessionScope

let activeSessionReader: ActiveSessionReader = () => ({})

/** Register the host session-project reader (`workspace-resolver-session.ts`). */
export function registerActiveSessionReader(reader: ActiveSessionReader): void {
    activeSessionReader = reader
}

type RegistryMap = Record<string, RegistryEntry> | undefined

function assertNotForeignProject(
    wsId: string,
    projectNumber: number,
    registry: Record<string, RegistryEntry> | undefined
): void {
    const owner = findWorkspaceByProjectNumber(projectNumber, registry)
    if (owner !== undefined && owner.toLowerCase() !== wsId.toLowerCase()) {
        throw new ValidationError(
            `project_number ${String(projectNumber)} belongs to workspace '${owner}', not '${wsId}'.`,
            { workspaceId: wsId, projectNumber }
        )
    }
}

export function unclaimedByOtherWorkspace(
    projectNumber: number | undefined,
    workspaceId: string,
    registry: Record<string, RegistryEntry> | undefined
): number | undefined {
    if (projectNumber === undefined) return undefined
    const owners = workspacesForProject(projectNumber, registry)
    if (owners.some((owner) => !sameWorkspaceScope(owner, workspaceId, registry))) {
        return undefined
    }
    return projectNumber
}

export function parseConfiguredDefaultWs(
    config: WorkspaceResolverPureConfig | undefined
): string | undefined {
    if (typeof config?.defaultWorkspaceId !== 'string') return undefined
    const raw = config.defaultWorkspaceId
    const trimmed = raw.trim()
    return trimmed !== '' && trimmed !== '*' && !isForbiddenProjectKey(raw)
        ? trimmed
        : undefined
}

function canonicalizeWorkspaceOrDefault(raw: string, registry: RegistryMap): string {
    const canonical = findCanonicalRegistryKey(raw, registry)
    if (canonical !== undefined) return canonical
    return raw.toLowerCase() === 'default' ? 'default' : raw
}

function effectiveDefaultOwner(
    configuredDefaultWs: string | undefined,
    registry: RegistryMap
): string {
    return canonicalizeWorkspaceOrDefault(configuredDefaultWs ?? 'default', registry)
}

export function resolveOwnedConfigDefaultProject(
    configuredDefaultWs: string | undefined,
    config: WorkspaceResolverPureConfig | undefined,
    targetWs: string,
    registry: RegistryMap
): number | undefined {
    if (config?.defaultProjectNumber === undefined) return undefined
    const ownerWs = effectiveDefaultOwner(configuredDefaultWs, registry)
    if (!sameWorkspaceScope(ownerWs, targetWs, registry)) return undefined
    return unclaimedByOtherWorkspace(config.defaultProjectNumber, targetWs, registry)
}

function lookupOwnRegistryProject(
    registry: RegistryMap,
    key: string
): number | undefined {
    if (registry === undefined || !Object.hasOwn(registry, key)) return undefined
    return registry[key]?.project_number
}

function resolveExplicitWorkspaceOrProject(
    sanitizedWorkspaceId: string | undefined,
    input: ResolutionInput,
    registeredCwdSource: ResolvedContext | (() => ResolvedContext | undefined) | undefined,
    config: WorkspaceResolverPureConfig | undefined,
    registry: RegistryMap
): ResolvedContext | undefined {
    if (sanitizedWorkspaceId !== undefined) {
        const wsId = findCanonicalRegistryKey(sanitizedWorkspaceId, registry) ?? sanitizedWorkspaceId
        const registryProject = lookupOwnRegistryProject(registry, wsId)
        if (input.project_number !== undefined && input.project_number !== null) {
            if (registryProject !== undefined && input.project_number !== registryProject) {
                throw new ValidationError(
                    `project_number ${String(input.project_number)} does not match workspace '${wsId}', which uses project_number ${String(registryProject)}.`,
                    { workspaceId: wsId, projectNumber: input.project_number }
                )
            }
            if (registryProject === undefined) {
                assertNotForeignProject(wsId, input.project_number, registry)
            }
        }
        return { workspaceId: wsId, projectNumber: registryProject ?? input.project_number ?? undefined }
    }

    if (input.project_number !== undefined && input.project_number !== null) {
        const wsId = findWorkspaceByProjectNumber(input.project_number, registry)
        if (wsId !== undefined) {
            return { workspaceId: wsId, projectNumber: input.project_number }
        }
        const registeredCwd =
            typeof registeredCwdSource === 'function' ? registeredCwdSource() : registeredCwdSource
        const sessionCtx = activeSessionReader(config?.runtime)
        const rawCandidateWs =
            registeredCwd?.workspaceId ??
            parseConfiguredDefaultWs(config) ??
            sessionCtx.workspaceId ??
            'default'
        const candidateWs = canonicalizeWorkspaceOrDefault(rawCandidateWs, registry)
        const candidateProject = lookupOwnRegistryProject(registry, candidateWs)
        const fallbackWs =
            candidateProject !== undefined && candidateProject !== input.project_number
                ? 'default'
                : candidateWs
        return { workspaceId: fallbackWs, projectNumber: input.project_number }
    }

    return undefined
}

function resolveSessionScope(
    sessionCtx: SessionScope,
    configuredDefaultWs: string | undefined,
    config: WorkspaceResolverPureConfig | undefined,
    registry: RegistryMap
): ResolvedContext | undefined {
    const rawSessionWs = sessionCtx.workspaceId?.trim()
    if (
        rawSessionWs !== undefined &&
        rawSessionWs !== '' &&
        rawSessionWs !== '*' &&
        !isForbiddenProjectKey(rawSessionWs)
    ) {
        const canonicalSessionWs = canonicalizeWorkspaceOrDefault(rawSessionWs, registry)
        const isUnregisteredDefaultSession =
            canonicalSessionWs.toLowerCase() === 'default' &&
            findCanonicalRegistryKey(canonicalSessionWs, registry) === undefined
        if (isUnregisteredDefaultSession && sessionCtx.projectNumber !== undefined) {
            const sessionWorkspace = uniqueWorkspaceForProject(sessionCtx.projectNumber, registry)
            if (sessionWorkspace !== undefined) {
                return { workspaceId: sessionWorkspace, projectNumber: sessionCtx.projectNumber }
            }
        }
        const registryProject = lookupOwnRegistryProject(registry, canonicalSessionWs)
        const ownedDefaultProject = isUnregisteredDefaultSession
            ? undefined
            : resolveOwnedConfigDefaultProject(
                  configuredDefaultWs,
                  config,
                  canonicalSessionWs,
                  registry
              )
        const sessionProject =
            registryProject ??
            ownedDefaultProject ??
            unclaimedByOtherWorkspace(sessionCtx.projectNumber, canonicalSessionWs, registry)
        return { workspaceId: canonicalSessionWs, projectNumber: sessionProject }
    }
    if (sessionCtx.projectNumber !== undefined) {
        const sessionWorkspace = uniqueWorkspaceForProject(sessionCtx.projectNumber, registry)
        if (sessionWorkspace !== undefined) {
            return { workspaceId: sessionWorkspace, projectNumber: sessionCtx.projectNumber }
        }
        const defaultOwner = findCanonicalRegistryKey('default', registry) ?? 'default'
        if (
            configuredDefaultWs !== undefined &&
            !sameWorkspaceScope(configuredDefaultWs, defaultOwner, registry)
        ) {
            return undefined
        }
        const defaultOwnerProj = lookupOwnRegistryProject(registry, defaultOwner)
        const canUseDefault =
            (defaultOwnerProj === undefined || defaultOwnerProj === sessionCtx.projectNumber) &&
            unclaimedByOtherWorkspace(sessionCtx.projectNumber, defaultOwner, registry) !== undefined
        return canUseDefault
            ? { workspaceId: defaultOwner, projectNumber: sessionCtx.projectNumber }
            : undefined
    }
    return undefined
}

function resolveFallbackContext(
    input: ResolutionInput,
    sessionCtx: SessionScope,
    configuredDefaultWs: string | undefined,
    config: WorkspaceResolverPureConfig | undefined,
    registry: RegistryMap
): ResolvedContext {
    const hasConcreteDefaultWs =
        configuredDefaultWs !== undefined &&
        (configuredDefaultWs.toLowerCase() !== 'default' ||
            findCanonicalRegistryKey(configuredDefaultWs, registry) !== undefined)
    if (!hasConcreteDefaultWs && registry !== undefined && input.preferCwdOverKeywords !== true) {
        const matched = matchRegistryByTagsOrContent(input, registry)
        if (matched !== undefined) return matched
    }
    const rawSessionWs = sessionCtx.workspaceId?.trim()
    const sessionWsFallback =
        rawSessionWs !== undefined &&
        rawSessionWs !== '' &&
        rawSessionWs !== '*' &&
        !isForbiddenProjectKey(rawSessionWs)
            ? rawSessionWs
            : undefined
    const rawFallbackWs = configuredDefaultWs ?? sessionWsFallback ?? 'default'
    const fallbackWorkspace = canonicalizeWorkspaceOrDefault(rawFallbackWs, registry)
    const fallbackRegistryProj = lookupOwnRegistryProject(registry, fallbackWorkspace)
    const defaultOwner = findCanonicalRegistryKey('default', registry) ?? 'default'
    const sessionScopeWs = sessionWsFallback ?? defaultOwner
    const ownedSessionProj =
        sessionCtx.projectNumber !== undefined &&
        sameWorkspaceScope(sessionScopeWs, fallbackWorkspace, registry)
            ? unclaimedByOtherWorkspace(sessionCtx.projectNumber, fallbackWorkspace, registry)
            : undefined
    return {
        workspaceId: fallbackWorkspace,
        projectNumber:
            fallbackRegistryProj ??
            resolveOwnedConfigDefaultProject(
                configuredDefaultWs,
                config,
                fallbackWorkspace,
                registry
            ) ??
            ownedSessionProj,
    }
}

const CWD_REGISTRY_MATCH_CACHE = new WeakMap<
    Record<string, RegistryEntry>,
    Map<string, ReturnType<typeof findBestMatchingPathEntry> | null>
>()

function getCachedCwdMatch(
    cwd: string,
    registry: Record<string, RegistryEntry> | undefined
): ReturnType<typeof findBestMatchingPathEntry> {
    if (registry === undefined) return undefined
    if (!isRegistryDeeplyFrozen(registry)) {
        return findBestMatchingPathEntry(cwd, registry)
    }
    let byCwd = CWD_REGISTRY_MATCH_CACHE.get(registry)
    if (byCwd === undefined) {
        byCwd = new Map()
        CWD_REGISTRY_MATCH_CACHE.set(registry, byCwd)
    }
    const cached = byCwd.get(cwd)
    if (cached !== undefined) {
        return cached ?? undefined
    }
    const computed = findBestMatchingPathEntry(cwd, registry)
    if (byCwd.size < 32) {
        byCwd.set(cwd, computed ?? null)
    }
    return computed
}

function createRegisteredCwdLookup(
    registry: RegistryMap,
    runtime: WorkspaceResolverPureConfig['runtime'],
    suppressCwd = false
): () => ResolvedContext | undefined {
    // [BOUNDARY] Over HTTP/stateless transports `process.cwd()` belongs to the host server, not the caller.
    if (suppressCwd || runtime?.networkTransport === true) {
        return (): undefined => undefined
    }
    let computed = false
    let cached: ResolvedContext | undefined
    return (): ResolvedContext | undefined => {
        if (!computed) {
            computed = true
            const cwdMatch = getCachedCwdMatch(process.cwd(), registry)
            cached =
                cwdMatch !== undefined && cwdMatch.workspaceId.toLowerCase() !== 'test'
                    ? cwdMatch
                    : undefined
        }
        return cached
    }
}

/**
 * Pure in-memory workspace/project context resolver taking an optional fallback registry
 * so worker threads do not pull host config-file readers or `yaml` dependencies.
 */
export function resolveProjectContextWithRegistry(
    input: ResolutionInput,
    config?: WorkspaceResolverPureConfig,
    fallbackRegistry?: Record<string, RegistryEntry>,
    suppressCwd = false
): ResolvedContext {
    const registry = config?.projectRegistry ?? fallbackRegistry
    const rawWorkspaceId = input.workspace_id
    if (
        typeof rawWorkspaceId === 'string' &&
        (rawWorkspaceId.length > MAX_WORKSPACE_ID_LENGTH || PROJECT_KEY_CONTROL_CHAR_RE.test(rawWorkspaceId))
    ) {
        const safeWs = rawWorkspaceId.replace(/[\p{Cc}\u2028\u2029]+/gu, '').trim().slice(0, 64)
        throw new ValidationError(`Invalid workspace_id '${safeWs}'.`, {
            workspaceId: safeWs,
        })
    }
    const trimmedWorkspaceId =
        typeof rawWorkspaceId === 'string' ? rawWorkspaceId.trim() : undefined
    if (
        trimmedWorkspaceId !== undefined &&
        trimmedWorkspaceId !== '' &&
        trimmedWorkspaceId !== '*' &&
        isForbiddenProjectKey(rawWorkspaceId ?? trimmedWorkspaceId)
    ) {
        throw new ValidationError(`Invalid workspace_id '${trimmedWorkspaceId}'.`, {
            workspaceId: trimmedWorkspaceId,
        })
    }
    const sanitizedWorkspaceId =
        trimmedWorkspaceId === undefined || trimmedWorkspaceId === '' || trimmedWorkspaceId === '*'
            ? undefined
            : trimmedWorkspaceId

    const getRegisteredCwd = createRegisteredCwdLookup(registry, config?.runtime, suppressCwd)

    if (sanitizedWorkspaceId !== undefined) {
        return (
            resolveExplicitWorkspaceOrProject(
                sanitizedWorkspaceId,
                input,
                undefined,
                config,
                registry
            ) ?? { workspaceId: sanitizedWorkspaceId, projectNumber: undefined }
        )
    }

    if (input.project_number !== undefined && input.project_number !== null) {
        const explicitProj = resolveExplicitWorkspaceOrProject(
            undefined,
            input,
            getRegisteredCwd,
            config,
            registry
        )
        if (explicitProj !== undefined) return explicitProj
    }

    const configuredDefaultWs = parseConfiguredDefaultWs(config)
    const registeredCwd = getRegisteredCwd()
    if (registeredCwd !== undefined) {
        const cwdProject =
            registeredCwd.projectNumber ??
            resolveOwnedConfigDefaultProject(
                configuredDefaultWs,
                config,
                registeredCwd.workspaceId,
                registry
            )
        return { workspaceId: registeredCwd.workspaceId, projectNumber: cwdProject }
    }

    const sessionCtx = activeSessionReader(config?.runtime)
    return (
        resolveSessionScope(sessionCtx, configuredDefaultWs, config, registry) ??
        resolveFallbackContext(input, sessionCtx, configuredDefaultWs, config, registry)
    )
}
