/**
 * Settled-result unpacking for the briefing GitHub section.
 * [INVARIANT] Deduplicates per-run Copilot summary loads, clamps resolved-issue counts against fetched slices, and preserves degradation flags.
 */

import type { GitHubIntegration } from '../../../../github/github-integration/index.js'
import type { LocalGitStatus } from '../../../../github/github-integration/types.js'
import type { BriefingConfig } from '../../shared.js'
import { sliceUntrustedInline } from '../../shared.js'
import { sanitizeErrorMessageForResponse } from '../../../../utils/error-helpers.js'
import { logger } from '../../../../utils/logger.js'
import type { CiResult, IssuesAndPrsResult } from './github-repo-and-kanban.js'
import type { BriefingGitHub } from './github-section.js'

type IssuesAndPrs = IssuesAndPrsResult

interface MilestonesData {
    items: { title: string; progress: string; dueOn: string | null }[]
    degraded?: boolean | undefined
}

interface InsightsData {
    insights?: BriefingGitHub['insights'] | undefined
    degraded?: boolean | undefined
}

interface CopilotData {
    reviews?: BriefingGitHub['copilotReviews'] | undefined
    degraded?: boolean | undefined
}

export interface GitHubFetchResults {
    ciStatusResult: PromiseSettledResult<CiResult>
    issuesAndPrsResult: PromiseSettledResult<IssuesAndPrs>
    milestonesResult: PromiseSettledResult<MilestonesData>
    insightsResult: PromiseSettledResult<InsightsData>
    copilotReviewsResult: PromiseSettledResult<CopilotData | undefined>
    localGitStatusResult: PromiseSettledResult<LocalGitStatus>
}

export interface UnpackedGitHubFetches {
    ciStatus: CiResult
    issuesAndPrs: IssuesAndPrs
    milestones: BriefingGitHub['milestones']
    insights: BriefingGitHub['insights']
    copilotReviews: BriefingGitHub['copilotReviews']
    localGitStatus: LocalGitStatus & { degraded?: boolean }
    degradedReasons: string[]
}

function formatRejectionReason(reason: unknown): string {
    return sanitizeErrorMessageForResponse(reason instanceof Error ? reason.message : String(reason))
}

function takeSettled<T>(
    result: PromiseSettledResult<T>,
    rejectedFallback: T,
    label: string,
    reasons: string[],
    isDegraded: (value: T) => boolean,
): T {
    if (result.status === 'rejected') {
        reasons.push(`${label} fetch failed: ${formatRejectionReason(result.reason)}`)
        return rejectedFallback
    }
    if (isDegraded(result.value)) reasons.push(`${label} partially degraded`)
    return result.value
}

export function unpackGitHubFetches(results: GitHubFetchResults): UnpackedGitHubFetches {
    const degradedReasons: string[] = []
    const ciStatus = takeSettled(
        results.ciStatusResult,
        { status: 'unknown', workflowSummary: undefined, degraded: true },
        'CI Status',
        degradedReasons,
        (value) => value.degraded === true,
    )
    const issuesAndPrs = takeSettled(
        results.issuesAndPrsResult,
        {
            openIssues: 0,
            openIssueList: undefined,
            openPRs: 0,
            openPrList: undefined,
            allPrs: undefined,
            degraded: true,
        },
        'Issues/PRs',
        degradedReasons,
        (value) => value.degraded === true,
    )
    const milestonesData = takeSettled(
        results.milestonesResult,
        { items: [], degraded: true },
        'Milestones',
        degradedReasons,
        (value) => value.degraded === true,
    )
    const insightsData = takeSettled(
        results.insightsResult,
        { degraded: true },
        'Insights',
        degradedReasons,
        (value) => value.degraded === true,
    )
    const copilotReviewsData = unpackCopilot(results.copilotReviewsResult, degradedReasons)
    const localGitStatus = unpackLocalGit(results.localGitStatusResult, degradedReasons)
    return {
        ciStatus,
        issuesAndPrs,
        milestones: milestonesData.items ?? [],
        insights: insightsData.insights,
        copilotReviews: copilotReviewsData.reviews,
        localGitStatus,
        degradedReasons,
    }
}

function unpackCopilot(
    result: PromiseSettledResult<CopilotData | undefined>,
    reasons: string[],
): CopilotData {
    if (result.status === 'rejected') {
        reasons.push(`Copilot Reviews fetch failed: ${formatRejectionReason(result.reason)}`)
        return { degraded: true }
    }
    const value = result.value ?? {}
    if (value.degraded === true) reasons.push('Copilot Reviews partially degraded')
    return value
}

function unpackLocalGit(
    result: PromiseSettledResult<LocalGitStatus>,
    reasons: string[],
): LocalGitStatus & { degraded?: boolean } {
    if (result.status === 'rejected') {
        reasons.push(`Local Git Status fetch failed: ${formatRejectionReason(result.reason)}`)
        return { modified: 0, untracked: 0, isClean: false, degraded: true }
    }
    if (result.value.error !== undefined && result.value.error !== '') {
        reasons.push(`Local Git Status degraded: ${sanitizeErrorMessageForResponse(result.value.error)}`)
        return { ...result.value, degraded: true }
    }
    return result.value
}

export function hideResolvedIssues(
    issuesAndPrs: IssuesAndPrs,
    resolvedIssues: number[] | undefined,
): { openIssues: number; openIssueList: IssuesAndPrs['openIssueList'] } {
    let { openIssues, openIssueList } = issuesAndPrs
    if (resolvedIssues !== undefined && resolvedIssues.length > 0 && openIssueList !== undefined) {
        const initialListLength = openIssueList.length
        openIssueList = openIssueList.filter((issue) => !resolvedIssues.includes(issue.number))
        const removedCount = initialListLength - openIssueList.length
        openIssues = Math.max(0, openIssues - removedCount)
    }
    return { openIssues, openIssueList }
}

export async function loadActivePr(
    github: GitHubIntegration,
    owner: string,
    repo: string,
    allPrs: IssuesAndPrs['allPrs'],
    localBranch: string | null | undefined,
    options?: {
        includeCopilot?: boolean
        includeCi?: boolean
        skipCiFetch?: boolean
        prefetchedRuns?: CiResult['runs']
        loadCopilotSummary?: CopilotSummaryLoader
    },
): Promise<BriefingGitHub['activePr']> {
    const activePrData =
        typeof localBranch === 'string' && localBranch !== '' && allPrs !== undefined
            ? allPrs.find((pr) => pr.state === 'OPEN' && pr.headRef === localBranch)
            : undefined
    if (activePrData === undefined) return undefined

    const includeCopilot = options?.includeCopilot ?? true
    const includeCi = options?.includeCi ?? true
    const shouldFetchCi = includeCi && options?.skipCiFetch !== true
    const [review, ciStatus] = await Promise.all([
        includeCopilot
            ? readReviewSummary(
                  github,
                  owner,
                  repo,
                  activePrData.number,
                  options?.loadCopilotSummary,
              )
            : Promise.resolve({ reviewStatus: undefined, commentCount: 0 }),
        shouldFetchCi
            ? readPullRequestCi(
                  github,
                  owner,
                  repo,
                  activePrData.headRef,
                  options?.prefetchedRuns,
              )
            : Promise.resolve(undefined),
    ])
    return {
        number: activePrData.number,
        title: sliceUntrustedInline(activePrData.title, 120, '…'),
        url: activePrData.url,
        state: activePrData.state,
        reviewStatus: review.reviewStatus,
        commentCount: review.commentCount,
        ciStatus,
        ...(!includeCopilot ? { reviewSuppressed: true } : {}),
        ...(!includeCi ? { ciSuppressed: true } : {}),
    }
}

async function readReviewSummary(
    github: GitHubIntegration,
    owner: string,
    repo: string,
    prNumber: number,
    loadCopilotSummary?: CopilotSummaryLoader,
): Promise<{ reviewStatus: string | undefined; commentCount: number }> {
    try {
        const reviewSummary = loadCopilotSummary
            ? await loadCopilotSummary(prNumber)
            : await github.getCopilotReviewSummary(owner, repo, prNumber)
        if (reviewSummary.state !== 'none') {
            return { reviewStatus: reviewSummary.state, commentCount: reviewSummary.commentCount }
        }
    } catch (err) {
        logger.debug('Copilot review summary unavailable', {
            module: 'Briefing',
            prNumber,
            error: err instanceof Error ? err.message : String(err),
        })
    }
    return { reviewStatus: undefined, commentCount: 0 }
}

async function readPullRequestCi(
    github: GitHubIntegration,
    owner: string,
    repo: string,
    headRef: string | undefined,
    prefetchedRuns?: CiResult['runs'],
): Promise<string | undefined> {
    if (typeof headRef !== 'string' || headRef === '') return undefined
    try {
        const runs = prefetchedRuns ?? (await github.getWorkflowRuns(owner, repo, 20))
        const prRun = runs.find((run) => run.headBranch === headRef)
        if (prRun === undefined) return undefined
        if (prRun.status !== 'completed') return 'pending'
        if (prRun.conclusion === 'success') return 'passing'
        if (prRun.conclusion === 'failure') return 'failing'
        if (prRun.conclusion === 'cancelled') return 'cancelled'
    } catch (err) {
        logger.debug('Pull request CI status unavailable', {
            module: 'Briefing',
            headRef,
            error: err instanceof Error ? err.message : String(err),
        })
    }
    return undefined
}

export function assembleBriefingGitHub(input: {
    owner: string
    repo: string
    branch: string | null
    unpacked: UnpackedGitHubFetches
    openIssues: number
    openIssueList: IssuesAndPrs['openIssueList']
    activePr: BriefingGitHub['activePr']
    config: BriefingConfig
    apiAvailable?: boolean | undefined
}): BriefingGitHub {
    const { unpacked } = input
    const { openPRs, openPrList, allPrs } = unpacked.issuesAndPrs
    const prSummarySource = allPrs ?? openPrList
    const degraded = unpacked.degradedReasons.length > 0
    const noToken = input.apiAvailable === false
    const ciSuppressed =
        noToken ||
        unpacked.ciStatus.ciSuppressed === true ||
        (input.config.workflowCount <= 0 && !input.config.workflowStatusBreakdown)
    const issuesSuppressed = noToken || input.config.issueCount <= 0
    const prsSuppressed =
        noToken || (input.config.prCount <= 0 && !input.config.prStatusBreakdown)
    return {
        repo: `${input.owner}/${input.repo}`,
        branch: input.branch,
        ci: unpacked.ciStatus.status,
        ciName: unpacked.ciStatus.ciName,
        ciUpdatedAt: unpacked.ciStatus.ciUpdatedAt,
        localGitStatus: unpacked.localGitStatus,
        openIssues: input.openIssues,
        openPRs,
        ...(unpacked.issuesAndPrs.issuesCapped === true ? { openIssuesCapped: true } : {}),
        ...(unpacked.issuesAndPrs.prsCapped === true ? { openPRsCapped: true } : {}),
        milestones: unpacked.milestones,
        insights: unpacked.insights,
        openIssueList: input.openIssueList,
        openPrList,
        ...(ciSuppressed ? { ciSuppressed: true } : {}),
        ...(issuesSuppressed ? { issuesSuppressed: true } : {}),
        ...(prsSuppressed ? { prsSuppressed: true } : {}),
        ...(input.activePr !== undefined ? { activePr: input.activePr } : {}),
        ...(input.config.prStatusBreakdown && prSummarySource !== undefined
            ? { prStatusSummary: summarizePrStates(prSummarySource, openPRs) }
            : {}),
        ...(unpacked.ciStatus.workflowSummary !== undefined
            ? { workflowSummary: unpacked.ciStatus.workflowSummary }
            : {}),
        ...(unpacked.copilotReviews !== undefined ? { copilotReviews: unpacked.copilotReviews } : {}),
        ...(degraded ? { degraded: true, degradedReasons: unpacked.degradedReasons } : {}),
    }
}

function summarizePrStates(
    openPrList: { state: string }[],
    openPRs: number,
): { open: number; merged: number; closed: number } {
    return {
        open: openPRs,
        merged: openPrList.filter((pr) => pr.state === 'MERGED').length,
        closed: openPrList.filter((pr) => pr.state === 'CLOSED').length,
    }
}

function logCopilotRejection(settled: PromiseSettledResult<unknown>): void {
    if (settled.status !== 'rejected') return
    logger.debug('Briefing copilot-review-pr fetch failed (partial degradation)', {
        module: 'BRIEFING',
        operation: 'copilot-review-pr',
        error: settled.reason instanceof Error ? settled.reason.message : String(settled.reason),
    })
}

function aggregateCopilotReviewSummaries(
    summaries: readonly { state: string; commentCount: number }[],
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
    prNumber: number,
) => Promise<{ state: string; commentCount: number }>

export function createCopilotSummaryLoader(
    github: GitHubIntegration,
    owner: string,
    repo: string,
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
    loadCopilotSummary?: CopilotSummaryLoader,
): Promise<
    { reviews?: BriefingGitHub['copilotReviews'] | undefined; degraded?: boolean | undefined } | undefined
> {
    try {
        const prefetchedPrs =
            prefetchedPrsPromise !== undefined
                ? await prefetchedPrsPromise.catch((error: unknown) => {
                      logger.debug('Prefetched PRs failed; falling back to direct fetch', {
                          module: 'BRIEFING',
                          operation: 'copilot-reviews',
                          error: error instanceof Error ? error.message : String(error),
                      })
                      return undefined
                  })
                : undefined
        const recentPrs = prefetchedPrs ?? (await github.getPullRequests(owner, repo, 'all', 10))
        const loader = loadCopilotSummary ?? createCopilotSummaryLoader(github, owner, repo)
        const settled = await Promise.allSettled(
            recentPrs.slice(0, 5).map((pr) => loader(pr.number)),
        )
        for (const outcome of settled) logCopilotRejection(outcome)
        const summaries = settled.flatMap((s) => (s.status === 'fulfilled' ? [s.value] : []))
        const aggregated = aggregateCopilotReviewSummaries(summaries)
        const partial = summaries.length < settled.length
        if (aggregated.reviewed === 0) return partial ? { degraded: true } : undefined
        return { reviews: aggregated, ...(partial ? { degraded: true } : {}) }
    } catch (error) {
        logger.debug('Failed to fetch Copilot reviews', {
            module: 'BRIEFING',
            operation: 'copilot-reviews',
            error: sanitizeErrorMessageForResponse(
                error instanceof Error ? error.message : String(error)
            ),
        })
        return { degraded: true }
    }
}
