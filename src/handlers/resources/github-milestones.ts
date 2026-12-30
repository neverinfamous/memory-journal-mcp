/**
 * [BOUNDARY] Fails closed on `> 255`-char, forbidden-key, or invalid-path-segment `{+repo}` values,
 * and fences untrusted GitHub milestone fields (`title`, `description`, `creator`).
 */
import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server'
import { ICON_MILESTONE } from '../../constants/icons.js'
import { withCacheHints, withPriority, ASSISTANT_FOCUSED } from '../../utils/resource-annotations.js'
import { markUntrustedContent } from '../../utils/security-utils.js'
import { hasInvalidRepoPathSegments, isForbiddenProjectKey } from '../../utils/write-scope.js'
import type { InternalResourceDef, ResourceContext, ResourceResult } from './shared.js'
import {
    getBaseUri,
    parseAllowedResourceQuery,
    resolveScopedGitHubRepo,
    isResourceError,
    milestoneCompletionPct,
    safeDecodeUriSegment,
    fenceUntrustedInline,
    withResourceTokenMeta,
} from './shared.js'

const EMPTY_MILESTONE_QUERY_KEYS = new Set<string>()

const MAX_MILESTONE_RESOURCE_DESC_CHARS = 4000

function fenceMilestoneResource<
    T extends { title: string; description?: string | null; creator?: string | null },
>(ms: T): T {
    return {
        ...ms,
        title: fenceUntrustedInline(ms.title),
        ...(ms.description !== undefined && ms.description !== null
            ? {
                  description: markUntrustedContent(
                      ms.description.length > MAX_MILESTONE_RESOURCE_DESC_CHARS
                          ? `${ms.description.slice(0, MAX_MILESTONE_RESOURCE_DESC_CHARS)}... [truncated]`
                          : ms.description
                  ),
              }
            : {}),
        ...(ms.creator !== undefined && ms.creator !== null
            ? { creator: fenceUntrustedInline(ms.creator) }
            : {}),
    }
}

async function handleGitHubMilestonesListResource(
    uri: string,
    context: ResourceContext,
    resourceMilestoneLimit: number
): Promise<ResourceResult> {
    parseAllowedResourceQuery(uri, EMPTY_MILESTONE_QUERY_KEYS, 'memory://github/milestones')
    const match = /^memory:\/\/github\/milestones(?:\/(.*))?$/.exec(getBaseUri(uri))
    const decodedSeg = match?.[1] !== undefined ? safeDecodeUriSegment(match[1]) : undefined
    if (decodedSeg !== undefined && decodedSeg.length > 255) {
        throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            'Repository name exceeds maximum length of 255 characters in memory://github/milestones/{+repo}'
        )
    }
    if (
        decodedSeg !== undefined &&
        (isForbiddenProjectKey(decodedSeg) || hasInvalidRepoPathSegments(decodedSeg))
    ) {
        throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            'Repository segment cannot be empty or invalid in memory://github/milestones/{+repo}'
        )
    }
    const targetRepo = decodedSeg?.trim()
    const resolved = await resolveScopedGitHubRepo(context, targetRepo)
    if (isResourceError(resolved)) return resolved
    const { owner, repo, lastModified, github } = resolved

    const milestones = await github.getMilestones(
        owner,
        repo,
        'open',
        resourceMilestoneLimit
    )
    const milestonesWithProgress = milestones.map((ms) => ({
        ...fenceMilestoneResource(ms),
        completionPercentage: milestoneCompletionPct(ms.openIssues, ms.closedIssues),
    }))
    const responseData = {
        repository: `${owner}/${repo}`,
        milestones: milestonesWithProgress,
        count: milestonesWithProgress.length,
        hint: 'Use get_github_milestones tool for state filtering. Use memory://milestones/{number} for detail.',
    }
    return { data: withResourceTokenMeta(responseData), annotations: { lastModified } }
}

async function handleGitHubMilestoneDetailResource(
    uri: string,
    context: ResourceContext
): Promise<ResourceResult> {
    parseAllowedResourceQuery(uri, EMPTY_MILESTONE_QUERY_KEYS, 'memory://milestones')
    const lastModified = new Date().toISOString()
    const match = /^memory:\/\/milestones\/(?:(.+)\/)?([1-9]\d*)$/.exec(getBaseUri(uri))
    const decodedSeg = match?.[1] !== undefined ? safeDecodeUriSegment(match[1]) : undefined
    if (decodedSeg !== undefined && decodedSeg.length > 255) {
        throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            'Repository name exceeds maximum length of 255 characters in memory://milestones/{+repo}/{number}'
        )
    }
    if (
        decodedSeg !== undefined &&
        (isForbiddenProjectKey(decodedSeg) || hasInvalidRepoPathSegments(decodedSeg))
    ) {
        throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            'Repository segment cannot be empty or invalid in memory://milestones/{+repo}/{number}'
        )
    }
    const targetRepo = decodedSeg?.trim()
    const milestoneNumber = match?.[2] ? Number.parseInt(match[2], 10) : null
    if (
        milestoneNumber === null ||
        !Number.isSafeInteger(milestoneNumber) ||
        milestoneNumber <= 0
    ) {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Invalid milestone number')
    }
    const resolved = await resolveScopedGitHubRepo(context, targetRepo)
    if (isResourceError(resolved)) return resolved
    const { owner, repo, github } = resolved
    const milestone = await github.getMilestone(owner, repo, milestoneNumber)
    if (!milestone) {
        throw new ProtocolError(
            ProtocolErrorCode.ResourceNotFound,
            `Milestone #${String(milestoneNumber)} not found`,
            { uri }
        )
    }
    const responseData = {
        repository: `${owner}/${repo}`,
        milestone: {
            ...fenceMilestoneResource(milestone),
            completionPercentage: milestoneCompletionPct(
                milestone.openIssues,
                milestone.closedIssues
            ),
        },
        hint: 'Use get_github_issues to list repository issues (each carries milestone metadata).',
    }
    return {
        data: withResourceTokenMeta(responseData),
        annotations: { lastModified },
    }
}

export function createGitHubMilestoneResources(resourceMilestoneLimit: number): InternalResourceDef[] {
    return [
        {
            uri: 'memory://github/milestones',
            name: 'GitHub Milestones',
            title: 'GitHub Repository Milestones',
            description:
                'Open GitHub milestones with completion percentages, due dates, and issue counts',
            mimeType: 'application/json',
            icons: [ICON_MILESTONE],
            annotations: withCacheHints(0, 'none', withPriority(0.6, ASSISTANT_FOCUSED)),
            handler: (uri: string, context: ResourceContext) =>
                handleGitHubMilestonesListResource(uri, context, resourceMilestoneLimit),
        },
        {
            uri: 'memory://milestones/{number}',
            name: 'Milestone Detail',
            title: 'GitHub Milestone Detail',
            description:
                'Detailed view of a single GitHub milestone with completion progress and issue counts. Use get_github_issues to list repository issues (each carries milestone metadata).',
            mimeType: 'application/json',
            icons: [ICON_MILESTONE],
            annotations: withCacheHints(0, 'none', withPriority(0.6, ASSISTANT_FOCUSED)),
            handler: handleGitHubMilestoneDetailResource,
        },
    ]
}
