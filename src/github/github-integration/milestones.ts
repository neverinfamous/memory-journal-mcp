import { logger } from '../../utils/logger.js'
import { sanitizeErrorMessageForResponse } from '../../utils/error-helpers.js'
import type { GitHubClient } from './client.js'
import type { GitHubMilestone } from '../../types/index.js'
import {
    clampPositiveLimit,
    extractCachedLimitedSlice,
    isCachedGitHubMilestoneOrNull,
    isCachedGitHubMilestones,
} from './cache-helpers.js'

interface RawGitHubMilestone {
    number: number
    title: string
    description?: string | null
    state: string
    html_url: string
    due_on?: string | null
    open_issues: number
    closed_issues: number
    created_at: string
    updated_at: string
    creator?: { login: string } | null
}

function mapGitHubMilestone(ms: RawGitHubMilestone): GitHubMilestone {
    return {
        number: ms.number,
        title: ms.title,
        description: ms.description ?? null,
        state: ms.state === 'open' ? 'open' : 'closed',
        url: ms.html_url,
        dueOn: ms.due_on ?? null,
        openIssues: ms.open_issues,
        closedIssues: ms.closed_issues,
        createdAt: ms.created_at,
        updatedAt: ms.updated_at,
        creator: ms.creator?.login ?? null,
    }
}

export class MilestonesManager {
    constructor(private client: GitHubClient) {}

    async getMilestones(
        owner: string,
        repo: string,
        state: 'open' | 'closed' | 'all' = 'open',
        limit = 20,
        abortSignal?: AbortSignal
    ): Promise<GitHubMilestone[]> {
        if (!this.client.octokit) {
            throw new Error('GitHub API not available')
        }
        if (Number.isFinite(limit) && limit <= 0) return []

        const cappedLimit = clampPositiveLimit(limit, 20, 100)
        const cacheKey = `milestones:${owner}:${repo}:${state}`
        const cached = extractCachedLimitedSlice(
            this.client.getCached(cacheKey),
            cappedLimit,
            isCachedGitHubMilestones
        )
        if (cached !== null) return cached

        try {
            const response = await this.client.octokit.issues.listMilestones({
                owner,
                repo,
                state,
                per_page: cappedLimit,
                sort: 'due_on',
                direction: 'asc',
                request: { signal: abortSignal },
            })

            const result = response.data.map((ms) => mapGitHubMilestone(ms))

            this.client.setCache(cacheKey, {
                requestedLimit: cappedLimit,
                items: result,
                exhaustive: response.data.length < cappedLimit,
            })
            return result
        } catch (error) {
            logger.error('Failed to get milestones', {
                module: 'GitHub',
                error: sanitizeErrorMessageForResponse(
                    error instanceof Error ? error.message : String(error)
                ),
            })
            throw error
        }
    }

    async getMilestone(
        owner: string,
        repo: string,
        milestoneNumber: number
    ): Promise<GitHubMilestone | null> {
        if (!this.client.octokit) {
            throw new Error('GitHub API not available')
        }

        const cacheKey = `milestone:${owner}:${repo}:${String(milestoneNumber)}`
        const cached = this.client.getCached(cacheKey)
        if (isCachedGitHubMilestoneOrNull(cached)) return cached

        try {
            const response = await this.client.octokit.issues.getMilestone({
                owner,
                repo,
                milestone_number: milestoneNumber,
            })

            const milestone = mapGitHubMilestone(response.data)

            this.client.setCache(cacheKey, milestone)
            return milestone
        } catch (error) {
            if (error instanceof Error && 'status' in error && error.status === 404) {
                // [SIDE-EFFECT] Negative-caches 404 responses as null for CACHE_TTL_MS.
                this.client.setCache(cacheKey, null)
                return null
            }
            logger.error('Failed to get milestone', {
                module: 'GitHub',
                entityId: milestoneNumber,
                error: sanitizeErrorMessageForResponse(
                    error instanceof Error ? error.message : String(error)
                ),
            })
            throw error
        }
    }

    async createMilestone(
        owner: string,
        repo: string,
        title: string,
        description?: string,
        dueOn?: string
    ): Promise<GitHubMilestone> {
        if (!this.client.octokit) {
            logger.error('Cannot create milestone: GitHub API not available', {
                module: 'GitHub',
            })
            throw new Error('GitHub API not available')
        }

        try {
            const response = await this.client.octokit.issues.createMilestone({
                owner,
                repo,
                title,
                description,
                due_on: dueOn,
            })

            const ms = response.data

            logger.info('Created GitHub milestone', {
                module: 'GitHub',
                entityId: ms.number,
                context: { title, owner, repo },
            })

            return mapGitHubMilestone(ms)
        } catch (error) {
            logger.error('Failed to create milestone', {
                module: 'GitHub',
                error: sanitizeErrorMessageForResponse(
                    error instanceof Error ? error.message : String(error)
                ),
                context: { title, owner, repo },
            })
            throw error
        } finally {
            this.client.invalidateCache(`milestones:${owner}:${repo}`)
            this.client.invalidateCache('context:')
        }
    }

    async updateMilestone(
        owner: string,
        repo: string,
        milestoneNumber: number,
        updates: {
            title?: string | undefined
            description?: string | undefined
            dueOn?: string | null | undefined
            state?: 'open' | 'closed' | undefined
        }
    ): Promise<GitHubMilestone | null> {
        if (!this.client.octokit) {
            logger.error('Cannot update milestone: GitHub API not available', {
                module: 'GitHub',
            })
            throw new Error('GitHub API not available')
        }

        try {
            const response = await this.client.octokit.issues.updateMilestone({
                owner,
                repo,
                milestone_number: milestoneNumber,
                title: updates.title,
                description: updates.description,
                // GitHub accepts `due_on: null` to clear the due date.
                due_on: updates.dueOn === null ? null : updates.dueOn,
                state: updates.state,
            })

            const ms = response.data

            logger.info('Updated GitHub milestone', {
                module: 'GitHub',
                entityId: milestoneNumber,
                context: { owner, repo, updates: Object.keys(updates) },
            })

            return mapGitHubMilestone(ms)
        } catch (error) {
            if (error instanceof Error && 'status' in error && error.status === 404) {
                return null
            }
            logger.error('Failed to update milestone', {
                module: 'GitHub',
                entityId: milestoneNumber,
                error: sanitizeErrorMessageForResponse(
                    error instanceof Error ? error.message : String(error)
                ),
            })
            throw error
        } finally {
            this.client.invalidateCache(`milestones:${owner}:${repo}`)
            this.client.invalidateCache(`milestone:${owner}:${repo}:${String(milestoneNumber)}`)
            this.client.invalidateCache('context:')
        }
    }

    async deleteMilestone(
        owner: string,
        repo: string,
        milestoneNumber: number
    ): Promise<{ success: boolean; error?: string }> {
        if (!this.client.octokit) {
            return { success: false, error: 'GitHub API not available' }
        }

        try {
            await this.client.octokit.issues.deleteMilestone({
                owner,
                repo,
                milestone_number: milestoneNumber,
            })

            logger.info('Deleted GitHub milestone', {
                module: 'GitHub',
                entityId: milestoneNumber,
                context: { owner, repo },
            })

            return { success: true }
        } catch (error) {
            const errorMessage = sanitizeErrorMessageForResponse(
                error instanceof Error ? error.message : String(error)
            )
            logger.error('Failed to delete milestone', {
                module: 'GitHub',
                entityId: milestoneNumber,
                error: errorMessage,
            })
            return { success: false, error: errorMessage }
        } finally {
            this.client.invalidateCache(`milestones:${owner}:${repo}`)
            this.client.invalidateCache(`milestone:${owner}:${repo}:${String(milestoneNumber)}`)
            this.client.invalidateCache('context:')
        }
    }
}
