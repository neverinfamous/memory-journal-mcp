import { logger } from '../../utils/logger.js'
import { sanitizeErrorForLogging } from '../../utils/security-utils.js'
import { isRecord } from '../../utils/type-guards.js'
import type { GitHubClient } from './client.js'
import type { GitHubIssue } from '../../types/index.js'
import type { IssueDetails } from './types.js'
import {
    clampPositiveLimit,
    extractCachedLimitedSlice,
    isCachedGitHubIssues,
    isCachedIssueComments,
    isCachedIssueDetailsOrNull,
} from './cache-helpers.js'

export interface IssueOrPrSummary {
    kind: 'issue' | 'pull_request'
    title: string
    state: 'OPEN' | 'CLOSED' | 'MERGED'
    milestone?: { number: number; title: string } | undefined
}

function isCachedIssueOrPrSummaryOrNull(
    value: unknown
): value is IssueOrPrSummary | null {
    if (value === null) return true
    if (!isRecord(value)) return false
    return (
        (value['kind'] === 'issue' || value['kind'] === 'pull_request') &&
        typeof value['title'] === 'string' &&
        (value['state'] === 'OPEN' || value['state'] === 'CLOSED' || value['state'] === 'MERGED')
    )
}

export class IssuesManager {
    constructor(private client: GitHubClient) {}

    async getIssues(
        owner: string,
        repo: string,
        state: 'open' | 'closed' | 'all' = 'open',
        limit = 20,
        abortSignal?: AbortSignal
    ): Promise<GitHubIssue[]> {
        if (!this.client.octokit) {
            throw new Error('GitHub API not available')
        }
        if (Number.isFinite(limit) && limit <= 0) return []

        const cappedLimit = clampPositiveLimit(limit, 20, 100)
        const cacheKey = `issues:${owner}:${repo}:${state}`
        const cached = extractCachedLimitedSlice(
            this.client.getCached(cacheKey),
            cappedLimit,
            isCachedGitHubIssues
        )
        if (cached !== null) return cached

        try {
            const perPage = 100
            // [INVARIANT] GitHub /issues mixes PRs with issues; cap at 300 raw items and store exhaustive=false with result.length so partial results never satisfy larger limits.
            const maxPages = 3
            const collected: GitHubIssue[] = []
            let exhaustive = false
            for (let page = 1; page <= maxPages; page++) {
                // eslint-disable-next-line no-await-in-loop -- Bounded pagination stops once cappedLimit non-PR issues are collected
                const response = await this.client.octokit.issues.listForRepo({
                    owner,
                    repo,
                    state,
                    per_page: perPage,
                    page,
                    sort: 'updated',
                    direction: 'desc',
                    request: { signal: abortSignal },
                })
                for (const issue of response.data) {
                    if (issue.pull_request) continue
                    collected.push({
                        number: issue.number,
                        title: issue.title,
                        url: issue.html_url,
                        state: issue.state === 'open' ? ('OPEN' as const) : ('CLOSED' as const),
                        milestone: issue.milestone
                            ? {
                                  number: issue.milestone.number,
                                  title: issue.milestone.title,
                              }
                            : null,
                    })
                    if (collected.length >= cappedLimit) break
                }
                if (response.data.length < perPage) {
                    exhaustive = true
                    break
                }
                if (collected.length >= cappedLimit) break
            }

            const result = collected.slice(0, cappedLimit)
            this.client.setCache(cacheKey, {
                requestedLimit: exhaustive || result.length >= cappedLimit ? cappedLimit : result.length,
                items: result,
                exhaustive,
            })
            return result
        } catch (error) {
            logger.error('Failed to get issues', {
                module: 'GitHub',
                error: sanitizeErrorForLogging(error instanceof Error ? error.message : String(error)),
            })
            throw error
        }
    }

    async getIssue(owner: string, repo: string, issueNumber: number): Promise<IssueDetails | null> {
        if (!this.client.octokit) {
            throw new Error('GitHub API not available')
        }

        const cacheKey = `issue:${owner}:${repo}:${String(issueNumber)}`
        const cached = this.client.getCached(cacheKey)
        if (isCachedIssueDetailsOrNull(cached)) return cached

        try {
            const response = await this.client.octokit.issues.get({
                owner,
                repo,
                issue_number: issueNumber,
            })

            const issue = response.data

            if (issue.pull_request) {
                this.client.setCache(cacheKey, null)
                return null
            }

            const details: IssueDetails = {
                number: issue.number,
                title: issue.title,
                url: issue.html_url,
                state: issue.state === 'open' ? 'OPEN' : 'CLOSED',
                nodeId: issue.node_id,
                body: issue.body ?? '',
                labels: issue.labels.map((l) => (typeof l === 'string' ? l : (l.name ?? ''))),
                assignees: issue.assignees?.map((a) => a.login) ?? [],
                createdAt: issue.created_at,
                updatedAt: issue.updated_at,
                closedAt: issue.closed_at,
                commentsCount: issue.comments,
                milestone: issue.milestone
                    ? { number: issue.milestone.number, title: issue.milestone.title }
                    : null,
            }

            this.client.setCache(cacheKey, details)
            return details
        } catch (error) {
            if (error instanceof Error && 'status' in error && error.status === 404) {
                this.client.setCache(cacheKey, null)
                return null
            }
            logger.error('Failed to get issue details', {
                module: 'GitHub',
                entityId: issueNumber,
                error: sanitizeErrorForLogging(error instanceof Error ? error.message : String(error)),
            })
            throw error
        }
    }

    async getIssueOrPrSummary(
        owner: string,
        repo: string,
        issueNumber: number
    ): Promise<IssueOrPrSummary | null> {
        if (!this.client.octokit) {
            throw new Error('GitHub API not available')
        }

        const cacheKey = `issue_or_pr:${owner}:${repo}:${String(issueNumber)}`
        const cached = this.client.getCached(cacheKey)
        if (isCachedIssueOrPrSummaryOrNull(cached)) return cached

        try {
            const response = await this.client.octokit.issues.get({
                owner,
                repo,
                issue_number: issueNumber,
            })

            const issue = response.data
            const isPr = Boolean(issue.pull_request)
            const hasMergedAt =
                isPr &&
                isRecord(issue.pull_request) &&
                typeof issue.pull_request['merged_at'] === 'string' &&
                issue.pull_request['merged_at'].length > 0
            const state: IssueOrPrSummary['state'] = hasMergedAt
                ? 'MERGED'
                : issue.state === 'open'
                  ? 'OPEN'
                  : 'CLOSED'
            const milestone = issue.milestone
                ? { number: issue.milestone.number, title: issue.milestone.title }
                : undefined
            const summary: IssueOrPrSummary = {
                kind: isPr ? 'pull_request' : 'issue',
                title: issue.title,
                state,
                ...(milestone !== undefined ? { milestone } : {}),
            }
            this.client.setCache(cacheKey, summary)
            return summary
        } catch (error) {
            if (error instanceof Error && 'status' in error && error.status === 404) {
                this.client.setCache(cacheKey, null)
                return null
            }
            logger.error('Failed to get issue/PR summary', {
                module: 'GitHub',
                entityId: issueNumber,
                error: sanitizeErrorForLogging(error instanceof Error ? error.message : String(error)),
            })
            throw error
        }
    }

    async getIssueComments(
        owner: string,
        repo: string,
        issueNumber: number,
        limit = 30
    ): Promise<{ author: string; body: string; createdAt: string }[]> {
        if (Number.isFinite(limit) && limit <= 0) return []
        const cappedLimit = clampPositiveLimit(limit, 30, 100)
        if (!this.client.octokit) {
            throw new Error('GitHub API not available')
        }

        const cacheKey = `issue-comments:${owner}:${repo}:${String(issueNumber)}`
        const cached = extractCachedLimitedSlice(
            this.client.getCached(cacheKey),
            cappedLimit,
            isCachedIssueComments
        )
        if (cached !== null) return cached

        try {
            const perPage = Math.min(Math.max(1, cappedLimit), 100)
            const response = await this.client.octokit.issues.listComments({
                owner,
                repo,
                issue_number: issueNumber,
                per_page: perPage,
                sort: 'created',
                direction: 'asc',
            })

            const comments = response.data.slice(0, perPage).map((comment) => ({
                author: comment.user?.login ?? 'unknown',
                body: comment.body ?? '',
                createdAt: comment.created_at,
            }))

            this.client.setCache(cacheKey, {
                requestedLimit: perPage,
                items: comments,
                exhaustive: response.data.length < perPage,
            })
            return comments
        } catch (error) {
            logger.error('Failed to get issue comments', {
                module: 'GitHub',
                entityId: issueNumber,
                error: sanitizeErrorForLogging(error instanceof Error ? error.message : String(error)),
            })
            throw error
        }
    }

    async createIssue(
        owner: string,
        repo: string,
        title: string,
        body?: string,
        labels?: string[],
        assignees?: string[],
        milestone?: number
    ): Promise<{ number: number; url: string; title: string; nodeId: string }> {
        if (!this.client.octokit) {
            logger.error('Cannot create issue: GitHub API not available', { module: 'GitHub' })
            throw new Error('GitHub API not available')
        }

        try {
            const response = await this.client.octokit.issues.create({
                owner,
                repo,
                title,
                body,
                labels,
                assignees,
                milestone,
            })

            logger.info('Created GitHub issue', {
                module: 'GitHub',
                entityId: response.data.number,
                context: { title, owner, repo },
            })

            return {
                number: response.data.number,
                url: response.data.html_url,
                title: response.data.title,
                nodeId: response.data.node_id,
            }
        } catch (error) {
            logger.error('Failed to create issue', {
                module: 'GitHub',
                error: sanitizeErrorForLogging(error instanceof Error ? error.message : String(error)),
                context: { title, owner, repo },
            })
            throw error
        } finally {
            this.client.invalidateCache(`issues:${owner}:${repo}`)
            if (milestone !== undefined) {
                this.client.invalidateCache(`milestones:${owner}:${repo}`)
                this.client.invalidateCache(`milestone:${owner}:${repo}:${String(milestone)}`)
            }
            this.client.invalidateCache('context:')
        }
    }

    async closeIssue(
        owner: string,
        repo: string,
        issueNumber: number,
        comment?: string
    ): Promise<{ success: boolean; url: string }> {
        if (!this.client.octokit) {
            logger.error('Cannot close issue: GitHub API not available', { module: 'GitHub' })
            throw new Error('GitHub API not available')
        }

        try {
            if (comment) {
                await this.client.octokit.issues.createComment({
                    owner,
                    repo,
                    issue_number: issueNumber,
                    body: comment,
                })
            }

            const response = await this.client.octokit.issues.update({
                owner,
                repo,
                issue_number: issueNumber,
                state: 'closed',
            })

            logger.info('Closed GitHub issue', {
                module: 'GitHub',
                entityId: issueNumber,
                context: { owner, repo, hadComment: !!comment },
            })

            return {
                success: true,
                url: response.data.html_url,
            }
        } catch (error) {
            logger.error('Failed to close issue', {
                module: 'GitHub',
                entityId: issueNumber,
                error: sanitizeErrorForLogging(error instanceof Error ? error.message : String(error)),
            })
            throw error
        } finally {
            this.client.invalidateCache(`issues:${owner}:${repo}`)
            this.client.invalidateCache(`issue:${owner}:${repo}:${String(issueNumber)}`)
            this.client.invalidateCache(`issue_or_pr:${owner}:${repo}:${String(issueNumber)}`)
            this.client.invalidateCache(
                `issue-comments:${owner}:${repo}:${String(issueNumber)}`
            )
            this.client.invalidateCache(`milestones:${owner}:${repo}`)
            this.client.invalidateCache(`milestone:${owner}:${repo}`)
            this.client.invalidateCache('context:')
        }
    }
}
