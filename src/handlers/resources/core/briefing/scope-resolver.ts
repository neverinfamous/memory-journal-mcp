/**
 * Briefing — Workspace & Repository Scope Resolution
 */

import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server'
import { getGitHubIntegration } from '../../../../github/github-integration/index.js'
import {
    findCanonicalRegistryKey,
    isEffectiveNetworkTransport,
    loadProjectRegistryFromConfig,
    sanitizeScopeConfigForNetwork,
    setActiveSessionProject,
} from '../../../../utils/workspace-resolver.js'
import {
    filterRegistryForNetworkTransport,
    isValidProjectPath,
} from '../../../../utils/project-registry-guards.js'
import { parseCanonicalPositiveInt } from '../../../../utils/safe-positive-int.js'
import {
    exactRegistryKey,
    hasInvalidRepoPathSegments,
    isForbiddenProjectKey,
    sameWorkspaceScope,
    uniqueWorkspaceForProject,
} from '../../../../utils/write-scope.js'
import {
    type DEFAULT_BRIEFING_CONFIG,
    resolveOwnedDefaultProjectNumber,
    resourceProjectNumber,
    resourceWorkspace,
    type ResourceContext,
    type ResourceResult,
} from '../../shared.js'
import { sanitizeDisplayIdentifier } from '../../fencing-helpers.js'
import { resolveHintCodemodeAccess } from '../instructions.js'
import { resolveToolHintName } from './graph-pivots-section.js'

export interface BriefingScopeResolution {
    registry: ReturnType<typeof loadProjectRegistryFromConfig>
    hasRegistry: boolean
    activeGithub: ResourceContext['github']
    activeRepoPath: string | undefined
    activeWorkspaceId: string | undefined
    activeProjectNumber: number | undefined
    unresolvedRepo?: string
}

function isNativeNetworkAbsolutePath(p: string): boolean {
    return process.platform === 'win32' ? /^[A-Za-z]:[\\/]/.test(p) : p.startsWith('/')
}

function isUsableBriefingRepoPath(
    repoPath: string | undefined,
    isNetworkTransport: boolean,
    allowedIoRoots?: string[]
): repoPath is string {
    if (repoPath === undefined || repoPath.trim() === '') return false
    if (isNetworkTransport && !isNativeNetworkAbsolutePath(repoPath)) return false
    return isValidProjectPath(repoPath, isNetworkTransport ? (allowedIoRoots ?? []) : undefined)
}

function resolveDefaultBriefingScope(
    context: ResourceContext,
    config: typeof DEFAULT_BRIEFING_CONFIG,
    registry: ReturnType<typeof loadProjectRegistryFromConfig>,
    activeWorkspaceId: string
): Pick<
    BriefingScopeResolution,
    'activeWorkspaceId' | 'activeProjectNumber' | 'activeRepoPath' | 'activeGithub'
> {
    const hasRegistry = registry !== undefined && Object.keys(registry).length > 0
    const trimmedDefaultWs = config.defaultWorkspaceId?.trim()
    const isNetworkTransport = isEffectiveNetworkTransport(context.runtime)
    const runtimeProp = context.runtime !== undefined ? { runtime: context.runtime } : {}
    if (activeWorkspaceId !== 'default' && activeWorkspaceId !== '*') {
        const canonicalKey = findCanonicalRegistryKey(activeWorkspaceId, registry) ?? activeWorkspaceId
        const registryEntry =
            registry !== undefined && Object.hasOwn(registry, canonicalKey)
                ? registry[canonicalKey]
                : undefined
        const repoPath = registryEntry?.path
        const hasRepoPath = isUsableBriefingRepoPath(
            repoPath,
            isNetworkTransport,
            config.allowedIoRoots
        )
        return {
            activeWorkspaceId: canonicalKey,
            activeRepoPath: hasRepoPath ? repoPath : undefined,
            activeGithub: hasRepoPath ? getGitHubIntegration(repoPath, context.runtime) : undefined,
            activeProjectNumber: resourceProjectNumber(
                { briefingConfig: config, ...runtimeProp },
                canonicalKey
            ),
        }
    }

    if (activeWorkspaceId === 'default') {
        const defaultKey = exactRegistryKey('default', registry)
        const resolvedDefaultWs = defaultKey ?? 'default'
        const defaultEntry =
            defaultKey !== undefined && registry !== undefined && Object.hasOwn(registry, defaultKey)
                ? registry[defaultKey]
                : undefined
        const defaultPath = defaultEntry?.path
        const hasDefaultPath = isUsableBriefingRepoPath(
            defaultPath,
            isNetworkTransport,
            config.allowedIoRoots
        )
        const defaultWsIsDefault = trimmedDefaultWs?.toLowerCase() === 'default'
        return {
            activeWorkspaceId: resolvedDefaultWs,
            activeRepoPath: hasDefaultPath ? defaultPath : undefined,
            activeGithub: hasDefaultPath
                ? getGitHubIntegration(defaultPath, context.runtime)
                : hasRegistry || defaultWsIsDefault || isNetworkTransport
                  ? undefined
                  : context.github,
            activeProjectNumber: resourceProjectNumber(
                { briefingConfig: config, ...runtimeProp },
                resolvedDefaultWs
            ),
        }
    }

    return {
        activeWorkspaceId,
        activeProjectNumber: undefined,
        activeRepoPath: undefined,
        activeGithub: isNetworkTransport ? undefined : context.github,
    }
}

function resolveRegisteredBriefingScope(
    context: ResourceContext,
    config: typeof DEFAULT_BRIEFING_CONFIG,
    registry: ReturnType<typeof loadProjectRegistryFromConfig>,
    hasRegistry: boolean,
    resolvedRepo: string,
    pinSession: boolean
): BriefingScopeResolution {
    const registryEntry =
        registry !== undefined && Object.hasOwn(registry, resolvedRepo)
            ? registry[resolvedRepo]
            : undefined
    const repoPath = registryEntry?.path
    const hasRepoPath = isUsableBriefingRepoPath(
        repoPath,
        isEffectiveNetworkTransport(context.runtime),
        config.allowedIoRoots
    )
    const activeProjectNumber =
        registryEntry?.project_number ??
        resolveOwnedDefaultProjectNumber(config, resolvedRepo, registry)
    if (registryEntry && pinSession) {
        setActiveSessionProject(resolvedRepo, activeProjectNumber ?? null, context.runtime)
    }
    return {
        registry,
        hasRegistry,
        activeWorkspaceId: resolvedRepo,
        activeRepoPath: hasRepoPath ? repoPath : undefined,
        activeGithub: hasRepoPath ? getGitHubIntegration(repoPath, context.runtime) : undefined,
        activeProjectNumber,
    }
}

function resolveNamedDefaultBriefingScope(
    context: ResourceContext,
    config: typeof DEFAULT_BRIEFING_CONFIG,
    registry: ReturnType<typeof loadProjectRegistryFromConfig>,
    hasRegistry: boolean,
    pinSession: boolean
): BriefingScopeResolution {
    const configuredDefault = resolveOwnedDefaultProjectNumber(config, 'default', registry)
    if (pinSession) {
        setActiveSessionProject('default', configuredDefault ?? null, context.runtime)
    }
    return {
        registry,
        hasRegistry,
        activeWorkspaceId: 'default',
        activeProjectNumber: configuredDefault,
        activeRepoPath: undefined,
        activeGithub: undefined,
    }
}

function resolveUnregisteredExplicitTarget(
    context: ResourceContext,
    config: typeof DEFAULT_BRIEFING_CONFIG,
    registry: ReturnType<typeof loadProjectRegistryFromConfig>,
    hasRegistry: boolean,
    trimmed: string,
    pinSession: boolean
): BriefingScopeResolution {
    const rawConfiguredWs = config.defaultWorkspaceId
    const configuredDefaultWs = rawConfiguredWs?.trim()
    if (
        rawConfiguredWs !== undefined &&
        configuredDefaultWs !== undefined &&
        configuredDefaultWs !== '' &&
        !isForbiddenProjectKey(rawConfiguredWs) &&
        sameWorkspaceScope(configuredDefaultWs, trimmed, registry)
    ) {
        const ownedProj = resolveOwnedDefaultProjectNumber(config, configuredDefaultWs, registry)
        if (pinSession) {
            setActiveSessionProject(
                configuredDefaultWs,
                ownedProj ?? null,
                context.runtime
            )
        }
        return {
            registry,
            hasRegistry,
            activeWorkspaceId: configuredDefaultWs,
            activeProjectNumber: ownedProj,
            activeRepoPath: undefined,
            activeGithub: undefined,
        }
    }
    if (hasRegistry) {
        return {
            registry,
            hasRegistry,
            activeWorkspaceId: undefined,
            activeProjectNumber: undefined,
            activeRepoPath: undefined,
            activeGithub: undefined,
            unresolvedRepo: trimmed,
        }
    }
    if (pinSession) {
        setActiveSessionProject(trimmed, null, context.runtime)
    }
    return {
        registry,
        hasRegistry,
        activeWorkspaceId: trimmed,
        activeProjectNumber: undefined,
        activeRepoPath: undefined,
        activeGithub: undefined,
    }
}

// [SIDE-EFFECT] Explicit memory://briefing/{+repo} mutates active session scope via setActiveSessionProject unless options.pinSession === false.
function resolveExplicitBriefingTarget(
    context: ResourceContext,
    config: typeof DEFAULT_BRIEFING_CONFIG,
    registry: ReturnType<typeof loadProjectRegistryFromConfig>,
    hasRegistry: boolean,
    targetRepo: string,
    options?: { pinSession?: boolean }
): BriefingScopeResolution {
    const trimmed = targetRepo.trim()
    if (
        targetRepo.length > 255 ||
        trimmed === '*' ||
        isForbiddenProjectKey(targetRepo) ||
        hasInvalidRepoPathSegments(targetRepo)
    ) {
        throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            trimmed === '*'
                ? "Wildcard '*' is not supported for memory://briefing/{+repo}. Specify a concrete repository name."
                : targetRepo.length > 255
                  ? 'Repository name exceeds maximum length of 255 characters for memory://briefing/{+repo}.'
                  : `Invalid repository name '${sanitizeDisplayIdentifier(trimmed, 64)}' for memory://briefing/{+repo}.`
        )
    }
    const pinSession = options?.pinSession !== false
    const numericTarget = /^#?(\d+)$/.exec(trimmed)
    const parsedTarget =
        numericTarget?.[1] !== undefined ? parseCanonicalPositiveInt(numericTarget[1]) : undefined
    const numericWorkspace =
        parsedTarget !== undefined ? uniqueWorkspaceForProject(parsedTarget, registry) : undefined
    const resolvedRepo = exactRegistryKey(trimmed, registry) ?? numericWorkspace
    if (resolvedRepo !== undefined) {
        return resolveRegisteredBriefingScope(
            context,
            config,
            registry,
            hasRegistry,
            resolvedRepo,
            pinSession
        )
    }
    if (
        isEffectiveNetworkTransport(context.runtime) &&
        (context.isRestrictedNetworkProjectSlug?.(trimmed) === true ||
            (parsedTarget !== undefined &&
                context.isRestrictedNetworkProjectSlug?.(String(parsedTarget)) === true))
    ) {
        return {
            registry,
            hasRegistry,
            activeWorkspaceId: undefined,
            activeProjectNumber: undefined,
            activeRepoPath: undefined,
            activeGithub: undefined,
            unresolvedRepo: trimmed,
        }
    }
    if (trimmed.toLowerCase() === 'default') {
        return resolveNamedDefaultBriefingScope(
            context,
            config,
            registry,
            hasRegistry,
            pinSession
        )
    }
    return resolveUnregisteredExplicitTarget(
        context,
        config,
        registry,
        hasRegistry,
        trimmed,
        pinSession
    )
}

export function resolveBriefingScope(
    context: ResourceContext,
    config: typeof DEFAULT_BRIEFING_CONFIG,
    targetRepo: string | undefined,
    options?: { pinSession?: boolean }
): BriefingScopeResolution {
    const isNetwork = isEffectiveNetworkTransport(context.runtime)
    const safeConfig = sanitizeScopeConfigForNetwork(config, context.runtime)
    const registry = filterRegistryForNetworkTransport(
        safeConfig.projectRegistry ?? (isNetwork ? undefined : loadProjectRegistryFromConfig()),
        isNetwork,
        isNetwork ? (safeConfig.allowedIoRoots ?? []) : safeConfig.allowedIoRoots
    )
    const hasRegistry = registry !== undefined && Object.keys(registry).length > 0
    if (targetRepo !== undefined) {
        return resolveExplicitBriefingTarget(
            context,
            safeConfig,
            registry,
            hasRegistry,
            targetRepo,
            options
        )
    }
    const initialWorkspaceId = resourceWorkspace({
        briefingConfig: safeConfig,
        ...(context.runtime !== undefined ? { runtime: context.runtime } : {}),
    })
    return {
        registry,
        hasRegistry,
        ...resolveDefaultBriefingScope(
            context,
            safeConfig,
            registry,
            initialWorkspaceId
        ),
    }
}

export function buildUnresolvedRepoBriefing(
    context: ResourceContext,
    unresolvedRepo: string
): ResourceResult {
    const safeRepo = sanitizeDisplayIdentifier(unresolvedRepo)
    const listHint = resolveToolHintName(
        context.filterConfig,
        'list_projects',
        'mj.admin.listProjects',
        'list_projects',
        resolveHintCodemodeAccess(context)
    )
    const discoveryGuidance =
        listHint !== ''
            ? `Use \`${listHint}\` (or the project registry) to find a registered repository name`
            : 'Check the project registry to find a registered repository name'
    return {
        data: `# Briefing · \`${safeRepo}\`\n\nWorkspace \`${safeRepo}\` is not a registered project in \`projectRegistry\`. ${discoveryGuidance}, or read \`memory://briefing/default\`.`,
        annotations: {
            lastModified: new Date().toISOString(),
        },
    }
}

/**
 * [BOUNDARY] Tri-state return contract: `string` = explicit repo path,
 * `null` = suppress `process.cwd()` fallback, `undefined` = allow `process.cwd()` fallback.
 */
export function resolveSystemRepoPath(
    context: ResourceContext,
    config: typeof DEFAULT_BRIEFING_CONFIG,
    hasRegistry: boolean,
    activeRepoPath: string | undefined,
    activeWorkspaceId: string | undefined,
    targetRepo: string | undefined
): string | null | undefined {
    const hasExplicitTarget = targetRepo !== undefined && targetRepo.trim() !== ''
    // [BOUNDARY] Over HTTP/stateless transports the server's working directory belongs to the host, so
    // local git/CHANGELOG/code-map/health probes only run for registry-configured repo paths.
    const suppressSystemCwd =
        hasExplicitTarget ||
        isEffectiveNetworkTransport(context.runtime) ||
        (activeWorkspaceId !== undefined &&
            activeWorkspaceId !== '*' &&
            activeRepoPath === undefined &&
            (activeWorkspaceId !== 'default' ||
                hasRegistry ||
                config.defaultWorkspaceId?.trim().toLowerCase() === 'default'))
    return activeRepoPath ?? (suppressSystemCwd ? null : undefined)
}
