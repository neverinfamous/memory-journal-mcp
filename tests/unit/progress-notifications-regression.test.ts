import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { ProgressContext } from '../../src/utils/progress-utils.js'
import { indexBatchEntries } from '../../src/handlers/tools/batch-indexing.js'
import { executeTeamBatchDelete } from '../../src/handlers/tools/team/admin-tools/batch-delete-helpers.js'
import { createReportProgressBinding } from '../../src/codemode/api/sandbox-bindings.js'
import { JournalApi } from '../../src/codemode/api/journal-api.js'
import { getGitTools } from '../../src/handlers/tools/git.js'
import { getTeamCoreTools } from '../../src/handlers/tools/team/core-tools.js'
import { resolveAuthenticatedAuthor } from '../../src/utils/security-utils.js'
import type { ToolContext } from '../../src/types/index.js'

interface RecordedNotification {
    progressToken: string | number
    progress: number
    total?: number
    message?: string
}

function createSpyProgress(token: string | number = 'reg-tok'): {
    progress: ProgressContext
    notifications: RecordedNotification[]
} {
    const notifications: RecordedNotification[] = []
    const progress: ProgressContext = {
        server: {
            notification: vi.fn(async (n) => {
                notifications.push(n.params)
            }),
        },
        progressToken: token,
    }
    return { progress, notifications }
}

function assertMonotonicTotal(notifications: RecordedNotification[], expectedTotal: number): void {
    expect(notifications.length).toBeGreaterThanOrEqual(1)
    for (let i = 0; i < notifications.length; i++) {
        expect(notifications[i]!.total).toBe(expectedTotal)
        if (i > 0) {
            expect(notifications[i]!.progress).toBeGreaterThan(notifications[i - 1]!.progress)
        }
    }
}

describe('Progress Notifications Regression Suite', () => {
    beforeEach(() => {
        vi.clearAllMocks()
    })

    describe('indexBatchEntries monotonic scaling', () => {
        it('keeps total=2 on empty, batch addEntries, and per-entry fallback paths', async () => {
            // 1. Empty entryIds
            {
                const { progress, notifications } = createSpyProgress('empty')
                await indexBatchEntries({
                    progress,
                    vectorManager: { addEntries: vi.fn(), addEntry: vi.fn() } as never,
                    db: {} as never,
                    autoIndex: true,
                    entryIds: [],
                    errorPrefix: 'Entry',
                    doneMessage: 'Batch complete',
                })
                expect(notifications).toHaveLength(1)
                expect(notifications[0]).toMatchObject({ progress: 2, total: 2, message: 'Batch complete' })
            }

            // 2. Batch addEntries fast path (15 entries)
            {
                const { progress, notifications } = createSpyProgress('batch-15')
                const entries = Array.from({ length: 15 }, (_, idx) => ({
                    id: idx + 1,
                    content: `Entry ${String(idx + 1)}`,
                    entryType: 'technical_note',
                    timestamp: '2026-12-13T00:00:00Z',
                    tags: [],
                    workspaceId: 'ws-1',
                }))
                await indexBatchEntries({
                    progress,
                    vectorManager: { addEntries: vi.fn().mockResolvedValue(undefined) } as never,
                    db: {} as never,
                    autoIndex: true,
                    entryIds: entries.map((e) => e.id),
                    entries: entries as never,
                    errorPrefix: 'Entry',
                    doneMessage: 'Batch complete',
                })
                expect(notifications).toHaveLength(1)
                expect(notifications[0]).toMatchObject({ progress: 2, total: 2, message: 'Batch complete' })
            }

            // 3. Per-entry fallback (15 entries, total stays 2 and strictly monotonic)
            {
                const { progress, notifications } = createSpyProgress('fallback-15')
                const addEntry = vi.fn().mockResolvedValue({ success: true })
                const entries = Array.from({ length: 15 }, (_, idx) => ({
                    id: idx + 1,
                    content: `Entry ${String(idx + 1)}`,
                    entryType: 'technical_note',
                    timestamp: '2026-12-13T00:00:00Z',
                    tags: [],
                    workspaceId: 'ws-1',
                }))
                await indexBatchEntries({
                    progress,
                    vectorManager: {
                        addEntries: vi.fn().mockRejectedValue(new Error('batch failed')),
                        addEntry,
                    } as never,
                    db: { getEntryById: vi.fn((id: number) => entries[id - 1]) } as never,
                    autoIndex: true,
                    entryIds: entries.map((e) => e.id),
                    entries: entries as never,
                    errorPrefix: 'Entry',
                    doneMessage: 'Batch complete',
                })
                assertMonotonicTotal(notifications, 2)
                expect(notifications[notifications.length - 1]).toMatchObject({
                    progress: 2,
                    total: 2,
                    message: 'Batch complete',
                })
            }
        })
    })

    describe('executeTeamBatchDelete pre-authz progress suppression', () => {
        it('emits zero progress notifications when authorization fails', async () => {
            const { progress, notifications } = createSpyProgress('auth-fail')
            const result = await executeTeamBatchDelete(
                {
                    progress,
                    config: {
                        projectRegistry: {},
                    },
                } as unknown as ToolContext,
                {
                    isTeamRbacActive: () => false,
                } as never,
                {
                    entry_ids: [1, 2],
                    permanent: false,
                }
            )
            expect(result['success']).toBe(false)
            expect(notifications).toHaveLength(0)
        })

        it('emits monotonic (0,2) -> (1,2) -> (2,2) when authorized', async () => {
            const { progress, notifications } = createSpyProgress('auth-ok')
            const result = await executeTeamBatchDelete(
                {
                    progress,
                    config: {
                        defaultWorkspaceId: 'ws-1',
                        defaultProjectNumber: 5,
                        projectRegistry: {
                            'ws-1': { path: '/tmp/ws-1', project_number: 5 },
                        },
                    },
                } as unknown as ToolContext,
                {
                    isTeamRbacActive: () => false,
                    getEntryById: () => ({ id: 1, projectNumber: 5, workspaceId: 'ws-1' }),
                    getAuthorsForEntries: () => new Map([[1, resolveAuthenticatedAuthor()]]),
                    getEntriesByIdsIncludeDeleted: () =>
                        new Map([[1, { id: 1, projectNumber: 5, workspaceId: 'ws-1' }]]),
                    deleteEntries: () => ({ deleted: [1], notFound: [], errors: [] }),
                    deleteVectors: vi.fn(),
                } as never,
                {
                    entry_ids: [1],
                    permanent: false,
                    workspace_id: 'ws-1',
                    project_number: 5,
                }
            )
            expect(result['success']).toBe(true)
            assertMonotonicTotal(notifications, 2)
            expect(notifications[0]?.progress).toBe(0)
            expect(notifications[notifications.length - 1]?.progress).toBe(2)
        })
    })

    describe('Code Mode reportProgress hardening and healingEnabled=false parity', () => {
        it('validates finite non-negative numbers, sanitizes/truncates messages, and caps at 100', async () => {
            const { progress, notifications } = createSpyProgress('cm-cap')
            const report = createReportProgressBinding(progress)

            // Invalid inputs ignored
            await report(-1, 10, 'neg')
            await report(Number.NaN, 10, 'nan')
            await report('1' as unknown as number, 10, 'str')
            expect(notifications).toHaveLength(0)

            // Control char sanitization & 500-char truncation
            const dirtyMsg = `Hello\u0000\u0007World\u2028${'x'.repeat(600)}`
            await report(1, -5, dirtyMsg)
            expect(notifications).toHaveLength(1)
            expect(notifications[0]?.total).toBeUndefined()
            expect(notifications[0]?.message?.length).toBe(500)
            expect(notifications[0]?.message).not.toMatch(/[\p{Cc}\u2028\u2029]/u)

            // Cap at 100 total notifications per ProgressContext
            for (let i = 2; i <= 120; i++) {
                await report(i, 120, `step ${String(i)}`)
            }
            expect(notifications).toHaveLength(100)
        })

        it('exposes reportProgress in JournalApi.createSandboxBindings even when healingEnabled=false', async () => {
            const { progress, notifications } = createSpyProgress('no-heal')
            const api = new JournalApi(
                [],
                vi.fn() as never,
                () => undefined,
                undefined,
                false
            )
            const bindings = api.createSandboxBindings(() => progress)
            expect(typeof bindings['reportProgress']).toBe('function')
            await (bindings['reportProgress'] as (p: number, t?: number, m?: string) => Promise<void>)(
                1,
                2,
                'ok'
            )
            expect(notifications).toHaveLength(1)
            expect(notifications[0]).toMatchObject({ progress: 1, total: 2, message: 'ok' })
        })
    })

    describe('Git and Team Core completion notifications', () => {
        it('emits start and completion progress for get_commit_history uncommitted-only', async () => {
            const { progress, notifications } = createSpyProgress('git-hist')
            const tools = getGitTools({
                progress,
                config: {
                    defaultWorkspaceId: 'ws-1',
                    projectRegistry: { 'ws-1': { path: process.cwd(), project_number: 5 } },
                },
            } as unknown as ToolContext)
            const handler = tools.find((t) => t.name === 'get_commit_history')!.handler
            await handler({ uncommitted: true, workspace_id: 'ws-1' })
            expect(notifications.length).toBe(2)
            expect(notifications[0]).toMatchObject({ progress: 0, total: 1 })
            expect(notifications[1]).toMatchObject({ progress: 1, total: 1 })
        })

        it('emits (0,2) -> (1,2) -> (2,2) for team_create_entry when teamVectorManager is configured', async () => {
            const { progress, notifications } = createSpyProgress('team-create')
            const tools = getTeamCoreTools({
                progress,
                teamDb: {
                    isTeamRbacActive: () => false,
                    createEntry: () => ({
                        id: 42,
                        content: 'Team note',
                        entryType: 'technical_note',
                        timestamp: '2026-12-13T00:00:00Z',
                        tags: [],
                        workspaceId: 'ws-1',
                        projectNumber: 5,
                    }),
                    flushSave: vi.fn(),
                } as never,
                teamVectorManager: {
                    isInitialized: () => true,
                    addEntry: vi.fn().mockResolvedValue({ success: true }),
                } as never,
                config: {
                    defaultWorkspaceId: 'ws-1',
                    defaultProjectNumber: 5,
                    projectRegistry: { 'ws-1': { path: process.cwd(), project_number: 5 } },
                },
            } as unknown as ToolContext)
            const handler = tools.find((t) => t.name === 'team_create_entry')!.handler
            const res = (await handler({
                content: 'Team note',
                workspace_id: 'ws-1',
                project_number: 5,
            })) as Record<string, unknown>
            expect(res['success']).toBe(true)
            assertMonotonicTotal(notifications, 2)
            expect(notifications.map((n) => n.progress)).toEqual([0, 1, 2])
        })
    })
})
