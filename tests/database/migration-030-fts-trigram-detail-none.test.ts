import { describe, it, expect, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as crypto from 'node:crypto'
import BetterSqlite3 from 'better-sqlite3'
import type { Database } from 'better-sqlite3'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/database-adapter.js'
import { MIGRATIONS } from '../../src/database/migrations/migration-list.js'
import { Migration030OptimizeFtsTrigramDetailNone } from '../../src/database/migrations/030-optimize-fts-trigram-detail-none.js'
import { callTool } from '../../src/handlers/tools/index.js'
import { ServerRuntime } from '../../src/utils/maintenance-lock.js'

class TestableDatabaseAdapter extends DatabaseAdapter {
    getNativeDb(): Database {
        return this.connection.getNativeDb()
    }
}

const tempDirs: string[] = []

function makeTempDbPath(): string {
    const dir = path.join(os.tmpdir(), `mj-mig030-${crypto.randomUUID()}`)
    fs.mkdirSync(dir, { recursive: true })
    tempDirs.push(dir)
    return path.join(dir, 'test.db')
}

afterEach(() => {
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop()
        if (dir !== undefined) {
            fs.rmSync(dir, { recursive: true, force: true })
        }
    }
})

describe('Migration 030: fts_trigram detail=none optimization & query invariants', () => {
    it('emits INDEX 32:L0 with ORDER BY fts.rank + CROSS JOIN memory_journal and preserves BM25 TF + length normalization', async () => {
        const dbPath = makeTempDbPath()
        const adapter = new TestableDatabaseAdapter(dbPath)
        await adapter.initialize()
        try {
            const db = adapter.getNativeDb()
            expect(db.pragma('trusted_schema', { simple: true })).toBe(0)

            const ddlRow = db
                .prepare<unknown[], { sql: string }>(
                    `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'fts_trigram'`
                )
                .get()
            expect(ddlRow?.sql).toMatch(/detail\s*=\s*none/i)

            const shortSingle = adapter.createEntry({
                content: 'Observed ZxTrigramRankTok once here.',
                entryType: 'technical_note',
            })
            const shortMulti = adapter.createEntry({
                content: 'Observed ZxTrigramRankTok, ZxTrigramRankTok, and ZxTrigramRankTok three times.',
                entryType: 'technical_note',
            })
            const longSingle = adapter.createEntry({
                content:
                    'Observed ZxTrigramRankTok once inside a very long filler narrative. ' +
                    'Background engineering details about unrelated subsystems and diagnostics. '.repeat(25),
                entryType: 'technical_note',
            })

            const planRankOnly = db
                .prepare<unknown[], { detail: string }>(
                    `EXPLAIN QUERY PLAN
                     SELECT e.id, fts.rank
                     FROM fts_trigram fts
                     CROSS JOIN memory_journal e ON e.id = fts.rowid
                     WHERE e.deleted_at IS NULL AND fts.content LIKE ?
                     ORDER BY fts.rank`
                )
                .all('%TrigramRankTok%')
                .map((r) => r.detail)
                .join(' | ')
            expect(planRankOnly).toContain('VIRTUAL TABLE INDEX 32:L0')

            const planWithTieBreaker = db
                .prepare<unknown[], { detail: string }>(
                    `EXPLAIN QUERY PLAN
                     SELECT e.id, fts.rank
                     FROM fts_trigram fts
                     CROSS JOIN memory_journal e ON e.id = fts.rowid
                     WHERE e.deleted_at IS NULL AND fts.content LIKE ?
                     ORDER BY fts.rank, e.timestamp DESC, e.id DESC`
                )
                .all('%TrigramRankTok%')
                .map((r) => r.detail)
                .join(' | ')
            expect(planWithTieBreaker).toMatch(/VIRTUAL TABLE INDEX (?:0|32):L0/)

            const rankedRows = db
                .prepare<unknown[], { id: number; fts_rank: number; bm25_val: number }>(
                    `SELECT e.id, fts.rank AS fts_rank, bm25(fts_trigram) AS bm25_val
                     FROM fts_trigram fts
                     CROSS JOIN memory_journal e ON e.id = fts.rowid
                     WHERE fts.content LIKE ?
                     ORDER BY fts.rank, e.id DESC`
                )
                .all('%TrigramRankTok%')
            expect(rankedRows).toHaveLength(3)
            for (const row of rankedRows) {
                expect(Number.isFinite(row.fts_rank)).toBe(true)
                expect(Number.isFinite(row.bm25_val)).toBe(true)
            }
            const byId = new Map(rankedRows.map((r) => [r.id, r.fts_rank]))
            const multiRank = byId.get(shortMulti.id)
            const singleRank = byId.get(shortSingle.id)
            const longRank = byId.get(longSingle.id)
            expect(multiRank).toBeDefined()
            expect(singleRank).toBeDefined()
            expect(longRank).toBeDefined()
            // More negative BM25 rank = higher relevance in SQLite FTS5
            if (multiRank !== undefined && singleRank !== undefined && longRank !== undefined) {
                expect(multiRank).toBeLessThan(singleRank)
                expect(singleRank).toBeLessThan(longRank)
            }
            expect(rankedRows.map((r) => r.id)).toEqual([shortMulti.id, shortSingle.id, longSingle.id])
        } finally {
            adapter.close()
        }
    })

    it('enforces exact literal %/_ verification and rejects split-trigram false positives', async () => {
        const dbPath = makeTempDbPath()
        const adapter = new TestableDatabaseAdapter(dbPath)
        await adapter.initialize()
        try {
            const literalUnderscore = adapter.createEntry({
                content: 'Error code SQLITE_CUSTOM_99 triggered during backup check.',
                entryType: 'bug_fix',
            })
            adapter.createEntry({
                content: 'Distractor token SQLITEXCUSTOMX99 without literal underscores.',
                entryType: 'technical_note',
            })
            const literalPercent = adapter.createEntry({
                content: 'Test suite reached 100% pass rate on CI.',
                entryType: 'technical_note',
            })
            adapter.createEntry({
                content: 'Distractor string 100X pass rate without literal percent.',
                entryType: 'technical_note',
            })
            const exactAbcxyz = adapter.createEntry({
                content: 'Contains contiguous embedded token preabcxyzpost verbatim.',
                entryType: 'technical_note',
            })
            adapter.createEntry({
                content: 'Contains split fragments preabc separated by filler from xyzpost.',
                entryType: 'technical_note',
            })

            const underscoreRes = adapter.searchEntries('SQLITE_CUSTOM_99', { limit: 10 })
            expect(underscoreRes.entries.map((e) => e.id)).toEqual([literalUnderscore.id])

            const percentRes = adapter.searchEntries('100% pass', { limit: 10 })
            expect(percentRes.entries.map((e) => e.id)).toEqual([literalPercent.id])

            const splitRes = adapter.searchEntries('abcxyz', { limit: 10 })
            expect(splitRes.matchStrategy).toBe('trigram')
            expect(splitRes.entries.map((e) => e.id)).toEqual([exactAbcxyz.id])
        } finally {
            adapter.close()
        }
    })

    it('hydrates trigram include_highlights via JS without throwing detail!=full', async () => {
        const dbPath = makeTempDbPath()
        const adapter = new TestableDatabaseAdapter(dbPath)
        await adapter.initialize()
        try {
            const entry = adapter.createEntry({
                workspaceId: 'default',
                projectNumber: 1,
                content: 'Investigated MyCustomTrigramToken inside backup-ddl-validators.ts.',
                entryType: 'technical_note',
            })

            // Direct adapter call must never throw detail!=full
            const direct = adapter.searchEntries('CustomTrigram', {
                workspaceId: 'default',
                includeHighlights: true,
                limit: 5,
            })
            expect(direct.matchStrategy).toBe('trigram')
            expect(direct.entries.map((e) => e.id)).toEqual([entry.id])

            // MCP handler hydrates bounded JS «...» highlights
            const rawToolRes: unknown = await callTool(
                'search_entries',
                {
                    workspace_id: 'default',
                    project_number: 1,
                    query: 'CustomTrigram',
                    mode: 'fts',
                    include_highlights: true,
                },
                adapter,
                undefined,
                undefined,
                { runtime: new ServerRuntime() }
            )
            expect(typeof rawToolRes).toBe('object')
            expect(rawToolRes).not.toBeNull()
            if (typeof rawToolRes === 'object' && rawToolRes !== null) {
                const success = Reflect.get(rawToolRes, 'success')
                const matchStrategy = Reflect.get(rawToolRes, 'matchStrategy')
                const highlights: unknown = Reflect.get(rawToolRes, 'highlights')
                expect(success).toBe(true)
                expect(matchStrategy).toBe('trigram')
                expect(Array.isArray(highlights)).toBe(true)
                if (Array.isArray(highlights)) {
                    expect(highlights).toHaveLength(1)
                    const first: unknown = highlights[0]
                    expect(typeof first === 'object' && first !== null && String(Reflect.get(first, 'snippet'))).toContain('«CustomTrigram»')
                }
            }
        } finally {
            adapter.close()
        }
    })

    it('upgrades cleanly from Migration 029 (detail=full) to Migration 030 (detail=none) under trusted_schema = OFF', () => {
        const db = new BetterSqlite3(':memory:')
        try {
            db.pragma('foreign_keys = ON')
            db.pragma('trusted_schema = OFF')

            // Apply migrations 1..29 (personal set)
            const pre030 = MIGRATIONS.filter((m) => m.version !== 7 && m.version !== 20 && m.version <= 29)
            for (const mig of pre030) {
                const runMig = db.transaction(() => {
                    mig.up(db)
                })
                runMig.immediate()
            }

            const beforeDdl = db
                .prepare<unknown[], { sql: string }>(
                    `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'fts_trigram'`
                )
                .get()
            expect(beforeDdl?.sql).not.toMatch(/detail\s*=\s*none/i)

            db.prepare(
                `INSERT INTO memory_journal (entry_type, content, workspace_id, deleted_at) VALUES (?, ?, ?, ?)`
            ).run('technical_note', 'LiveMigration030CamelToken row', 'default', null)
            db.prepare(
                `INSERT INTO memory_journal (entry_type, content, workspace_id, deleted_at) VALUES (?, ?, ?, ?)`
            ).run('technical_note', 'DeletedMigration030CamelToken row', 'default', '2026-01-01T00:00:00.000Z')

            // Apply Migration 030 inside .immediate() transaction
            const run030 = db.transaction(() => {
                Migration030OptimizeFtsTrigramDetailNone.up(db)
            })
            run030.immediate()

            const afterDdl = db
                .prepare<unknown[], { sql: string }>(
                    `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'fts_trigram'`
                )
                .get()
            expect(afterDdl?.sql).toMatch(/detail\s*=\s*none/i)

            const liveHits = db
                .prepare<unknown[], { rowid: number }>(
                    `SELECT rowid FROM fts_trigram WHERE content LIKE ?`
                )
                .all('%LiveMigration030%')
            expect(liveHits).toHaveLength(1)

            const deletedHits = db
                .prepare<unknown[], { rowid: number }>(
                    `SELECT rowid FROM fts_trigram WHERE content LIKE ?`
                )
                .all('%DeletedMigration030%')
            expect(deletedHits).toHaveLength(0)

            expect(db.pragma('trusted_schema', { simple: true })).toBe(0)
            expect(db.pragma('integrity_check', { simple: true })).toBe('ok')
            expect(db.pragma('foreign_key_check')).toEqual([])
        } finally {
            db.close()
        }
    })

    it('keeps importance-sorted trigram cursor pagination strictly disjoint when entries tie at 2-decimal rounded importance', async () => {
        const dbPath = makeTempDbPath()
        const teamDbPath = path.join(path.dirname(dbPath), 'team.db')
        const adapter = new TestableDatabaseAdapter(dbPath)
        const teamAdapter = new TestableDatabaseAdapter(teamDbPath)
        await adapter.initialize()
        await teamAdapter.initialize()
        try {
            const db = adapter.getNativeDb()
            // Seed 4 entries whose unrounded recency differs slightly but all round to identical 2-decimal importance
            const ids: number[] = []
            const timestamps = [
                '2026-11-25T10:22:35.000Z',
                '2026-11-25T10:23:03.000Z',
                '2026-11-28T02:53:46.000Z',
                '2026-11-30T07:35:41.000Z',
            ]
            for (const [idx, ts] of timestamps.entries()) {
                const entry = adapter.createEntry({
                    workspaceId: 'default',
                    projectNumber: 1,
                    content: `PaginateTieToken_${String(idx)} with embedded enricher substring`,
                    entryType: 'project_decision',
                    significanceType: 'architecture',
                    impactScore: 0.8,
                    trustScore: 0.9,
                    validationStatus: 'passed',
                })
                db.prepare('UPDATE memory_journal SET timestamp = ? WHERE id = ?').run(ts, entry.id)
                ids.push(entry.id)
            }

            const runtime = new ServerRuntime()
            const p1Raw: unknown = await callTool(
                'search_entries',
                {
                    workspace_id: 'default',
                    project_number: 1,
                    query: 'nrich',
                    mode: 'fts',
                    sort_by: 'importance',
                    limit: 2,
                },
                adapter,
                undefined,
                undefined,
                { runtime, teamDb: teamAdapter }
            )
            const extractPage = (raw: unknown): { strategy: unknown; cursor: unknown; ids: number[] } => {
                if (typeof raw !== 'object' || raw === null) return { strategy: undefined, cursor: undefined, ids: [] }
                const entriesVal: unknown = Reflect.get(raw, 'entries')
                const pageIds = Array.isArray(entriesVal)
                    ? entriesVal
                          .map((e: unknown) => (typeof e === 'object' && e !== null ? Reflect.get(e, 'id') : undefined))
                          .filter((id): id is number => typeof id === 'number')
                    : []
                return {
                    strategy: Reflect.get(raw, 'matchStrategy'),
                    cursor: Reflect.get(raw, 'next_cursor'),
                    ids: pageIds,
                }
            }

            const p1 = extractPage(p1Raw)
            expect(p1.strategy).toBe('trigram')
            expect(p1.ids).toHaveLength(2)
            expect(typeof p1.cursor).toBe('string')

            const p2Raw: unknown = await callTool(
                'search_entries',
                {
                    workspace_id: 'default',
                    project_number: 1,
                    query: 'nrich',
                    mode: 'fts',
                    sort_by: 'importance',
                    cursor: typeof p1.cursor === 'string' ? p1.cursor : undefined,
                    limit: 2,
                },
                adapter,
                undefined,
                undefined,
                { runtime, teamDb: teamAdapter }
            )
            const p2 = extractPage(p2Raw)
            expect(p2.strategy).toBe('trigram')
            expect(p2.ids).toHaveLength(2)

            const allReturnedIds = [...p1.ids, ...p2.ids]
            expect(new Set(allReturnedIds).size).toBe(4)
            expect(new Set(allReturnedIds)).toEqual(new Set(ids))
        } finally {
            adapter.close()
            teamAdapter.close()
        }
    })
})
