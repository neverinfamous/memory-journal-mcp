/**
 * memory-journal-mcp — Template Resources & GitHub Resources Branch Coverage
 *
 * Targets uncovered branches in:
 * - templates.ts (77.14%): invalid URIs, empty entries, PR timeline branches, kanban diagram types
 * - github.ts resources (66.66%): CI status switch cases, rejected Promise.allSettled, milestone detail
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server'

vi.mock('../../src/utils/logger.js', () => ({
    logger: { info: vi.fn(), warning: vi.fn(), error: vi.fn(), debug: vi.fn() },
}))

import { getTemplateResourceDefinitions } from '../../src/handlers/resources/templates.js'
import { getGitHubResourceDefinitions } from '../../src/handlers/resources/github.js'

// ============================================================================
// Helpers
// ============================================================================

function createMockDb(overrides: Record<string, unknown> = {}) {
    return {
        searchEntries: vi.fn().mockReturnValue([]),
        searchByDateRange: vi.fn().mockReturnValue([]),
        getRecentEntries: vi.fn().mockReturnValue([]),
        getStatistics: vi.fn().mockReturnValue({ totalEntries: 0 }),

        ...overrides,
    }
}

function createMockContext(overrides: Record<string, unknown> = {}) {
    return {
        db: createMockDb(),
        teamDb: null,
        github: null,
        ...overrides,
    }
}

// ============================================================================
// Template Resources Branch Coverage
// ============================================================================

describe('Template resources — branch coverage', () => {
    let resources: ReturnType<typeof getTemplateResourceDefinitions>

    beforeEach(() => {
        vi.clearAllMocks()
        resources = getTemplateResourceDefinitions()
    })

    describe('projects/{number}/timeline', () => {
        it('should return error for invalid project number', () => {
            const resource = resources.find((r) => r.uri === 'memory://projects/{number}/timeline')!
            expect(() => resource.handler('memory://projects/abc/timeline', createMockContext() as never)).toThrowError(/Invalid project number/)
        })

        it('should return entries for valid project', () => {
            const resource = resources.find((r) => r.uri === 'memory://projects/{number}/timeline')!
            const result = resource.handler(
                'memory://projects/42/timeline',
                createMockContext() as never
            ) as Record<string, unknown>
            expect(result.projectNumber).toBe(42)
        })
    })

    describe('issues/{issue_number}/entries', () => {
        it('should return error for invalid issue number', () => {
            const resource = resources.find(
                (r) => r.uri === 'memory://issues/{issue_number}/entries'
            )!
            expect(() => resource.handler('memory://issues/xyz/entries', createMockContext() as never)).toThrowError(/Invalid issue number/)
        })

        it('should return entries for valid issue', () => {
            const resource = resources.find(
                (r) => r.uri === 'memory://issues/{issue_number}/entries'
            )!
            const result = resource.handler(
                'memory://issues/1/entries',
                createMockContext() as never
            ) as Record<string, unknown>
            expect(result.issueNumber).toBe(1)
        })
    })

    describe('prs/{pr_number}/entries', () => {
        it('should return error for invalid PR number', () => {
            const resource = resources.find((r) => r.uri === 'memory://prs/{pr_number}/entries')!
            expect(() => resource.handler('memory://prs/bad/entries', createMockContext() as never)).toThrowError(/Invalid PR number/)
        })

        it('should include hint when no entries', () => {
            const resource = resources.find((r) => r.uri === 'memory://prs/{pr_number}/entries')!
            const result = resource.handler(
                'memory://prs/5/entries',
                createMockContext() as never
            ) as Record<string, unknown>
            expect(result.count).toBe(0)
            expect(result.hint).toContain('No journal entries')
        })
    })

    describe('prs/{pr_number}/timeline', () => {
        it('should return error for invalid PR number', async () => {
            const resource = resources.find((r) => r.uri === 'memory://prs/{pr_number}/timeline')!
            await expect(resource.handler(
                'memory://prs/x/timeline',
                createMockContext() as never
            )).rejects.toThrow('Invalid PR number')
        })

        it('should include unavailable note when no github', async () => {
            const resource = resources.find((r) => r.uri === 'memory://prs/{pr_number}/timeline')!
            const result = (await resource.handler(
                'memory://prs/1/timeline',
                createMockContext() as never
            )) as Record<string, unknown>
            expect(result.timelineNote).toContain('unavailable')
        })

        it('should include PR metadata when github available', async () => {
            const github = {
                getRepoInfo: vi.fn().mockResolvedValue({ owner: 'o', repo: 'r' }),
                getPullRequest: vi.fn().mockResolvedValue({
                    title: 'Test PR',
                    state: 'OPEN',
                    draft: false,
                    mergedAt: null,
                    closedAt: null,
                    author: 'alice',
                    headBranch: 'feature',
                    baseBranch: 'main',
                }),
            }
            const resource = resources.find((r) => r.uri === 'memory://prs/{pr_number}/timeline')!
            const result = (await resource.handler(
                'memory://prs/1/timeline',
                createMockContext({ github }) as never
            )) as Record<string, unknown>
            expect(result.prMetadata).not.toBeNull()
            expect(result.timelineNote).toContain('open')
        })

        it('should handle merged PR metadata', async () => {
            const github = {
                getRepoInfo: vi.fn().mockResolvedValue({ owner: 'o', repo: 'r' }),
                getPullRequest: vi.fn().mockResolvedValue({
                    title: 'Merged PR',
                    state: 'CLOSED',
                    draft: false,
                    mergedAt: '2025-01-10T00:00:00Z',
                    closedAt: '2025-01-10T00:00:00Z',
                    author: 'bob',
                    headBranch: 'fix',
                    baseBranch: 'main',
                }),
            }
            const resource = resources.find((r) => r.uri === 'memory://prs/{pr_number}/timeline')!
            const result = (await resource.handler(
                'memory://prs/2/timeline',
                createMockContext({ github }) as never
            )) as Record<string, unknown>
            expect(result.timelineNote).toContain('merged')
        })

        it('should handle draft PR metadata', async () => {
            const github = {
                getRepoInfo: vi.fn().mockResolvedValue({ owner: 'o', repo: 'r' }),
                getPullRequest: vi.fn().mockResolvedValue({
                    title: 'Draft PR',
                    state: 'OPEN',
                    draft: true,
                    mergedAt: null,
                    closedAt: null,
                    author: 'charlie',
                    headBranch: 'wip',
                    baseBranch: 'main',
                }),
            }
            const resource = resources.find((r) => r.uri === 'memory://prs/{pr_number}/timeline')!
            const result = (await resource.handler(
                'memory://prs/3/timeline',
                createMockContext({ github }) as never
            )) as Record<string, unknown>
            expect(result.timelineNote).toContain('DRAFT')
        })

        it('should handle github error gracefully', async () => {
            const github = {
                getRepoInfo: vi.fn().mockRejectedValue(new Error('fail')),
            }
            const resource = resources.find((r) => r.uri === 'memory://prs/{pr_number}/timeline')!
            const result = (await resource.handler(
                'memory://prs/1/timeline',
                createMockContext({ github }) as never
            )) as Record<string, unknown>
            expect(result.prMetadata).toBeNull()
        })

        it('should handle null PR response', async () => {
            const github = {
                getRepoInfo: vi.fn().mockResolvedValue({ owner: 'o', repo: 'r' }),
                getPullRequest: vi.fn().mockResolvedValue(null),
            }
            const resource = resources.find((r) => r.uri === 'memory://prs/{pr_number}/timeline')!
            const result = (await resource.handler(
                'memory://prs/1/timeline',
                createMockContext({ github }) as never
            )) as Record<string, unknown>
            expect(result.prMetadata).toBeNull()
        })

        it('should handle missing owner in repoInfo', async () => {
            const github = {
                getRepoInfo: vi.fn().mockResolvedValue({ owner: null, repo: null }),
            }
            const resource = resources.find((r) => r.uri === 'memory://prs/{pr_number}/timeline')!
            const result = (await resource.handler(
                'memory://prs/1/timeline',
                createMockContext({ github }) as never
            )) as Record<string, unknown>
            expect(result.prMetadata).toBeNull()
        })
    })

    describe('kanban/{project_number}', () => {
        it('should return error for invalid project number', async () => {
            const resource = resources.find((r) => r.uri === 'memory://kanban/{project_number}')!
            await expect(resource.handler(
                'memory://kanban/abc',
                createMockContext() as never
            )).rejects.toThrow('Invalid project number')
        })

        it('should return error when no github', async () => {
            const resource = resources.find((r) => r.uri === 'memory://kanban/{project_number}')!
            const result = (await resource.handler(
                'memory://kanban/1',
                createMockContext() as never
            )) as Record<string, unknown>
            expect(result.error).toContain('GitHub integration not available')
        })

        it('should return error when no owner', async () => {
            const github = {
                getRepoInfo: vi.fn().mockResolvedValue({ owner: null, repo: null }),
            }
            const resource = resources.find((r) => r.uri === 'memory://kanban/{project_number}')!
            const result = (await resource.handler(
                'memory://kanban/1',
                createMockContext({ github }) as never
            )) as Record<string, unknown>
            expect(result.error).toContain('Could not detect repository')
        })

        it('should return error when board not found', async () => {
            const github = {
                getRepoInfo: vi.fn().mockResolvedValue({ owner: 'o', repo: 'r' }),
                getProjectKanban: vi.fn().mockResolvedValue(null),
            }
            const resource = resources.find((r) => r.uri === 'memory://kanban/{project_number}')!
            await expect(resource.handler(
                'memory://kanban/1',
                createMockContext({ github }) as never
            )).rejects.toThrow('not found')
        })
    })


})

// ============================================================================
// GitHub Resources Branch Coverage
// ============================================================================

describe('GitHub resources — branch coverage', () => {
    let resources: ReturnType<typeof getGitHubResourceDefinitions>

    beforeEach(() => {
        vi.clearAllMocks()
        resources = getGitHubResourceDefinitions()
    })

    describe('memory://github/status', () => {
        it('should return error when no github', async () => {
            const resource = resources.find((r) => r.uri === 'memory://github/status')!
            const result = (await resource.handler(
                'memory://github/status',
                createMockContext() as never
            )) as Record<string, unknown>
            const data = result.data as Record<string, unknown>
            expect(data.error).toContain('GitHub integration not available')
        })

        it('should handle all rejected Promise.allSettled gracefully', async () => {
            const github = {
                getRepoInfo: vi.fn().mockResolvedValue({ owner: 'o', repo: 'r', branch: 'main' }),
                getRepoContext: vi.fn().mockRejectedValue(new Error('fail')),
                getIssues: vi.fn().mockRejectedValue(new Error('fail')),
                getPullRequests: vi.fn().mockRejectedValue(new Error('fail')),
                getWorkflowRuns: vi.fn().mockRejectedValue(new Error('fail')),
                getProjectKanban: vi.fn().mockRejectedValue(new Error('fail')),
                getMilestones: vi.fn().mockRejectedValue(new Error('fail')),
            }
            const resource = resources.find((r) => r.uri === 'memory://github/status')!
            const result = (await resource.handler(
                'memory://github/status',
                createMockContext({ github }) as never
            )) as Record<string, unknown>
            const data = result.data as Record<string, unknown>
            expect(data.repository).toBe('o/r')
            expect((data.ci as Record<string, unknown>).status).toBe('unknown')
        })

        it('should compute CI status from workflow runs', async () => {
            const github = {
                getRepoInfo: vi.fn().mockResolvedValue({ owner: 'o', repo: 'r', branch: 'main' }),
                getRepoContext: vi.fn().mockResolvedValue({
                    commit: 'abc1234567',
                    branch: 'main',
                    workflowRuns: [
                        {
                            id: 1,
                            name: 'CI',
                            status: 'completed',
                            conclusion: 'failure',
                            headSha: 'abc1234',
                            headBranch: 'main',
                            url: '',
                            createdAt: '',
                        },
                    ],
                }),
                getIssues: vi.fn().mockResolvedValue([]),
                getPullRequests: vi.fn().mockResolvedValue([]),
                getWorkflowRuns: vi.fn().mockResolvedValue([]),
                getProjectKanban: vi.fn().mockResolvedValue(null),
                getMilestones: vi.fn().mockResolvedValue([]),
            }
            const resource = resources.find((r) => r.uri === 'memory://github/status')!
            const result = (await resource.handler(
                'memory://github/status',
                createMockContext({ github }) as never
            )) as Record<string, unknown>
            const data = result.data as Record<string, unknown>
            expect((data.ci as Record<string, unknown>).status).toBe('failing')
        })

        it('should show pending CI status', async () => {
            const github = {
                getRepoInfo: vi.fn().mockResolvedValue({ owner: 'o', repo: 'r', branch: 'main' }),
                getRepoContext: vi.fn().mockResolvedValue({
                    commit: null,
                    workflowRuns: [
                        {
                            id: 1,
                            name: 'CI',
                            status: 'in_progress',
                            conclusion: null,
                            headSha: 'abc1234',
                            headBranch: 'main',
                            url: '',
                            createdAt: '',
                        },
                    ],
                }),
                getIssues: vi.fn().mockResolvedValue([]),
                getPullRequests: vi.fn().mockResolvedValue([]),
                getWorkflowRuns: vi.fn().mockResolvedValue([]),
                getProjectKanban: vi.fn().mockResolvedValue(null),
                getMilestones: vi.fn().mockResolvedValue([]),
            }
            const resource = resources.find((r) => r.uri === 'memory://github/status')!
            const result = (await resource.handler(
                'memory://github/status',
                createMockContext({ github }) as never
            )) as Record<string, unknown>
            const data = result.data as Record<string, unknown>
            expect((data.ci as Record<string, unknown>).status).toBe('pending')
        })

        it('should show cancelled CI status', async () => {
            const github = {
                getRepoInfo: vi.fn().mockResolvedValue({ owner: 'o', repo: 'r', branch: null }),
                getRepoContext: vi.fn().mockResolvedValue({
                    commit: null,
                    workflowRuns: [
                        {
                            id: 1,
                            name: 'CI',
                            status: 'completed',
                            conclusion: 'cancelled',
                            headSha: 'abc1234',
                            headBranch: 'main',
                            url: '',
                            createdAt: '',
                        },
                    ],
                }),
                getIssues: vi.fn().mockResolvedValue([]),
                getPullRequests: vi.fn().mockResolvedValue([]),
                getWorkflowRuns: vi.fn().mockResolvedValue([]),
                getProjectKanban: vi.fn().mockResolvedValue(null),
                getMilestones: vi.fn().mockResolvedValue([]),
            }
            const resource = resources.find((r) => r.uri === 'memory://github/status')!
            const result = (await resource.handler(
                'memory://github/status',
                createMockContext({ github }) as never
            )) as Record<string, unknown>
            const data = result.data as Record<string, unknown>
            expect((data.ci as Record<string, unknown>).status).toBe('cancelled')
        })

        it('should include kanbanSummary when board available', async () => {
            const github = {
                getRepoInfo: vi.fn().mockResolvedValue({ owner: 'o', repo: 'r', branch: 'main' }),
                getRepoContext: vi.fn().mockResolvedValue({ commit: null }),
                getIssues: vi.fn().mockResolvedValue([]),
                getPullRequests: vi.fn().mockResolvedValue([]),
                getWorkflowRuns: vi.fn().mockResolvedValue([]),
                getProjectKanban: vi.fn().mockResolvedValue({
                    columns: [
                        { status: 'Todo', items: [1, 2] },
                        { status: 'Done', items: [3] },
                    ],
                }),
                getMilestones: vi.fn().mockResolvedValue([]),
            }
            const resource = resources.find((r) => r.uri === 'memory://github/status')!
            const result = (await resource.handler(
                'memory://github/status',
                createMockContext({
                    github,
                    briefingConfig: {
                        entryCount: 3,
                        includeTeam: false,
                        issueCount: 0,
                        prCount: 0,
                        prStatusBreakdown: false,
                        workflowCount: 0,
                        workflowStatusBreakdown: false,
                        copilotReviews: false,
                        defaultProjectNumber: 1,
                    },
                }) as never
            )) as Record<string, unknown>
            const data = result.data as Record<string, unknown>
            const kanban = data.kanbanSummary as Record<string, number>
            expect(kanban['Todo']).toBe(2)
            expect(kanban['Done']).toBe(1)
        })

        it('should include milestoneSummary when milestones available', async () => {
            const github = {
                getRepoInfo: vi.fn().mockResolvedValue({ owner: 'o', repo: 'r', branch: 'main' }),
                getRepoContext: vi.fn().mockResolvedValue({
                    commit: null,
                    milestones: [
                        {
                            number: 1,
                            title: 'v1.0',
                            state: 'open',
                            openIssues: 3,
                            closedIssues: 7,
                            dueOn: '2025-06-01',
                        },
                    ],
                }),
                getIssues: vi.fn().mockResolvedValue([]),
                getPullRequests: vi.fn().mockResolvedValue([]),
                getWorkflowRuns: vi.fn().mockResolvedValue([]),
                getProjectKanban: vi.fn().mockResolvedValue(null),
                getMilestones: vi.fn().mockResolvedValue([]),
            }
            const resource = resources.find((r) => r.uri === 'memory://github/status')!
            const result = (await resource.handler(
                'memory://github/status',
                createMockContext({ github }) as never
            )) as Record<string, unknown>
            const data = result.data as Record<string, unknown>
            const milestones = data.milestones as {
                openCount: number
                items: { completionPercentage: number }[]
            }
            expect(milestones.openCount).toBe(1)
            expect(milestones.items[0]!.completionPercentage).toBe(70)
        })
    })



    describe('memory://milestones/{number}', () => {
        it('should reject invalid milestone number with InvalidParams', async () => {
            const resource = resources.find((r) => r.uri === 'memory://milestones/{number}')!
            let caught: unknown
            try {
                await resource.handler('memory://milestones/bad', createMockContext() as never)
            } catch (err: unknown) {
                caught = err
            }
            expect(caught).toBeInstanceOf(ProtocolError)
            if (!(caught instanceof ProtocolError)) {
                throw new Error('Expected ProtocolError')
            }
            expect(caught.code).toBe(ProtocolErrorCode.InvalidParams)
            expect(caught.message).toContain('Invalid milestone number')
        })

        it('should reject missing milestone with ResourceNotFound', async () => {
            const github = {
                getRepoInfo: vi.fn().mockResolvedValue({ owner: 'o', repo: 'r', branch: 'main' }),
                getMilestone: vi.fn().mockResolvedValue(null),
            }
            const resource = resources.find((r) => r.uri === 'memory://milestones/{number}')!
            let caught: unknown
            try {
                await resource.handler(
                    'memory://milestones/99',
                    createMockContext({ github }) as never
                )
            } catch (err: unknown) {
                caught = err
            }
            expect(caught).toBeInstanceOf(ProtocolError)
            if (!(caught instanceof ProtocolError)) {
                throw new Error('Expected ProtocolError')
            }
            expect(caught.code).toBe(ProtocolErrorCode.ResourceNotFound)
            expect(caught.message).toContain('not found')
        })

        it('should return milestone with completion percentage', async () => {
            const github = {
                getRepoInfo: vi.fn().mockResolvedValue({ owner: 'o', repo: 'r', branch: 'main' }),
                getMilestone: vi.fn().mockResolvedValue({
                    number: 1,
                    title: 'v1.0',
                    openIssues: 2,
                    closedIssues: 8,
                }),
            }
            const resource = resources.find((r) => r.uri === 'memory://milestones/{number}')!
            const result = (await resource.handler(
                'memory://milestones/1',
                createMockContext({ github }) as never
            )) as Record<string, unknown>
            const data = result.data as Record<string, unknown>
            const ms = data.milestone as Record<string, unknown>
            expect(ms.completionPercentage).toBe(80)
        })
    })
})
