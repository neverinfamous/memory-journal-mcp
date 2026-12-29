/**
 * Briefing — GitHub Section Builder
 *
 * Fetches all GitHub data for the briefing resource: CI status,
 * workflow runs, issues, PRs, milestones, repo insights, and copilot reviews.
 */

import type { GitHubIntegration } from '../../../../github/github-integration/index.js'
import type { BriefingConfig } from '../../shared.js'
import { logger } from '../../../../utils/logger.js'
import { sanitizeErrorMessageForResponse } from '../../../../utils/error-helpers.js'
import type { ServerRuntime } from '../../../../utils/maintenance-lock.js'
import {
    resolveBriefingRepo,
    fetchCiStatus,
    fetchIssuesAndPrs,
    fetchMilestones,
    fetchInsights,
    fetchCopilotReviews,
    createCopilotSummaryLoader,
} from './github-repo-and-kanban.js'
import {
    assembleBriefingGitHub,
    hideResolvedIssues,
    loadActivePr,
    unpackGitHubFetches,
} from './github-section-settle.js'

export {
    resolveBriefingRepo,
    fetchCiStatus,
    fetchIssuesAndPrs,
    fetchMilestones,
    fetchInsights,
    fetchCopilotReviews,
}

/**
 * Shape of the assembled GitHub context for the briefing.
 */
export interface BriefingGitHub {
    repo: string | null
    branch: string | null
    ci: 'passing' | 'failing' | 'pending' | 'cancelled' | 'unknown'
    openIssues: number
    openPRs: number
    /** `openIssues` is a lower bound (page hit `issueCount`); render as `N+ open`. */
    openIssuesCapped?: boolean | undefined
    /** `openPRs` is a lower bound (page hit its fetch limit); appends `+` to `open`, `merged`, and `closed` PR summary counts. */
    openPRsCapped?: boolean | undefined
    milestones: { title: string; progress: string; dueOn: string | null }[]
    insights?:
        | {
              stars: number | null
              forks: number | null
              clones14d?: number | undefined
              views14d?: number | undefined
          }
        | undefined
    openIssueList?: { number: number; title: string }[] | undefined
    openPrList?: { number: number; title: string; state: string }[] | undefined
    prStatusSummary?: { open: number; merged: number; closed: number } | undefined
    workflowSummary?:
        | {
              passing: number
              failing: number
              pending: number
              cancelled: number
              runs?: { name: string; conclusion: string; url?: string | undefined }[] | undefined
          }
        | undefined
    copilotReviews?:
        | {
              reviewed: number
              approved: number
              changesRequested: number
              totalComments: number
          }
        | undefined
    localGitStatus?:
        | {
              modified: number
              untracked: number
              isClean: boolean
              ahead?: number | undefined
              behind?: number | undefined
              dirtyPaths?: string[] | undefined
              error?: string | undefined
              degraded?: boolean | undefined
          }
        | undefined
    ciName?: string | undefined
    ciUpdatedAt?: string | undefined
    activePr?:
        | {
              number: number
              title: string
              url: string
              state: string
              reviewStatus?: string | undefined
              commentCount?: number | undefined
              ciStatus?: string | undefined
              reviewSuppressed?: boolean | undefined
              ciSuppressed?: boolean | undefined
          }
        | undefined
    ciSuppressed?: boolean | undefined
    issuesSuppressed?: boolean | undefined
    prsSuppressed?: boolean | undefined
    degraded?: boolean | undefined
    degradedReasons?: string[] | undefined
}

async function buildNoTokenGitHubData(
    localGitStatusPromise: Promise<Awaited<ReturnType<GitHubIntegration['getLocalGitStatus']>>>
): Promise<
    (ReturnType<typeof unpackGitHubFetches> extends infer R ? R : never) & {
        activePr: BriefingGitHub['activePr']
        apiAvailable: boolean
    }
> {
    const [localGitStatusResult] = await Promise.allSettled([localGitStatusPromise])
    const unpacked = unpackGitHubFetches({
        ciStatusResult: { status: 'fulfilled', value: { status: 'unknown', ciSuppressed: true } },
        issuesAndPrsResult: { status: 'fulfilled', value: { openIssues: 0, openPRs: 0 } },
        milestonesResult: { status: 'fulfilled', value: { items: [] } },
        insightsResult: { status: 'fulfilled', value: {} },
        copilotReviewsResult: { status: 'fulfilled', value: undefined },
        localGitStatusResult,
    })
    return { ...unpacked, activePr: undefined, apiAvailable: false }
}

function buildCopilotReviewsPromise(params: {
    repoGithub: GitHubIntegration
    owner: string
    repo: string
    config: BriefingConfig
    issuesAndPrsPromise: ReturnType<typeof fetchIssuesAndPrs>
    loadCopilotSummary: ReturnType<typeof createCopilotSummaryLoader>
}): Promise<Awaited<ReturnType<typeof fetchCopilotReviews>> | undefined> {
    const { repoGithub, owner, repo, config, issuesAndPrsPromise, loadCopilotSummary } = params
    if (!config.copilotReviews) return Promise.resolve(undefined)
    // [INVARIANT] Only the `prStatusBreakdown` fetch (state `all`) is reusable for Copilot reviews; the
    // open-only list used otherwise would hide recently merged PRs, and widening it to `all` would
    // hide older open PRs from the `PRs:` row.
    const prefetchedPrs = config.prStatusBreakdown
        ? issuesAndPrsPromise.then(
              (res) => res.allPrs ?? (res.degraded === true ? [] : undefined),
              () => []
          )
        : undefined
    return fetchCopilotReviews(repoGithub, owner, repo, prefetchedPrs, loadCopilotSummary)
}

function buildActivePrPromise(params: {
    repoGithub: GitHubIntegration
    owner: string
    repo: string
    config: BriefingConfig
    includeCi: boolean
    issuesAndPrsPromise: ReturnType<typeof fetchIssuesAndPrs>
    localGitStatusPromise: ReturnType<GitHubIntegration['getLocalGitStatus']>
    ciStatusPromise: ReturnType<typeof fetchCiStatus>
    loadCopilotSummary: ReturnType<typeof createCopilotSummaryLoader>
}): Promise<BriefingGitHub['activePr']> {
    const {
        repoGithub,
        owner,
        repo,
        config,
        includeCi,
        issuesAndPrsPromise,
        localGitStatusPromise,
        ciStatusPromise,
        loadCopilotSummary,
    } = params
    return Promise.allSettled([issuesAndPrsPromise, localGitStatusPromise, ciStatusPromise]).then(
        ([ipRes, gitRes, ciRes]) => {
            const allPrs = ipRes.status === 'fulfilled' ? ipRes.value.allPrs : undefined
            const localBranch =
                gitRes.status === 'fulfilled' && 'branch' in gitRes.value
                    ? gitRes.value.branch
                    : undefined
            // Avoid duplicate failing getWorkflowRuns call when fetchCiStatus already degraded.
            const ciFailed =
                includeCi && (ciRes.status !== 'fulfilled' || ciRes.value.degraded === true)
            const prefetchedRuns =
                ciRes.status === 'fulfilled'
                    ? (ciRes.value.runs ?? (ciFailed ? [] : undefined))
                    : ciFailed
                      ? []
                      : undefined
            return loadActivePr(repoGithub, owner, repo, allPrs, localBranch, {
                includeCopilot: config.copilotReviews,
                includeCi,
                skipCiFetch: ciFailed,
                loadCopilotSummary,
                ...(prefetchedRuns !== undefined ? { prefetchedRuns } : {}),
            })
        }
    )
}

async function collectGitHubBriefingData(
    repoGithub: GitHubIntegration,
    owner: string,
    repo: string,
    config: BriefingConfig,
    onFanOutStarted?: () => void
): Promise<
    (ReturnType<typeof unpackGitHubFetches> extends infer R ? R : never) & {
        activePr: BriefingGitHub['activePr']
        apiAvailable: boolean
    }
> {
    const apiAvailable =
        typeof repoGithub.isApiAvailable === 'function' ? repoGithub.isApiAvailable() : true
    const localGitStatusPromise = repoGithub.getLocalGitStatus(
        !apiAvailable || config.issueCount <= 0 ? { includeResolvedIssues: false } : undefined
    )
    // [INVARIANT] Skip GitHub REST calls completely when GITHUB_TOKEN is unset (zero wasted failing calls).
    if (!apiAvailable) {
        onFanOutStarted?.()
        return buildNoTokenGitHubData(localGitStatusPromise)
    }

    const ciStatusPromise = fetchCiStatus(repoGithub, owner, repo, config)
    const issuesAndPrsPromise = fetchIssuesAndPrs(repoGithub, owner, repo, config)
    const includePrs = config.prCount > 0 || config.prStatusBreakdown
    const includeCi = config.workflowCount > 0 || config.workflowStatusBreakdown
    const loadCopilotSummary = createCopilotSummaryLoader(repoGithub, owner, repo)
    const activePrPromise: Promise<BriefingGitHub['activePr']> = includePrs
        ? buildActivePrPromise({
              repoGithub,
              owner,
              repo,
              config,
              includeCi,
              issuesAndPrsPromise,
              localGitStatusPromise,
              ciStatusPromise,
              loadCopilotSummary,
          })
        : Promise.resolve(undefined)

    const fanOut = [
        ciStatusPromise,
        issuesAndPrsPromise,
        fetchMilestones(repoGithub, owner, repo, config.milestoneCount ?? 3),
        config.insights !== false ? fetchInsights(repoGithub, owner, repo) : Promise.resolve({}),
        buildCopilotReviewsPromise({
            repoGithub,
            owner,
            repo,
            config,
            issuesAndPrsPromise,
            loadCopilotSummary,
        }),
        localGitStatusPromise,
        activePrPromise,
    ] as const
    // [SIDE-EFFECT] Signal the briefing fan-out gate once every REST/git request is in flight.
    onFanOutStarted?.()
    const [ciStatusResult, issuesAndPrsResult, milestonesResult, insightsResult, copilotReviewsResult, localGitStatusResult, activePrResult] =
        await Promise.allSettled(fanOut)
    const unpacked = unpackGitHubFetches({
        ciStatusResult,
        issuesAndPrsResult,
        milestonesResult,
        insightsResult,
        copilotReviewsResult,
        localGitStatusResult,
    })
    return {
        ...unpacked,
        activePr: extractSettledActivePr(activePrResult, unpacked.degradedReasons),
        apiAvailable: true,
    }
}

function extractSettledActivePr(
    activePrResult: PromiseSettledResult<BriefingGitHub['activePr']>,
    degradedReasons: string[],
): BriefingGitHub['activePr'] {
    if (activePrResult.status === 'fulfilled') return activePrResult.value
    logger.debug('Failed to fetch active PR context', {
        module: 'BRIEFING',
        operation: 'activePr',
        error:
            activePrResult.reason instanceof Error
                ? activePrResult.reason.message
                : String(activePrResult.reason),
    })
    degradedReasons.push('activePr')
    return undefined
}

/**
 * Fetch all GitHub context for the briefing.
 * Returns null if GitHub is unavailable or un-configured.
 */
export async function buildGitHubSection(
    github: GitHubIntegration | null | undefined,
    config: BriefingConfig,
    targetRepo?: string,
    runtime?: ServerRuntime,
    onFanOutStarted?: () => void,
): Promise<BriefingGitHub | null> {
    if (!github) {
        onFanOutStarted?.()
        return null
    }

    try {
        const resolved = await resolveBriefingRepo(github, config, targetRepo, runtime)
        if (!resolved) return null
        const { owner, repo, github: repoGithub } = resolved
        const { activePr, apiAvailable, ...unpacked } = await collectGitHubBriefingData(
            repoGithub,
            owner,
            repo,
            config,
            onFanOutStarted
        )
        const issues = hideResolvedIssues(unpacked.issuesAndPrs, unpacked.localGitStatus.resolvedIssues)
        return assembleBriefingGitHub({
            owner,
            repo,
            branch: resolved.branch,
            unpacked,
            openIssues: issues.openIssues,
            openIssueList: issues.openIssueList,
            activePr,
            config,
            apiAvailable,
        })
    } catch (error) {
        logger.warning('Failed to build GitHub briefing section', {
            module: 'BRIEFING',
            operation: 'github-section',
            error: sanitizeErrorMessageForResponse(
                error instanceof Error ? error.message : String(error)
            ),
        })
        return null
    } finally {
        // [INVARIANT] Release the fan-out gate on every exit path (idempotent).
        onFanOutStarted?.()
    }
}

