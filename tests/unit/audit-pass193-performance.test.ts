import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { coerceNumericValue } from '../../src/codemode/api/key-normalizer-postprocess.js'
import { wrapResult } from '../../src/codemode/worker-result-proxy.js'
import { loadImportanceStats } from '../../src/database/sqlite-adapter/entries/importance-stats-helpers.js'
import { getStatistics } from '../../src/database/sqlite-adapter/entries/statistics.js'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { MembersManager } from '../../src/database/sqlite-adapter/members.js'
import { deepCamelToSnake } from '../../src/server/mcp-server/tool-registration/call-arg-snake.js'

const tempDirs: string[] = []

function makeTempDbPath(): string {
    const dir = path.join(os.tmpdir(), `mj-pass193-${crypto.randomUUID()}`)
    fs.mkdirSync(dir, { recursive: true })
    tempDirs.push(dir)
    return path.join(dir, 'test.db')
}

afterEach(() => {
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop()
        if (dir !== undefined) fs.rmSync(dir, { recursive: true, force: true })
    }
})

describe('audit pass 193 performance regressions', () => {
    it('Migration 040 uses idx_audit_runs_entry_id seek on DELETE FROM memory_journal', async () => {
        const adapter = new DatabaseAdapter(makeTempDbPath())
        try {
            await adapter.initialize()
            const db = adapter.connection.getNativeDb()
            const idxRow = db
                .prepare("SELECT rootpage FROM sqlite_master WHERE type = 'index' AND name = 'idx_audit_runs_entry_id'")
                .get() as { rootpage: number } | undefined
            expect(idxRow).toBeDefined()
            const rows = db.prepare('EXPLAIN DELETE FROM memory_journal WHERE id = ?').all(1) as {
                opcode: string
                p1: number
                p2: number
            }[]
            const idxCursors = new Set(
                rows.filter((r) => r.opcode === 'OpenRead' && r.p2 === idxRow?.rootpage).map((r) => r.p1)
            )
            expect(idxCursors.size).toBeGreaterThan(0)
            const seeks = rows.filter((r) => r.opcode === 'SeekGE' && idxCursors.has(r.p1))
            expect(seeks.length).toBeGreaterThan(0)
        } finally {
            adapter.close()
        }
    })

    it('deepCamelToSnake keeps reference identity for canonical control flags', () => {
        const input = { code: 'return 1', readonly: true, dry_run: false, use_test_db: true }
        expect(deepCamelToSnake(input)).toBe(input)
    })

    it('deepCamelToSnake still preserves conflicting control flag aliases', () => {
        const input = { readonly: true, readOnly: false }
        const out = deepCamelToSnake(input) as Record<string, unknown>
        expect(out).not.toBe(input)
        expect(out['readonly']).toBe(true)
        expect(out['read_only']).toBe(false)
    })

    it('wrapResult memoizes derived entryIds, revisions, and relationships', () => {
        const entriesRes = wrapResult({
            success: true,
            entries: [{ id: 1 }, { id: 2 }],
        }) as { entryIds: unknown }
        expect(entriesRes.entryIds).toBe(entriesRes.entryIds)

        const historyRes = wrapResult({
            success: true,
            history: [{ revisionId: 1, content: 'v1' }],
        }) as { revisions: unknown }
        expect(historyRes.revisions).toBe(historyRes.revisions)

        const graphRes = wrapResult({
            success: true,
            edges: [{ from: 1, to: 2, type: 'references' }],
        }) as { relationships: unknown }
        expect(graphRes.relationships).toBe(graphRes.relationships)
    })

    it('coerceNumericValue uses copy-on-write for numeric ID arrays', () => {
        const allNumeric = [1, 2, 3]
        expect(coerceNumericValue('entry_ids', allNumeric)).toBeUndefined()
        const withString = [1, '2', 3]
        const coerced = coerceNumericValue('entry_ids', withString)
        expect(coerced).toEqual({ value: [1, 2, 3] })
        expect(withString).toEqual([1, '2', 3])
    })

    it('loadImportanceStats short-circuits on empty or all-invalid IDs', async () => {
        const adapter = new DatabaseAdapter(makeTempDbPath())
        try {
            await adapter.initialize()
            const db = adapter.connection.getNativeDb()
            const empty = loadImportanceStats(db as never, [0, -1, Number.NaN])
            expect(empty.size).toBe(0)
        } finally {
            adapter.close()
        }
    })

    it('getStatistics returns empty payload immediately when no entries exist', async () => {
        const adapter = new DatabaseAdapter(makeTempDbPath())
        try {
            await adapter.initialize()
            const stats = getStatistics(
                { db: adapter.connection.getNativeDb() } as never,
                'day',
                undefined,
                undefined,
                true,
                'empty-ws'
            )
            expect(stats['totalEntries']).toBe(0)
            expect(stats['projectBreakdown']).toEqual([])
        } finally {
            adapter.close()
        }
    })

    it('MembersManager.updateRole returns updated member or null on miss via RETURNING', async () => {
        const adapter = new DatabaseAdapter(makeTempDbPath())
        try {
            await adapter.initialize()
            const members = new MembersManager(adapter.connection)
            expect(members.updateRole('nobody', 'admin')).toBeNull()
            members.addMember('alice', 'admin')
            members.addMember('bob', 'admin')
            const updated = members.updateRole('alice', 'viewer')
            expect(updated?.role).toBe('viewer')
        } finally {
            adapter.close()
        }
    })
})
