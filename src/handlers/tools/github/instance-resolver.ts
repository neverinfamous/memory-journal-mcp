/**
 * GitHub Tool Instance Resolver
 * [INTENT] Selects the scoped `GitHubIntegration` instance for a tool call while enforcing
 * network-transport CWD suppression and explicit wildcard/default workspace rejection.
 */

import { logger } from '../../../utils/logger.js'
import type { ToolContext } from '../../../types/index.js'
import { getGitHubIntegration } from '../../../github/github-integration/index.js'
import type { GitHubIntegration } from '../../../github/github-integration/index.js'
import {
    findCanonicalRegistryKey,
    isEffectiveNetworkTransport,
} from '../../../utils/workspace-resolver.js'
import {
    githubScopeValidationError,
    type RegistryScopeResolution,
} from './repo-scope-helpers.js'

export function githubUnavailableResponse(): { error: true; response: Record<string, unknown> } {
    return {
        error: true,
        response: {
            success: false,
            error: 'GitHub integration not available',
            code: 'CONFIGURATION_ERROR',
            category: 'configuration',
            suggestion: 'Set GITHUB_TOKEN environment variable to enable GitHub integration.',
            recoverable: true,
            requiresUserInput: true,
        },
    }
}

async function validateCwdMatchesTargetScope(
    contextGithub: GitHubIntegration,
    targetScope: string,
    matchedRegistryKey: string | undefined,
    registry: RegistryScopeResolution['registry']
): Promise<{ error: true; response: Record<string, unknown> } | undefined> {
    const cachedRepo =
        typeof contextGithub.getCachedRepoInfo === 'function'
            ? contextGithub.getCachedRepoInfo()?.repo
            : undefined
    const detectedRepo =
        cachedRepo ??
        (
            await contextGithub.getRepoInfo().catch((err: unknown) => {
                logger.debug('GitHub repo info lookup failed', {
                    error: err instanceof Error ? err.message : String(err),
                })
                return { repo: null }
            })
        ).repo
    const detectedCanonical =
        detectedRepo !== null && detectedRepo !== undefined && detectedRepo !== ''
            ? (findCanonicalRegistryKey(detectedRepo, registry) ?? detectedRepo).toLowerCase()
            : undefined
    if (
        detectedCanonical !== targetScope.toLowerCase() &&
        detectedRepo?.toLowerCase() !== targetScope.toLowerCase()
    ) {
        return githubScopeValidationError(
            matchedRegistryKey !== undefined
                ? `workspace "${matchedRegistryKey}" is registered without a repository path and does not match the current repository (${detectedRepo ?? 'unknown'}).`
                : `workspace_id "${targetScope}" is not registered and does not match the current repository.`
        )
    }
    return undefined
}

function validateNetworkTransportScope(
    targetScope: string | undefined,
    matchedRegistryKey: string | undefined,
    parsedOwner: string | undefined,
    effectiveRepo: string | undefined,
    requireRepo: boolean
): { error: true; response: Record<string, unknown> } | undefined {
    if (targetScope !== undefined) {
        if (matchedRegistryKey === undefined) {
            return githubScopeValidationError(
                `workspace_id "${targetScope}" is not registered in projectRegistry. Provide repo (owner/repo) or a registered workspace_id.`
            )
        }
        return githubScopeValidationError(
            `workspace "${matchedRegistryKey}" is registered without a repository path; network transport requires explicit owner/repo or a configured registry path.`
        )
    }
    if (
        matchedRegistryKey === undefined &&
        (parsedOwner === undefined ||
            parsedOwner.trim() === '' ||
            (requireRepo && (!effectiveRepo || effectiveRepo === '')))
    ) {
        return githubScopeValidationError(
            'Network transport requires an explicit owner/repo, registered workspace_id, or registered project_number.',
            true
        )
    }
    return undefined
}

export async function resolveToolGitHubInstance(
    context: ToolContext,
    effectiveRepo: string | undefined,
    inputWorkspaceId: string | undefined,
    inputProjectNumber: number | undefined,
    scopeRes: RegistryScopeResolution,
    parsedOwner?: string,
    requireRepo = false
): Promise<
    | { github: GitHubIntegration; usedRegistryGithub: boolean }
    | { error: true; response: Record<string, unknown> }
> {
    const { matchedRegistryKey, registryEntry, hasRegistry, registry, effectiveWorkspaceScope } =
        scopeRes
    let toolGithub: GitHubIntegration | undefined
    let usedRegistryGithub = false

    if (registryEntry?.path) {
        toolGithub = getGitHubIntegration(registryEntry.path, context.config?.runtime)
        usedRegistryGithub = true
    } else if (inputWorkspaceId?.trim() === '*' && matchedRegistryKey === undefined) {
        // [BOUNDARY] The read wildcard never silently binds to the server CWD repository.
        return githubScopeValidationError(
            "workspace_id '*' cannot identify a GitHub repository. Provide repo (owner/repo), a concrete workspace_id, or a registered project_number."
        )
    } else if (!effectiveRepo && inputWorkspaceId?.trim().toLowerCase() === 'default') {
        return githubScopeValidationError(
            "workspace_id 'default' cannot identify a GitHub repository. Provide repo (owner/repo) or a registered workspace_id."
        )
    } else if (
        context.github &&
        ((effectiveRepo !== undefined && effectiveRepo !== '') ||
            inputWorkspaceId?.trim().toLowerCase() !== 'default')
    ) {
        const isNetwork = isEffectiveNetworkTransport(context.config?.runtime)
        const targetScope = !effectiveRepo
            ? (matchedRegistryKey ?? effectiveWorkspaceScope)
            : undefined
        if (isNetwork) {
            const netErr = validateNetworkTransportScope(
                targetScope,
                matchedRegistryKey,
                parsedOwner,
                effectiveRepo,
                requireRepo
            )
            if (netErr !== undefined) return netErr
        } else if (targetScope !== undefined) {
            const mismatch = await validateCwdMatchesTargetScope(
                context.github,
                targetScope,
                matchedRegistryKey,
                registry
            )
            if (mismatch !== undefined) return mismatch
        } else if (
            !effectiveRepo &&
            matchedRegistryKey === undefined &&
            inputProjectNumber !== undefined &&
            hasRegistry &&
            (requireRepo || parsedOwner === undefined || parsedOwner.trim() === '')
        ) {
            return githubScopeValidationError(
                `project_number ${String(inputProjectNumber)} is not registered in projectRegistry. Provide repo (owner/repo) or a registered workspace_id.`
            )
        }
        toolGithub = context.github
    }

    if (!toolGithub?.isApiAvailable()) {
        return githubUnavailableResponse()
    }

    return { github: toolGithub, usedRegistryGithub }
}
