/**
 * Briefing — Workspace & Repository Scope Resolution
 *
 * Extracted from `briefing/index.ts` so the barrel stays well within the 500-line
 * file budget and every helper stays within the 80-line function budget.
 */

import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server'
import { getGitHubIntegration } from '../../../../github/github-integration/index.js'
import {
    findCanonicalRegistryKey,
    loadProjectRegistryFromConfig,
    setActiveSessionProject,
} from '../../../../utils/workspace-resolver.js'
import { parseCanonicalPositiveInt } from '../../../../utils/safe-positive-int.js'
import { exactRegistryKey, uniqueWorkspaceForProject } from '../../../../utils/write-scope.js'
import {
    type DEFAULT_BRIEFING_CONFIG,
    resourceProjectNumber,
    resourceWorkspace,
    type ResourceContext,
} from '../../shared.js'

export interface BriefingScopeResolution {
    registry: ReturnType<typeof loadProjectRegistryFromConfig>
    hasRegistry: boolean
    activeGithub: ResourceContext['github']
    activeRepoPath: string | undefined
    activeWorkspaceId: string | undefined
    activeProjectNumber: number | undefined
    unresolvedRepo?: string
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
    const runtimeProp = context.runtime !== undefined ? { runtime: context.runtime } : {}
    if (activeWorkspaceId !== 'default' && activeWorkspaceId !== '*') {
        const canonicalKey = findCanonicalRegistryKey(activeWorkspaceId, registry) ?? activeWorkspaceId
        const registryEntry = registry?.[canonicalKey]
        const repoPath = registryEntry?.path
        const hasRepoPath = repoPath !== undefined && repoPath.trim() !== ''
        const matchesDefaultWs = trimmedDefaultWs?.toLowerCase() === canonicalKey.toLowerCase()
        const scopedConfig =
            trimmedDefaultWs === undefined || trimmedDefaultWs === '' || matchesDefaultWs
                ? config
                : { ...config, defaultProjectNumber: undefined }
        return {
            activeWorkspaceId: canonicalKey,
            activeRepoPath: hasRepoPath ? repoPath : undefined,
            activeGithub: hasRepoPath ? getGitHubIntegration(repoPath, context.runtime) : undefined,
            activeProjectNumber: resourceProjectNumber(
                { briefingConfig: scopedConfig, ...runtimeProp },
                canonicalKey
            ),
        }
    }

    if (activeWorkspaceId === 'default') {
        const defaultKey = exactRegistryKey('default', registry)
        const resolvedDefaultWs = defaultKey ?? 'default'
        const defaultEntry = defaultKey !== undefined ? registry?.[defaultKey] : undefined
        const defaultPath = defaultEntry?.path
        const hasDefaultPath = defaultPath !== undefined && defaultPath.trim() !== ''
        const defaultWsIsDefault = trimmedDefaultWs?.toLowerCase() === 'default'
        const scopedConfig =
            trimmedDefaultWs === undefined || trimmedDefaultWs === '' || defaultWsIsDefault
                ? config
                : { ...config, defaultProjectNumber: undefined }
        return {
            activeWorkspaceId: resolvedDefaultWs,
            activeRepoPath: hasDefaultPath ? defaultPath : undefined,
            activeGithub: hasDefaultPath
                ? getGitHubIntegration(defaultPath, context.runtime)
                : hasRegistry || defaultWsIsDefault
                  ? undefined
                  : context.github,
            activeProjectNumber: resourceProjectNumber(
                { briefingConfig: scopedConfig, ...runtimeProp },
                resolvedDefaultWs
            ),
        }
    }

    return {
        activeWorkspaceId,
        activeProjectNumber: undefined,
        activeRepoPath: undefined,
        activeGithub: context.github,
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
    const registryEntry = registry?.[resolvedRepo]
    const repoPath = registryEntry?.path
    const hasRepoPath = repoPath !== undefined && repoPath.trim() !== ''
    const activeProjectNumber =
        registryEntry?.project_number ??
        (resolvedRepo.toLowerCase() === 'default' &&
        config.defaultWorkspaceId?.trim().toLowerCase() === 'default'
            ? config.defaultProjectNumber
            : undefined)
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
    const configuredDefault =
        config.defaultWorkspaceId?.trim().toLowerCase() === 'default'
            ? config.defaultProjectNumber
            : undefined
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
    const configuredDefaultWs = config.defaultWorkspaceId?.trim()
    if (configuredDefaultWs?.toLowerCase() === trimmed.toLowerCase()) {
        if (pinSession) {
            setActiveSessionProject(
                configuredDefaultWs,
                config.defaultProjectNumber ?? null,
                context.runtime
            )
        }
        return {
            registry,
            hasRegistry,
            activeWorkspaceId: configuredDefaultWs,
            activeProjectNumber: config.defaultProjectNumber,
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

function resolveExplicitBriefingTarget(
    context: ResourceContext,
    config: typeof DEFAULT_BRIEFING_CONFIG,
    registry: ReturnType<typeof loadProjectRegistryFromConfig>,
    hasRegistry: boolean,
    targetRepo: string,
    options?: { pinSession?: boolean }
): BriefingScopeResolution {
    const trimmed = targetRepo.trim()
    if (trimmed === '*') {
        throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            "Wildcard '*' is not supported for memory://briefing/{+repo}. Specify a concrete repository name."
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
    const registry = config.projectRegistry ?? loadProjectRegistryFromConfig()
    const hasRegistry = registry !== undefined && Object.keys(registry).length > 0
    const trimmedTarget = targetRepo?.trim()
    if (trimmedTarget !== undefined && trimmedTarget !== '') {
        return resolveExplicitBriefingTarget(
            context,
            config,
            registry,
            hasRegistry,
            trimmedTarget,
            options
        )
    }
    const initialWorkspaceId = resourceWorkspace({
        briefingConfig: config,
        ...(context.runtime !== undefined ? { runtime: context.runtime } : {}),
    })
    return {
        registry,
        hasRegistry,
        ...resolveDefaultBriefingScope(
            context,
            config,
            registry,
            initialWorkspaceId
        ),
    }
}
