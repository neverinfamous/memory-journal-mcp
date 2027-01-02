import { logger } from '../../utils/logger.js'
import { sanitizeErrorMessageForResponse } from '../../utils/error-helpers.js'
import type { GitHubClient } from './client.js'
import type {
    GitHubPullRequest,
    GitHubReview,
    GitHubReviewComment,
    CopilotReviewSummary,
} from '../../types/index.js'
import type { PullRequestDetails } from './types.js'
import {
    clampPositiveLimit,
    extractCachedLimitedSlice,
    isCachedGitHubPullRequests,
    isCachedGitHubReviewComments,
    isCachedGitHubReviews,
    isCachedPullRequestDetailsOrNull,
} from './cache-helpers.js'

function normalizeReviewState(state: string): GitHubReview['state'] {
    switch (state) {
        case 'APPROVED':
        case 'CHANGES_REQUESTED':
        case 'COMMENTED':
        case 'DISMISSED':
        case 'PENDING':
            return state
        default:
            return 'COMMENTED'
    }
}

export class PullRequestsManager {
    /** Known Copilot bot logins across PR reviews (`[bot]`) and REST review comments (`Copilot`). */
    private static readonly COPILOT_BOT_PATTERNS: ReadonlySet<string> = new Set([
        'copilot-pull-request-reviewer[bot]',
        'copilot-pull-request-reviewer',
        'github-copilot[bot]',
        'github-copilot',
        'copilot[bot]',
        'copilot',
    ])

    constructor(private client: GitHubClient) {}

    async getPullRequests(
        owner: string,
        repo: string,
        state: 'open' | 'closed' | 'all' = 'open',
        limit = 20,
        abortSignal?: AbortSignal
    ): Promise<GitHubPullRequest[]> {
        if (!this.client.octokit) {
            throw new Error('GitHub API not available')
        }
        if (Number.isFinite(limit) && limit <= 0) return []

        const cappedLimit = clampPositiveLimit(limit, 20, 100)
        const cacheKey = `prs:${owner}:${repo}:${state}`
        const cached = extractCachedLimitedSlice(
            this.client.getCached(cacheKey),
            cappedLimit,
            isCachedGitHubPullRequests
        )
        if (cached !== null) return cached

        try {
            const response = await this.client.octokit.pulls.list({
                owner,
                repo,
                state,
                per_page: cappedLimit,
                sort: 'updated',
                direction: 'desc',
                request: { signal: abortSignal },
            })

            const result = response.data.map((pr) => ({
                number: pr.number,
                title: pr.title,
                url: pr.html_url,
                state: pr.merged_at
                    ? ('MERGED' as const)
                    : pr.state === 'open'
                      ? ('OPEN' as const)
                      : ('CLOSED' as const),
                headRef: pr.head?.ref,
            }))

            this.client.setCache(cacheKey, {
                requestedLimit: cappedLimit,
                items: result,
                exhaustive: response.data.length < cappedLimit,
            })
            return result
        } catch (error) {
            logger.error('Failed to get pull requests', {
                module: 'GitHub',
                error: sanitizeErrorMessageForResponse(
                    error instanceof Error ? error.message : String(error)
                ),
            })
            throw error
        }
    }

    async getPullRequest(
        owner: string,
        repo: string,
        prNumber: number
    ): Promise<PullRequestDetails | null> {
        if (!this.client.octokit) {
            throw new Error('GitHub API not available')
        }

        const cacheKey = `pr:${owner}:${repo}:${String(prNumber)}`
        const cached = this.client.getCached(cacheKey)
        if (isCachedPullRequestDetailsOrNull(cached)) return cached

        try {
            const response = await this.client.octokit.pulls.get({
                owner,
                repo,
                pull_number: prNumber,
            })

            const pr = response.data

            const details: PullRequestDetails = {
                number: pr.number,
                nodeId: pr.node_id,
                title: pr.title,
                url: pr.html_url,
                state: pr.merged_at ? 'MERGED' : pr.state === 'open' ? 'OPEN' : 'CLOSED',
                body: pr.body ?? '',
                draft: pr.draft ?? false,
                headBranch: pr.head.ref,
                baseBranch: pr.base.ref,
                author: pr.user?.login ?? 'unknown',
                createdAt: pr.created_at,
                updatedAt: pr.updated_at,
                mergedAt: pr.merged_at,
                closedAt: pr.closed_at,
                additions: pr.additions,
                deletions: pr.deletions,
                changedFiles: pr.changed_files,
            }

            this.client.setCache(cacheKey, details)
            return details
        } catch (error) {
            if (error instanceof Error && 'status' in error && error.status === 404) {
                // [SIDE-EFFECT] Negative-caches 404 responses as null for CACHE_TTL_MS.
                this.client.setCache(cacheKey, null)
                return null
            }
            logger.error('Failed to get PR details', {
                module: 'GitHub',
                entityId: prNumber,
                error: sanitizeErrorMessageForResponse(
                    error instanceof Error ? error.message : String(error)
                ),
            })
            throw error
        }
    }

    private static isCopilotAuthor(login: string, userType?: string | null): boolean {
        // [BOUNDARY] Reject non-'bot' `userType` values so human logins matching `COPILOT_BOT_PATTERNS` are not misclassified.
        if (userType !== undefined && userType !== null && userType.toLowerCase() !== 'bot') {
            return false
        }
        return PullRequestsManager.COPILOT_BOT_PATTERNS.has(login.toLowerCase())
    }

    async getReviews(owner: string, repo: string, prNumber: number): Promise<GitHubReview[]> {
        if (!this.client.octokit) throw new Error('GitHub API not available')

        const cacheKey = `reviews:${owner}:${repo}:${String(prNumber)}`
        const cached = this.client.getCached(cacheKey)
        if (isCachedGitHubReviews(cached)) return cached

        try {
            const response = await this.client.octokit.rest.pulls.listReviews({
                owner,
                repo,
                pull_number: prNumber,
                per_page: 100,
            })

            const reviews: GitHubReview[] = response.data.map((r) => ({
                id: r.id,
                author: r.user?.login ?? 'unknown',
                state: normalizeReviewState(r.state),
                body: r.body ?? '',
                submittedAt: r.submitted_at ?? new Date().toISOString(),
                isCopilot: PullRequestsManager.isCopilotAuthor(
                    r.user?.login ?? '',
                    r.user?.type
                ),
            }))

            this.client.setCache(cacheKey, reviews)
            return reviews
        } catch (error) {
            logger.error('Failed to get PR reviews', {
                module: 'GitHub',
                entityId: prNumber,
                error: sanitizeErrorMessageForResponse(
                    error instanceof Error ? error.message : String(error)
                ),
            })
            throw error
        }
    }

    async getReviewComments(
        owner: string,
        repo: string,
        prNumber: number
    ): Promise<GitHubReviewComment[]> {
        if (!this.client.octokit) throw new Error('GitHub API not available')

        const cacheKey = `review-comments:${owner}:${repo}:${String(prNumber)}`
        const cached = this.client.getCached(cacheKey)
        if (isCachedGitHubReviewComments(cached)) return cached

        try {
            const response = await this.client.octokit.rest.pulls.listReviewComments({
                owner,
                repo,
                pull_number: prNumber,
                per_page: 100,
            })

            const comments: GitHubReviewComment[] = response.data.map((c) => ({
                id: c.id,
                author: c.user?.login ?? 'unknown',
                body: c.body ?? '',
                path: c.path,
                line: c.line ?? c.original_line ?? null,
                side: c.side ?? 'RIGHT',
                createdAt: c.created_at,
                isCopilot: PullRequestsManager.isCopilotAuthor(
                    c.user?.login ?? '',
                    c.user?.type
                ),
            }))

            this.client.setCache(cacheKey, comments)
            return comments
        } catch (error) {
            logger.error('Failed to get review comments', {
                module: 'GitHub',
                entityId: prNumber,
                error: sanitizeErrorMessageForResponse(
                    error instanceof Error ? error.message : String(error)
                ),
            })
            throw error
        }
    }

    async getCopilotReviewSummary(
        owner: string,
        repo: string,
        prNumber: number
    ): Promise<CopilotReviewSummary> {
        const [reviews, comments] = await Promise.all([
            this.getReviews(owner, repo, prNumber),
            this.getReviewComments(owner, repo, prNumber),
        ])
        if (reviews.length >= 100) {
            logger.warning('PR reviews reached single-page cap (100); Copilot review summary may be truncated', {
                module: 'GitHub',
                entityId: prNumber,
            })
        }
        if (comments.length >= 100) {
            logger.warning('PR review comments reached single-page cap (100); Copilot review summary may be truncated', {
                module: 'GitHub',
                entityId: prNumber,
            })
        }

        const copilotReviews = reviews.filter((r) => r.isCopilot)
        const copilotComments = comments.filter((c) => c.isCopilot)

        let state: CopilotReviewSummary['state'] = 'none'
        if (copilotReviews.length > 0) {
            const latest = copilotReviews[copilotReviews.length - 1]
            if (latest !== undefined) {
                if (latest.state === 'APPROVED') state = 'approved'
                else if (latest.state === 'CHANGES_REQUESTED') state = 'changes_requested'
                else if (latest.state === 'COMMENTED') state = 'commented'
                else if (copilotComments.length > 0) state = 'commented'
            }
        } else if (copilotComments.length > 0) {
            state = 'commented'
        }

        const truncated = reviews.length >= 100 || comments.length >= 100
        return {
            prNumber,
            state,
            commentCount: copilotComments.length,
            comments: copilotComments,
            ...(truncated ? { truncated: true } : {}),
        }
    }
}
