import { describe, it, expect, afterEach, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as crypto from 'node:crypto'
import type { Database } from 'better-sqlite3'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/database-adapter.js'
import { MigrationManager } from '../../src/database/migrations/migration-manager.js'
import { queryEntryIdsByCommitShas, queryRecentNeighborhood } from '../../src/database/sqlite-adapter/graph-pivots.js'
import { VectorSearchManager } from '../../src/vector/vector-search-manager/index.js'
import { collectAndValidateCodeModeControlFlags } from '../../src/handlers/tools/codemode/session-alias-conflicts.js'
import { ExecuteCodeSchema } from '../../src/handlers/tools/codemode/schemas.js'
import { normalizeProjectFields, inferWorkspaceAndProject } from '../../src/handlers/tools/schemas/hallucination-healer-scope.js'
import { sanitizeErrorForLogging } from '../../src/utils/security-utils.js'
import { ProjectsManager } from '../../src/github/github-integration/projects.js'

class TestableDatabaseAdapter extends DatabaseAdapter {
    getNativeDb(): Database {
        return this.connection.getNativeDb()
    }
}

const tempDirs: string[] = []

function makeTempDbPath(): string {
    const dir = path.join(os.tmpdir(), `mj-p131-${crypto.randomUUID()}`)
    fs.mkdirSync(dir, { recursive: true })
    tempDirs.push(dir)
    return path.join(dir, 'test.db')
}

afterEach(() => {
    vi.restoreAllMocks()
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop()
        if (dir !== undefined) fs.rmSync(dir, { recursive: true, force: true })
    }
})

describe('Pass 131 Adversarial Performance Remediations', () => {
    it('A-M1 & A-L1: Migration 031 indexes cover workspace deleted queries and unscoped auto_context commit lookups', async () => {
        const adapter = new TestableDatabaseAdapter(makeTempDbPath())
        await adapter.initialize()
        try {
            const db = adapter.getNativeDb()
            const applied = db
                .prepare<unknown[], { version: number; name: string }>(
                    'SELECT version, name FROM schema_migrations WHERE version = 31'
                )
                .get()
            expect(applied).toEqual({
                version: 31,
                name: '031-add-ws-deleted-and-autocontext-indexes',
            })

            const planDeleted = db
                .prepare<unknown[], { detail: string }>(
                    `EXPLAIN QUERY PLAN
                     SELECT id FROM memory_journal
                     WHERE deleted_at IS NOT NULL AND workspace_id = ?
                     ORDER BY deleted_at DESC, id DESC LIMIT 20 OFFSET 0`
                )
                .all('repo-a')
                .map((r) => r.detail)
                .join(' | ')
            expect(planDeleted).toContain('idx_memory_journal_ws_deleted')

            const planAutocontext = db
                .prepare<unknown[], { detail: string }>(
                    `EXPLAIN QUERY PLAN
                     SELECT id, auto_context FROM memory_journal
                     WHERE deleted_at IS NULL AND auto_context IS NOT NULL`
                )
                .all()
                .map((r) => r.detail)
                .join(' | ')
            expect(planAutocontext).toContain('idx_memory_journal_autocontext_id')

            const entry = adapter.createEntry({
                content: 'Commit linked entry',
                entryType: 'technical_note',
                workspaceId: 'repo-a',
                autoContext: JSON.stringify({ commits: ['abc1234'] }),
            })
            const shaMap = queryEntryIdsByCommitShas(db, ['abc1234'], '*')
            expect(shaMap.get('abc1234')).toBe(entry.id)

            MigrationManager.runMigrations(db, false)
        } finally {
            adapter.close()
        }
    })

    it('A-M2 & A-M4: cross-project graph and queryRecentNeighborhood avoid full scans and handle empty windows', async () => {
        const adapter = new TestableDatabaseAdapter(makeTempDbPath())
        await adapter.initialize()
        try {
            const db = adapter.getNativeDb()
            const emptyHood = queryRecentNeighborhood(db, new Date(Date.now() + 86_400_000).toISOString(), 10, 'repo-empty')
            expect(emptyHood.recentEntries).toBe(0)
            expect(emptyHood.edges).toEqual([])
            expect(emptyHood.unlinkedIds).toEqual([])

            const planGraph = db
                .prepare<unknown[], { detail: string }>(
                    `EXPLAIN QUERY PLAN
                     SELECT mj.id, mj.timestamp
                     FROM memory_journal mj
                     WHERE mj.deleted_at IS NULL AND mj.workspace_id = ?
                     ORDER BY mj.timestamp DESC, mj.id DESC
                     LIMIT ?`
                )
                .all('repo-a', 20)
                .map((r) => r.detail)
                .join(' | ')
            expect(planGraph).toContain('idx_memory_journal_ws_recent')
            expect(planGraph).not.toContain('USE TEMP B-TREE')
        } finally {
            adapter.close()
        }
    })

    it('B-M1: cold-start addEntry preserves embedBatch (preSplit: true) while overridden generateEmbedding bypasses initialize probe', async () => {
        const adapter = new TestableDatabaseAdapter(makeTempDbPath())
        await adapter.initialize()
        try {
            adapter.createVecTable(384)
            const mgr = new VectorSearchManager(adapter, { modelName: 'test-model' })
            const batchSpy = vi.spyOn(mgr, 'generateEmbeddings').mockResolvedValue([
                new Float32Array(384).fill(0.1),
                new Float32Array(384).fill(0.2),
            ])
            const initSpy = vi.spyOn(mgr, 'initialize').mockResolvedValue()
            const longText = Array.from({ length: 24 }, (_, i) => `Paragraph ${String(i)} ` + 'word '.repeat(25)).join('\n\n')
            const entry = adapter.createEntry({
                content: longText,
                entryType: 'technical_note',
                workspaceId: 'default',
            })

            // Pipeline is null (uninitialized), yet addEntry must still pass embedBatch with preSplit: true
            await mgr.addEntry(entry)
            expect(initSpy).toHaveBeenCalledTimes(1)
            expect(batchSpy).toHaveBeenCalledTimes(1)
            expect(batchSpy.mock.calls[0]?.[1]).toEqual({ preSplit: true })
        } finally {
            adapter.close()
        }
    })

    it('B-M4: collectAndValidateCodeModeControlFlags resolves and validates control flags in a single pass', () => {
        const raw = { code: 'return 1', readOnly: true, dry_run: false, useTestDb: true }
        const parsed = ExecuteCodeSchema.parse(raw)
        expect(collectAndValidateCodeModeControlFlags(parsed, raw)).toEqual({
            readonlyRequested: true,
            isDryRun: false,
            useTestDb: true,
        })
        expect(() =>
            collectAndValidateCodeModeControlFlags(parsed, { code: 'return 1', readonly: true, read_only: false })
        ).toThrow()
    })

    it('C-M1 & C-L2: lazy registry resolution avoids unnecessary lookups and POTENTIAL_SECRET_RE skips [REDACTED]', () => {
        const concreteObj: Record<string, unknown> = { workspace_id: 'repo-x', project_number: 7 }
        let registryTouched = false
        const trapRegistry = new Proxy(
            {},
            {
                has() {
                    registryTouched = true
                    return false
                },
                getOwnPropertyDescriptor() {
                    registryTouched = true
                    return undefined
                },
                ownKeys() {
                    registryTouched = true
                    return []
                },
            }
        )
        expect(normalizeProjectFields(concreteObj, trapRegistry as never)).toBe(false)
        expect(inferWorkspaceAndProject(concreteObj, trapRegistry as never)).toBe(false)
        expect(registryTouched).toBe(false)

        const redacted = 'Authorization: Bearer [REDACTED] https://alice:[REDACTED]@example.com'
        expect(sanitizeErrorForLogging(redacted)).toBe(redacted)
        expect(sanitizeErrorForLogging('Authorization: Bearer secret123')).toBe('[REDACTED]')
    })

    it('D-M1: ProjectsManager.getProjectId resolves project node ID without invoking getProjectKanban', async () => {
        const mockClient = {
            graphqlWithAuth: vi.fn().mockResolvedValue({
                user: { projectV2: { id: 'PVT_node_123' } },
            }),
            getCached: vi.fn().mockReturnValue(undefined),
            setCache: vi.fn(),
        }
        const manager = new ProjectsManager(mockClient as never)
        const kanbanSpy = vi.spyOn(manager, 'getProjectKanban')
        const id = await manager.getProjectId('owner-a', 5)
        expect(id).toBe('PVT_node_123')
        expect(kanbanSpy).not.toHaveBeenCalled()
    })
})
