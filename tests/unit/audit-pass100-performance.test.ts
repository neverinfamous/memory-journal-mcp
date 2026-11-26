import { describe, it, expect, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as crypto from 'node:crypto'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { getRecentGraphRelationships } from '../../src/database/sqlite-adapter/insights/cross-project-graph.js'
import { applyAutoLinksForEntry } from '../../src/handlers/tools/core/create-entry-helpers.js'
import { executeTeamBatchCreate } from '../../src/handlers/tools/team/admin-tools/batch-create-helpers.js'
import { enforceTeamToolRbac } from '../../src/handlers/tools/team/rbac.js'
import { callTool } from '../../src/handlers/tools/index.js'
import { ServerRuntime } from '../../src/utils/maintenance-lock.js'
import {
    getRequestContext,
    requestContextStorage,
} from '../../src/utils/request-context.js'
import { formatPrometheusMetrics } from '../../src/observability/prometheus-formatter.js'
import { MetricsAccumulator } from '../../src/observability/metrics.js'
import { InsightsManager } from '../../src/github/github-integration/insights.js'
import type { GitHubClient } from '../../src/github/github-integration/client.js'
import { AUDIT_PROMPT_REVISION } from '../../src/handlers/prompts/adversarial-audit-factory.js'
import { getPerformanceAuditPromptDefinition } from '../../src/handlers/prompts/adversarial-performance.js'
import type { IDatabaseAdapter } from '../../src/database/core/interfaces.js'
import type { ToolContext, ToolDefinition } from '../../src/types/index.js'

function removeTempDb(dbPath: string): void {
    for (const suffix of ['', '-wal', '-shm']) {
        try {
            fs.rmSync(`${dbPath}${suffix}`, { force: true })
        } catch {
            // ignore cleanup errors
        }
    }
}

describe('Pass 100 Adversarial Performance Remediations', () => {
    it('A-M1 & A-L1: skips nested SAVEPOINTs when inTransaction and eliminates temp B-tree on cross-project edge recency', async () => {
        const tmpDb = path.join(os.tmpdir(), `mj-pass100-sql-${crypto.randomUUID()}.db`)
        const adapter = new DatabaseAdapter(tmpDb, { projectRegistry: {} })
        try {
            await adapter.initialize()
            const nativeDb = (
                adapter as unknown as {
                    connection: {
                        getNativeDb: () => {
                            prepare: (sql: string) => { all: (...args: unknown[]) => { detail: string }[] }
                            exec: (sql: string) => void
                        }
                    }
                }
            ).connection.getNativeDb()

            const created = adapter.createEntries([
                {
                    entryType: 'technical_note',
                    content: 'Batch entry 1 with tags and anchors',
                    workspaceId: 'ws-p100',
                    projectNumber: 1,
                    tags: ['alpha', 'beta'],
                    anchors: [{ anchorPath: 'src/a.ts', anchorType: 'file' }],
                },
                {
                    entryType: 'technical_note',
                    content: 'Batch entry 2 with tags and anchors',
                    workspaceId: 'ws-p100',
                    projectNumber: 1,
                    tags: ['beta', 'gamma'],
                    anchors: [{ anchorPath: 'src/b.ts', anchorType: 'file' }],
                },
            ])
            expect(created.errors).toEqual([])
            expect(created.created.length).toBe(2)

            const e1 = created.created[0]
            const e2 = created.created[1]
            if (!e1 || !e2) throw new Error('Expected 2 created entries')
            adapter.linkEntries(e2.id, e1.id, 'evolves_from', undefined, 'ws-p100')
            nativeDb.exec('ANALYZE')

            const edges = getRecentGraphRelationships(adapter.connection, 10, 'ws-p100')
            expect(edges.length).toBe(1)

            const planRows = nativeDb
                .prepare(
                    `EXPLAIN QUERY PLAN
                     SELECT r.id, r.from_entry_id, r.to_entry_id, r.relationship_type, r.created_at
                     FROM relationships r
                     CROSS JOIN memory_journal e1 ON r.from_entry_id = e1.id
                     CROSS JOIN memory_journal e2 ON r.to_entry_id = e2.id
                     WHERE e1.deleted_at IS NULL AND e2.deleted_at IS NULL AND r.from_entry_id != r.to_entry_id AND e1.workspace_id = ? AND e2.workspace_id = ?
                     ORDER BY r.created_at DESC, r.id DESC
                     LIMIT ?`
                )
                .all('ws-p100', 'ws-p100', 10)
            const details = planRows.map((r) => r.detail).join(' | ')
            expect(details).toContain('idx_relationships_created_at')
            expect(details).not.toContain('USE TEMP B-TREE')
        } finally {
            adapter.close()
            removeTempDb(tmpDb)
        }
    })

    it('D-H1: applyAutoLinksForEntry skips semantic vectorManager inference while keeping deterministic links', async () => {
        const tmpDb = path.join(os.tmpdir(), `mj-pass100-dh1-${crypto.randomUUID()}.db`)
        const db = new DatabaseAdapter(tmpDb, { projectRegistry: {} })
        const searchByEntryId = vi.fn(async () => ({ results: [] }))
        try {
            await db.initialize()
            const first = db.createEntry({
                entryType: 'technical_note',
                content: 'Earlier session entry',
                workspaceId: 'default',
                sessionId: 'sess-p100',
            })
            const second = db.createEntry({
                entryType: 'technical_note',
                content: 'Followup session entry',
                workspaceId: 'default',
                sessionId: 'sess-p100',
            })
            const warnings: string[] = []
            const linked = await applyAutoLinksForEntry({
                db,
                vectorManager: { searchByEntryId } as unknown as ToolContext['vectorManager'],
                createdEntry: second,
                wsId: 'default',
                projectNumber: undefined,
                sessionId: 'sess-p100',
                relationshipWarnings: warnings,
            })
            expect(linked).toBe(1)
            expect(warnings).toEqual([])
            expect(searchByEntryId).not.toHaveBeenCalled()
            expect(db.getRelationships(second.id, 'default').some((r) => r.toEntryId === first.id)).toBe(true)
        } finally {
            db.close()
            removeTempDb(tmpDb)
        }
    })

    it('D-M1 & D-M2: team batch create prefetches relationship targets once per workspace and enforceTeamToolRbac probes direct member once', async () => {
        const getEntriesByIds = vi.fn(() => new Map([[10, { id: 10, projectNumber: 5 }]]))
        const getEntryById = vi.fn(() => null)
        const fakeTeamDb = {
            createEntries: vi.fn((inputs: unknown[]) => ({
                created: inputs.map((_, i) => ({
                    id: 100 + i,
                    entryType: 'technical_note',
                    content: `entry ${String(i)}`,
                    timestamp: new Date().toISOString(),
                    isPersonal: false,
                    workspaceId: 'ws-team',
                    projectNumber: 5,
                    tags: [],
                })),
                errors: [],
            })),
            getEntriesByIds,
            getEntryById,
            linkEntries: vi.fn(),
            executeInTransaction: (fn: () => void) => fn(),
            flushSave: vi.fn(),
            isTeamRbacActive: () => false,
        }
        const ctx = {
            db: {} as IDatabaseAdapter,
            teamDb: fakeTeamDb as unknown as ToolContext['teamDb'],
            config: {
                projectRegistry: { 'ws-team': { path: process.cwd(), project_number: 5 } },
                defaultWorkspaceId: 'ws-team',
                defaultProjectNumber: 5,
            },
        } as unknown as ToolContext

        const res = await executeTeamBatchCreate(ctx, fakeTeamDb as never, {
            entries: [
                { content: 'one', workspace_id: 'ws-team', project_number: 5, relationships: [{ targetId: 10, relationType: 'references' }] },
                { content: 'two', workspace_id: 'ws-team', project_number: 5, relationships: [{ targetId: 10, relationType: 'references' }] },
            ],
            auto_index: false,
        })
        expect(res['success']).toBe(true)
        expect(getEntriesByIds).toHaveBeenCalledTimes(1)
        expect(getEntryById).not.toHaveBeenCalled()

        const getTeamMember = vi.fn(() => ({ author: 'tester', role: 'admin' as const }))
        const isTeamRbacActive = vi.fn(() => true)
        const rbacCtx = {
            db: {} as IDatabaseAdapter,
            teamDb: {
                isTeamRbacActive,
                getTeamMember,
                resolveTeamRole: vi.fn(() => 'admin'),
                resolveAuthor: (a: string) => a,
            },
            config: { defaultWorkspaceId: 'ws-a' },
        } as unknown as ToolContext
        const dummyTool = {
            name: 'team_batch_create_entries',
            annotations: { readOnlyHint: false },
        } as unknown as ToolDefinition
        enforceTeamToolRbac(rbacCtx, dummyTool, {
            entries: [
                { content: 'a', workspace_id: 'ws-a' },
                { content: 'b', workspace_id: 'ws-b' },
                { content: 'c', workspace_id: 'ws-c' },
            ],
        })
        expect(isTeamRbacActive).toHaveBeenCalledTimes(1)
        expect(getTeamMember).toHaveBeenCalledTimes(1)
    })

    it('C-L1, C-L3, D-L1 & AP1–AP4: coalesces progress+registry ALS, skips unused user breakdown, negative-caches GitHub traffic, and bumps prompt revision', async () => {
        const tmpDb = path.join(os.tmpdir(), `mj-pass100-cl1-${crypto.randomUUID()}.db`)
        const runtime = new ServerRuntime()
        const db = new DatabaseAdapter(tmpDb, { projectRegistry: {} })
        const config = { runtime, projectRegistry: { 'ws-c1': { path: process.cwd(), project_number: 1 } } }
        const observedStores: unknown[] = []
        try {
            await db.initialize()
            const originalGet = db.getRecentEntries.bind(db)
            db.getRecentEntries = ((...args: Parameters<IDatabaseAdapter['getRecentEntries']>) => {
                observedStores.push(getRequestContext())
                return originalGet(...args)
            }) as IDatabaseAdapter['getRecentEntries']

            const progress = { server: { notification: vi.fn(async () => undefined) } as never, progressToken: 'tok-1' }
            const r = (await requestContextStorage.run(
                { hasProjectRegistry: true, projectRegistry: config.projectRegistry, progress },
                () =>
                    callTool(
                        'get_recent_entries',
                        { limit: 1, workspace_id: 'ws-c1' },
                        db,
                        undefined,
                        undefined,
                        config,
                        progress
                    )
            )) as { success?: boolean }
            expect(r.success).toBe(true)
            expect(observedStores.length).toBe(1)
        } finally {
            db.close()
            removeTempDb(tmpDb)
        }

        const metrics = new MetricsAccumulator()
        const userSpy = vi.spyOn(metrics, 'getUserBreakdown')
        formatPrometheusMetrics(metrics, { includeUserBreakdown: false })
        expect(userSpy).not.toHaveBeenCalled()

        const cache = new Map<string, unknown>()
        const getTopReferrers = vi.fn(async () =>
            Promise.reject(Object.assign(new Error('Forbidden'), { status: 403 }))
        )
        const getTopPaths = vi.fn(async () =>
            Promise.reject(Object.assign(new Error('Not Found'), { status: 404 }))
        )
        const ghClient = {
            octokit: { rest: { repos: { getTopReferrers, getTopPaths } } },
            getCached: (k: string) => (cache.has(k) ? cache.get(k) : undefined),
            getCachedWithTtl: (k: string) => (cache.has(k) ? cache.get(k) : undefined),
            setCache: (k: string, v: unknown) => {
                cache.set(k, v)
            },
        } as unknown as GitHubClient
        const insights = new InsightsManager(ghClient)
        expect(await insights.getTopReferrers('o', 'r')).toBeNull()
        expect(await insights.getTopReferrers('o', 'r')).toBeNull()
        expect(getTopReferrers).toHaveBeenCalledTimes(1)
        expect(await insights.getPopularPaths('o', 'r')).toBeNull()
        expect(await insights.getPopularPaths('o', 'r')).toBeNull()
        expect(getTopPaths).toHaveBeenCalledTimes(1)

        expect(AUDIT_PROMPT_REVISION).toBe('2026-11-26-audit-pass106')
        const promptText =
            getPerformanceAuditPromptDefinition().handler(
                { target: 'memory-journal-mcp' },
                { searchByDateRange: () => ({ entries: [] }) } as unknown as IDatabaseAdapter
            ).messages[0]?.content.text ?? ''
        expect(promptText).toContain('maxExecutionsPerMinute')
        expect(promptText).toContain('prefetchedTargetsOverride')
        expect(promptText).toContain('non-catching internal write helpers')
        expect(promptText).toContain('coalesce adjacent outer-dispatcher')
    })
})
