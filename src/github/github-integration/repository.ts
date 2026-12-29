import { logger } from '../../utils/logger.js'
import { sanitizeErrorMessageForResponse } from '../../utils/error-helpers.js'
import { sanitizeRemoteUrl } from '../../utils/security-utils.js'
import type { GitHubClient } from './client.js'
import type { RepoInfo, LocalGitStatus } from './types.js'
import type { GitHubWorkflowRun } from '../../types/index.js'
import {
    clampPositiveLimit,
    extractCachedLimitedSlice,
    isCachedRepoInfo,
    isCachedWorkflowRuns,
} from './cache-helpers.js'

function normalizeWorkflowStatus(status: string | null): GitHubWorkflowRun['status'] {
    switch (status) {
        case 'queued':
        case 'in_progress':
        case 'completed':
            return status
        case null:
        default:
            return 'completed'
    }
}

function normalizeWorkflowConclusion(conclusion: string | null): GitHubWorkflowRun['conclusion'] {
    switch (conclusion) {
        case 'success':
        case 'failure':
        case 'cancelled':
        case 'skipped':
        case null:
            return conclusion
        default:
            return null
    }
}

const RESOLVES_ISSUE_PATTERN = /\b(?:fix|fixes|resolve|resolves|close|closes)\s+#(\d+)\b/gi

/** Extract unique issue numbers referenced by "fixes #N"-style keywords in commit messages. */
function extractResolvedIssueNumbers(messages: string[]): number[] {
    const seen = new Set<number>()
    for (const message of messages) {
        if (!message.includes('#')) continue
        for (const match of message.matchAll(RESOLVES_ISSUE_PATTERN)) {
            const num = parseInt(match[1] ?? '', 10)
            if (Number.isSafeInteger(num) && num > 0) {
                seen.add(num)
            }
        }
    }
    return [...seen]
}

export class RepositoryManager {
    constructor(private client: GitHubClient) {}

    async getRepoInfo(): Promise<RepoInfo> {
        const cached = this.getCachedRepoInfo()
        if (cached) return cached
        if (this.client.localGitDisabled || this.client.git === null) {
            return { owner: null, repo: null, branch: null, remoteUrl: null }
        }

        try {
            const [branchSettled, remotesSettled] = await Promise.allSettled([
                this.client.git.branch(),
                this.client.git.getRemotes(true),
            ])
            if (branchSettled.status === 'rejected') throw branchSettled.reason
            if (remotesSettled.status === 'rejected') throw remotesSettled.reason
            const branchResult = branchSettled.value
            const remotes = remotesSettled.value
            const branch = branchResult.current || null
            const origin = remotes.find((r) => r.name === 'origin')
            const fetchRef = origin?.refs?.fetch
            const remoteUrl = sanitizeRemoteUrl(fetchRef !== undefined && fetchRef !== '' ? fetchRef : null)

            const { owner, repo } = this.parseRemoteUrl(remoteUrl)

            const repoInfo = { owner, repo, branch, remoteUrl }
            this.client.setCache('repoInfo', repoInfo)
            return repoInfo
        } catch (error) {
            logger.debug('Failed to get repo info (may not be a git repo)', {
                module: 'GitHub',
                error: error instanceof Error ? error.message : String(error),
            })
            const emptyRepoInfo: RepoInfo = { owner: null, repo: null, branch: null, remoteUrl: null }
            // [SIDE-EFFECT] Negative-caches empty RepoInfo on any git failure for CACHE_TTL_MS (5 min).
            this.client.setCache('repoInfo', emptyRepoInfo)
            return emptyRepoInfo
        }
    }

    getCachedRepoInfo(): RepoInfo | null {
        const cached = this.client.getCached('repoInfo')
        return isCachedRepoInfo(cached) ? cached : null
    }

    setCachedRepoInfo(info: RepoInfo): void {
        this.client.setCache('repoInfo', { ...info, remoteUrl: sanitizeRemoteUrl(info.remoteUrl) })
    }

    private parseRemoteUrl(remoteUrl: string | null): {
        owner: string | null
        repo: string | null
    } {
        if (!remoteUrl) return { owner: null, repo: null }

        if (remoteUrl.startsWith('git@github.com:')) {
            const pathPart = remoteUrl.replace('git@github.com:', '').replace(/\.git$/i, '')
            const parts = pathPart.split('/')
            if (parts.length === 2 && parts[0] && parts[1]) {
                return { owner: parts[0], repo: parts[1] }
            }
        }

        try {
            const url = new URL(remoteUrl)
            if (url.hostname === 'github.com' || url.hostname === 'www.github.com') {
                const path = url.pathname.replace(/\.git$/i, '').replace(/^\//, '')
                const parts = path.split('/')
                if (parts.length === 2 && parts[0] && parts[1]) {
                    return { owner: parts[0], repo: parts[1] }
                }
            }
        } catch (parseError) {
            logger.debug('Remote URL is not a parseable URL', {
                module: 'GitHub',
                error: parseError instanceof Error ? parseError.message : String(parseError),
            })
        }

        return { owner: null, repo: null }
    }

    async getWorkflowRuns(
        owner: string,
        repo: string,
        limit = 10,
        abortSignal?: AbortSignal
    ): Promise<GitHubWorkflowRun[]> {
        if (!this.client.octokit) {
            logger.debug('GitHub API not available - no token', { module: 'GitHub' })
            throw new Error('GitHub API not available')
        }
        if (Number.isFinite(limit) && limit <= 0) return []

        const cappedLimit = clampPositiveLimit(limit, 10, 100)
        const cacheKey = `workflows:${owner}:${repo}`
        const cached = extractCachedLimitedSlice(
            this.client.getCached(cacheKey),
            cappedLimit,
            isCachedWorkflowRuns
        )
        if (cached !== null) return cached

        try {
            const response = await this.client.octokit.rest.actions.listWorkflowRunsForRepo({
                owner,
                repo,
                per_page: cappedLimit,
                request: { signal: abortSignal },
            })

            const result = response.data.workflow_runs.slice(0, cappedLimit).map((run) => ({
                id: run.id,
                name: run.name ?? 'Unknown Workflow',
                status: normalizeWorkflowStatus(run.status),
                conclusion: normalizeWorkflowConclusion(run.conclusion),
                url: run.html_url,
                headBranch: run.head_branch ?? '',
                headSha: run.head_sha,
                createdAt: run.created_at,
                updatedAt: run.updated_at,
            }))

            this.client.setCache(cacheKey, {
                requestedLimit: cappedLimit,
                items: result,
                exhaustive: response.data.workflow_runs.length < cappedLimit,
            })
            return result
        } catch (error) {
            logger.error('Failed to get workflow runs', {
                module: 'GitHub',
                error: sanitizeErrorMessageForResponse(
                    error instanceof Error ? error.message : String(error)
                ),
            })
            throw error
        }
    }

    async getLocalGitStatus(options?: { includeResolvedIssues?: boolean }): Promise<LocalGitStatus> {
        if (this.client.localGitDisabled || this.client.git === null) {
            return {
                modified: 0,
                untracked: 0,
                isClean: false,
                error: 'Local git status is disabled on network transport without an absolute working directory.',
            }
        }
        try {
            const includeResolved = options?.includeResolvedIssues ?? true
            const [statusSettled, logSettled] = await Promise.allSettled([
                this.client.git.status(),
                includeResolved ? this.client.git.log({ maxCount: 50 }) : Promise.resolve(null),
            ])
            if (statusSettled.status === 'rejected') {
                throw statusSettled.reason
            }
            const status = statusSettled.value
            const resolvedIssues: number[] = []

            if (logSettled.status === 'fulfilled') {
                if (logSettled.value !== null) {
                    resolvedIssues.push(...extractResolvedIssueNumbers(logSettled.value.all.map((c) => c.message)))
                }
            } else {
                logger.debug('Failed to parse git log for resolved issues', {
                    module: 'GitHub',
                    error: logSettled.reason instanceof Error ? logSettled.reason.message : String(logSettled.reason),
                })
            }

            const normalizePath = (p: string): string =>
                p.replace(/\\/g, '/').replace(/^\.\//, '')
            const trackedChanges = new Set<string>(
                [
                    ...(status.modified ?? []),
                    ...(status.created ?? []),
                    ...(status.deleted ?? []),
                    ...(status.staged ?? []),
                    ...(status.conflicted ?? []),
                    ...(status.renamed ?? []).map((r) => r.to),
                ]
                    .map(normalizePath)
                    .filter(Boolean)
            )
            const dirtyPathSet = new Set<string>([
                ...trackedChanges,
                ...(status.renamed ?? []).map((r) => normalizePath(r.from)).filter(Boolean),
            ])
            const dirtyPaths = [...dirtyPathSet].slice(0, 20)
            return {
                branch: status.current !== null && status.current !== '' ? status.current : null,
                modified: trackedChanges.size,
                untracked: status.not_added?.length ?? 0,
                isClean: status.isClean(),
                ...(status.ahead > 0 ? { ahead: status.ahead } : {}),
                ...(status.behind > 0 ? { behind: status.behind } : {}),
                ...(dirtyPaths.length > 0 ? { dirtyPaths } : {}),
                resolvedIssues,
            }
        } catch (error) {
            logger.debug('Failed to get local git status', {
                module: 'GitHub',
                error: error instanceof Error ? error.message : String(error),
            })
            return {
                modified: 0,
                untracked: 0,
                isClean: false,
                error: sanitizeErrorMessageForResponse(
                    error instanceof Error ? error.message : String(error)
                ),
            }
        }
    }
}
