/**
 * Memory Journal MCP Server - GitHub Resource Definitions
 * [BOUNDARY] Fails closed on invalid query/repo segments and sanitizes scope under network transport.
 *
 * Resources: github/status, github/milestones, milestones/{number}
 */

import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server'
import { ICON_GITHUB } from '../../constants/icons.js'
import {
    findCanonicalRegistryKey,
    resolveEffectiveProjectRegistry,
    sanitizeScopeConfigForNetwork,
    type loadProjectRegistryFromConfig,
} from '../../utils/workspace-resolver.js'
import { withCacheHints, withPriority, ASSISTANT_FOCUSED } from '../../utils/resource-annotations.js'
import type { GitHubIssue, GitHubPullRequest, GitHubWorkflowRun, GitHubMilestone } from '../../types/index.js'
import type { InternalResourceDef, ResourceContext, ResourceResult } from './shared.js'
import {
    getBaseUri,
    parseAllowedResourceQuery,
    resolveOwnedDefaultProjectNumber,
    resolveScopedGitHubRepo,
    isResourceError,
    milestoneCompletionPct,
    resourceWorkspace,
    safeDecodeUriSegment,
    fenceUntrustedInline,
    sliceUntrustedInline,
    withResourceTokenMeta,
} from './shared.js'
import { createGitHubMilestoneResources } from './github-milestones.js'
import { logger } from '../../utils/logger.js'
import { createNullProtoRecord } from '../../utils/type-guards.js'
import { fenceNonCanonicalRefOrKey } from '../../utils/security-utils.js'
import { hasInvalidRepoPathSegments, isForbiddenProjectKey } from '../../utils/write-scope.js'
import { fenceKanbanStatus } from '../tools/github/fencing-helpers.js'

/** Max open issues to include for resource views (token efficiency) */
const RESOURCE_ISSUE_LIMIT = 5
/** Max open PRs to include for resource views (token efficiency) */
const RESOURCE_PR_LIMIT = 5
/** Max workflow runs to include for CI status */
const RESOURCE_WORKFLOW_LIMIT = 5
/** Max open milestones to include for status summary */
const RESOURCE_STATUS_MILESTONE_LIMIT = 5
/** Max open milestones to fetch for the milestones resource */
const RESOURCE_MILESTONE_LIMIT = 20

function withGithubTimeout<T>(
    operation: (signal: AbortSignal) => Promise<T>,
    ms: number,
    desc: string
): Promise<T> {
    const controller = new AbortController()
    return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
            controller.abort()
            reject(new Error(`GitHub API timeout: ${desc}`))
        }, ms)
        timer.unref?.()
        try {
            operation(controller.signal).then(
                (value) => {
                    clearTimeout(timer)
                    resolve(value)
                },
                (err: unknown) => {
                    clearTimeout(timer)
                    reject(err instanceof Error ? err : new Error(String(err)))
                }
            )
        } catch (syncErr) {
            clearTimeout(timer)
            reject(syncErr instanceof Error ? syncErr : new Error(String(syncErr)))
        }
    })
}

function summarizeCiWorkflows(workflowRuns: GitHubWorkflowRun[]): {
    ciStatus: 'passing' | 'failing' | 'pending' | 'cancelled' | 'unknown'
    latestRun: { name: string; conclusion: string | null; headSha: string } | null
} {
    let ciStatus: 'passing' | 'failing' | 'pending' | 'cancelled' | 'unknown' = 'unknown'
    let latestRun: { name: string; conclusion: string | null; headSha: string } | null = null

    if (workflowRuns.length > 0) {
        const latestCompleted = workflowRuns.find((r) => r.status === 'completed')
        const latest = workflowRuns[0]

        latestRun = {
            name:
                latest?.name !== undefined && latest.name !== ''
                    ? fenceUntrustedInline(latest.name)
                    : 'Unknown',
            conclusion:
                latest?.conclusion !== undefined && latest.conclusion !== null
                    ? fenceNonCanonicalRefOrKey(latest.conclusion)
                    : null,
            headSha:
                latest?.headSha !== undefined && latest.headSha !== ''
                    ? fenceNonCanonicalRefOrKey(latest.headSha.slice(0, 7))
                    : '',
        }

        if (latestCompleted) {
            switch (latestCompleted.conclusion) {
                case 'success':
                    ciStatus = 'passing'
                    break
                case 'failure':
                    ciStatus = 'failing'
                    break
                case 'cancelled':
                    ciStatus = 'cancelled'
                    break
                case 'skipped':
                case null:
                default:
                    ciStatus = 'unknown'
            }
        } else if (workflowRuns.some((r) => r.status !== 'completed')) {
            ciStatus = 'pending'
        }
    }

    return { ciStatus, latestRun }
}

function resolveStatusKanbanProject(
    context: ResourceContext,
    canonicalRepo: string,
    registry: ReturnType<typeof loadProjectRegistryFromConfig>
): number | undefined {
    const repoProject =
        registry !== undefined && Object.hasOwn(registry, canonicalRepo)
            ? registry[canonicalRepo]?.project_number
            : undefined
    return (
        repoProject ??
        resolveOwnedDefaultProjectNumber(
            sanitizeScopeConfigForNetwork(context.briefingConfig, context.runtime),
            canonicalRepo,
            registry
        )
    )
}

interface StatusContextSnapshot {
    commit: string | null
    issues: GitHubIssue[]
    prs: GitHubPullRequest[]
    workflowRuns: GitHubWorkflowRun[]
    milestonesContext: GitHubMilestone[]
}

function extractRepoContextSnapshot(
    repoContextResult: PromiseSettledResult<
        Awaited<ReturnType<GitHubStatusClient['getRepoContext']>>
    >
): StatusContextSnapshot {
    if (repoContextResult.status === 'fulfilled') {
        const val = repoContextResult.value
        return {
            commit: val.commit,
            issues: (val.issues ?? []).slice(0, RESOURCE_ISSUE_LIMIT),
            prs: (val.pullRequests ?? []).slice(0, RESOURCE_PR_LIMIT),
            workflowRuns: (val.workflowRuns ?? []).slice(0, RESOURCE_WORKFLOW_LIMIT),
            milestonesContext: (val.milestones ?? []).slice(0, RESOURCE_STATUS_MILESTONE_LIMIT),
        }
    }
    logger.debug('Failed to fetch repo context', {
        module: 'RESOURCE',
        operation: 'github-status',
        error: repoContextResult.reason,
    })
    return { commit: null, issues: [], prs: [], workflowRuns: [], milestonesContext: [] }
}

type GitHubStatusClient = Extract<
    Awaited<ReturnType<typeof resolveScopedGitHubRepo>>,
    { github: unknown }
>['github']

function buildKanbanSummary(
    kanbanResult: PromiseSettledResult<
        Awaited<ReturnType<GitHubStatusClient['getProjectKanban']>>
    >
): Record<string, number> | null {
    if (kanbanResult.status === 'fulfilled' && kanbanResult.value) {
        const summary = createNullProtoRecord<number>()
        for (const col of kanbanResult.value.columns) {
            const key = fenceKanbanStatus(col.status)
            summary[key] = (summary[key] ?? 0) + col.items.length
        }
        return summary
    }
    if (kanbanResult.status === 'rejected') {
        logger.debug('Failed to fetch Kanban board', {
            module: 'RESOURCE',
            operation: 'github-status',
            error: kanbanResult.reason,
        })
    }
    return null
}

function buildStatusFetchOutcome(
    repoContextResult: PromiseSettledResult<
        Awaited<ReturnType<GitHubStatusClient['getRepoContext']>>
    >,
    kanbanResult: PromiseSettledResult<
        Awaited<ReturnType<GitHubStatusClient['getProjectKanban']>>
    >,
    hasKanbanAttempt: boolean
): { fetchStatus: 'ok' | 'degraded' | 'failed'; failures: string[] } {
    const failures: string[] = []
    let rejectedAttempts = 0
    if (repoContextResult.status === 'rejected') {
        failures.push('context')
        rejectedAttempts += 1
    } else if (
        Array.isArray(repoContextResult.value.degraded) &&
        repoContextResult.value.degraded.length > 0
    ) {
        failures.push('context')
    }
    if (kanbanResult.status === 'rejected') {
        failures.push('kanban')
        rejectedAttempts += 1
    }
    if (failures.length === 0) {
        return { fetchStatus: 'ok', failures }
    }
    const totalAttempts = hasKanbanAttempt ? 2 : 1
    return {
        fetchStatus: rejectedAttempts === totalAttempts ? 'failed' : 'degraded',
        failures,
    }
}

function buildMilestoneSummary(
    repoContextResult: PromiseSettledResult<unknown>,
    milestonesContext: {
        number: number
        title: string
        state: string
        openIssues: number
        closedIssues: number
        dueOn?: string | null | undefined
    }[]
): {
    openCount: number
    items: {
        number: number
        title: string
        state: string
        openIssues: number
        closedIssues: number
        completionPercentage: number
        dueOn?: string | null | undefined
    }[]
} | null {
    if (repoContextResult.status !== 'fulfilled') return null
    return {
        openCount: milestonesContext.length,
        items: milestonesContext.map((ms) => ({
            number: ms.number,
            title: fenceUntrustedInline(ms.title),
            state: ms.state,
            openIssues: ms.openIssues,
            closedIssues: ms.closedIssues,
            completionPercentage: milestoneCompletionPct(ms.openIssues, ms.closedIssues),
            dueOn: ms.dueOn,
        })),
    }
}

const EMPTY_GITHUB_QUERY_KEYS = new Set<string>()

function parseGitHubStatusTargetRepo(uri: string): string | undefined {
    parseAllowedResourceQuery(uri, EMPTY_GITHUB_QUERY_KEYS, 'memory://github/status')
    const match = /^memory:\/\/github\/status(?:\/(.*))?$/.exec(getBaseUri(uri))
    const decodedSeg = match?.[1] !== undefined ? safeDecodeUriSegment(match[1]) : undefined
    if (decodedSeg !== undefined && decodedSeg.length > 255) {
        throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            'Repository name exceeds maximum length of 255 characters in memory://github/status/{+repo}'
        )
    }
    if (
        decodedSeg !== undefined &&
        (isForbiddenProjectKey(decodedSeg) || hasInvalidRepoPathSegments(decodedSeg))
    ) {
        throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            'Repository segment cannot be empty or invalid in memory://github/status/{+repo}'
        )
    }
    return decodedSeg?.trim()
}

async function handleGitHubStatusResource(
    uri: string,
    context: ResourceContext
): Promise<ResourceResult> {
    const targetRepo = parseGitHubStatusTargetRepo(uri)
    const resolved = await resolveScopedGitHubRepo(context, targetRepo)
    if (isResourceError(resolved)) return resolved
    const { owner, repo, branch, lastModified, github } = resolved

    const registry = resolveEffectiveProjectRegistry(
        context.briefingConfig?.projectRegistry,
        context.runtime,
        context.briefingConfig?.allowedIoRoots
    )
    const activeWs =
        targetRepo !== undefined && targetRepo !== ''
            ? targetRepo
            : resourceWorkspace(context)
    const canonicalRepo =
        resolved.registryKey ?? findCanonicalRegistryKey(activeWs, registry) ?? activeWs
    const kanbanProject = resolveStatusKanbanProject(context, canonicalRepo, registry)

    const [repoContextResult, kanbanResult] = await Promise.allSettled([
        withGithubTimeout((s) => github.getRepoContext(s), 10000, 'getRepoContext'),
        kanbanProject !== undefined
            ? withGithubTimeout(
                  (s) => github.getProjectKanban(owner, kanbanProject, repo, s),
                  10000,
                  'getProjectKanban'
              )
            : Promise.resolve(null),
    ])

    const { commit, issues, prs, workflowRuns, milestonesContext } =
        extractRepoContextSnapshot(repoContextResult)
    const { ciStatus, latestRun } = summarizeCiWorkflows(workflowRuns)
    const kanbanSummary = buildKanbanSummary(kanbanResult)
    const milestoneSummary = buildMilestoneSummary(repoContextResult, milestonesContext)
    const { fetchStatus, failures } = buildStatusFetchOutcome(
        repoContextResult,
        kanbanResult,
        kanbanProject !== undefined
    )

    const responseData = {
        status: fetchStatus,
        failures: failures.length > 0 ? failures : undefined,
        repository: `${owner}/${repo}`,
        branch: branch !== null ? fenceNonCanonicalRefOrKey(branch) : null,
        commit:
            commit !== null && commit !== undefined && commit !== ''
                ? fenceNonCanonicalRefOrKey(commit.slice(0, 7))
                : null,
        ci: { status: ciStatus, latestRun },
        issues: {
            openCount: issues.length,
            items: issues.map((i) => ({
                number: i.number,
                title: sliceUntrustedInline(i.title, 50),
            })),
        },
        pullRequests: {
            openCount: prs.length,
            items: prs.map((pr) => ({
                number: pr.number,
                title: sliceUntrustedInline(pr.title, 50),
                state: pr.state,
            })),
        },
        kanbanSummary,
        milestones: milestoneSummary,
    }

    return {
        data: withResourceTokenMeta(responseData),
        annotations: { lastModified },
    }
}

export function getGitHubResourceDefinitions(): InternalResourceDef[] {
    const definitions: InternalResourceDef[] = [
        {
            uri: 'memory://github/status',
            name: 'GitHub Status',
            title: 'GitHub Repository Status',
            description:
                'Compact GitHub status: repository, branch, CI, issues, PRs, Kanban summary',
            mimeType: 'application/json',
            icons: [ICON_GITHUB],
            annotations: withCacheHints(0, 'none', withPriority(0.7, ASSISTANT_FOCUSED)),
            handler: handleGitHubStatusResource,
        },
        ...createGitHubMilestoneResources(RESOURCE_MILESTONE_LIMIT),
    ]

    // Generate dynamic `{repo}` variants for multi-project registry support
    const dynamicDefinitions: InternalResourceDef[] = definitions.map((def) => {
        const dynamicName = def.name + ' (Dynamic)'
        let dynamicUri: string
        if (def.uri === 'memory://milestones/{number}') {
            dynamicUri = 'memory://milestones/{+repo}/{number}'
        } else {
            dynamicUri = def.uri + '/{+repo}'
        }
        return {
            ...def,
            uri: dynamicUri,
            name: dynamicName,
            description:
                def.description +
                ' (Supports explicit multi-project repository targeting via {repo})',
        }
    })

    return [...definitions, ...dynamicDefinitions]
}
