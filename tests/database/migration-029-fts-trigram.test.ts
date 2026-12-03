import { describe, it, expect, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as crypto from 'node:crypto'
import type { Database } from 'better-sqlite3'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/database-adapter.js'
import { detectFtsRebuildReason } from '../../src/database/sqlite-adapter/connection-pragmas.js'

class TestableDatabaseAdapter extends DatabaseAdapter {
    getNativeDb(): Database {
        return this.connection.getNativeDb()
    }
}

const tempDirs: string[] = []

function makeTempDbPath(): string {
    const dir = path.join(os.tmpdir(), `mj-mig029-${crypto.randomUUID()}`)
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

describe('Migration 029: fts_trigram, triggers, covering indexes & drift healing', () => {
    it('creates fts_trigram with INDEX 32:M1 and covering anchor indexes under trusted_schema = OFF', async () => {
        const dbPath = makeTempDbPath()
        const adapter = new TestableDatabaseAdapter(dbPath)
        await adapter.initialize()
        try {
            const db = adapter.getNativeDb()
            expect(db.pragma('trusted_schema', { simple: true })).toBe(0)

            const e1 = adapter.createEntry({
                content: 'Refactored buildSearchQuery and Migration016FtsSoftDeleteTriggers for SQLITE_CORRUPT_VTAB safety.',
                entryType: 'technical_note',
                tags: ['search'],
                anchors: [{ anchorPath: 'src/database/sqlite-adapter/entries/search/fts-query-builder.ts', anchorType: 'file' }],
            })
            adapter.createEntry({
                content: 'Another entry with pin_session=false and --tool-filter codemode.',
                entryType: 'technical_note',
                tags: ['config'],
                anchors: [{ anchorPath: 'src/handlers/tools/search/fts.ts', anchorType: 'file' }],
            })

            const trigramPlan = db
                .prepare<unknown[], { detail: string }>(
                    `EXPLAIN QUERY PLAN SELECT fts.rowid FROM fts_trigram fts WHERE fts_trigram MATCH ? ORDER BY fts.rank`
                )
                .all('"SearchQuery"')
                .map((r) => r.detail)
                .join(' | ')
            expect(trigramPlan).toContain('VIRTUAL TABLE INDEX 32:M1')

            const anchorPathPlan = db
                .prepare<unknown[], { detail: string }>(
                    `EXPLAIN QUERY PLAN SELECT DISTINCT entry_id FROM entry_anchors WHERE anchor_path = ?`
                )
                .all('src/database/sqlite-adapter/entries/search/fts-query-builder.ts')
                .map((r) => r.detail)
                .join(' | ')
            expect(anchorPathPlan).toContain('USING COVERING INDEX idx_entry_anchors_path_entry')

            const anchorStatusPlan = db
                .prepare<unknown[], { detail: string }>(
                    `EXPLAIN QUERY PLAN SELECT 1 FROM entry_anchors WHERE entry_id = ? AND status = 'invalidated'`
                )
                .all(e1.id)
                .map((r) => r.detail)
                .join(' | ')
            expect(anchorStatusPlan).toContain('USING COVERING INDEX idx_entry_anchors_entry_status_path')

            // Trigram substring recall on camelCase / mid-token identifiers
            const res = adapter.searchEntries('SearchQuery', { limit: 10 })
            expect(res.matchStrategy).toBe('trigram')
            expect(res.degraded).toBeUndefined()
            expect(res.entries.map((e) => e.id)).toContain(e1.id)

            // Integrity + FK checks remain clean
            expect(db.pragma('integrity_check', { simple: true })).toBe('ok')
            expect(db.pragma('foreign_key_check')).toEqual([])
        } finally {
            adapter.close()
        }
    })

    it('keeps fts_trigram consistent across insert, update, soft-delete, update-while-deleted, restore, and hard-delete', async () => {
        const dbPath = makeTempDbPath()
        const adapter = new TestableDatabaseAdapter(dbPath)
        await adapter.initialize()
        try {
            const db = adapter.getNativeDb()
            const created = adapter.createEntry({
                content: 'AlphaUniqueCamelToken initial body',
                entryType: 'technical_note',
            })
            expect(adapter.searchEntries('UniqueCamel', { limit: 5 }).entries.map((e) => e.id)).toEqual([created.id])

            // Update live row
            adapter.updateEntry(created.id, { content: 'BetaRenamedCamelToken updated body' })
            expect(adapter.searchEntries('UniqueCamel', { limit: 5 }).entries).toHaveLength(0)
            expect(adapter.searchEntries('RenamedCamel', { limit: 5 }).entries.map((e) => e.id)).toEqual([created.id])

            // Soft-delete removes from fts_trigram
            adapter.deleteEntry(created.id, false)
            expect(adapter.searchEntries('RenamedCamel', { limit: 5 }).entries).toHaveLength(0)

            // Update content while soft-deleted must NOT corrupt fts_trigram
            db.prepare('UPDATE memory_journal SET content = ? WHERE id = ?').run(
                'GammaWhileDeletedToken body',
                created.id
            )
            expect(db.pragma('integrity_check', { simple: true })).toBe('ok')

            // Restore re-inserts current content into fts_trigram
            adapter.restoreEntry(created.id)
            expect(adapter.searchEntries('WhileDeleted', { limit: 5 }).entries.map((e) => e.id)).toEqual([created.id])

            // Hard-delete removes cleanly
            adapter.deleteEntry(created.id, true)
            expect(adapter.searchEntries('WhileDeleted', { limit: 5 }).entries).toHaveLength(0)
            expect(db.pragma('integrity_check', { simple: true })).toBe('ok')
            expect(db.pragma('foreign_key_check')).toEqual([])
        } finally {
            adapter.close()
        }
    })

    it('detects ftsCount !== entryCount drift on fts_trigram and compacts during optimizeDatabase', async () => {
        const dbPath = makeTempDbPath()
        const adapter = new TestableDatabaseAdapter(dbPath)
        await adapter.initialize()
        try {
            const db = adapter.getNativeDb()
            adapter.createEntry({ content: 'FirstEntryToken', entryType: 'technical_note' })
            adapter.createEntry({ content: 'SecondEntryToken', entryType: 'technical_note' })
            expect(detectFtsRebuildReason(db)).toBeNull()

            // Simulate partial-index stranding (fts_trigram has 0 rows while memory_journal has 2)
            db.exec("INSERT INTO fts_trigram(fts_trigram) VALUES ('delete-all')")
            const plan = detectFtsRebuildReason(db)
            expect(plan).not.toBeNull()
            expect(plan?.trigram).toBe(true)
            expect(plan?.content).toBe(false)

            // Repopulate and verify optimizeDatabase succeeds including fts_trigram compaction
            db.exec(
                'INSERT INTO fts_trigram(rowid, content) SELECT id, content FROM memory_journal WHERE deleted_at IS NULL'
            )
            expect(detectFtsRebuildReason(db)).toBeNull()

            const opt = adapter.optimizeDatabase({ vacuum: 'never' })
            expect(opt.integrityOk).toBe(true)
            expect(opt.foreignKeysOk).toBe(true)
            expect(opt.ftsOptimized).toBe(true)
        } finally {
            adapter.close()
        }
    })

    it('persists matchStrategy across page 2+ cursor pagination for trigram and fts_relaxed', async () => {
        const dbPath = makeTempDbPath()
        const adapter = new DatabaseAdapter(dbPath)
        await adapter.initialize()
        try {
            for (let i = 1; i <= 5; i++) {
                adapter.createEntry({
                    content: `Entry ${String(i)} mentions AlphaSubstrIdentifier${String(i)} and beta`,
                    entryType: 'technical_note',
                })
            }

            const p1 = adapter.searchEntries('SubstrIdentifier', { limit: 2 })
            expect(p1.matchStrategy).toBe('trigram')
            expect(p1.entries).toHaveLength(2)
            expect(p1.nextCursor).toBeDefined()

            const p2 = adapter.searchEntries('SubstrIdentifier', { limit: 2, cursor: p1.nextCursor })
            expect(p2.matchStrategy).toBe('trigram')
            expect(p2.entries).toHaveLength(2)
            const p1Ids = new Set(p1.entries.map((e) => e.id))
            for (const e of p2.entries) {
                expect(p1Ids.has(e.id)).toBe(false)
            }

            // Relaxed-OR cascade + exactMatch opt-out
            const relaxedP1 = adapter.searchEntries('AlphaSubstrIdentifier1 nonexistentTokenZzz', { limit: 2 })
            expect(relaxedP1.matchStrategy).toBe('fts_relaxed')
            expect(relaxedP1.entries.length).toBeGreaterThan(0)

            const exactMiss = adapter.searchEntries('AlphaSubstrIdentifier1 nonexistentTokenZzz', {
                limit: 2,
                exactMatch: true,
            })
            expect(exactMiss.entries).toHaveLength(0)
            expect(exactMiss.matchStrategy).not.toBe('fts_relaxed')
        } finally {
            adapter.close()
        }
    })
})
