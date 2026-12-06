/**
 * Briefing — GitHub Repository, CI, Issues, Milestones, Insights & Copilot Fetchers
 */

import type { GitHubIntegration } from '../../../../github/github-integration/index.js'
import type { BriefingConfig } from '../../shared.js'
import { resolveGitHubRepo, isResourceError, milestoneCompletionPct, sliceUntrustedInline } from '../../shared.js'
import { logger } from '../../../../utils/logger.js'
import type { ServerRuntime } from '../../../../utils/maintenance-lock.js'
import type { BriefingGitHub } from './github-section.js'

const MAX_BRIEFING_TITLE_LEN = 120
const MAX_WORKFLOW_NAME_LEN = 80

export interface WorkflowRunLike {
    name: string
    status: string
    conclusion?: string | null | undefined
    url?: string | undefined
    headBranch?: string | null | undefined
}

export interface CiResult {
    status: 'passing' | 'failing' | 'pending' | 'cancelled' | 'unknown'
    ciName?: string | undefined
    ciUpdatedAt?: string | undefined
    workflowSummary?: BriefingGitHub['workflowSummary'] | undefined
    runs?: WorkflowRunLike[] | undefined
    ciSuppressed?: boolean | undefined
    degraded?: boolean | undefined
}

export async function resolveBriefingRepo(
    github: GitHubIntegration,
    config: BriefingConfig,
    targetRepo?: string,
    runtime?: ServerRuntime
): Promise<{ owner: string; repo: string; branch: string | null; github: GitHubIntegration } | null> {
    const resolved = await resolveGitHubRepo(github, config, targetRepo, runtime)
    if (isResourceError(resolved)) return null
    return {
        owner: resolved.owner,
        repo: resolved.repo,
        branch: resolved.branch ?? null,
        github: resolved.github ?? github,
    }
}

/** Map a completed run's conclusion onto the CI status vocabulary. */
function classifyRunConclusion(conclusion: string | null | undefined): CiResult['status'] {
    switch (conclusion) {
        case 'success':
            return 'passing'
        case 'failure':
            return 'failing'
        case 'cancelled':
            return 'cancelled'
        case null:
        case undefined:
        default:
            return 'unknown'
    }
}

/** Choose the run that best represents CI (a ci/test run, else the latest decisive run). */
function pickPrimaryRun<T extends WorkflowRunLike>(runs: T[]): T | undefined {
    const named = runs.find((r) => /\b(?:ci|test|tests|gatekeeper)\b/i.test(r.name))
    if (named) return named
    return (
        runs.find(
            (r) =>
                r.status !== 'completed' ||
                ['success', 'failure', 'cancelled'].includes(r.conclusion ?? '')
        ) ?? runs[0]
    )
}

function buildWorkflowSummary(
    runs: WorkflowRunLike[],
    config: BriefingConfig
): BriefingGitHub['workflowSummary'] {
    const counts = { passing: 0, failing: 0, pending: 0, cancelled: 0 }
    for (const run of runs) {
        if (run.status !== 'completed') {
            counts.pending++
            continue
        }
        const classified = classifyRunConclusion(run.conclusion)
        if (classified !== 'unknown') counts[classified]++
    }
    return {
        ...counts,
        ...(config.workflowCount > 0
            ? {
                  runs: runs.slice(0, config.workflowCount).map((r) => ({
                      name: sliceUntrustedInline(r.name, MAX_WORKFLOW_NAME_LEN, '…'),
                      conclusion:
                          r.status !== 'completed' ? 'pending' : (r.conclusion ?? 'unknown'),
                      ...(r.url !== undefined ? { url: r.url } : {}),
                  })),
              }
            : {}),
    }
}

export async function fetchCiStatus(
    github: GitHubIntegration,
    owner: string,
    repo: string,
    config: BriefingConfig
): Promise<CiResult> {
    if (config.workflowCount <= 0 && !config.workflowStatusBreakdown) {
        return { status: 'unknown', ciSuppressed: true }
    }
    try {
        const includePrs = config.prCount > 0 || config.prStatusBreakdown
        const runLimit = Math.max(
            includePrs ? 20 : 5,
            config.workflowCount,
            config.workflowStatusBreakdown ? 10 : 1
        )
        const runs = await github.getWorkflowRuns(owner, repo, runLimit)
        if (runs.length === 0) return { status: 'unknown', runs }

        const latestRun = pickPrimaryRun(runs)
        let status: CiResult['status']
        if (!latestRun) {
            status = 'unknown'
        } else if (latestRun.status !== 'completed') {
            status = 'pending'
        } else {
            status = classifyRunConclusion(latestRun.conclusion)
        }

        const workflowSummary =
            config.workflowStatusBreakdown || config.workflowCount > 0
                ? buildWorkflowSummary(runs, config)
                : undefined

        return {
            status,
            ciName: latestRun?.name
                ? sliceUntrustedInline(latestRun.name, MAX_WORKFLOW_NAME_LEN, '…')
                : undefined,
            ciUpdatedAt: latestRun?.updatedAt,
            workflowSummary,
            runs,
        }
    } catch (error) {
        logger.debug('Failed to fetch CI status', {
            module: 'BRIEFING',
            operation: 'ci-status',
            error: error instanceof Error ? error.message : String(error),
        })
        return { status: 'unknown', degraded: true }
    }
}

function logSettledRejection(operation: string, settled: PromiseSettledResult<unknown>): void {
    if (settled.status !== 'rejected') return
    logger.debug(`Briefing ${operation} fetch failed (partial degradation)`, {
        module: 'BRIEFING',
        operation,
        error: settled.reason instanceof Error ? settled.reason.message : String(settled.reason),
    })
}

export interface IssuesAndPrsResult {
    openIssues: number
    openPRs: number
    openIssueList?: { number: number; title: string }[] | undefined
    openPrList?: { number: number; title: string; state: string }[] | undefined
    allPrs?:
        | {
              number: number
              title: string
              url: string
              state: string
              headRef?: string | undefined
          }[]
        | undefined
    degraded?: boolean | undefined
    /** [INVARIANT] `openIssues` is a lower bound when the open-issue page hit `issueCount`. */
    issuesCapped?: boolean | undefined
    /** [INVARIANT] `openPRs` is a lower bound when the PR page hit its fetch limit. */
    prsCapped?: boolean | undefined
}

export async function fetchIssuesAndPrs(
    github: GitHubIntegration,
    owner: string,
    repo: string,
    config: BriefingConfig
): Promise<IssuesAndPrsResult> {
    const includeIssues = config.issueCount > 0
    const includePrs = config.prCount > 0 || config.prStatusBreakdown
    if (!includeIssues && !includePrs) {
        return { openIssues: 0, openPRs: 0 }
    }
    try {
        const fetchAllPrs = config.prStatusBreakdown
        const prState = fetchAllPrs ? ('all' as const) : ('open' as const)
        const prLimit = config.prStatusBreakdown
            ? Math.max(20, config.prCount)
            : config.prCount

        // [INTENT] allSettled: an issues failure must not blank the PRs row (and vice versa).
        const [issuesSettled, prsSettled] = await Promise.allSettled([
            includeIssues
                ? github.getIssues(owner, repo, 'open', config.issueCount)
                : Promise.resolve([]),
            includePrs
                ? github.getPullRequests(owner, repo, prState, prLimit)
                : Promise.resolve([]),
        ])
        logSettledRejection('issues', issuesSettled)
        logSettledRejection('prs', prsSettled)
        const issues = issuesSettled.status === 'fulfilled' ? issuesSettled.value : []
        const prs = prsSettled.status === 'fulfilled' ? prsSettled.value : []
        const partialFailure = issuesSettled.status === 'rejected' || prsSettled.status === 'rejected'

        const openIssues = issues.length > 0 ? issues.length : 0
        const openIssueList =
            config.issueCount > 0 && issues.length > 0
                ? issues.slice(0, config.issueCount).map((i) => ({
                      number: i.number,
                      title: sliceUntrustedInline(i.title, MAX_BRIEFING_TITLE_LEN, '…'),
                  }))
                : undefined
        const openPRs = config.prStatusBreakdown
            ? prs.filter((p) => p.state === 'OPEN').length
            : prs.length
        const openPrList =
            config.prCount > 0 && prs.length > 0
                ? prs.slice(0, config.prCount).map((p) => ({
                      number: p.number,
                      title: sliceUntrustedInline(p.title, MAX_BRIEFING_TITLE_LEN, '…'),
                      state: p.state,
                  }))
                : undefined

        return {
            openIssues,
            openPRs,
            openIssueList,
            openPrList,
            ...(prsSettled.status === 'fulfilled' ? { allPrs: prs } : {}),
            ...(partialFailure ? { degraded: true } : {}),
            ...(includeIssues && issues.length >= config.issueCount ? { issuesCapped: true } : {}),
            ...(includePrs && prLimit > 0 && prs.length >= prLimit ? { prsCapped: true } : {}),
        }
    } catch (error) {
        logger.debug('Failed to fetch issues and PRs', {
            module: 'BRIEFING',
            operation: 'issues-prs',
            error: error instanceof Error ? error.message : String(error),
        })
        return { openIssues: 0, openPRs: 0, degraded: true }
    }
}

export async function fetchMilestones(
    github: GitHubIntegration,
    owner: string,
    repo: string,
    limit: number
): Promise<{
    items: { title: string; progress: string; dueOn: string | null }[]
    degraded?: boolean | undefined
}> {
    if (limit <= 0) return { items: [] }

    try {
        const msList = await github.getMilestones(owner, repo, 'open', limit * 3)
        const now = Date.now()
        const twentyFourHours = 24 * 60 * 60 * 1000

        const activeMilestones = msList
            .filter((m) => {
                const pct = milestoneCompletionPct(m.openIssues, m.closedIssues)
                if (pct === 100 && m.updatedAt !== undefined && m.updatedAt !== null) {
                    const updatedTime = new Date(m.updatedAt).getTime()
                    if (now - updatedTime > twentyFourHours) {
                        return false
                    }
                }
                return true
            })
            .slice(0, limit)

        return {
            items: activeMilestones.map((m) => {
                const pct = milestoneCompletionPct(m.openIssues, m.closedIssues)
                return {
                    title: sliceUntrustedInline(m.title, MAX_BRIEFING_TITLE_LEN, '…'),
                    progress: `${String(pct)}%`,
                    dueOn: m.dueOn,
                }
            }),
        }
    } catch (error) {
        logger.debug('Failed to fetch milestones', {
            module: 'BRIEFING',
            operation: 'milestones',
            error: error instanceof Error ? error.message : String(error),
        })
        return { items: [], degraded: true }
    }
}

export async function fetchInsights(
    github: GitHubIntegration,
    owner: string,
    repo: string
): Promise<{
    insights?: BriefingGitHub['insights'] | undefined
    degraded?: boolean | undefined
}> {
    try {
        const [repoStatsResult, trafficResult] = await Promise.all([
            github
                .getRepoStats(owner, repo)
                .then((data) => ({ ok: true as const, data }))
                .catch((error: unknown) => ({ ok: false as const, error })),
            github
                .getTrafficData(owner, repo)
                .then((data) => ({ ok: true as const, data }))
                .catch((error: unknown) => ({ ok: false as const, error })),
        ])
        if (!repoStatsResult.ok) {
            logger.debug('Failed to fetch repo stats', {
                module: 'BRIEFING',
                operation: 'repoStats',
                error:
                    repoStatsResult.error instanceof Error
                        ? repoStatsResult.error.message
                        : String(repoStatsResult.error),
            })
        }
        const repoStats = repoStatsResult.ok ? repoStatsResult.data : null
        if (!repoStats) {
            if (trafficResult.ok && trafficResult.data) {
                return {
                    insights: {
                        stars: null,
                        forks: null,
                        clones14d: trafficResult.data.clones.total,
                        views14d: trafficResult.data.views.total,
                    },
                    degraded: true,
                }
            }
            return { degraded: true }
        }

        const result: NonNullable<BriefingGitHub['insights']> = {
            stars: repoStats.stars ?? null,
            forks: repoStats.forks ?? null,
        }

        if (!trafficResult.ok) {
            logger.debug('Traffic data unavailable (requires push access)', {
                module: 'BRIEFING',
                operation: 'traffic',
                error:
                    trafficResult.error instanceof Error
                        ? trafficResult.error.message
                        : String(trafficResult.error),
            })
            return { insights: result, degraded: true }
        }

        if (trafficResult.data) {
            result.clones14d = trafficResult.data.clones.total
            result.views14d = trafficResult.data.views.total
        }

        return { insights: result }
    } catch (error) {
        logger.debug('Failed to fetch repo insights', {
            module: 'BRIEFING',
            operation: 'insights',
            error: error instanceof Error ? error.message : String(error),
        })
        return { degraded: true }
    }
}

function aggregateCopilotReviewSummaries(
    summaries: readonly { state: string; commentCount: number }[]
): { reviewed: number; approved: number; changesRequested: number; totalComments: number } {
    let reviewed = 0
    let approved = 0
    let changesRequested = 0
    let totalComments = 0
    for (const summary of summaries) {
        if (summary.state === 'none') continue
        reviewed++
        if (summary.state === 'approved') approved++
        else if (summary.state === 'changes_requested') changesRequested++
        totalComments += summary.commentCount
    }
    return { reviewed, approved, changesRequested, totalComments }
}

export type CopilotSummaryLoader = (
    prNumber: number
) => Promise<{ state: string; commentCount: number }>

export function createCopilotSummaryLoader(
    github: GitHubIntegration,
    owner: string,
    repo: string
): CopilotSummaryLoader {
    const inFlight = new Map<number, Promise<{ state: string; commentCount: number }>>()
    return (prNumber: number) => {
        const existing = inFlight.get(prNumber)
        if (existing !== undefined) return existing
        const req = github.getCopilotReviewSummary(owner, repo, prNumber)
        inFlight.set(prNumber, req)
        return req
    }
}

export async function fetchCopilotReviews(
    github: GitHubIntegration,
    owner: string,
    repo: string,
    prefetchedPrsPromise?: Promise<
        | {
              number: number
              title: string
              url: string
              state: string
              headRef?: string | undefined
          }[]
        | undefined
    >,
    loadCopilotSummary?: CopilotSummaryLoader
): Promise<
    { reviews?: BriefingGitHub['copilotReviews'] | undefined; degraded?: boolean | undefined } | undefined
> {
    try {
        const prefetchedPrs =
            prefetchedPrsPromise !== undefined
                ? await prefetchedPrsPromise.catch(() => undefined)
                : undefined
        const recentPrs = prefetchedPrs ?? (await github.getPullRequests(owner, repo, 'all', 10))
        const loader = loadCopilotSummary ?? createCopilotSummaryLoader(github, owner, repo)
        const settled = await Promise.allSettled(
            recentPrs.slice(0, 5).map((pr) => loader(pr.number))
        )
        for (const outcome of settled) logSettledRejection('copilot-review-pr', outcome)
        const summaries = settled.flatMap((s) => (s.status === 'fulfilled' ? [s.value] : []))
        const aggregated = aggregateCopilotReviewSummaries(summaries)
        const partial = summaries.length < settled.length
        if (aggregated.reviewed === 0) return partial ? { degraded: true } : undefined
        return { reviews: aggregated, ...(partial ? { degraded: true } : {}) }
    } catch (error) {
        logger.debug('Failed to fetch Copilot reviews', {
            module: 'BRIEFING',
            operation: 'copilot-reviews',
            error,
        })
        return { degraded: true }
    }
}
