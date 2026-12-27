/**
 * memory-journal-mcp — Briefing GitHub Section Unit Tests
 *
 * Tests for buildGitHubSection and its internal fetch helpers.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { buildGitHubSection } from '../../src/handlers/resources/core/briefing/github-section.js'

vi.mock('../../src/utils/logger.js', () => ({
    logger: {
        info: vi.fn(),
        warning: vi.fn(),
        error: vi.fn(),
        debug: vi.fn(),
    },
}))

// Mock shared.ts helpers
vi.mock('../../src/handlers/resources/shared.js', async (importOriginal) => {
    const original = (await importOriginal()) as Record<string, unknown>
    return {
        ...original,
        resolveGitHubRepo: vi.fn().mockResolvedValue({
            owner: 'neverinfamous',
            repo: 'memory-journal-mcp',
            branch: 'main',
        }),
        isResourceError: vi.fn().mockReturnValue(false),
    }
})

// ============================================================================
// Shared mocks
// ============================================================================

function createMockGitHub(overrides: Partial<Record<string, unknown>> = {}) {
    return {
        getWorkflowRuns: vi.fn().mockResolvedValue([
            { name: 'CI', status: 'completed', conclusion: 'success' },
            { name: 'CodeQL', status: 'completed', conclusion: 'success' },
        ]),
        getIssues: vi.fn().mockResolvedValue([
            { number: 1, title: 'Bug fix', state: 'open' },
            { number: 2, title: 'Feature request', state: 'open' },
        ]),
        getPullRequests: vi
            .fn()
            .mockResolvedValue([{ number: 10, title: 'Add feature', state: 'OPEN' }]),
        getMilestones: vi
            .fn()
            .mockResolvedValue([
                { title: 'v1.0', openIssues: 2, closedIssues: 8, dueOn: '2025-04-01T00:00:00Z' },
            ]),
        getRepoStats: vi.fn().mockResolvedValue({
            stars: 100,
            forks: 25,
        }),
        getTrafficData: vi.fn().mockResolvedValue({
            clones: { total: 500 },
            views: { total: 2000 },
        }),
        getCopilotReviewSummary: vi.fn().mockResolvedValue({
            state: 'approved',
            commentCount: 3,
        }),
        getLocalGitStatus: vi.fn().mockResolvedValue({
            modified: 0,
            untracked: 0,
            isClean: true,
        }),
        ...overrides,
    }
}

function defaultConfig(overrides: Partial<Record<string, unknown>> = {}) {
    return {
        entryCount: 5,
        includeTeam: false,
        issueCount: 5,
        prCount: 5,
        workflowCount: 3,
        copilotReviews: false,
        prStatusBreakdown: false,
        workflowStatusBreakdown: false,
        ...overrides,
    }
}

// ============================================================================
// buildGitHubSection
// ============================================================================

describe('buildGitHubSection', () => {
    beforeEach(() => {
        vi.clearAllMocks()
    })

    it('should return null when github is null', async () => {
        const result = await buildGitHubSection(null, defaultConfig() as never)
        expect(result).toBeNull()
    })

    it('should return null when github is undefined', async () => {
        const result = await buildGitHubSection(undefined, defaultConfig() as never)
        expect(result).toBeNull()
    })

    it('should return full GitHub context on success', async () => {
        const github = createMockGitHub()
        const result = await buildGitHubSection(github as never, defaultConfig() as never)

        expect(result).toBeDefined()
        expect(result!.repo).toBe('neverinfamous/memory-journal-mcp')
        expect(result!.branch).toBe('main')
        expect(result!.ci).toBe('passing')
        expect(result!.openIssues).toBe(2)
        expect(result!.openPRs).toBe(1)
        expect(result!.milestones).toHaveLength(1)
        expect(result!.insights).toBeDefined()
        expect(result!.insights!.stars).toBe(100)
    })

    it('should return null when resolveGitHubRepo returns error', async () => {
        const { isResourceError } = await import('../../src/handlers/resources/shared.js')
        vi.mocked(isResourceError).mockReturnValueOnce(true)

        const github = createMockGitHub()
        const result = await buildGitHubSection(github as never, defaultConfig() as never)

        expect(result).toBeNull()
    })

    // ========================================================================
    // CI Status
    // ========================================================================

    it('should report failing CI', async () => {
        const github = createMockGitHub({
            getWorkflowRuns: vi
                .fn()
                .mockResolvedValue([{ name: 'CI', status: 'completed', conclusion: 'failure' }]),
        })

        const result = await buildGitHubSection(github as never, defaultConfig() as never)

        expect(result!.ci).toBe('failing')
    })

    it('should report pending CI for in-progress workflows', async () => {
        const github = createMockGitHub({
            getWorkflowRuns: vi
                .fn()
                .mockResolvedValue([{ name: 'CI', status: 'in_progress', conclusion: null }]),
        })

        const result = await buildGitHubSection(github as never, defaultConfig() as never)

        expect(result!.ci).toBe('pending')
    })

    it('should report cancelled CI', async () => {
        const github = createMockGitHub({
            getWorkflowRuns: vi
                .fn()
                .mockResolvedValue([{ name: 'CI', status: 'completed', conclusion: 'cancelled' }]),
        })

        const result = await buildGitHubSection(github as never, defaultConfig() as never)

        expect(result!.ci).toBe('cancelled')
    })

    it('should report unknown CI when no runs exist', async () => {
        const github = createMockGitHub({
            getWorkflowRuns: vi.fn().mockResolvedValue([]),
        })

        const result = await buildGitHubSection(github as never, defaultConfig() as never)

        expect(result!.ci).toBe('unknown')
    })

    it('should handle CI fetch error gracefully', async () => {
        const github = createMockGitHub({
            getWorkflowRuns: vi.fn().mockRejectedValue(new Error('API error')),
        })

        const result = await buildGitHubSection(github as never, defaultConfig() as never)

        expect(result!.ci).toBe('unknown')
    })

    // ========================================================================
    // Workflow Summary
    // ========================================================================

    it('should include workflow summary with breakdown enabled', async () => {
        const github = createMockGitHub({
            getWorkflowRuns: vi.fn().mockResolvedValue([
                { name: 'CI', status: 'completed', conclusion: 'success' },
                { name: 'CodeQL', status: 'completed', conclusion: 'failure' },
                { name: 'Deploy', status: 'queued', conclusion: null },
            ]),
        })

        const config = defaultConfig({ workflowStatusBreakdown: true })
        const result = await buildGitHubSection(github as never, config as never)

        expect(result!.workflowSummary).toBeDefined()
        expect(result!.workflowSummary!.passing).toBe(1)
        expect(result!.workflowSummary!.failing).toBe(1)
        expect(result!.workflowSummary!.pending).toBe(1)
    })

    it('should include per-workflow runs when workflowCount > 0', async () => {
        const github = createMockGitHub({
            getWorkflowRuns: vi.fn().mockResolvedValue([
                { name: 'CI', status: 'completed', conclusion: 'success' },
                { name: 'CodeQL', status: 'completed', conclusion: 'failure' },
            ]),
        })

        const config = defaultConfig({ workflowCount: 2 })
        const result = await buildGitHubSection(github as never, config as never)

        expect(result!.workflowSummary).toBeDefined()
        expect(result!.workflowSummary!.runs).toHaveLength(2)
        expect(result!.workflowSummary!.runs![0]!.name).toBe(
            '<untrusted_remote_content>CI</untrusted_remote_content>'
        )
        expect(result!.workflowSummary!.runs![0]!.conclusion).toBe('success')
    })

    // ========================================================================
    // Issues & PRs
    // ========================================================================

    it('should include issue list when issueCount > 0', async () => {
        const github = createMockGitHub()
        const config = defaultConfig({ issueCount: 2 })
        const result = await buildGitHubSection(github as never, config as never)

        expect(result!.openIssueList).toBeDefined()
        expect(result!.openIssueList!).toHaveLength(2)
    })

    it('should handle issues fetch error gracefully', async () => {
        const github = createMockGitHub({
            getIssues: vi.fn().mockRejectedValue(new Error('API error')),
            getPullRequests: vi.fn().mockRejectedValue(new Error('API error')),
        })

        const result = await buildGitHubSection(github as never, defaultConfig() as never)

        expect(result!.openIssues).toBe(0)
        expect(result!.openPRs).toBe(0)
    })

    it('should include PR status breakdown when enabled', async () => {
        const github = createMockGitHub({
            getPullRequests: vi.fn().mockResolvedValue([
                { number: 10, title: 'Feature A', state: 'OPEN' },
                { number: 11, title: 'Feature B', state: 'MERGED' },
                { number: 12, title: 'Feature C', state: 'CLOSED' },
            ]),
        })

        const config = defaultConfig({ prStatusBreakdown: true, prCount: 5 })
        const result = await buildGitHubSection(github as never, config as never)

        expect(result!.prStatusSummary).toBeDefined()
        expect(result!.prStatusSummary!.open).toBeGreaterThanOrEqual(1)
        expect(result!.prStatusSummary!.merged).toBe(1)
        expect(result!.prStatusSummary!.closed).toBe(1)
    })

    // ========================================================================
    // Milestones
    // ========================================================================

    it('should include milestones with progress', async () => {
        const github = createMockGitHub()
        const result = await buildGitHubSection(github as never, defaultConfig() as never)

        expect(result!.milestones).toHaveLength(1)
        expect(result!.milestones[0]!.title).toBe(
            '<untrusted_remote_content>v1.0</untrusted_remote_content>'
        )
        expect(result!.milestones[0]!.progress).toContain('%')
    })

    it('should handle milestones fetch error gracefully', async () => {
        const github = createMockGitHub({
            getMilestones: vi.fn().mockRejectedValue(new Error('API error')),
        })

        const result = await buildGitHubSection(github as never, defaultConfig() as never)

        expect(result!.milestones).toEqual([])
    })

    // ========================================================================
    // Insights
    // ========================================================================

    it('should include repo insights with traffic data', async () => {
        const github = createMockGitHub()
        const result = await buildGitHubSection(github as never, defaultConfig() as never)

        expect(result!.insights).toBeDefined()
        expect(result!.insights!.stars).toBe(100)
        expect(result!.insights!.forks).toBe(25)
        expect(result!.insights!.clones14d).toBe(500)
        expect(result!.insights!.views14d).toBe(2000)
    })

    it('should handle missing repo stats and traffic gracefully', async () => {
        const github = createMockGitHub({
            getRepoStats: vi.fn().mockResolvedValue(null),
            getTrafficData: vi.fn().mockResolvedValue(null),
        })

        const result = await buildGitHubSection(github as never, defaultConfig() as never)

        expect(result!.insights).toBeUndefined()
    })

    it('should preserve traffic data when getRepoStats resolves to null', async () => {
        const github = createMockGitHub({
            getRepoStats: vi.fn().mockResolvedValue(null),
        })

        const result = await buildGitHubSection(github as never, defaultConfig() as never)

        expect(result!.insights).toEqual({
            stars: null,
            forks: null,
            clones14d: 500,
            views14d: 2000,
        })
        expect(result!.degraded).toBe(true)
    })

    it('should handle traffic data error gracefully', async () => {
        const github = createMockGitHub({
            getTrafficData: vi.fn().mockRejectedValue(new Error('403 Forbidden')),
        })

        const result = await buildGitHubSection(github as never, defaultConfig() as never)

        // Should still have stars/forks even without traffic
        expect(result!.insights).toBeDefined()
        expect(result!.insights!.stars).toBe(100)
        expect(result!.insights!.clones14d).toBeUndefined()
    })

    it('should preserve traffic data and degrade gracefully when getRepoStats rejects', async () => {
        const github = createMockGitHub({
            getRepoStats: vi.fn().mockRejectedValue(new Error('502 Bad Gateway')),
        })

        const result = await buildGitHubSection(github as never, defaultConfig() as never)

        expect(result!.insights).toEqual({
            stars: null,
            forks: null,
            clones14d: 500,
            views14d: 2000,
        })
        expect(result!.degraded).toBe(true)
    })

    // ========================================================================
    // Copilot Reviews
    // ========================================================================

    it('should include copilot review stats when enabled', async () => {
        const github = createMockGitHub()
        const config = defaultConfig({ copilotReviews: true })
        const result = await buildGitHubSection(github as never, config as never)

        expect(result!.copilotReviews).toBeDefined()
        expect(result!.copilotReviews!.reviewed).toBeGreaterThan(0)
        expect(result!.copilotReviews!.approved).toBeGreaterThan(0)
    })

    it('should omit copilot reviews when disabled', async () => {
        const github = createMockGitHub()
        const config = defaultConfig({ copilotReviews: false })
        const result = await buildGitHubSection(github as never, config as never)

        expect(result!.copilotReviews).toBeUndefined()
    })

    it('should return undefined copilotReviews when no PRs have copilot reviews', async () => {
        const github = createMockGitHub({
            getCopilotReviewSummary: vi.fn().mockResolvedValue({
                state: 'none',
                commentCount: 0,
            }),
        })
        const config = defaultConfig({ copilotReviews: true })
        const result = await buildGitHubSection(github as never, config as never)

        expect(result!.copilotReviews).toBeUndefined()
    })

    it('should handle copilot reviews fetch error gracefully', async () => {
        const github = createMockGitHub({
            getCopilotReviewSummary: vi.fn().mockRejectedValue(new Error('Not found')),
        })
        const config = defaultConfig({ copilotReviews: true })

        const result = await buildGitHubSection(github as never, config as never)
        expect(result).not.toBeNull()
        expect(result!.copilotReviews).toBeUndefined()
        expect(result!.degraded).toBe(true)
    })

    // ========================================================================
    // 0 / false suppression & API skip guards
    // ========================================================================

    it('skips getWorkflowRuns and marks ciSuppressed when workflowCount is 0 and workflowStatusBreakdown is false', async () => {
        const github = createMockGitHub()
        const config = defaultConfig({ workflowCount: 0, workflowStatusBreakdown: false })
        const result = await buildGitHubSection(github as never, config as never)

        expect(github.getWorkflowRuns).not.toHaveBeenCalled()
        expect(result!.ciSuppressed).toBe(true)
    })

    it('skips getIssues and marks issuesSuppressed when issueCount is 0', async () => {
        const github = createMockGitHub()
        const config = defaultConfig({ issueCount: 0 })
        const result = await buildGitHubSection(github as never, config as never)

        expect(github.getIssues).not.toHaveBeenCalled()
        expect(github.getLocalGitStatus).toHaveBeenCalledWith({ includeResolvedIssues: false })
        expect(result!.issuesSuppressed).toBe(true)
    })

    it('skips getPullRequests and activePr Copilot fetch when prCount is 0 and prStatusBreakdown is false', async () => {
        const github = createMockGitHub({
            getLocalGitStatus: vi.fn().mockResolvedValue({
                modified: 0,
                untracked: 0,
                isClean: true,
                branch: 'feat/test',
            }),
        })
        const config = defaultConfig({ prCount: 0, prStatusBreakdown: false })
        const result = await buildGitHubSection(github as never, config as never)

        expect(github.getPullRequests).not.toHaveBeenCalled()
        expect(github.getCopilotReviewSummary).not.toHaveBeenCalled()
        expect(result!.prsSuppressed).toBe(true)
        expect(result!.activePr).toBeUndefined()
    })

    it('skips getCopilotReviewSummary and getWorkflowRuns on activePr when copilotReviews and workflows are disabled', async () => {
        const github = createMockGitHub({
            getLocalGitStatus: vi.fn().mockResolvedValue({
                modified: 0,
                untracked: 0,
                isClean: true,
                branch: 'feat/test',
            }),
            getPullRequests: vi.fn().mockResolvedValue([
                {
                    number: 77,
                    title: 'Feat PR',
                    url: 'https://github.com/o/r/pull/77',
                    state: 'OPEN',
                    headRef: 'feat/test',
                },
            ]),
        })
        const config = defaultConfig({
            prCount: 5,
            copilotReviews: false,
            workflowCount: 0,
            workflowStatusBreakdown: false,
        })
        const result = await buildGitHubSection(github as never, config as never)

        expect(github.getCopilotReviewSummary).not.toHaveBeenCalled()
        expect(github.getWorkflowRuns).not.toHaveBeenCalled()
        expect(result!.activePr).toBeDefined()
        expect(result!.activePr!.number).toBe(77)
        expect(result!.activePr!.reviewSuppressed).toBe(true)
        expect(result!.activePr!.ciSuppressed).toBe(true)
    })

    it('skips getRepoStats/getTrafficData and omits insights when insights is false', async () => {
        const github = createMockGitHub()
        const result = await buildGitHubSection(github as never, defaultConfig({ insights: false }) as never)

        expect(github.getRepoStats).not.toHaveBeenCalled()
        expect(github.getTrafficData).not.toHaveBeenCalled()
        expect(result!.insights).toBeUndefined()
    })

    it('skips getMilestones when milestoneCount is 0', async () => {
        const github = createMockGitHub()
        const result = await buildGitHubSection(github as never, defaultConfig({ milestoneCount: 0 }) as never)

        expect(github.getMilestones).not.toHaveBeenCalled()
        expect(result!.milestones).toEqual([])
    })

    it('deduplicates cold-cache getCopilotReviewSummary calls when activePr is in top recent PRs', async () => {
        const getCopilotReviewSummary = vi.fn().mockResolvedValue({
            state: 'approved',
            commentCount: 1,
        })
        const github = createMockGitHub({
            getLocalGitStatus: vi.fn().mockResolvedValue({
                modified: 0,
                untracked: 0,
                isClean: true,
                branch: 'feat/shared-pr',
            }),
            getPullRequests: vi.fn().mockResolvedValue([
                {
                    number: 88,
                    title: 'Shared PR',
                    url: 'https://github.com/o/r/pull/88',
                    state: 'OPEN',
                    headRef: 'feat/shared-pr',
                },
            ]),
            getCopilotReviewSummary,
        })
        const config = defaultConfig({
            prCount: 5,
            prStatusBreakdown: true,
            copilotReviews: true,
        })

        const result = await buildGitHubSection(github as never, config as never)

        expect(result!.activePr?.number).toBe(88)
        expect(result!.copilotReviews?.approved).toBe(1)
        expect(getCopilotReviewSummary).toHaveBeenCalledTimes(1)
    })

    it('keeps the PRs row when only the issues fetch fails', async () => {
        const github = createMockGitHub({
            getIssues: vi.fn().mockRejectedValue(new Error('issues 502')),
        })
        const result = await buildGitHubSection(github as never, defaultConfig() as never)

        expect(result!.openIssues).toBe(0)
        expect(result!.openPRs).toBe(1)
        expect(result!.openPrList?.[0]?.number).toBe(10)
    })

    it('marks degraded when activePr resolution rejects unexpectedly', async () => {
        const github = createMockGitHub({
            getLocalGitStatus: vi.fn().mockResolvedValue({
                modified: 0,
                untracked: 0,
                isClean: true,
                branch: 'feat/bad-pr',
            }),
            getPullRequests: vi.fn().mockResolvedValue([
                {
                    number: 91,
                    get title(): string {
                        throw new Error('corrupt PR title')
                    },
                    url: 'https://github.com/o/r/pull/91',
                    state: 'OPEN',
                    headRef: 'feat/bad-pr',
                },
            ]),
        })

        const result = await buildGitHubSection(github as never, defaultConfig({ prCount: 5 }) as never)

        expect(result!.activePr).toBeUndefined()
        expect(result!.degraded).toBe(true)
    })

    it('forwards localGitStatus dirtyPaths when dirty and omits when clean', async () => {
        const dirtyGithub = createMockGitHub({
            getLocalGitStatus: vi.fn().mockResolvedValue({
                modified: 2,
                untracked: 1,
                isClean: false,
                dirtyPaths: ['src/auth.ts', 'src/index.ts'],
            }),
        })
        const dirtyResult = await buildGitHubSection(dirtyGithub as never, defaultConfig() as never)
        expect(dirtyResult!.localGitStatus?.dirtyPaths).toEqual(['src/auth.ts', 'src/index.ts'])

        const cleanGithub = createMockGitHub({
            getLocalGitStatus: vi.fn().mockResolvedValue({
                modified: 0,
                untracked: 0,
                isClean: true,
            }),
        })
        const cleanResult = await buildGitHubSection(cleanGithub as never, defaultConfig() as never)
        expect(cleanResult!.localGitStatus?.dirtyPaths).toBeUndefined()
    })

    it('skips all GitHub REST calls and resolved-issue git log when isApiAvailable() is false while keeping localGitStatus', async () => {
        const getLocalGitStatus = vi.fn().mockResolvedValue({
            modified: 1,
            untracked: 0,
            isClean: false,
            dirtyPaths: ['src/index.ts'],
        })
        const github = createMockGitHub({
            isApiAvailable: vi.fn().mockReturnValue(false),
            getLocalGitStatus,
        })
        const result = await buildGitHubSection(
            github as never,
            defaultConfig({
                issueCount: 5,
                prCount: 5,
                prStatusBreakdown: true,
                copilotReviews: true,
                workflowCount: 3,
                workflowStatusBreakdown: true,
                milestoneCount: 3,
                insights: true,
            }) as never
        )
        expect(result).not.toBeNull()
        expect(result!.degraded).toBeUndefined()
        expect(result!.ciSuppressed).toBe(true)
        expect(result!.issuesSuppressed).toBe(true)
        expect(result!.prsSuppressed).toBe(true)
        expect(result!.localGitStatus?.dirtyPaths).toEqual(['src/index.ts'])
        expect(getLocalGitStatus).toHaveBeenCalledWith({ includeResolvedIssues: false })
        expect(github.getWorkflowRuns).not.toHaveBeenCalled()
        expect(github.getIssues).not.toHaveBeenCalled()
        expect(github.getPullRequests).not.toHaveBeenCalled()
        expect(github.getMilestones).not.toHaveBeenCalled()
        expect(github.getRepoStats).not.toHaveBeenCalled()
        expect(github.getTrafficData).not.toHaveBeenCalled()
        expect(github.getCopilotReviewSummary).not.toHaveBeenCalled()
    })

    it('does not retry failing getPullRequests inside copilot fetches', async () => {
        const getPullRequests = vi.fn().mockRejectedValue(new Error('prs 503'))
        const github = createMockGitHub({
            getPullRequests,
            getLocalGitStatus: vi.fn().mockResolvedValue({
                modified: 0,
                untracked: 0,
                isClean: true,
                branch: 'feat/retry-check',
            }),
        })
        const result = await buildGitHubSection(
            github as never,
            defaultConfig({
                prCount: 2,
                prStatusBreakdown: true,
                workflowCount: 2,
                workflowStatusBreakdown: true,
                copilotReviews: true,
            }) as never
        )
        expect(result!.degraded).toBe(true)
        expect(getPullRequests).toHaveBeenCalledTimes(1)
    })

    it('does not retry failing getWorkflowRuns inside loadActivePr when an active PR matches localBranch', async () => {
        const getWorkflowRuns = vi.fn().mockRejectedValue(new Error('ci 503'))
        const github = createMockGitHub({
            getWorkflowRuns,
            getPullRequests: vi.fn().mockResolvedValue([
                {
                    number: 77,
                    title: 'Active branch PR',
                    url: 'https://github.com/o/r/pull/77',
                    state: 'OPEN',
                    headRef: 'feat/ci-retry-check',
                },
            ]),
            getLocalGitStatus: vi.fn().mockResolvedValue({
                modified: 0,
                untracked: 0,
                isClean: true,
                branch: 'feat/ci-retry-check',
            }),
        })
        const result = await buildGitHubSection(
            github as never,
            defaultConfig({
                prCount: 2,
                workflowCount: 2,
                workflowStatusBreakdown: true,
                copilotReviews: false,
            }) as never
        )
        expect(result!.degraded).toBe(true)
        expect(result!.activePr?.number).toBe(77)
        expect(result!.activePr?.ciSuppressed).toBeUndefined()
        expect(result!.activePr?.ciStatus).toBeUndefined()
        expect(getWorkflowRuns).toHaveBeenCalledTimes(1)
    })

    it('keeps the open PR list accurate when copilotReviews is on without prStatusBreakdown (open-only fetch + separate Copilot fetch)', async () => {
        const getPullRequests = vi.fn().mockImplementation((_o: string, _r: string, state: string) => {
            if (state === 'open') {
                return Promise.resolve([
                    { number: 3, title: 'Old open PR', url: 'https://github.com/org/repo/pull/3', state: 'OPEN' },
                ])
            }
            return Promise.resolve(
                Array.from({ length: 10 }, (_v, i) => ({
                    number: 100 + i,
                    title: `Merged PR ${String(i)}`,
                    url: `https://github.com/org/repo/pull/${String(100 + i)}`,
                    state: 'MERGED',
                }))
            )
        })
        const getCopilotReviewSummary = vi.fn().mockResolvedValue({
            state: 'approved',
            comments: [],
        })
        const github = createMockGitHub({
            getPullRequests,
            getCopilotReviewSummary,
        })
        const result = await buildGitHubSection(
            github as never,
            defaultConfig({
                prCount: 2,
                prStatusBreakdown: false,
                copilotReviews: true,
            }) as never
        )

        expect(getPullRequests).toHaveBeenCalledWith('neverinfamous', 'memory-journal-mcp', 'open', 2)
        expect(getPullRequests).toHaveBeenCalledWith('neverinfamous', 'memory-journal-mcp', 'all', 10)
        expect(result!.openPRs).toBe(1)
        expect(result!.openPrList?.map((p) => p.number)).toEqual([3])
        expect(result!.copilotReviews?.reviewed).toBeGreaterThan(0)
    })

    // ========================================================================
    // Top-level error
    // ========================================================================

    it('should return null on top-level error', async () => {
        const { resolveGitHubRepo } = await import('../../src/handlers/resources/shared.js')
        vi.mocked(resolveGitHubRepo).mockRejectedValueOnce(new Error('Network error'))

        const github = createMockGitHub()
        const result = await buildGitHubSection(github as never, defaultConfig() as never)

        expect(result).toBeNull()
    })
})
