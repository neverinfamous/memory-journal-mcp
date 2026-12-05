/**
 * Regression suite for anchor review baselines (Migration 034 `entry_anchors.reviewed_at`) and the
 * 14-day briefing `Stale anchors:` window.
 */

import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import {
    STALE_ANCHOR_WINDOW_DAYS,
    queryStaleAnchorSummary,
} from '../../src/database/sqlite-adapter/graph-pivots-signals.js'
import { resolveStalenessBaseline } from '../../src/handlers/tools/git-staleness-noise.js'
import { runCheckEntryStaleness } from '../../src/handlers/tools/git-staleness.js'

interface NativeDb {
    prepare: (sql: string) => {
        get: (...p: unknown[]) => unknown
        all: (...p: unknown[]) => unknown[]
        run: (...p: unknown[]) => unknown
    }
}

function nativeOf(db: DatabaseAdapter): NativeDb {
    return (db as unknown as { connection: { getNativeDb: () => NativeDb } }).connection.getNativeDb()
}

describe('resolveStalenessBaseline', () => {
    it('prefers the later valid review stamp and falls back to the entry timestamp otherwise', () => {
        const entryTs = '2026-12-01T00:00:00.000Z'
        expect(resolveStalenessBaseline(entryTs, undefined)).toBe(entryTs)
        expect(resolveStalenessBaseline(entryTs, null)).toBe(entryTs)
        expect(resolveStalenessBaseline(entryTs, 'not-a-date')).toBe(entryTs)
        expect(resolveStalenessBaseline(entryTs, '2026-11-01T00:00:00.000Z')).toBe(entryTs)
        expect(resolveStalenessBaseline(entryTs, '2026-12-03T12:00:00.000Z')).toBe(
            '2026-12-03T12:00:00.000Z'
        )
    })
})

describe('anchor review baseline & stale window', () => {
    let tempDir: string
    let db: DatabaseAdapter

    beforeEach(async () => {
        tempDir = path.join(os.tmpdir(), `mj-anchor-review-${crypto.randomUUID()}`)
        fs.mkdirSync(path.join(tempDir, 'src'), { recursive: true })
        fs.writeFileSync(path.join(tempDir, 'src', 'a.ts'), 'export const a = 1\n', 'utf8')
        db = new DatabaseAdapter(':memory:')
        await db.initialize()
    })

    afterEach(() => {
        db.close()
        fs.rmSync(tempDir, { recursive: true, force: true })
    })

    it('Migration 034 adds a nullable reviewed_at column idempotently', () => {
        const cols = nativeOf(db)
            .prepare('PRAGMA table_info(entry_anchors)')
            .all() as { name: string; notnull: number }[]
        const reviewed = cols.find((c) => c.name === 'reviewed_at')
        expect(reviewed).toBeDefined()
        expect(reviewed?.notnull).toBe(0)
    })

    it('stamps reviewed_at only when an anchor transitions to valid', () => {
        const entry = db.createEntry({
            content: 'Decision with pending anchor',
            entryType: 'project_decision',
            workspaceId: 'test-ws',
            projectNumber: 1,
            anchors: [{ anchorPath: 'src/a.ts', anchorType: 'file' }],
        })
        const [anchor] = db.getAnchorsByEntryId(entry.id, 'test-ws')
        expect(anchor?.reviewedAt ?? null).toBeNull()

        expect(db.updateAnchorStatus(anchor?.id ?? 0, 'stale', 'test-ws')).toBe(true)
        expect(db.getAnchorsByEntryId(entry.id, 'test-ws')[0]?.reviewedAt ?? null).toBeNull()

        expect(db.updateAnchorStatus(anchor?.id ?? 0, 'valid', 'test-ws')).toBe(true)
        const stamped = db.getAnchorsByEntryId(entry.id, 'test-ws')[0]?.reviewedAt
        expect(typeof stamped).toBe('string')
        expect(Number.isFinite(Date.parse(stamped ?? ''))).toBe(true)
        expect(stamped).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
    })

    it('counts commits since the later of entry timestamp and reviewed_at', async () => {
        const entry = db.createEntry({
            content: 'Decision reviewed after creation',
            entryType: 'project_decision',
            workspaceId: 'test-ws',
            projectNumber: 1,
            anchors: [{ anchorPath: 'src/a.ts', anchorType: 'file', status: 'stale' }],
        })
        const reviewedAt = new Date(Date.now() + 60_000).toISOString()
        nativeOf(db)
            .prepare('UPDATE entry_anchors SET reviewed_at = ? WHERE entry_id = ?')
            .run(reviewedAt, entry.id)

        const sinceArgs: string[] = []
        const res = (await runCheckEntryStaleness(
            { entry_id: entry.id, workspace_id: 'test-ws', project_number: 1 },
            {
                db,
                progress: null,
                config: { projectRegistry: { 'test-ws': { path: tempDir, project_number: 1 } } },
            },
            (_anchorPath: string, since: string) => {
                sinceArgs.push(since)
                return Promise.resolve(0)
            }
        )) as { results: { oldStatus: string; newStatus: string }[] }

        expect(sinceArgs).toEqual([reviewedAt])
        expect(res.results[0]).toMatchObject({ oldStatus: 'stale', newStatus: 'valid' })
    })

    it('excludes entries older than the stale-anchor window from the briefing summary', () => {
        const entry = db.createEntry({
            content: 'Old high-signal decision',
            entryType: 'project_decision',
            workspaceId: 'test-ws',
            projectNumber: 1,
            anchors: [{ anchorPath: 'src/a.ts', anchorType: 'file', status: 'stale' }],
        })
        const native = nativeOf(db) as unknown as Parameters<typeof queryStaleAnchorSummary>[0]
        const now = Date.now()

        const inWindow = queryStaleAnchorSummary(native, 5, 'test-ws', now)
        expect(inWindow).toEqual({ totalStaleEntries: 1, entryIds: [entry.id] })

        const pastWindow = queryStaleAnchorSummary(
            native,
            5,
            'test-ws',
            now + (STALE_ANCHOR_WINDOW_DAYS + 1) * 86_400_000
        )
        expect(pastWindow).toEqual({ totalStaleEntries: 0, entryIds: [] })
    })
})
