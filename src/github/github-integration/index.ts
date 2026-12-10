import type { RepoInfo, IssueDetails, PullRequestDetails, LocalGitStatus, RateLimitSnapshot, GitHubRateLimitResponse } from './types.js'
import { GitHubClient } from './client.js'
import { IssuesManager, type IssueOrPrSummary } from './issues.js'
import { PullRequestsManager } from './pull-requests.js'
import { ProjectsManager } from './projects.js'
import { MilestonesManager } from './milestones.js'
import { InsightsManager } from './insights.js'
import { RepositoryManager } from './repository.js'
import {
    isCachedProjectContext,
    isGitHubRateLimitResponse,
} from './cache-helpers.js'
import type {
    GitHubIssue,
    GitHubMilestone,
    GitHubPullRequest,
    GitHubReview,
    GitHubReviewComment,
    GitHubWorkflowRun,
    CopilotReviewSummary,
    ProjectContext,
    KanbanBoard,
    CreateGitHubProjectOptions,
    RepoStats,
    TrafficData,
    TrafficReferrer,
    PopularPath,
} from '../../types/index.js'
import type { CreateProjectResult } from './project-create.js'

export type { RepoInfo, IssueDetails, PullRequestDetails }

import { createHash } from 'node:crypto'
import * as path from 'node:path'
import type { ServerRuntime } from '../../utils/maintenance-lock.js'
import { logger } from '../../utils/logger.js'

/**
 * Factory method for creating a GitHubIntegration instance.
 * Pools instances by normalized working directory and a 12-char SHA-256 prefix
 * of `effectiveToken` on ServerRuntime to prevent state bleed and cross-project coupling.
 */
export function getGitHubIntegration(
    workingDir = '.',
    runtime?: ServerRuntime,
    token?: string
): GitHubIntegration {
    const resolvedDir = path.resolve(workingDir === '.' ? process.cwd() : workingDir)
    const normalizedDir = process.platform === 'win32' ? resolvedDir.toLowerCase() : resolvedDir

    const effectiveToken = token !== undefined && token !== '' ? token : process.env['GITHUB_TOKEN']

    // Support instance-scoped runtime pools for multi-tenant isolation
    if (runtime) {
        runtime.githubClientPool ??= new Map<string, GitHubIntegration>()
        const cacheKey =
            effectiveToken !== undefined && effectiveToken !== ''
                ? `${normalizedDir}:${createHash('sha256').update(effectiveToken).digest('hex').substring(0, 12)}`
                : normalizedDir
        let instance = runtime.githubClientPool.get(cacheKey)
        if (!instance) {
            instance = new GitHubIntegration(resolvedDir, effectiveToken)
            runtime.githubClientPool.set(cacheKey, instance)
        }
        return instance
    }

    // Fallback to non-pooled transient instances if no runtime is provided
    return new GitHubIntegration(resolvedDir, effectiveToken)
}

/**
 * GitHubIntegration - Handles GitHub API and local git operations
 * Uses composition over sub-modules to maintain the exact same API surface.
 */
export class GitHubIntegration {
    private client: GitHubClient
    private issuesManager: IssuesManager
    private pullRequestsManager: PullRequestsManager
    private projectsManager: ProjectsManager
    private milestonesManager: MilestonesManager
    private insightsManager: InsightsManager
    private repositoryManager: RepositoryManager

    constructor(workingDir = '.', token?: string) {
        this.client = new GitHubClient(workingDir, token)
        this.issuesManager = new IssuesManager(this.client)
        this.pullRequestsManager = new PullRequestsManager(this.client)
        this.projectsManager = new ProjectsManager(this.client)
        this.milestonesManager = new MilestonesManager(this.client)
        this.insightsManager = new InsightsManager(this.client)
        this.repositoryManager = new RepositoryManager(this.client)
    }

    isApiAvailable(): boolean {
        return this.client.isApiAvailable()
    }

    getLatestRateLimit(): RateLimitSnapshot | null {
        return this.client.latestRateLimit
    }

    async getRateLimit(): Promise<GitHubRateLimitResponse> {
        const cached = this.client.getCachedWithTtl('rate-limit', 30_000)
        if (isGitHubRateLimitResponse(cached)) return cached

        if (!this.client.octokit) throw new Error('GitHub API not available')
        const { data } = await this.client.octokit.rateLimit.get()
        if (!isGitHubRateLimitResponse(data)) {
            throw new Error('Invalid rate limit response from GitHub API')
        }
        this.client.setCache('rate-limit', data)
        return data
    }

    clearCache(): void {
        this.client.clearCache()
    }

    async getRepoInfo(): Promise<RepoInfo> {
        return this.repositoryManager.getRepoInfo()
    }

    getCachedRepoInfo(): RepoInfo | null {
        return this.repositoryManager.getCachedRepoInfo()
    }

    setCachedRepoInfo(info: RepoInfo): void {
        this.repositoryManager.setCachedRepoInfo(info)
    }

    async getLocalGitStatus(options?: { includeResolvedIssues?: boolean }): Promise<LocalGitStatus> {
        return this.repositoryManager.getLocalGitStatus(options)
    }

    async getIssues(
        owner: string,
        repo: string,
        state: 'open' | 'closed' | 'all' = 'open',
        limit = 20,
        abortSignal?: AbortSignal
    ): Promise<GitHubIssue[]> {
        return this.issuesManager.getIssues(owner, repo, state, limit, abortSignal)
    }

    async getIssue(owner: string, repo: string, issueNumber: number): Promise<IssueDetails | null> {
        return this.issuesManager.getIssue(owner, repo, issueNumber)
    }

    async getIssueOrPrSummary(
        owner: string,
        repo: string,
        issueNumber: number
    ): Promise<IssueOrPrSummary | null> {
        return this.issuesManager.getIssueOrPrSummary(owner, repo, issueNumber)
    }

    async getIssueComments(
        owner: string,
        repo: string,
        issueNumber: number,
        limit = 30
    ): Promise<{ author: string; body: string; createdAt: string }[]> {
        return this.issuesManager.getIssueComments(owner, repo, issueNumber, limit)
    }

    async createIssue(
        owner: string,
        repo: string,
        title: string,
        body?: string,
        labels?: string[],
        assignees?: string[],
        milestone?: number
    ): Promise<{ number: number; url: string; title: string; nodeId: string } | null> {
        return this.issuesManager.createIssue(
            owner,
            repo,
            title,
            body,
            labels,
            assignees,
            milestone
        )
    }

    async closeIssue(
        owner: string,
        repo: string,
        issueNumber: number,
        comment?: string
    ): Promise<{ success: boolean; url: string } | null> {
        return this.issuesManager.closeIssue(owner, repo, issueNumber, comment)
    }

    async getPullRequests(
        owner: string,
        repo: string,
        state: 'open' | 'closed' | 'all' = 'open',
        limit = 20,
        abortSignal?: AbortSignal
    ): Promise<GitHubPullRequest[]> {
        return this.pullRequestsManager.getPullRequests(owner, repo, state, limit, abortSignal)
    }

    async getPullRequest(
        owner: string,
        repo: string,
        prNumber: number
    ): Promise<PullRequestDetails | null> {
        return this.pullRequestsManager.getPullRequest(owner, repo, prNumber)
    }

    async getReviews(owner: string, repo: string, prNumber: number): Promise<GitHubReview[]> {
        return this.pullRequestsManager.getReviews(owner, repo, prNumber)
    }

    async getReviewComments(
        owner: string,
        repo: string,
        prNumber: number
    ): Promise<GitHubReviewComment[]> {
        return this.pullRequestsManager.getReviewComments(owner, repo, prNumber)
    }

    async getCopilotReviewSummary(
        owner: string,
        repo: string,
        prNumber: number
    ): Promise<CopilotReviewSummary> {
        return this.pullRequestsManager.getCopilotReviewSummary(owner, repo, prNumber)
    }

    async getWorkflowRuns(
        owner: string,
        repo: string,
        limit = 10,
        abortSignal?: AbortSignal
    ): Promise<GitHubWorkflowRun[]> {
        return this.repositoryManager.getWorkflowRuns(owner, repo, limit, abortSignal)
    }

    private async populateRepoContextCollections(
        context: ProjectContext,
        owner: string,
        repo: string,
        degraded: string[],
        abortSignal?: AbortSignal
    ): Promise<void> {
        const [issuesResult, prsResult, runsResult, milestonesResult] = await Promise.allSettled([
            this.issuesManager.getIssues(owner, repo, 'open', 10, abortSignal),
            this.pullRequestsManager.getPullRequests(owner, repo, 'open', 10, abortSignal),
            this.repositoryManager.getWorkflowRuns(owner, repo, 10, abortSignal),
            this.milestonesManager.getMilestones(owner, repo, 'open', 10, abortSignal),
        ])

        context.issues = issuesResult.status === 'fulfilled' ? issuesResult.value : []
        if (issuesResult.status === 'rejected') degraded.push('issues')

        context.pullRequests = prsResult.status === 'fulfilled' ? prsResult.value : []
        if (prsResult.status === 'rejected') degraded.push('pullRequests')

        context.workflowRuns = runsResult.status === 'fulfilled' ? runsResult.value : []
        if (runsResult.status === 'rejected') degraded.push('workflowRuns')

        context.milestones = milestonesResult.status === 'fulfilled' ? milestonesResult.value : []
        if (milestonesResult.status === 'rejected') degraded.push('milestones')
    }

    private resolveTargetRepoInfo(
        detected: RepoInfo,
        isSameRepoTarget: boolean,
        target?: { owner: string; repo: string }
    ): RepoInfo {
        if (target === undefined) return detected
        if (isSameRepoTarget) return { ...detected, owner: target.owner, repo: target.repo }
        return {
            owner: target.owner,
            repo: target.repo,
            branch: null,
            remoteUrl: `https://github.com/${target.owner}/${target.repo}`,
        }
    }

    async getRepoContext(
        abortSignal?: AbortSignal,
        target?: { owner: string; repo: string },
        options?: { skipLocalGit?: boolean }
    ): Promise<ProjectContext> {
        const skipLocalGit = options?.skipLocalGit === true
        const cacheKeyBase =
            target !== undefined ? `context:repo:${target.owner}/${target.repo}` : 'context:repo'
        const cacheKey = skipLocalGit ? `${cacheKeyBase}:nolocal` : cacheKeyBase
        const cached = this.client.getCached(cacheKey)
        if (isCachedProjectContext(cached)) return cached

        const detected = skipLocalGit
            ? { owner: null, repo: null, branch: null, remoteUrl: null }
            : await this.repositoryManager.getRepoInfo()
        const isSameRepoTarget =
            !skipLocalGit &&
            (target === undefined ||
                ((detected.owner?.toLowerCase() ?? '') === target.owner.toLowerCase() &&
                    (detected.repo?.toLowerCase() ?? '') === target.repo.toLowerCase()))
        // [INVARIANT] When an explicit target differs from CWD's detected repo, never leak
        // CWD branch, remoteUrl, or HEAD commit onto the target repo context.
        const repoInfo = this.resolveTargetRepoInfo(detected, isSameRepoTarget, target)

        const context: ProjectContext = {
            repoName: repoInfo.repo,
            branch: repoInfo.branch,
            commit: null,
            remoteUrl: repoInfo.remoteUrl,
            projects: [],
            issues: [],
            pullRequests: [],
            workflowRuns: [],
            milestones: [],
        }

        const degraded: string[] = []
        const commitPromise = isSameRepoTarget
            ? this.client.git.log({ maxCount: 1 })
            : Promise.resolve(null)
        const collectionsPromise =
            repoInfo.owner && repoInfo.repo
                ? this.populateRepoContextCollections(
                      context,
                      repoInfo.owner,
                      repoInfo.repo,
                      degraded,
                      abortSignal
                  )
                : Promise.resolve()

        const [commitOutcome] = await Promise.allSettled([commitPromise, collectionsPromise])
        if (isSameRepoTarget) {
            if (commitOutcome.status === 'fulfilled' && commitOutcome.value !== null) {
                context.commit = commitOutcome.value.latest?.hash ?? null
            } else if (commitOutcome.status === 'rejected') {
                logger.debug(
                    `git log failed: ${commitOutcome.reason instanceof Error ? commitOutcome.reason.message : String(commitOutcome.reason)}`,
                    { module: 'GitHubIntegration' }
                )
                degraded.push('commit')
            }
        }

        // [INVARIANT]: Never cache degraded partial results or transient GitHub/git failures persist for the 5-min TTL.
        if (degraded.length > 0) {
            context.degraded = degraded
        } else {
            this.client.setCache(cacheKey, context)
        }

        return context
    }

    async getProjectKanban(
        owner: string,
        projectNumber: number,
        repo?: string,
        abortSignal?: AbortSignal
    ): Promise<KanbanBoard | null> {
        return this.projectsManager.getProjectKanban(owner, projectNumber, repo, abortSignal)
    }

    async getProjectId(
        owner: string,
        projectNumber: number,
        repo?: string
    ): Promise<string | null> {
        return this.projectsManager.getProjectId(owner, projectNumber, repo)
    }

    async moveProjectItem(
        projectId: string,
        itemId: string,
        statusFieldId: string,
        statusOptionId: string
    ): Promise<{ success: boolean; error?: string }> {
        return this.projectsManager.moveProjectItem(
            projectId,
            itemId,
            statusFieldId,
            statusOptionId
        )
    }

    async addProjectItem(
        projectId: string,
        contentId: string
    ): Promise<{ success: boolean; itemId?: string; error?: string }> {
        return this.projectsManager.addProjectItem(projectId, contentId)
    }

    async deleteProjectItem(
        projectId: string,
        itemId: string
    ): Promise<{ success: boolean; error?: string }> {
        return this.projectsManager.deleteProjectItem(projectId, itemId)
    }

    async createProject(options: CreateGitHubProjectOptions): Promise<CreateProjectResult> {
        return this.projectsManager.createProject(options)
    }

    async getMilestones(
        owner: string,
        repo: string,
        state: 'open' | 'closed' | 'all' = 'open',
        limit = 20,
        abortSignal?: AbortSignal
    ): Promise<GitHubMilestone[]> {
        return this.milestonesManager.getMilestones(owner, repo, state, limit, abortSignal)
    }

    async getMilestone(
        owner: string,
        repo: string,
        milestoneNumber: number
    ): Promise<GitHubMilestone | null> {
        return this.milestonesManager.getMilestone(owner, repo, milestoneNumber)
    }

    async createMilestone(
        owner: string,
        repo: string,
        title: string,
        description?: string,
        dueOn?: string
    ): Promise<GitHubMilestone | null> {
        return this.milestonesManager.createMilestone(owner, repo, title, description, dueOn)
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
        return this.milestonesManager.updateMilestone(owner, repo, milestoneNumber, updates)
    }

    async deleteMilestone(
        owner: string,
        repo: string,
        milestoneNumber: number
    ): Promise<{ success: boolean; error?: string }> {
        return this.milestonesManager.deleteMilestone(owner, repo, milestoneNumber)
    }

    async getRepoStats(owner: string, repo: string): Promise<RepoStats | null> {
        return this.insightsManager.getRepoStats(owner, repo)
    }

    async getTrafficData(owner: string, repo: string): Promise<TrafficData | null> {
        return this.insightsManager.getTrafficData(owner, repo)
    }

    async getTopReferrers(owner: string, repo: string, limit = 5): Promise<TrafficReferrer[] | null> {
        return this.insightsManager.getTopReferrers(owner, repo, limit)
    }

    async getPopularPaths(owner: string, repo: string, limit = 5): Promise<PopularPath[] | null> {
        return this.insightsManager.getPopularPaths(owner, repo, limit)
    }
}
