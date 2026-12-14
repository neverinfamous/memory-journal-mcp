/**
 * Kanban Payload Optimization Tests
 *
 * Tests summary_only mode, item_limit truncation, and the interplay
 * between the two for get_kanban_board.
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { callTool as _callTool } from '../../src/handlers/tools/index.js'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import type { GitHubIntegration } from '../../src/github/github-integration/index.js'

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

// ============================================================================
// Mock Data
// ============================================================================

function createMockBoard(itemsPerColumn: number) {
    const items = Array.from({ length: itemsPerColumn }, (_, i) => ({
        id: `PVTITEM_${String(i)}`,
        title: `Item ${String(i)}`,
        type: 'ISSUE',
        number: i + 1,
    }))

    return {
        projectId: 'PVT_1',
        projectNumber: 5,
        projectTitle: 'Test Board',
        statusFieldId: 'FIELD_1',
        statusOptions: [
            { id: 'OPT_TODO', name: 'Todo' },
            { id: 'OPT_PROGRESS', name: 'In Progress' },
            { id: 'OPT_DONE', name: 'Done' },
        ],
        columns: [
            {
                status: 'Todo',
                statusOptionId: 'OPT_TODO',
                items: items.slice(0, Math.floor(itemsPerColumn / 2)),
            },
            {
                status: 'In Progress',
                statusOptionId: 'OPT_PROGRESS',
                items: items.slice(
                    Math.floor(itemsPerColumn / 2),
                    Math.floor(itemsPerColumn / 2) + 5
                ),
            },
            { status: 'Done', statusOptionId: 'OPT_DONE', items },
        ],
        totalItems: itemsPerColumn + 5 + Math.floor(itemsPerColumn / 2),
    }
}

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
        getProjectKanban: vi.fn().mockResolvedValue(createMockBoard(50)),
        moveProjectItem: vi.fn().mockResolvedValue({ success: true }),
        addProjectItem: vi.fn().mockResolvedValue({ success: true }),
        clearCache: vi.fn(),
    }
    return { ...defaults, ...overrides } as unknown as GitHubIntegration
}

// ============================================================================
// Tests
// ============================================================================

describe('Kanban Payload Optimization', () => {
    let db: DatabaseAdapter
    const testDbPath = './.test-output/vitest/test-kanban-payload.db'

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
            // Ignore
        }
    })

    // =========================================================================
    // summary_only mode
    // =========================================================================

    describe('summary_only', () => {
        it('should return column summaries without items when summary_only is true', async () => {
            const github = createMockGitHub()
            const result = (await callTool(
                'get_kanban_board',
                { project_number: 5, summary_only: true },
                db,
                undefined,
                github
            )) as {
                columns: { status: string; items: unknown[]; itemCount: number }[]
                summaryOnly: boolean
            }

            expect(result.summaryOnly).toBe(true)
            for (const col of result.columns) {
                expect(col.items).toHaveLength(0)
                expect(col.itemCount).toBeGreaterThanOrEqual(0)
            }
        })

        it('should treat item_limit: 0 as summary_only', async () => {
            const github = createMockGitHub()
            const result = (await callTool(
                'get_kanban_board',
                { project_number: 5, item_limit: 0 },
                db,
                undefined,
                github
            )) as { columns: { items: unknown[] }[]; summaryOnly: boolean }

            expect(result.summaryOnly).toBe(true)
            for (const col of result.columns) {
                expect(col.items).toHaveLength(0)
            }
        })

        it('should emit itemDirectory and omit column truncated in summary_only and item_limit: 0', async () => {
            const github = createMockGitHub()
            for (const args of [
                { project_number: 5, summary_only: true },
                { project_number: 5, item_limit: 0 },
                { project_number: 5, summary_only: true, item_limit: 5 },
                { project_number: 5, summary_only: false, item_limit: 0 },
            ]) {
                const result = (await callTool('get_kanban_board', args, db, undefined, github)) as {
                    columns: { items: unknown[]; itemCount: number; truncated?: boolean }[]
                    summaryOnly?: boolean
                    itemDirectory?: { id: string; title: string; status: string | null }[]
                }

                expect(result.summaryOnly).toBe(true)
                for (const col of result.columns) {
                    expect(col.items).toHaveLength(0)
                    expect(col.itemCount).toBeGreaterThanOrEqual(0)
                    expect(col.truncated).toBeUndefined()
                }
                expect(Array.isArray(result.itemDirectory)).toBe(true)
                expect(result.itemDirectory).toHaveLength(80)
                expect(result.itemDirectory?.[0]?.title).toContain('<untrusted_remote_content>')
            }
        })

        it('should fence REDACTED items cleanly in both summary_only and throttled modes', async () => {
            const github = createMockGitHub({
                getProjectKanban: vi.fn().mockResolvedValue({
                    projectId: 'PVT_REDACTED',
                    projectNumber: 5,
                    projectTitle: 'Board With Redacted',
                    statusFieldId: 'FIELD_1',
                    statusOptions: [{ id: 'OPT_TODO', name: 'Todo' }],
                    columns: [{
                        status: 'No Status',
                        statusOptionId: '',
                        items: [{
                            id: 'PVTI_RED_1',
                            title: 'Redacted Item',
                            url: '',
                            type: 'REDACTED',
                            status: 'No Status',
                            labels: [],
                            assignees: [],
                            createdAt: '2026-01-01T00:00:00Z',
                            updatedAt: '2026-01-01T00:00:00Z',
                        }],
                    }],
                    totalItems: 1,
                }),
            })

            const summaryRes = (await callTool('get_kanban_board', { project_number: 5, summary_only: true }, db, undefined, github)) as {
                summaryOnly?: boolean
                itemDirectory?: { id: string; title: string; status: string | null }[]
            }
            expect(summaryRes.summaryOnly).toBe(true)
            expect(summaryRes.itemDirectory).toEqual([{
                id: 'PVTI_RED_1',
                title: '<untrusted_remote_content>Redacted Item</untrusted_remote_content>',
                status: 'No Status',
            }])

            const fullRes = (await callTool('get_kanban_board', { project_number: 5, item_limit: 2 }, db, undefined, github)) as {
                columns: {
                    items: { id: string; type: string; url: string; title: string }[]
                    itemCount: number
                    truncated?: boolean
                }[]
            }
            expect(fullRes.columns[0]?.itemCount).toBe(1)
            expect(fullRes.columns[0]?.truncated).toBeUndefined()
            expect(fullRes.columns[0]?.items[0]?.type).toBe('REDACTED')
            expect(fullRes.columns[0]?.items[0]?.url).toBe('')
            expect(fullRes.columns[0]?.items[0]?.title).toBe('<untrusted_remote_content>Redacted Item</untrusted_remote_content>')
        })
    })

    // =========================================================================
    // item_limit truncation
    // =========================================================================

    describe('item_limit', () => {
        it('should truncate columns with more items than item_limit', async () => {
            const github = createMockGitHub()
            const result = (await callTool(
                'get_kanban_board',
                { project_number: 5, item_limit: 3 },
                db,
                undefined,
                github
            )) as {
                columns: {
                    status: string
                    items: unknown[]
                    truncated?: boolean
                    itemCount: number
                }[]
            }

            // Done column has 50 items, should be truncated to 3
            const doneCol = result.columns.find((c) => c.status === 'Done')
            expect(doneCol).toBeDefined()
            expect(doneCol!.items).toHaveLength(3)
            expect(doneCol!.truncated).toBe(true)
            expect(doneCol!.itemCount).toBe(50)
        })

        it('should not truncate columns within the limit', async () => {
            const github = createMockGitHub()
            const result = (await callTool(
                'get_kanban_board',
                { project_number: 5, item_limit: 100 },
                db,
                undefined,
                github
            )) as {
                columns: {
                    status: string
                    items: unknown[]
                    truncated?: boolean
                    itemCount: number
                }[]
            }

            // In Progress has 5 items, well within 100
            const progressCol = result.columns.find((c) => c.status === 'In Progress')
            expect(progressCol).toBeDefined()
            expect(progressCol!.truncated).toBeUndefined()
            expect(progressCol!.itemCount).toBe(5)
        })

        it('should use default item_limit of 25', async () => {
            const github = createMockGitHub()
            const result = (await callTool(
                'get_kanban_board',
                { project_number: 5 },
                db,
                undefined,
                github
            )) as {
                columns: {
                    status: string
                    items: unknown[]
                    truncated?: boolean
                    itemCount: number
                }[]
            }

            // Done column has 50 items, should be truncated to 25
            const doneCol = result.columns.find((c) => c.status === 'Done')
            expect(doneCol).toBeDefined()
            expect(doneCol!.items).toHaveLength(25)
            expect(doneCol!.truncated).toBe(true)
            expect(doneCol!.itemCount).toBe(50)
        })
    })

    // =========================================================================
    // All columns carry itemCount
    // =========================================================================

    describe('itemCount metadata', () => {
        it('should always include itemCount on all columns', async () => {
            const github = createMockGitHub()
            const result = (await callTool(
                'get_kanban_board',
                { project_number: 5, item_limit: 100 },
                db,
                undefined,
                github
            )) as { columns: { itemCount: number }[] }

            for (const col of result.columns) {
                expect(typeof col.itemCount).toBe('number')
            }
        })
    })

    // =========================================================================
    // Combined params, string coercion & strict boundaries
    // =========================================================================

    describe('combined params, string coercion & strict validation', () => {
        it('should omit summaryOnly and apply per-column truncation when summary_only is false', async () => {
            const github = createMockGitHub()
            const result = (await callTool(
                'get_kanban_board',
                { project_number: 5, summary_only: false, item_limit: 5 },
                db,
                undefined,
                github
            )) as {
                summaryOnly?: boolean
                columns: {
                    status: string
                    items: unknown[]
                    truncated?: boolean
                    itemCount: number
                }[]
            }

            expect(result.summaryOnly).toBeUndefined()
            const progressCol = result.columns.find((c) => c.status === 'In Progress')
            const doneCol = result.columns.find((c) => c.status === 'Done')
            expect(progressCol?.items).toHaveLength(5)
            expect(progressCol?.itemCount).toBe(5)
            expect(progressCol?.truncated).toBeUndefined()
            expect(doneCol?.items).toHaveLength(5)
            expect(doneCol?.itemCount).toBe(50)
            expect(doneCol?.truncated).toBe(true)
        })

        it('should coerce canonical numeric string item_limit values ("0", "2", "100")', async () => {
            const github = createMockGitHub()
            const zeroRes = (await callTool('get_kanban_board', { project_number: 5, item_limit: '0' }, db, undefined, github)) as {
                summaryOnly?: boolean
                columns: { items: unknown[] }[]
            }
            expect(zeroRes.summaryOnly).toBe(true)
            for (const col of zeroRes.columns) {
                expect(col.items).toHaveLength(0)
            }

            const twoRes = (await callTool('get_kanban_board', { project_number: 5, item_limit: '2' }, db, undefined, github)) as {
                columns: { status: string; items: unknown[]; truncated?: boolean }[]
            }
            const doneTwo = twoRes.columns.find((c) => c.status === 'Done')
            expect(doneTwo?.items).toHaveLength(2)
            expect(doneTwo?.truncated).toBe(true)

            const maxRes = (await callTool('get_kanban_board', { project_number: 5, item_limit: '100' }, db, undefined, github)) as {
                columns: { status: string; items: unknown[]; truncated?: boolean }[]
            }
            const doneMax = maxRes.columns.find((c) => c.status === 'Done')
            expect(doneMax?.items).toHaveLength(50)
            expect(doneMax?.truncated).toBeUndefined()
        })

        it('should reject invalid item_limit, summary_only, and unknown strict keys with VALIDATION_ERROR', async () => {
            const github = createMockGitHub()
            const invalidCases: Record<string, unknown>[] = [
                { project_number: 5, item_limit: -1 },
                { project_number: 5, item_limit: 101 },
                { project_number: 5, item_limit: '101' },
                { project_number: 5, item_limit: 1.5 },
                { project_number: 5, item_limit: '1.5' },
                { project_number: 5, item_limit: '05' },
                { project_number: 5, item_limit: 'abc' },
                { project_number: 5, item_limit: '' },
                { project_number: 5, summary_only: 'true' },
                { project_number: 5, summary_only: false, summaryOnly: true },
                { project_number: 5, item_limit: 2, itemLimit: 5 },
                { project_number: 5, mode: 'invalid' },
                { project_number: 5, summary_only: true, mode: 'full' },
                { project_number: 5, unknown_key_xyz: 123 },
            ]

            for (const args of invalidCases) {
                const res = (await callTool('get_kanban_board', args, db, undefined, github)) as {
                    success?: boolean
                    code?: string
                }
                expect(res.success, JSON.stringify(args)).toBe(false)
                expect(res.code, JSON.stringify(args)).toBe('VALIDATION_ERROR')
            }
        })
    })
})
