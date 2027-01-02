/**
 * GitHub Tool Helpers - Shared owner/repo resolution
 */

import type { ToolContext } from '../../../types/index.js'
import type { GitHubIntegration } from '../../../github/github-integration/index.js'
import { isEffectiveNetworkTransport } from '../../../utils/workspace-resolver.js'
import { markUntrustedContentInline } from '../../../utils/security-utils.js'
import { getRpcExecutionOverrides } from '../../../codemode/rpc-context.js'
import { z } from 'zod'
import {
    coerceIntString,
    relaxedNumber,
    strictNonBlankString,
    StrictProjectNumberSchema,
    StrictWorkspaceIdSchema,
} from '../schemas.js'
import {
    githubScopeValidationError,
    isValidGitHubRepoSlug,
    isValidGitHubSlugPart,
    parseRepoSlug,
    rejectWildcardWorkspaceWrite,
    resolveGitHubRegistryScope,
    resolveProjectNumber,
    type RegistryScopeResolution,
} from './repo-scope-helpers.js'
import { resolveToolGitHubInstance } from './instance-resolver.js'

export { rejectWildcardWorkspaceWrite, resolveProjectNumber }

/**
 * [INTENT] Registry scope selectors shared by GitHub tools so `resolveOwnerRepo` can target the
 * registered repository instead of the server CWD. Spread first so tool-specific fields win.
 */
export const githubScopeInputFields = {
    workspace_id: z
        .string()
        .optional()
        .describe('Registered workspace (repo name) used to resolve owner/repo when repo is omitted'),
    project_number: relaxedNumber()
        .optional()
        .describe('Registered project number used to resolve owner/repo when repo is omitted'),
}

export const githubScopeParseFields = {
    workspace_id: StrictWorkspaceIdSchema.optional(),
    project_number: z.preprocess(coerceIntString, StrictProjectNumberSchema).optional(),
}

export const githubOwnerRepoParseFields = {
    owner: strictNonBlankString('owner', 255).optional(),
    repo: strictNonBlankString('repo', 255).optional(),
    ...githubScopeParseFields,
}

async function resolveScopeAndGithub(
    context: ToolContext,
    inputOwner: string | undefined,
    inputRepo: string | undefined,
    inputWorkspaceId: string | undefined,
    inputProjectNumber: number | undefined,
    requireRepo = false
): Promise<
    | {
          parsedOwner: string | undefined
          effectiveRepo: string | undefined
          scopeRes: RegistryScopeResolution
          github: GitHubIntegration
          usedRegistryGithub: boolean
      }
    | { error: true; response: Record<string, unknown> }
> {
    if (inputOwner?.trim() === '') {
        return githubScopeValidationError('owner cannot be empty or whitespace.')
    }
    if (inputRepo?.trim() === '') {
        return githubScopeValidationError('repo cannot be empty or whitespace.')
    }
    if (inputWorkspaceId?.trim() === '') {
        return githubScopeValidationError('workspace_id cannot be empty or whitespace.')
    }
    const slug = parseRepoSlug(inputRepo)
    if (
        inputOwner !== undefined &&
        slug.owner !== undefined &&
        inputOwner.trim().toLowerCase() !== slug.owner.toLowerCase()
    ) {
        return githubScopeValidationError(
            `Repository "${inputRepo ?? ''}" belongs to owner "${slug.owner}", which conflicts with explicit owner "${inputOwner}".`
        )
    }
    const initialRepo = slug.repo ?? inputRepo
    const parsedOwner = inputOwner ?? slug.owner

    const scopeRes = resolveGitHubRegistryScope(
        context,
        initialRepo,
        inputWorkspaceId,
        inputProjectNumber,
        slug
    )
    if ('error' in scopeRes) return scopeRes
    const effectiveRepo =
        slug.isFilesystemPath === true && scopeRes.matchedRegistryKey !== undefined
            ? scopeRes.matchedRegistryKey
            : initialRepo

    const ghRes = await resolveToolGitHubInstance(
        context,
        effectiveRepo,
        inputWorkspaceId,
        inputProjectNumber,
        scopeRes,
        parsedOwner,
        requireRepo
    )
    if ('error' in ghRes) return ghRes
    return {
        parsedOwner,
        effectiveRepo,
        scopeRes,
        github: ghRes.github,
        usedRegistryGithub: ghRes.usedRegistryGithub,
    }
}

function checkNestedRpcOwnerConflict(
    parsedOwner: string | undefined,
    detectedOwner: string | null,
    matchedRegistryKey: string | undefined
): { error: true; response: Record<string, unknown> } | undefined {
    const rpc = getRpcExecutionOverrides()
    const hasPinned =
        rpc !== undefined &&
        (rpc.projectNumber !== undefined ||
            (typeof rpc.workspaceId === 'string' &&
                rpc.workspaceId.trim() !== '' &&
                rpc.workspaceId.trim() !== '*'))
    if (!hasPinned || parsedOwner === undefined) return undefined
    const isForeign =
        detectedOwner !== null && parsedOwner.toLowerCase() !== detectedOwner.toLowerCase()
    const matchesRegistryPrefix =
        matchedRegistryKey?.toLowerCase().startsWith(`${parsedOwner.toLowerCase()}/`) === true
    if (isForeign || (detectedOwner === null && !matchesRegistryPrefix)) {
        return githubScopeValidationError(
            `GitHub owner '${parsedOwner}' conflicts with nested executeCode scope.`
        )
    }
    return undefined
}

/**
 * Resolve owner (owner-only, no repo required)
 */
export async function resolveOwner(
    context: ToolContext,
    inputOwner?: string,
    inputRepo?: string,
    entityLabel?: string,
    inputProjectNumber?: number,
    inputWorkspaceId?: string
): Promise<
    | {
          owner: string
          detectedOwner: string | null
          repo: string | undefined
          github: GitHubIntegration
      }
    | { error: true; response: Record<string, unknown> }
> {
    const resolvedScope = await resolveScopeAndGithub(
        context,
        inputOwner,
        inputRepo,
        inputWorkspaceId,
        inputProjectNumber,
        false
    )
    if ('error' in resolvedScope) return resolvedScope
    const { parsedOwner, effectiveRepo, scopeRes, github: toolGithub, usedRegistryGithub } =
        resolvedScope

    // [BOUNDARY] Under isEffectiveNetworkTransport(...), suppress CWD git probing unless usedRegistryGithub resolved a configured path.
    const suppressLocalRepoInfo =
        isEffectiveNetworkTransport(context.config?.runtime) && !usedRegistryGithub
    const repoInfo = suppressLocalRepoInfo
        ? { owner: null, repo: null }
        : await toolGithub.getRepoInfo()
    const detectedOwner = repoInfo.owner
    const nestedOwnerErr = checkNestedRpcOwnerConflict(
        parsedOwner,
        detectedOwner,
        scopeRes.matchedRegistryKey
    )
    if (nestedOwnerErr !== undefined) return nestedOwnerErr
    const isForeignOwner =
        parsedOwner !== undefined &&
        detectedOwner !== null &&
        parsedOwner.toLowerCase() !== detectedOwner.toLowerCase()
    const owner = parsedOwner ?? detectedOwner ?? undefined
    const repo =
        effectiveRepo ??
        (isForeignOwner ? undefined : (scopeRes.matchedRegistryKey ?? repoInfo.repo ?? undefined))

    if (!owner) {
        return {
            error: true,
            response: {
                success: false,
                error: 'STOP: Could not auto-detect repository owner. DO NOT GUESS. You MUST ask the user to provide the GitHub owner.',
                code: 'CONFIGURATION_ERROR',
                category: 'configuration',
                suggestion: 'Ask the user for the GitHub owner or pass owner/repo/workspace_id explicitly.',
                recoverable: true,
                requiresUserInput: true,
                detectedOwner,
                instruction: entityLabel
                    ? `Ask the user: "${entityLabel}"`
                    : 'Ask the user: "What GitHub username or organization owns this project?"',
            },
        }
    }

    if (!isValidGitHubSlugPart(owner) || (repo !== undefined && !isValidGitHubRepoSlug(repo))) {
        return githubScopeValidationError('Invalid GitHub owner or repository slug.')
    }

    return { owner, detectedOwner, repo, github: toolGithub }
}

function missingRepoError(
    detectedOwner: string | null,
    detectedRepo: string | null,
    entityLabel?: string
): { error: true; response: Record<string, unknown> } {
    return {
        error: true,
        response: {
            success: false,
            error: 'STOP: Could not auto-detect repository. DO NOT GUESS. You MUST ask the user to provide the GitHub owner and repository name.',
            code: 'CONFIGURATION_ERROR',
            category: 'configuration',
            suggestion: 'Ask the user for owner/repo or pass workspace_id/project_number explicitly.',
            recoverable: true,
            requiresUserInput: true,
            detectedOwner,
            detectedRepo,
            ...(entityLabel
                ? {
                      instruction: `Ask the user: "What GitHub repository ${entityLabel}? Please provide the owner and repo name (e.g., owner/repo)."`,
                  }
                : {}),
        },
    }
}

/**
 * Resolve owner + repo (both required)
 */
export async function resolveOwnerRepo(
    context: ToolContext,
    input: {
        owner?: string | undefined
        repo?: string | undefined
        project_number?: number | undefined
        workspace_id?: string | undefined
    },
    entityLabel?: string
): Promise<
    | {
          owner: string
          repo: string
          detectedOwner: string | null
          detectedRepo: string | null
          github: GitHubIntegration
          usedRegistryGithub: boolean
      }
    | { error: true; response: Record<string, unknown> }
> {
    const resolvedScope = await resolveScopeAndGithub(
        context,
        input.owner,
        input.repo,
        input.workspace_id,
        input.project_number,
        true
    )
    if ('error' in resolvedScope) return resolvedScope
    const { parsedOwner, effectiveRepo, scopeRes, github: toolGithub, usedRegistryGithub } = resolvedScope

    // [BOUNDARY] Under isEffectiveNetworkTransport(...), suppress CWD git probing unless usedRegistryGithub resolved a configured path.
    const suppressLocalRepoInfo =
        isEffectiveNetworkTransport(context.config?.runtime) && !usedRegistryGithub
    const repoInfo = suppressLocalRepoInfo
        ? { owner: null, repo: null }
        : await toolGithub.getRepoInfo()
    const detectedOwner = repoInfo.owner
    const detectedRepo = repoInfo.repo
    const nestedOwnerErr = checkNestedRpcOwnerConflict(
        parsedOwner,
        detectedOwner,
        scopeRes.matchedRegistryKey
    )
    if (nestedOwnerErr !== undefined) return nestedOwnerErr
    const isForeignOwner =
        parsedOwner !== undefined &&
        detectedOwner !== null &&
        parsedOwner.toLowerCase() !== detectedOwner.toLowerCase()

    const owner = parsedOwner ?? detectedOwner ?? undefined
    const safeDetectedRepo = isForeignOwner ? null : detectedRepo
    // [INVARIANT] usedRegistryGithub flips precedence: configured registry repo remote (safeDetectedRepo) outranks alias key, else matchedRegistryKey outranks CWD.
    const repo =
        effectiveRepo ??
        (usedRegistryGithub
            ? (safeDetectedRepo ?? scopeRes.matchedRegistryKey)
            : (scopeRes.matchedRegistryKey ?? safeDetectedRepo)) ??
        undefined

    if (!owner || !repo) {
        return missingRepoError(detectedOwner, detectedRepo, entityLabel)
    }

    if (!isValidGitHubSlugPart(owner) || !isValidGitHubSlugPart(repo)) {
        return githubScopeValidationError('Invalid GitHub owner or repository slug.')
    }

    return { owner, repo, detectedOwner, detectedRepo, github: toolGithub, usedRegistryGithub }
}

/**
 * Shallow-clones a GitHub issue and fences `milestone.title` at MCP tool egress without
 * mutating cached GitHub integration objects.
 */
export function fenceIssueMilestone<
    T extends { milestone?: { number: number; title: string } | null | undefined },
>(issue: T): T {
    if (issue.milestone === undefined || issue.milestone === null) {
        return { ...issue }
    }
    return {
        ...issue,
        milestone: {
            ...issue.milestone,
            title: markUntrustedContentInline(issue.milestone.title),
        },
    }
}
