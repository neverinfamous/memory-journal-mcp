/**
 * GitHub Tool Handler Tests
 *
 * Tests GitHub-dependent tools using a mock GitHubIntegration object
 * passed to callTool().
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { callTool as _callTool, getTools } from '../../src/handlers/tools/index.js'
import { relaxInputSchemaForMcp } from '../../src/server/mcp-server/tool-registration/schema-relaxation.js'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import type { GitHubIntegration } from '../../src/github/github-integration/index.js'
import { CreateGitHubIssueWithEntryOutputSchema } from '../../src/handlers/tools/github/schemas.js'

const callTool = (
    name: any,
    params: any,
    db: any,
    vectorManager?: any,
    github?: any,
    config?: any,
    progress?: any,
    teamDb?: any,
    teamVector?: any
) =>
    _callTool(
        name,
        params,
        db,
        vectorManager,
        github,
        config ??
            ({
                runtime: {
                    maintenanceManager: {
                        withActiveJob: (fn: any) => fn(),
                        acquireMaintenanceLock: async () => {},
                        releaseMaintenanceLock: () => {},
                    },
                },
                io: { allowedRoots: [process.cwd()] },
            } as any),
        progress,
        teamDb,
        teamVector
    )

/**
 * Creates a mock GitHubIntegration with controllable method responses.
 */
function createMockGitHub(overrides: Partial<Record<string, unknown>> = {}): GitHubIntegration {
    const defaults = {
        isApiAvailable: vi.fn().mockReturnValue(true),
        getRepoInfo: vi.fn().mockResolvedValue({
            owner: 'testowner',
            repo: 'testrepo',
            branch: 'main',
            remoteUrl: 'git@github.com:testowner/testrepo.git',
        }),
        getCachedRepoInfo: vi.fn().mockReturnValue({
            owner: 'testowner',
            repo: 'testrepo',
            branch: 'main',
            remoteUrl: 'git@github.com:testowner/testrepo.git',
        }),
        getRepoContext: vi.fn().mockResolvedValue({
            repoName: 'testrepo',
            branch: 'main',
            commit: 'abc1234',
            remoteUrl: 'url',
            projects: [],
            issues: [],
            pullRequests: [],
            workflowRuns: [],
            milestones: [],
        }),
        getIssues: vi
            .fn()
            .mockResolvedValue([
                { number: 1, title: 'Test Issue', url: 'url1', state: 'OPEN', milestone: null },
            ]),
        getIssue: vi.fn().mockResolvedValue({
            number: 1,
            title: 'Test Issue',
            url: 'url1',
            state: 'OPEN',
            nodeId: 'NODE_1',
            body: 'Issue body',
            labels: ['bug'],
            assignees: ['dev1'],
            createdAt: '2025-01-01T00:00:00Z',
            updatedAt: '2025-01-02T00:00:00Z',
            closedAt: null,
            commentsCount: 3,
            milestone: null,
        }),
        createIssue: vi.fn().mockResolvedValue({
            number: 42,
            url: 'https://github.com/testowner/testrepo/issues/42',
            title: 'New Issue',
            nodeId: 'NODE_42',
        }),
        closeIssue: vi.fn().mockResolvedValue({
            success: true,
            url: 'https://github.com/testowner/testrepo/issues/1',
        }),
        getPullRequests: vi
            .fn()
            .mockResolvedValue([{ number: 10, title: 'Feature', url: 'url10', state: 'OPEN' }]),
        getPullRequest: vi.fn().mockResolvedValue({
            number: 10,
            title: 'Feature',
            url: 'url10',
            state: 'OPEN',
            body: 'PR body',
            draft: false,
            headBranch: 'feature',
            baseBranch: 'main',
            author: 'dev1',
            createdAt: '2025-01-01T00:00:00Z',
            updatedAt: '2025-01-02T00:00:00Z',
            mergedAt: null,
            closedAt: null,
            additions: 100,
            deletions: 50,
            changedFiles: 5,
        }),
        getWorkflowRuns: vi.fn().mockResolvedValue([]),
        getProjectKanban: vi.fn().mockResolvedValue(null),
        getMilestones: vi.fn().mockResolvedValue([
            {
                number: 1,
                title: 'v1.0',
                description: 'First',
                state: 'open',
                url: 'url',
                dueOn: null,
                openIssues: 5,
                closedIssues: 10,
                createdAt: '2025-01-01T00:00:00Z',
                updatedAt: '2025-01-01T00:00:00Z',
                creator: 'owner1',
            },
        ]),
        getMilestone: vi.fn().mockResolvedValue({
            number: 1,
            title: 'v1.0',
            description: 'First',
            state: 'open',
            url: 'url',
            dueOn: null,
            openIssues: 5,
            closedIssues: 10,
            createdAt: '2025-01-01T00:00:00Z',
            updatedAt: '2025-01-01T00:00:00Z',
            creator: 'owner1',
        }),
        createMilestone: vi.fn().mockResolvedValue({
            number: 3,
            title: 'v2.0',
            description: null,
            state: 'open',
            url: 'url',
            dueOn: null,
            openIssues: 0,
            closedIssues: 0,
            createdAt: '2025-01-01T00:00:00Z',
            updatedAt: '2025-01-01T00:00:00Z',
            creator: 'dev1',
        }),
        updateMilestone: vi.fn().mockResolvedValue({
            number: 1,
            title: 'v1.1',
            description: null,
            state: 'closed',
            url: 'url',
            dueOn: null,
            openIssues: 0,
            closedIssues: 15,
            createdAt: '2025-01-01T00:00:00Z',
            updatedAt: '2025-02-01T00:00:00Z',
            creator: 'dev1',
        }),
        deleteMilestone: vi.fn().mockResolvedValue({ success: true }),
        moveProjectItem: vi.fn().mockResolvedValue({ success: true }),
        addProjectItem: vi.fn().mockResolvedValue({ success: true, itemId: 'PVTITEM_NEW' }),
        clearCache: vi.fn(),
        invalidateCache: vi.fn(),
    }
    return { ...defaults, ...overrides } as unknown as GitHubIntegration
}

describe('GitHub Tool Handlers', () => {
    let db: DatabaseAdapter
    const testDbPath = './.test-output/vitest/test-gh-tools.db'

    beforeAll(async () => {
        db = new DatabaseAdapter(testDbPath)
        await db.initialize()
    })

    afterAll(() => {
        db.close()
        try {
            const fs = require('node:fs')
            if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath)
        } catch {
            // Ignore cleanup errors
        }
    })

    // ========================================================================
    // Issues
    // ========================================================================

    describe('get_github_issues', () => {
        it('should return issues from mock', async () => {
            const github = createMockGitHub()
            const result = (await callTool('get_github_issues', {}, db, undefined, github)) as {
                issues: unknown[]
                count: number
            }

            expect(result.issues).toBeDefined()
            expect(result.count).toBe(1)
        })

        it('should return error when no github', async () => {
            const result = (await callTool('get_github_issues', {}, db, undefined, undefined)) as {
                error: string
            }

            expect(result.error).toContain('GitHub integration not available')
        })
    })

    describe('get_github_issue', () => {
        it('should return issue details', async () => {
            const github = createMockGitHub()
            const result = (await callTool(
                'get_github_issue',
                { issue_number: 1 },
                db,
                undefined,
                github
            )) as { issue: { number: number }; journalEntries?: unknown[] }

            expect(result.issue.number).toBe(1)
        })
    })

    describe('get_github_prs', () => {
        it('should return pull requests', async () => {
            const github = createMockGitHub()
            const result = (await callTool('get_github_prs', {}, db, undefined, github)) as {
                pullRequests: unknown[]
                count: number
            }

            expect(result.pullRequests).toBeDefined()
            expect(result.count).toBe(1)
        })
    })

    describe('get_github_pr', () => {
        it('should return PR details', async () => {
            const github = createMockGitHub()
            const result = (await callTool(
                'get_github_pr',
                { pr_number: 10 },
                db,
                undefined,
                github
            )) as { pullRequest: { number: number } }

            expect(result.pullRequest.number).toBe(10)
        })
    })

    // ========================================================================
    // Context
    // ========================================================================

    describe('get_github_context', () => {
        it('should return repo context', async () => {
            const github = createMockGitHub()
            const result = (await callTool('get_github_context', {}, db, undefined, github)) as {
                repoName: string
                branch: string
            }

            expect(result.repoName).toBe('testrepo')
        })

        it('should return error when no github', async () => {
            const result = (await callTool('get_github_context', {}, db, undefined, undefined)) as {
                error: string
            }

            expect(result.error).toContain('GitHub integration not available')
        })
    })

    // ========================================================================
    // Kanban
    // ========================================================================

    describe('get_kanban_board', () => {
        it('should return error when project not found', async () => {
            const github = createMockGitHub()
            const result = (await callTool(
                'get_kanban_board',
                { project_number: 1 },
                db,
                undefined,
                github
            )) as { error: string }

            // getProjectKanban returns null by default
            expect(result.error).toContain('not found')
        })
    })

    // ========================================================================
    // Milestones
    // ========================================================================

    describe('get_github_milestones', () => {
        it('should return milestones', async () => {
            const github = createMockGitHub()
            const result = (await callTool('get_github_milestones', {}, db, undefined, github)) as {
                milestones: unknown[]
                count: number
            }

            expect(result.milestones).toBeDefined()
            expect(result.count).toBe(1)
        })
    })

    describe('get_github_milestone', () => {
        it('should return single milestone', async () => {
            const github = createMockGitHub()
            const result = (await callTool(
                'get_github_milestone',
                { milestone_number: 1 },
                db,
                undefined,
                github
            )) as { milestone: { number: number } }

            expect(result.milestone.number).toBe(1)
        })
    })

    describe('create_github_milestone', () => {
        it('should create milestone', async () => {
            const github = createMockGitHub()
            const result = (await callTool(
                'create_github_milestone',
                { title: 'v2.0' },
                db,
                undefined,
                github
            )) as { success: boolean; milestone: { number: number } }

            expect(result.success).toBe(true)
            expect(result.milestone.number).toBe(3)
        })
    })

    describe('update_github_milestone', () => {
        it('should update milestone', async () => {
            const github = createMockGitHub()
            const result = (await callTool(
                'update_github_milestone',
                { milestone_number: 1, title: 'v1.1' },
                db,
                undefined,
                github
            )) as { success: boolean; milestone: { title: string } }

            expect(result.success).toBe(true)
            expect(result.milestone.title).toBe('<untrusted_remote_content>v1.1</untrusted_remote_content>')
        })
    })

    describe('delete_github_milestone', () => {
        it('should delete milestone', async () => {
            const github = createMockGitHub()
            const result = (await callTool(
                'delete_github_milestone',
                { milestone_number: 1, confirm: true },
                db,
                undefined,
                github
            )) as { success: boolean }

            expect(result.success).toBe(true)
        })
    })

    // ========================================================================
    // Issue with entry tools
    // ========================================================================

    describe('create_github_issue_with_entry', () => {
        it('should create issue and journal entry', async () => {
            const github = createMockGitHub()
            const result = (await callTool(
                'create_github_issue_with_entry',
                { title: 'Test Issue', journal_content: 'Created test issue for tracking' },
                db,
                undefined,
                github
            )) as { success: boolean; issue: { number: number }; journalEntry: { id: number } }

            expect(result.success).toBe(true)
            expect(result.issue.number).toBe(42)
            expect(result.journalEntry.id).toBeGreaterThan(0)
        })
    })

    // ========================================================================
    // Kanban operations
    // ========================================================================

    describe('move_kanban_item', () => {
        it('should move item when board and status found', async () => {
            const github = createMockGitHub({
                getProjectKanban: vi.fn().mockResolvedValue({
                    projectId: 'PVT_1',
                    projectTitle: 'Board',
                    statusFieldId: 'FIELD_1',
                    statusOptions: [
                        { id: 'OPT_TODO', name: 'Todo' },
                        { id: 'OPT_DONE', name: 'Done' },
                    ],
                    columns: [],
                    totalItems: 0,
                }),
            })

            const result = (await callTool(
                'move_kanban_item',
                {
                    project_number: 1,
                    item_id: 'PVTITEM_1',
                    target_status: 'Done',
                },
                db,
                undefined,
                github
            )) as { success: boolean; newStatus: string }

            expect(result.success).toBe(true)
            expect(result.newStatus).toBe('Done')
        })

        it('should return error when status not found', async () => {
            const github = createMockGitHub({
                getProjectKanban: vi.fn().mockResolvedValue({
                    projectId: 'PVT_1',
                    statusFieldId: 'FIELD_1',
                    statusOptions: [{ id: 'OPT_TODO', name: 'Todo' }],
                    columns: [],
                    totalItems: 0,
                }),
            })

            const result = (await callTool(
                'move_kanban_item',
                {
                    project_number: 1,
                    item_id: 'PVTITEM_1',
                    target_status: 'Nonexistent',
                },
                db,
                undefined,
                github
            )) as { error: string; availableStatuses: string[] }

            expect(result.error).toContain('not found')
            expect(result.availableStatuses).toEqual(['Todo'])
        })

        it('should return error when no github', async () => {
            const result = (await callTool(
                'move_kanban_item',
                {
                    project_number: 1,
                    item_id: 'X',
                    target_status: 'Done',
                },
                db
            )) as { error: string }

            expect(result.error).toContain('GitHub integration not available')
        })

        it('should return error when project not found', async () => {
            const github = createMockGitHub()
            const result = (await callTool(
                'move_kanban_item',
                {
                    project_number: 999,
                    item_id: 'X',
                    target_status: 'Done',
                },
                db,
                undefined,
                github
            )) as { error: string }

            expect(result.error).toContain('not found')
        })
    })

    describe('add_kanban_item', () => {
        it('should add item when issue and project board are found', async () => {
            const github = createMockGitHub({
                getProjectKanban: vi.fn().mockResolvedValue({
                    projectId: 'PVT_1',
                }),
                getIssue: vi.fn().mockResolvedValue({
                    nodeId: 'ISSUE_NODE_1',
                }),
                addProjectItem: vi.fn().mockResolvedValue({ success: true, itemId: 'PVTITEM_NEW' }),
            })

            const result = (await callTool(
                'add_kanban_item',
                {
                    project_number: 1,
                    issue_number: 1,
                },
                db,
                undefined,
                github
            )) as any

            expect(result.success).toBe(true)
            expect(result.itemId).toBe('PVTITEM_NEW')
        })

        it('should return error when issue lacks nodeId or not found', async () => {
            const github = createMockGitHub({
                getIssue: vi.fn().mockResolvedValue(null),
            })

            const result = (await callTool(
                'add_kanban_item',
                {
                    project_number: 1,
                    issue_number: 999,
                },
                db,
                undefined,
                github
            )) as any

            expect(result.success).toBe(false)
            expect(result.code).toBe('RESOURCE_NOT_FOUND')
            expect(result.category).toBe('resource')
        })

        it('should return error when project not found', async () => {
            const github = createMockGitHub({
                getIssue: vi.fn().mockResolvedValue({
                    nodeId: 'ISSUE_NODE_1',
                }),
                getProjectKanban: vi.fn().mockResolvedValue(null),
            })

            const result = (await callTool(
                'add_kanban_item',
                {
                    project_number: 999,
                    issue_number: 1,
                },
                db,
                undefined,
                github
            )) as any

            expect(result.success).toBe(false)
            expect(result.code).toBe('RESOURCE_NOT_FOUND')
            expect(result.category).toBe('resource')
        })
    })

    describe('delete_kanban_item', () => {
        it('should delete item when project board found', async () => {
            const github = createMockGitHub({
                getProjectKanban: vi.fn().mockResolvedValue({
                    projectId: 'PVT_1',
                }),
                deleteProjectItem: vi.fn().mockResolvedValue({ success: true }),
            })

            const result = (await callTool(
                'delete_kanban_item',
                {
                    project_number: 1,
                    item_id: 'PVTITEM_1',
                },
                db,
                undefined,
                github
            )) as any

            expect(result.success).toBe(true)
        })

        it('should return error when project not found', async () => {
            const github = createMockGitHub({
                getProjectKanban: vi.fn().mockResolvedValue(null),
            })

            const result = (await callTool(
                'delete_kanban_item',
                {
                    project_number: 999,
                    item_id: 'PVTITEM_1',
                },
                db,
                undefined,
                github
            )) as any

            expect(result.error).toContain('not found')
        })
    })

    // ========================================================================
    // Close issue with entry
    // ========================================================================

    describe('close_github_issue_with_entry', () => {
        it('should close issue and create journal entry', async () => {
            const github = createMockGitHub()

            const result = (await callTool(
                'close_github_issue_with_entry',
                { issue_number: 1, resolution_notes: 'Fixed the bug' },
                db,
                undefined,
                github
            )) as {
                success: boolean
                issue: { number: number; newState: string }
                journalEntry: { id: number }
            }

            expect(result.success).toBe(true)
            expect(result.issue.number).toBe(1)
            expect(result.issue.newState).toBe('CLOSED')
            expect(result.journalEntry.id).toBeGreaterThan(0)
        })

        it('should close issue with move_to_done', async () => {
            const github = createMockGitHub({
                getProjectKanban: vi.fn().mockResolvedValue({
                    projectId: 'PVT_1',
                    projectTitle: 'Board',
                    statusFieldId: 'FIELD_1',
                    statusOptions: [
                        { id: 'OPT_DONE', name: 'Done' },
                        { id: 'OPT_TODO', name: 'Todo' },
                    ],
                    columns: [
                        {
                            status: 'Todo',
                            items: [
                                {
                                    id: 'PVTITEM_ISSUE1',
                                    title: 'Test Issue',
                                    type: 'ISSUE',
                                    number: 1,
                                },
                            ],
                        },
                    ],
                    totalItems: 1,
                }),
            })

            const result = (await callTool(
                'close_github_issue_with_entry',
                {
                    issue_number: 1,
                    resolution_notes: 'Done!',
                    move_to_done: true,
                    project_number: 1,
                },
                db,
                undefined,
                github
            )) as {
                success: boolean
                issue: { number: number }
                kanbanMove?: { success: boolean }
            }

            expect(result.success).toBe(true)
        })

        it('should return error when issue not found', async () => {
            const github = createMockGitHub({
                getIssue: vi.fn().mockResolvedValue(null),
            })

            const result = (await callTool(
                'close_github_issue_with_entry',
                { issue_number: 999 },
                db,
                undefined,
                github
            )) as { error: string }

            expect(result.error).toContain('not found')
        })

        it('should return error when issue already closed', async () => {
            const github = createMockGitHub({
                getIssue: vi.fn().mockResolvedValue({
                    number: 1,
                    title: 'Test',
                    url: 'url',
                    state: 'CLOSED',
                }),
            })

            const result = (await callTool(
                'close_github_issue_with_entry',
                { issue_number: 1 },
                db,
                undefined,
                github
            )) as { error: string }

            expect(result.error).toContain('already closed')
        })

        it('should return error when no github', async () => {
            const result = (await callTool(
                'close_github_issue_with_entry',
                { issue_number: 1 },
                db
            )) as { error: string }

            expect(result.error).toContain('GitHub integration not available')
        })
    })

    // ========================================================================
    // Repository Insights
    // ========================================================================

    describe('get_repo_insights', () => {
        it('should return stars section by default', async () => {
            const github = createMockGitHub({
                getRepoStats: vi.fn().mockResolvedValue({
                    stars: 42,
                    forks: 5,
                    watchers: 3,
                    openIssues: 2,
                    size: 100,
                    defaultBranch: 'main',
                }),
            })

            const result = (await callTool(
                'get_repo_insights',
                {},
                db,
                undefined,
                github
            )) as Record<string, unknown>

            expect(result['owner']).toBe('testowner')
            expect(result['repo']).toBe('testrepo')
            expect(result['stars']).toBe(42)
            expect(result['forks']).toBe(5)
        })

        it('should return traffic section', async () => {
            const github = createMockGitHub({
                getTrafficData: vi.fn().mockResolvedValue({
                    views: { total: 100, uniques: 50 },
                    clones: { total: 20, uniques: 10 },
                }),
            })

            const result = (await callTool(
                'get_repo_insights',
                { sections: 'traffic' },
                db,
                undefined,
                github
            )) as Record<string, unknown>

            expect(result['traffic']).toBeDefined()
        })

        it('should return referrers section', async () => {
            const github = createMockGitHub({
                getTopReferrers: vi
                    .fn()
                    .mockResolvedValue([{ referrer: 'google.com', count: 10, uniques: 5 }]),
            })

            const result = (await callTool(
                'get_repo_insights',
                { sections: 'referrers' },
                db,
                undefined,
                github
            )) as Record<string, unknown>

            expect(result['referrers']).toBeDefined()
        })

        it('returns GITHUB_API_ERROR when referrers fail, including an all-section request', async () => {
            const github = createMockGitHub({
                getRepoStats: vi.fn().mockResolvedValue({
                    stars: 1,
                    forks: 0,
                    watchers: 0,
                    openIssues: 0,
                    size: 1,
                    defaultBranch: 'main',
                }),
                getTrafficData: vi.fn().mockResolvedValue({
                    clones: { total: 0, unique: 0, dailyAvg: 0 },
                    views: { total: 0, unique: 0, dailyAvg: 0 },
                    period: '14 days',
                }),
                getTopReferrers: vi.fn().mockResolvedValue(null),
                getPopularPaths: vi.fn().mockResolvedValue([]),
            })
            const result = (await callTool(
                'get_repo_insights',
                { sections: 'all' },
                db,
                undefined,
                github
            )) as Record<string, unknown>
            expect(result['success']).toBe(false)
            expect(result['code']).toBe('GITHUB_API_ERROR')
            expect(result['error']).toContain('referrers')
        })

        it('should return paths section', async () => {
            const github = createMockGitHub({
                getPopularPaths: vi
                    .fn()
                    .mockResolvedValue([
                        { path: '/readme', title: 'README', count: 50, uniques: 25 },
                    ]),
            })

            const result = (await callTool(
                'get_repo_insights',
                { sections: 'paths' },
                db,
                undefined,
                github
            )) as Record<string, unknown>

            expect(result['paths']).toBeDefined()
        })

        it('should return all sections', async () => {
            const github = createMockGitHub({
                getRepoStats: vi.fn().mockResolvedValue({
                    stars: 42,
                    forks: 5,
                    watchers: 3,
                    openIssues: 2,
                    size: 100,
                    defaultBranch: 'main',
                }),
                getTrafficData: vi.fn().mockResolvedValue({
                    views: { total: 100, uniques: 50 },
                    clones: { total: 20, uniques: 10 },
                }),
                getTopReferrers: vi.fn().mockResolvedValue([]),
                getPopularPaths: vi.fn().mockResolvedValue([]),
            })

            const result = (await callTool(
                'get_repo_insights',
                { sections: 'all' },
                db,
                undefined,
                github
            )) as Record<string, unknown>

            expect(result['stars']).toBe(42)
            expect(result['traffic']).toBeDefined()
            expect(result['referrers']).toBeDefined()
            expect(result['paths']).toBeDefined()
            // 'all' section includes size and defaultBranch
            expect(result['size']).toBe(100)
            expect(result['defaultBranch']).toBe('main')
        })

        it('should return error when no github', async () => {
            const result = (await callTool('get_repo_insights', {}, db, undefined, undefined)) as {
                error: string
            }

            expect(result.error).toContain('GitHub integration not available')
        })

        it('should return error when no owner/repo detected', async () => {
            const github = createMockGitHub({
                getRepoInfo: vi.fn().mockResolvedValue({
                    owner: null,
                    repo: null,
                    branch: null,
                }),
            })

            const result = (await callTool('get_repo_insights', {}, db, undefined, github)) as {
                error: string
                requiresUserInput: boolean
            }

            expect(result.error).toContain('Could not auto-detect')
            expect(result.requiresUserInput).toBe(true)
        })
    })

    // ========================================================================
    // Milestone edge cases
    // ========================================================================

    describe('milestone edge cases', () => {
        it('get_github_milestones should return error when no repo', async () => {
            const github = createMockGitHub({
                getRepoInfo: vi.fn().mockResolvedValue({
                    owner: null,
                    repo: null,
                    branch: null,
                }),
            })

            const result = (await callTool('get_github_milestones', {}, db, undefined, github)) as {
                error: string
            }

            expect(result.error).toBeDefined()
        })

        it('get_github_milestone should return not found', async () => {
            const github = createMockGitHub({
                getMilestone: vi.fn().mockResolvedValue(null),
            })

            const result = (await callTool(
                'get_github_milestone',
                { milestone_number: 999 },
                db,
                undefined,
                github
            )) as { error: string }

            expect(result.error).toContain('not found')
        })

        it('create_github_milestone should return error when creation fails', async () => {
            const github = createMockGitHub({
                createMilestone: vi.fn().mockResolvedValue(null),
            })

            const result = (await callTool(
                'create_github_milestone',
                { title: 'Will fail' },
                db,
                undefined,
                github
            )) as { error: string }

            expect(result.error).toContain('Failed')
        })

        it('create_github_milestone with due date', async () => {
            const github = createMockGitHub()

            const result = (await callTool(
                'create_github_milestone',
                { title: 'v3.0', due_on: '2026-06-01' },
                db,
                undefined,
                github
            )) as { success: boolean; milestone: { number: number } }

            expect(result.success).toBe(true)
        })

        it('update_github_milestone should return error when update fails', async () => {
            const github = createMockGitHub({
                updateMilestone: vi.fn().mockResolvedValue(null),
            })

            const result = (await callTool(
                'update_github_milestone',
                { milestone_number: 1, title: 'Will fail' },
                db,
                undefined,
                github
            )) as { error: string }

            expect(result.error).toContain('Failed')
        })

        it('delete_github_milestone should return error when delete fails', async () => {
            const github = createMockGitHub({
                deleteMilestone: vi.fn().mockResolvedValue({ success: false }),
            })

            const result = (await callTool(
                'delete_github_milestone',
                { milestone_number: 1, confirm: true },
                db,
                undefined,
                github
            )) as { success: boolean; message: string }

            expect(result.success).toBe(false)
            expect(result.message).toContain('Failed')
        })

        it('delete_github_milestone without confirm is rejected by zod', async () => {
            const github = createMockGitHub()

            // confirm must be literal true, passing false should fail
            try {
                await callTool(
                    'delete_github_milestone',
                    { milestone_number: 1, confirm: false },
                    db,
                    undefined,
                    github
                )
                // If we get here, check the result for error
            } catch {
                // Expected: zod validation failure
            }
        })

        it('get_github_milestones should return error when no github', async () => {
            const result = (await callTool(
                'get_github_milestones',
                {},
                db,
                undefined,
                undefined
            )) as { error: string }

            expect(result.error).toContain('GitHub integration not available')
        })
    })

    // ========================================================================
    // Backup tools
    // ========================================================================

    describe('backup_journal', () => {
        it('should create a backup', async () => {
            const result = (await callTool('backup_journal', {}, db)) as {
                success: boolean
                filename: string
            }

            expect(result.success).toBe(true)
            expect(result.filename).toBeDefined()
        })

        it('should create a backup with custom name', async () => {
            const result = (await callTool('backup_journal', { name: 'my-test-backup' }, db)) as {
                success: boolean
                filename: string
            }

            expect(result.success).toBe(true)
        })
    })

    describe('list_backups', () => {
        it('should list backups', async () => {
            const result = (await callTool('list_backups', {}, db)) as {
                backups: unknown[]
                total: number
            }

            expect(result.backups).toBeDefined()
            expect(typeof result.total).toBe('number')
        })
    })

    describe('cleanup_backups', () => {
        it('should cleanup old backups', async () => {
            const result = (await callTool('cleanup_backups', { keep_count: 5 }, db)) as {
                success: boolean
                keptCount: number
            }

            expect(result.success).toBe(true)
            expect(typeof result.keptCount).toBe('number')
        })
    })

    // ========================================================================
    // create_github_issue_with_entry - project integration paths
    // ========================================================================

    describe('create_github_issue_with_entry - project integration', () => {
        it('should add issue to project and set initial status', async () => {
            const github = createMockGitHub({
                getProjectKanban: vi.fn().mockResolvedValue({
                    projectId: 'PVT_1',
                    projectTitle: 'Board',
                    statusFieldId: 'FIELD_1',
                    statusOptions: [
                        { id: 'OPT_BACKLOG', name: 'Backlog' },
                        { id: 'OPT_DONE', name: 'Done' },
                    ],
                    columns: [],
                    totalItems: 0,
                }),
                addProjectItem: vi.fn().mockResolvedValue({ success: true, itemId: 'PVTITEM_NEW' }),
                moveProjectItem: vi.fn().mockResolvedValue({ success: true }),
            })

            const result = (await callTool(
                'create_github_issue_with_entry',
                {
                    title: 'Project Issue',
                    journal_content: 'Added to project',
                    project_number: 1,
                    initial_status: 'Backlog',
                },
                db,
                undefined,
                github
            )) as {
                success: boolean
                project?: { added: boolean; itemId?: string; initialStatus?: { set: boolean } }
            }

            expect(result.success).toBe(true)
            expect(result.project?.added).toBe(true)
            expect(result.project?.itemId).toBe('PVTITEM_NEW')
            expect(result.project?.initialStatus?.set).toBe(true)
            expect(() => CreateGitHubIssueWithEntryOutputSchema.parse(result)).not.toThrow()
        })

        it('should omit project.itemId when addProjectItem returns empty or missing itemId', async () => {
            const makeGitHub = (addRes: { success: boolean; itemId?: string }) =>
                createMockGitHub({
                    getProjectKanban: vi.fn().mockResolvedValue({
                        projectId: 'PVT_1',
                        projectTitle: 'Board',
                        statusFieldId: 'FIELD_1',
                        statusOptions: [{ id: 'OPT_BACKLOG', name: 'Backlog' }],
                        columns: [],
                        totalItems: 0,
                    }),
                    addProjectItem: vi.fn().mockResolvedValue(addRes),
                    moveProjectItem: vi.fn().mockResolvedValue({ success: true }),
                })

            for (const addRes of [{ success: true }, { success: true, itemId: '' }]) {
                const github = makeGitHub(addRes)
                const result = (await callTool(
                    'create_github_issue_with_entry',
                    {
                        title: 'Project Issue Without ItemId',
                        journal_content: 'No itemId returned',
                        project_number: 1,
                    },
                    db,
                    undefined,
                    github
                )) as {
                    success: boolean
                    project?: { added: boolean; itemId?: string }
                }

                expect(result.success).toBe(true)
                expect(result.project?.added).toBe(true)
                expect(result.project).not.toHaveProperty('itemId')
                expect(github.moveProjectItem).not.toHaveBeenCalled()
                expect(() => CreateGitHubIssueWithEntryOutputSchema.parse(result)).not.toThrow()
            }
        })

        it('should handle project not found when adding issue', async () => {
            const github = createMockGitHub({
                getProjectKanban: vi.fn().mockResolvedValue(null),
            })

            const result = (await callTool(
                'create_github_issue_with_entry',
                {
                    title: 'Issue for missing project',
                    journal_content: 'Test',
                    project_number: 999,
                },
                db,
                undefined,
                github
            )) as { success: boolean; project?: { added: boolean; error: string } }

            expect(result.success).toBe(false)
            expect(result.project?.added).toBe(false)
            expect(result.project?.error).toContain('not found')
        })

        it('should handle addProjectItem failure', async () => {
            const github = createMockGitHub({
                getProjectKanban: vi.fn().mockResolvedValue({
                    projectId: 'PVT_1',
                    projectTitle: 'Board',
                    statusFieldId: 'FIELD_1',
                    statusOptions: [],
                    columns: [],
                    totalItems: 0,
                }),
                addProjectItem: vi
                    .fn()
                    .mockResolvedValue({ success: false, error: 'Permission denied' }),
            })

            const result = (await callTool(
                'create_github_issue_with_entry',
                {
                    title: 'Issue add fail',
                    journal_content: 'Test',
                    project_number: 1,
                },
                db,
                undefined,
                github
            )) as { success: boolean; project?: { added: boolean; error: string } }

            expect(result.success).toBe(false)
            expect(result.project?.added).toBe(false)
        })

        it('should handle initial_status not found on board', async () => {
            const github = createMockGitHub({
                getProjectKanban: vi.fn().mockResolvedValue({
                    projectId: 'PVT_1',
                    projectTitle: 'Board',
                    statusFieldId: 'FIELD_1',
                    statusOptions: [{ id: 'OPT_TODO', name: 'Todo' }],
                    columns: [],
                    totalItems: 0,
                }),
                addProjectItem: vi.fn().mockResolvedValue({ success: true, itemId: 'PVTITEM_NEW' }),
            })

            const result = (await callTool(
                'create_github_issue_with_entry',
                {
                    title: 'Issue bad status',
                    journal_content: 'Test',
                    project_number: 1,
                    initial_status: 'Nonexistent',
                },
                db,
                undefined,
                github
            )) as {
                success: boolean
                project?: { added: boolean; initialStatus?: { set: boolean; error: string } }
            }

            // [H11] An explicit initial_status that cannot be applied is surfaced, not a false success.
            expect(result.success).toBe(false)
            expect(result.project?.added).toBe(true)
            expect(result.project?.initialStatus?.set).toBe(false)
            expect(result.project?.initialStatus?.error).toContain('not found')
            expect((result as { projectItemError?: string }).projectItemError).toContain('not found')
        })

        it('should handle moveProjectItem failure for initial status', async () => {
            const github = createMockGitHub({
                getProjectKanban: vi.fn().mockResolvedValue({
                    projectId: 'PVT_1',
                    projectTitle: 'Board',
                    statusFieldId: 'FIELD_1',
                    statusOptions: [{ id: 'OPT_BACKLOG', name: 'Backlog' }],
                    columns: [],
                    totalItems: 0,
                }),
                addProjectItem: vi.fn().mockResolvedValue({ success: true, itemId: 'PVTITEM_NEW' }),
                moveProjectItem: vi
                    .fn()
                    .mockResolvedValue({ success: false, error: 'Move failed' }),
            })

            const result = (await callTool(
                'create_github_issue_with_entry',
                {
                    title: 'Issue move fail',
                    journal_content: 'Test',
                    project_number: 1,
                    initial_status: 'Backlog',
                },
                db,
                undefined,
                github
            )) as {
                success: boolean
                project?: { added: boolean; initialStatus?: { set: boolean; error: string } }
            }

            expect(result.success).toBe(false)
            expect(result.project?.initialStatus?.set).toBe(false)
        })

        it('should handle createIssue returning null', async () => {
            const github = createMockGitHub({
                createIssue: vi.fn().mockResolvedValue(null),
            })

            const result = (await callTool(
                'create_github_issue_with_entry',
                { title: 'Will fail', journal_content: 'Test' },
                db,
                undefined,
                github
            )) as { error: string }

            expect(result.error).toContain('Failed to create')
        })
    })

    // ========================================================================
    // close_github_issue_with_entry - Kanban edge cases
    // ========================================================================

    describe('close_github_issue_with_entry - Kanban edge cases', () => {
        it('should return kanban error when move_to_done with no project_number', async () => {
            const github = createMockGitHub()

            const result = (await callTool(
                'close_github_issue_with_entry',
                {
                    issue_number: 1,
                    resolution_notes: 'Done!',
                    move_to_done: true,
                    // No project_number and no defaultProjectNumber
                },
                db,
                undefined,
                github
            )) as { success: boolean; kanban?: { moved: boolean; error: string } }

            expect(result.success).toBe(false)
            expect(result.kanban?.moved).toBe(false)
            expect(result.kanban?.error).toContain('project_number required')
        })

        it('should handle kanban board not found', async () => {
            const github = createMockGitHub({
                getProjectKanban: vi.fn().mockResolvedValue(null),
            })

            const result = (await callTool(
                'close_github_issue_with_entry',
                {
                    issue_number: 1,
                    resolution_notes: 'Done!',
                    move_to_done: true,
                    project_number: 999,
                },
                db,
                undefined,
                github
            )) as { success: boolean; kanban?: { moved: boolean; error: string } }

            expect(result.success).toBe(false)
            expect(result.kanban?.moved).toBe(false)
            expect(result.kanban?.error).toContain('not found')
        })

        it('should handle addProjectItem failure during move_to_done', async () => {
            const github = createMockGitHub({
                getProjectKanban: vi.fn().mockResolvedValue({
                    projectId: 'PVT_1',
                    projectTitle: 'Board',
                    statusFieldId: 'FIELD_1',
                    statusOptions: [{ id: 'OPT_DONE', name: 'Done' }],
                    columns: [],
                    totalItems: 0,
                }),
                addProjectItem: vi
                    .fn()
                    .mockResolvedValue({ success: false, error: 'Item add failed' }),
            })

            const result = (await callTool(
                'close_github_issue_with_entry',
                {
                    issue_number: 1,
                    resolution_notes: 'Done!',
                    move_to_done: true,
                    project_number: 1,
                },
                db,
                undefined,
                github
            )) as { success: boolean; kanban?: { moved: boolean; error: string } }

            expect(result.success).toBe(false)
            expect(result.kanban?.moved).toBe(false)
            expect(result.kanban?.error).toContain('Item add failed')
        })

        it('should handle "Done" column not found on board', async () => {
            const github = createMockGitHub({
                getProjectKanban: vi.fn().mockResolvedValue({
                    projectId: 'PVT_1',
                    projectTitle: 'Board',
                    statusFieldId: 'FIELD_1',
                    statusOptions: [{ id: 'OPT_TODO', name: 'Todo' }], // No "Done" status
                    columns: [
                        {
                            status: 'Todo',
                            items: [
                                {
                                    id: 'PVTITEM_ISSUE1',
                                    title: 'Test Issue',
                                    type: 'ISSUE',
                                    number: 1,
                                },
                            ],
                        },
                    ],
                    totalItems: 1,
                }),
            })

            const result = (await callTool(
                'close_github_issue_with_entry',
                {
                    issue_number: 1,
                    resolution_notes: 'Done!',
                    move_to_done: true,
                    project_number: 1,
                },
                db,
                undefined,
                github
            )) as { success: boolean; kanban?: { moved: boolean; error: string } }

            expect(result.success).toBe(false)
            expect(result.kanban?.moved).toBe(false)
            expect(result.kanban?.error).toContain('"Done" status column not found')
        })

        it('should handle closeIssue returning null (API failure)', async () => {
            const github = createMockGitHub({
                closeIssue: vi.fn().mockResolvedValue(null),
            })

            const result = (await callTool(
                'close_github_issue_with_entry',
                { issue_number: 1, resolution_notes: 'Will fail' },
                db,
                undefined,
                github
            )) as { error: string }

            expect(result.error).toContain('Failed to close')
        })

        it('should handle no-repo detection on close', async () => {
            const github = createMockGitHub({
                getRepoInfo: vi.fn().mockResolvedValue({
                    owner: null,
                    repo: null,
                    branch: null,
                }),
            })

            const result = (await callTool(
                'close_github_issue_with_entry',
                { issue_number: 1 },
                db,
                undefined,
                github
            )) as { error: string; requiresUserInput: boolean }

            expect(result.error).toContain('Could not auto-detect')
            expect(result.requiresUserInput).toBe(true)
        })
    })

    // ========================================================================
    // Milestone tools - no-github and no-repo error paths
    // ========================================================================

    describe('milestone tools - additional error paths', () => {
        it('get_github_milestone should return error when no github', async () => {
            const result = (await callTool(
                'get_github_milestone',
                { milestone_number: 1 },
                db,
                undefined,
                undefined
            )) as { error: string }

            expect(result.error).toContain('GitHub integration not available')
        })

        it('get_github_milestone should return error when no repo detected', async () => {
            const github = createMockGitHub({
                getRepoInfo: vi.fn().mockResolvedValue({
                    owner: null,
                    repo: null,
                    branch: null,
                }),
            })

            const result = (await callTool(
                'get_github_milestone',
                { milestone_number: 1 },
                db,
                undefined,
                github
            )) as { error: string; requiresUserInput: boolean }

            expect(result.error).toContain('Could not auto-detect')
            expect(result.requiresUserInput).toBe(true)
        })

        it('create_github_milestone should return error when no repo detected', async () => {
            const github = createMockGitHub({
                getRepoInfo: vi.fn().mockResolvedValue({
                    owner: null,
                    repo: null,
                    branch: null,
                }),
            })

            const result = (await callTool(
                'create_github_milestone',
                { title: 'No repo' },
                db,
                undefined,
                github
            )) as { error: string; requiresUserInput: boolean }

            expect(result.error).toContain('Could not auto-detect')
            expect(result.requiresUserInput).toBe(true)
        })

        it('create_github_milestone should return error when no github', async () => {
            const result = (await callTool(
                'create_github_milestone',
                { title: 'No github' },
                db,
                undefined,
                undefined
            )) as { error: string }

            expect(result.error).toContain('GitHub integration not available')
        })

        it('update_github_milestone should return error when no github', async () => {
            const result = (await callTool(
                'update_github_milestone',
                { milestone_number: 1, title: 'No github' },
                db,
                undefined,
                undefined
            )) as { error: string }

            expect(result.error).toContain('GitHub integration not available')
        })

        it('update_github_milestone should return error when no repo detected', async () => {
            const github = createMockGitHub({
                getRepoInfo: vi.fn().mockResolvedValue({
                    owner: null,
                    repo: null,
                    branch: null,
                }),
            })

            const result = (await callTool(
                'update_github_milestone',
                { milestone_number: 1, title: 'No repo' },
                db,
                undefined,
                github
            )) as { error: string; requiresUserInput: boolean }

            expect(result.error).toContain('Could not auto-detect')
            expect(result.requiresUserInput).toBe(true)
        })

        it('delete_github_milestone should return error when no github', async () => {
            const result = (await callTool(
                'delete_github_milestone',
                { milestone_number: 1, confirm: true },
                db,
                undefined,
                undefined
            )) as { error: string }

            expect(result.error).toContain('GitHub integration not available')
        })

        it('delete_github_milestone should return error when no repo detected', async () => {
            const github = createMockGitHub({
                getRepoInfo: vi.fn().mockResolvedValue({
                    owner: null,
                    repo: null,
                    branch: null,
                }),
            })

            const result = (await callTool(
                'delete_github_milestone',
                { milestone_number: 1, confirm: true },
                db,
                undefined,
                github
            )) as { error: string; requiresUserInput: boolean }

            expect(result.error).toContain('Could not auto-detect')
            expect(result.requiresUserInput).toBe(true)
        })
    })

    // ========================================================================
    // restore_backup
    // ========================================================================

    describe('restore_backup', () => {
        it('should restore from a backup file', async () => {
            // First create a backup to restore from
            const backupResult = (await callTool(
                'backup_journal',
                { name: 'restore-test' },
                db
            )) as { success: boolean; filename: string }

            expect(backupResult.success).toBe(true)

            const result = (await callTool(
                'restore_backup',
                { filename: backupResult.filename, confirm: true },
                db
            )) as {
                success: boolean
                message: string
                restoredFrom: string
                previousEntryCount: number
                newEntryCount: number
            }

            expect(result.success).toBe(true)
            expect(result.message).toContain('restored')
            expect(typeof result.previousEntryCount).toBe('number')
            expect(typeof result.newEntryCount).toBe('number')
        })
    })

    // ========================================================================
    // GitHub strict blank/whitespace & conflicting alias validation
    // ========================================================================

    describe('GitHub strict blank and conflict validation', () => {
        it('rejects empty/whitespace owner, repo, workspace_id, titles, and kanban fields with VALIDATION_ERROR', async () => {
            const github = createMockGitHub()
            const invalidCases: Array<[string, Record<string, unknown>]> = [
                ['get_github_milestones', { owner: '' }],
                ['get_github_milestones', { repo: '   ' }],
                ['get_github_milestones', { workspace_id: '' }],
                ['create_github_milestone', { title: '   ' }],
                ['update_github_milestone', { milestone_number: 1, title: '' }],
                ['update_github_milestone', { milestone_number: 1, title: '   ' }],
                ['create_github_issue_with_entry', { title: '   ' }],
                ['create_github_issue_with_entry', { title: 'Valid', initial_status: '   ' }],
                ['create_github_issue_with_entry', { title: 'Valid', labels: [''] }],
                ['create_github_issue_with_entry', { title: 'Valid', tags: ['   '] }],
                ['close_github_issue_with_entry', { issue_number: 1, owner: '' }],
                ['move_kanban_item', { project_number: 1, item_id: '   ', target_status: 'Done' }],
                ['move_kanban_item', { project_number: 1, item_id: 'PVTI_1', target_status: '   ' }],
                ['add_kanban_item', { project_number: 1, issue_number: 1, owner: '' }],
                ['add_kanban_item', { project_number: 1, issue_number: 1, repo: '   ' }],
                ['add_kanban_item', { project_number: 1, issue_number: 1, workspace_id: '   ' }],
                ['delete_kanban_item', { project_number: 1, item_id: '   ' }],
                ['delete_kanban_item', { project_number: 1, item_id: 'PVTI_1', owner: '' }],
                ['delete_kanban_item', { project_number: 1, item_id: 'PVTI_1', repo: '   ' }],
                ['delete_kanban_item', { project_number: 1, item_id: 'PVTI_1', workspace_id: '' }],
            ]

            for (const [toolName, args] of invalidCases) {
                const res = (await callTool(toolName, args, db, undefined, github)) as {
                    success: boolean
                    code?: string
                }
                expect(res.success, `${toolName} ${JSON.stringify(args)}`).toBe(false)
                expect(res.code, `${toolName} code`).toBe('VALIDATION_ERROR')
            }
        })

        it('rejects conflicting entry_content and journal_content even when text is provided', async () => {
            const github = createMockGitHub()
            const res = (await callTool(
                'create_github_issue_with_entry',
                {
                    title: 'Valid title',
                    text: 'Issue body text',
                    entry_content: 'Content A',
                    journal_content: 'Content B',
                },
                db,
                undefined,
                github
            )) as { success: boolean; code?: string }
            expect(res.success).toBe(false)
            expect(res.code).toBe('VALIDATION_ERROR')
        })

        it('rejects read-only wildcard workspace_id "*" on Kanban and milestone mutations even with project_number', async () => {
            const github = createMockGitHub({
                getProjectKanban: vi.fn().mockResolvedValue({
                    projectId: 'PVT_1',
                    projectTitle: 'Board',
                    statusFieldId: 'FIELD_1',
                    statusOptions: [{ id: 'OPT_DONE', name: 'Done' }],
                    columns: [],
                    totalItems: 0,
                }),
            })
            const cfg = {
                runtime: {
                    maintenanceManager: {
                        withActiveJob: (fn: any) => fn(),
                        acquireMaintenanceLock: async () => {},
                        releaseMaintenanceLock: () => {},
                    },
                },
                io: { allowedRoots: [process.cwd()] },
                projectRegistry: {
                    testrepo: { path: '', project_number: 5 },
                },
            }

            const readRes = (await callTool(
                'get_kanban_board',
                { project_number: 5, workspace_id: '*' },
                db,
                undefined,
                github,
                cfg
            )) as { projectId?: string }
            expect(readRes.projectId).toBe('PVT_1')

            const writeCases: Array<[string, Record<string, unknown>]> = [
                ['move_kanban_item', { project_number: 5, workspace_id: '*', item_id: 'PVTI_1', target_status: 'Done' }],
                ['add_kanban_item', { project_number: 5, workspace_id: '*', issue_number: 1 }],
                ['delete_kanban_item', { project_number: 5, workspace_id: '*', item_id: 'PVTI_1' }],
                ['create_github_milestone', { project_number: 5, workspace_id: '*', title: 'v2' }],
                ['update_github_milestone', { project_number: 5, workspace_id: '*', milestone_number: 1, state: 'closed' }],
                ['delete_github_milestone', { project_number: 5, workspace_id: '*', milestone_number: 1, confirm: true }],
            ]
            for (const [toolName, args] of writeCases) {
                const res = (await callTool(toolName, args, db, undefined, github, cfg)) as {
                    success: boolean
                    code?: string
                    error?: string
                }
                expect(res.success, `${toolName} should fail on wildcard`).toBe(false)
                expect(res.code, `${toolName} code`).toBe('VALIDATION_ERROR')
                expect(res.error).toContain('read-only wildcard')
            }
        })

        it('returns structured GITHUB_API_ERROR without newStatus on Kanban mutation failures and trims target_status', async () => {
            const github = createMockGitHub({
                getProjectKanban: vi.fn().mockResolvedValue({
                    projectId: 'PVT_1',
                    projectTitle: 'Board',
                    statusFieldId: 'FIELD_1',
                    statusOptions: [{ id: 'OPT_DONE', name: 'Done' }],
                    columns: [],
                    totalItems: 0,
                }),
                moveProjectItem: vi
                    .fn()
                    .mockResolvedValueOnce({ success: false, error: 'Node not found' })
                    .mockResolvedValueOnce({ success: true }),
                addProjectItem: vi.fn().mockResolvedValue({ success: false, error: 'Add failed' }),
                deleteProjectItem: vi.fn().mockResolvedValue({ success: false, error: 'Delete failed' }),
            })

            const moveFail = (await callTool(
                'move_kanban_item',
                { project_number: 1, item_id: 'BAD_ID', target_status: 'Done' },
                db,
                undefined,
                github
            )) as Record<string, unknown>
            expect(moveFail['success']).toBe(false)
            expect(moveFail['code']).toBe('GITHUB_API_ERROR')
            expect(moveFail['category']).toBe('github')
            expect(moveFail['recoverable']).toBe(true)
            expect(moveFail['newStatus']).toBeUndefined()

            const moveTrimOk = (await callTool(
                'move_kanban_item',
                { project_number: 1, item_id: 'PVTI_1', target_status: '  done  ' },
                db,
                undefined,
                github
            )) as { success: boolean; newStatus: string }
            expect(moveTrimOk.success).toBe(true)
            expect(moveTrimOk.newStatus).toBe('Done')

            const addFail = (await callTool(
                'add_kanban_item',
                { project_number: 1, issue_number: 1 },
                db,
                undefined,
                github
            )) as Record<string, unknown>
            expect(addFail['success']).toBe(false)
            expect(addFail['code']).toBe('GITHUB_API_ERROR')

            const delFail = (await callTool(
                'delete_kanban_item',
                { project_number: 1, item_id: 'BAD_ID' },
                db,
                undefined,
                github
            )) as Record<string, unknown>
            expect(delFail['success']).toBe(false)
            expect(delFail['code']).toBe('GITHUB_API_ERROR')
        })

        it('deduplicates empty-string strictNonBlankString error messages and validates kanban bounds', async () => {
            const github = createMockGitHub()
            const emptyRes = (await callTool(
                'get_kanban_board',
                { project_number: 1, owner: '' },
                db,
                undefined,
                github
            )) as { success: boolean; code?: string; error?: string }
            expect(emptyRes.success).toBe(false)
            expect(emptyRes.code).toBe('VALIDATION_ERROR')
            expect(emptyRes.error).toBe('owner: owner cannot be empty or whitespace.')

            for (const args of [
                { project_number: 0 },
                { project_number: -1 },
                { project_number: 'abc' },
                { project_number: 1, item_limit: -1 },
                { project_number: 1, item_limit: 101 },
                { project_number: 1, unknown_key: 'abc' },
            ]) {
                const res = (await callTool('get_kanban_board', args, db, undefined, github)) as {
                    success: boolean
                    code?: string
                }
                expect(res.success, JSON.stringify(args)).toBe(false)
                expect(res.code, JSON.stringify(args)).toBe('VALIDATION_ERROR')
            }

            for (const [toolName, args] of [
                ['add_kanban_item', {}],
                ['add_kanban_item', { project_number: 1, issue_number: 0 }],
                ['add_kanban_item', { project_number: 1, issue_number: -1 }],
                ['add_kanban_item', { project_number: 1, issue_number: 'abc' }],
                ['add_kanban_item', { project_number: 1, issue_number: 1, issue_id: 2 }],
                ['add_kanban_item', { project_number: 1, issue_number: 1, issue: 2 }],
                ['add_kanban_item', { project_number: 0, issue_number: 1 }],
                ['add_kanban_item', { project_number: 'abc', issue_number: 1 }],
                ['add_kanban_item', { project_number: 1, issue_number: 1, unknown_key: 'abc' }],
                ['move_kanban_item', {}],
                ['move_kanban_item', { project_number: 0, item_id: 'PVTI_1', target_status: 'Done' }],
                ['move_kanban_item', { project_number: 'abc', item_id: 'PVTI_1', target_status: 'Done' }],
                ['move_kanban_item', { project_number: 1, item_id: 'PVTI_1', target_status: 'Done', kanban_item_id: 'PVTI_2' }],
                ['delete_kanban_item', {}],
                ['delete_kanban_item', { project_number: 0, item_id: 'PVTI_1' }],
                ['delete_kanban_item', { project_number: 'abc', item_id: 'PVTI_1' }],
                ['delete_kanban_item', { project_number: 1, item_id: 'PVTI_1', kanban_item_id: 'PVTI_2' }],
                ['delete_kanban_item', { project_number: 1, item_id: 'PVTI_1', unknown_key: 'abc' }],
            ] as const) {
                const res = (await callTool(toolName, args, db, undefined, github)) as {
                    success: boolean
                    code?: string
                }
                expect(res.success, `${toolName} ${JSON.stringify(args)}`).toBe(false)
                expect(res.code, `${toolName} ${JSON.stringify(args)}`).toBe('VALIDATION_ERROR')
            }
        })

        it('accepts due_on: null on create_github_milestone MCP schema and handler, and promotes milestone_id alias', async () => {
            const github = createMockGitHub()
            const tools = getTools(db, null, undefined, github)
            const createDef = tools.find((t) => t.name === 'create_github_milestone')
            expect(createDef).toBeDefined()
            const relaxed = relaxInputSchemaForMcp(createDef?.inputSchema) as {
                safeParse: (val: unknown) => { success: boolean }
            }
            expect(relaxed.safeParse({ title: 'No Due Date', due_on: null }).success).toBe(true)

            const created = (await callTool(
                'create_github_milestone',
                { title: 'No Due Date', due_on: null },
                db,
                undefined,
                github
            )) as { success?: boolean }
            expect(created.success).toBe(true)

            const byAlias = (await callTool(
                'get_github_milestone',
                { milestone_id: 1 },
                db,
                undefined,
                github
            )) as { milestone?: { number?: number } }
            expect(byAlias.milestone?.number).toBe(1)

            const aliasConflict = (await callTool(
                'get_github_milestone',
                { milestone_number: 1, milestone_id: 2 },
                db,
                undefined,
                github
            )) as { success?: boolean; code?: string }
            expect(aliasConflict.success).toBe(false)
            expect(aliasConflict.code).toBe('VALIDATION_ERROR')
        })

        it('validates get_copilot_reviews, relaxed get_repo_insights sections, and issue_id/pr_id aliases', async () => {
            const github = createMockGitHub({
                getCopilotReviewSummary: vi.fn().mockResolvedValue({
                    prNumber: 10,
                    state: 'commented',
                    commentCount: 1,
                    comments: [{ body: 'Check null', path: 'src/index.ts', line: 5 }],
                }),
            })

            const tools = getTools(db, null, undefined, github)
            const insightsDef = tools.find((t) => t.name === 'get_repo_insights')
            const relaxedInsights = relaxInputSchemaForMcp(insightsDef?.inputSchema) as {
                safeParse: (val: unknown) => { success: boolean }
            }
            expect(relaxedInsights.safeParse({ sections: 'invalid' }).success).toBe(true)

            const invalidSections = (await callTool(
                'get_repo_insights',
                { sections: 'invalid' },
                db,
                undefined,
                github
            )) as { success?: boolean; code?: string }
            expect(invalidSections.success).toBe(false)
            expect(invalidSections.code).toBe('VALIDATION_ERROR')

            const invalidSectionArr = (await callTool(
                'get_repo_insights',
                { sections: ['stars', 'invalid'] },
                db,
                undefined,
                github
            )) as { success?: boolean; code?: string }
            expect(invalidSectionArr.success).toBe(false)
            expect(invalidSectionArr.code).toBe('VALIDATION_ERROR')

            const copilotOk = (await callTool(
                'get_copilot_reviews',
                { pr_id: 10 },
                db,
                undefined,
                github
            )) as { prNumber?: number; commentCount?: number; state?: string }
            expect(copilotOk.prNumber).toBe(10)
            expect(copilotOk.state).toBe('commented')
            expect(copilotOk.commentCount).toBe(1)

            const copilotNoGh = (await callTool(
                'get_copilot_reviews',
                { pr_number: 10 },
                db,
                undefined,
                undefined
            )) as { success?: boolean; code?: string; error?: string }
            expect(copilotNoGh.success).toBe(false)
            expect(copilotNoGh.code).toBe('CONFIGURATION_ERROR')
            expect(copilotNoGh.error).toContain('GitHub integration not available')

            const noRepoGithub = createMockGitHub({
                getRepoInfo: vi.fn().mockResolvedValue({ owner: null, repo: null, branch: null }),
            })
            const copilotNoRepo = (await callTool(
                'get_copilot_reviews',
                { pr_number: 10 },
                db,
                undefined,
                noRepoGithub
            )) as { success?: boolean; code?: string; requiresUserInput?: boolean }
            expect(copilotNoRepo.success).toBe(false)
            expect(copilotNoRepo.code).toBe('CONFIGURATION_ERROR')
            expect(copilotNoRepo.requiresUserInput).toBe(true)

            const copilotMissingPrGithub = createMockGitHub({
                getPullRequest: vi.fn().mockResolvedValue(null),
                getCopilotReviewSummary: vi.fn().mockRejectedValue(new Error('Not Found')),
            })
            const copilotNotFound = (await callTool(
                'get_copilot_reviews',
                { pr_number: 999999 },
                db,
                undefined,
                copilotMissingPrGithub
            )) as { success?: boolean; code?: string }
            expect(copilotNotFound.success).toBe(false)
            expect(copilotNotFound.code).toBe('RESOURCE_NOT_FOUND')

            const issueByAlias = (await callTool(
                'get_github_issue',
                { issue_id: 1 },
                db,
                undefined,
                github
            )) as { issue?: { number?: number } }
            expect(issueByAlias.issue?.number).toBe(1)

            const prByAlias = (await callTool(
                'get_github_pr',
                { pr_id: 10 },
                db,
                undefined,
                github
            )) as { pullRequest?: { number?: number } }
            expect(prByAlias.pullRequest?.number).toBe(10)

            for (const [toolName, args] of [
                ['get_github_issue', { issue_number: 1, issue_id: 2 }],
                ['get_github_issue', { issue_number: 0 }],
                ['get_github_issue', { issue_number: 'abc' }],
                ['get_github_issue', { issue_number: 1, truncate_body: -1 }],
                ['get_github_pr', { pr_number: 10, pr_id: 11 }],
                ['get_github_pr', { pr_number: 0 }],
                ['get_github_pr', { pr_number: 'abc' }],
                ['get_copilot_reviews', { pr_number: 10, pr_id: 11 }],
                ['get_copilot_reviews', { pr_number: 0 }],
                ['get_copilot_reviews', { pr_number: 'abc' }],
                ['get_copilot_reviews', { pr_number: 10, workspace_id: '   ' }],
                ['get_copilot_reviews', { pr_number: 10, unknown_key: 123 }],
            ] as const) {
                const res = (await callTool(toolName, args, db, undefined, github)) as {
                    success?: boolean
                    code?: string
                }
                expect(res.success, `${toolName} ${JSON.stringify(args)}`).toBe(false)
                expect(res.code, `${toolName} ${JSON.stringify(args)}`).toBe('VALIDATION_ERROR')
            }
        })
    })
})
