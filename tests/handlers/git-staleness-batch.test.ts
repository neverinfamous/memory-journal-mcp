import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as crypto from 'node:crypto'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { readLatestGitTag, runCheckEntryStaleness } from '../../src/handlers/tools/git-staleness.js'
import { requestContextStorage } from '../../src/utils/request-context.js'
import type { ToolContext } from '../../src/types/index.js'

describe('check_entry_staleness batch entry_ids and status_filter', () => {
    let db: DatabaseAdapter
    let tmpDir: string

    beforeEach(async () => {
        db = new DatabaseAdapter(':memory:')
        await db.initialize()
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `mj-stale-batch-${crypto.randomUUID()}-`))
        fs.writeFileSync(path.join(tmpDir, 'a.ts'), 'export const a = 1\n')
        fs.writeFileSync(path.join(tmpDir, 'b.ts'), 'export const b = 2\n')
    })

    afterEach(() => {
        db.close()
        fs.rmSync(tmpDir, { recursive: true, force: true })
    })

    function makeContext(): ToolContext {
        return {
            db,
            config: {
                defaultWorkspaceId: 'ws-a',
                defaultProjectNumber: 1,
                projectRegistry: {
                    'ws-a': { path: tmpDir, project_number: 1 },
                },
            },
        } as unknown as ToolContext
    }

    it('evaluates explicit entry_ids batch and deduplicates IDs', async () => {
        const e1 = db.createEntry({
            content: 'Entry 1',
            workspaceId: 'ws-a',
            projectNumber: 1,
            anchors: [{ anchorPath: 'a.ts', anchorType: 'file' }],
        })
        const e2 = db.createEntry({
            content: 'Entry 2',
            workspaceId: 'ws-a',
            projectNumber: 1,
            anchors: [{ anchorPath: 'b.ts', anchorType: 'file' }],
        })

        const res = (await runCheckEntryStaleness(
            { entry_ids: [e1.id, e2.id, e1.id], workspace_id: 'ws-a' },
            makeContext(),
            async (anchorPath) => (anchorPath === 'b.ts' ? 2 : 0)
        )) as { success: boolean; results: { path: string; newStatus: string }[] }

        expect(res.success).toBe(true)
        expect(res.results).toHaveLength(2)
        expect(res.results.find((r) => r.path === 'a.ts')?.newStatus).toBe('valid')
        expect(res.results.find((r) => r.path === 'b.ts')?.newStatus).toBe('stale')
    })

    it('rejects mutually exclusive entry_id + entry_ids and status_filter with entry_ids', async () => {
        const ctx = makeContext()
        const noop = async () => 0

        const both = (await runCheckEntryStaleness(
            { entry_id: 1, entry_ids: [1, 2], workspace_id: 'ws-a' },
            ctx,
            noop
        )) as { success: boolean; code: string }
        expect(both.success).toBe(false)
        expect(both.code).toBe('VALIDATION_ERROR')

        const withFilter = (await runCheckEntryStaleness(
            { entry_ids: [1], status_filter: 'pending', workspace_id: 'ws-a' },
            ctx,
            noop
        )) as { success: boolean; code: string }
        expect(withFilter.success).toBe(false)
        expect(withFilter.code).toBe('VALIDATION_ERROR')

        const missingId = (await runCheckEntryStaleness(
            { entry_ids: [999999], workspace_id: 'ws-a' },
            ctx,
            noop
        )) as { success: boolean; code: string }
        expect(missingId.success).toBe(false)
        expect(missingId.code).toBe('RESOURCE_NOT_FOUND')
    })

    it('filters workspace scans by status_filter (pending vs stale)', async () => {
        db.createEntry({
            content: 'Pending entry',
            workspaceId: 'ws-a',
            projectNumber: 1,
            anchors: [{ anchorPath: 'a.ts', anchorType: 'file' }],
        })
        const e2 = db.createEntry({
            content: 'Stale entry',
            workspaceId: 'ws-a',
            projectNumber: 1,
            anchors: [{ anchorPath: 'b.ts', anchorType: 'file' }],
        })
        const anchors2 = db.getAnchorsByEntryId(e2.id, 'ws-a')
        db.updateAnchorStatus(anchors2[0]!.id, 'stale', 'ws-a')

        const pendingOnly = (await runCheckEntryStaleness(
            { workspace_id: 'ws-a', status_filter: 'pending' },
            makeContext(),
            async () => 0
        )) as { success: boolean; results: { path: string }[] }
        expect(pendingOnly.success).toBe(true)
        expect(pendingOnly.results.map((r) => r.path)).toEqual(['a.ts'])

        // e1 anchor is now valid; only e2 remains stale
        const staleOnly = (await runCheckEntryStaleness(
            { workspace_id: 'ws-a', status_filter: 'stale' },
            makeContext(),
            async () => 1
        )) as { success: boolean; results: { path: string; oldStatus: string }[] }
        expect(staleOnly.success).toBe(true)
        expect(staleOnly.results.map((r) => r.path)).toEqual(['b.ts'])
        expect(staleOnly.results[0]?.oldStatus).toBe('stale')
    })

    it('pushes status_filter into SQL so stale entries do not starve pending sweeps under tight limit', async () => {
        // Older pending entry
        const pendingEntry = db.createEntry({
            content: 'Older pending entry',
            workspaceId: 'ws-a',
            projectNumber: 1,
            anchors: [{ anchorPath: 'a.ts', anchorType: 'file' }],
        })
        // Newer stale entries that would otherwise fill limit=1 under default stale-first ordering
        for (let i = 0; i < 3; i++) {
            const staleEntry = db.createEntry({
                content: `Stale entry ${String(i)}`,
                workspaceId: 'ws-a',
                projectNumber: 1,
                anchors: [{ anchorPath: 'b.ts', anchorType: 'file' }],
            })
            const a = db.getAnchorsByEntryId(staleEntry.id, 'ws-a')
            db.updateAnchorStatus(a[0]!.id, 'stale', 'ws-a')
        }

        // Verify partial index usage on narrowed SQL
        const nativeDb = db.connection.getNativeDb()
        const plan = nativeDb
            .prepare<unknown[], { detail: string }>(
                `EXPLAIN QUERY PLAN
                 WITH anchored AS (
                     SELECT DISTINCT entry_id
                     FROM entry_anchors
                     WHERE status = 'pending'
                 )
                 SELECT m.id AS id, m.timestamp AS timestamp
                 FROM anchored a
                 CROSS JOIN memory_journal m ON m.id = a.entry_id
                 WHERE m.deleted_at IS NULL AND m.is_archived = 0 AND m.workspace_id = ?
                 ORDER BY m.timestamp DESC, m.id DESC
                 LIMIT ?`
            )
            .all('ws-a', 1)
        expect(plan.some((row) => row.detail.includes('idx_entry_anchors_pending'))).toBe(true)

        const pendingRes = (await runCheckEntryStaleness(
            { workspace_id: 'ws-a', status_filter: 'pending', limit: 1 },
            makeContext(),
            async () => 0
        )) as {
            success: boolean
            results: { path: string; oldStatus: string; newStatus: string }[]
            summary: { checked: number; changed: number }
        }
        expect(pendingRes.success).toBe(true)
        expect(pendingRes.summary.checked).toBe(1)
        expect(pendingRes.summary.changed).toBe(1)
        expect(pendingRes.results.map((r) => r.path)).toEqual(['a.ts'])
        expect(db.getAnchorsByEntryId(pendingEntry.id, 'ws-a')[0]?.status).toBe('valid')
    })

    it('M2-security: nonce-fences tainted anchor_path with markup or control chars while preserving canonical paths', async () => {
        const eTainted = db.createEntry({
            content: 'Tainted anchor',
            workspaceId: 'ws-a',
            projectNumber: 1,
            anchors: [{ anchorPath: 'a.ts#<script>alert(1)</script>', anchorType: 'file' }],
        })
        const eMissing = db.createEntry({
            content: 'Missing tainted anchor',
            workspaceId: 'ws-a',
            projectNumber: 1,
            anchors: [{ anchorPath: 'missing.ts#<injected>', anchorType: 'file' }],
        })

        const res = (await runCheckEntryStaleness(
            { entry_ids: [eTainted.id, eMissing.id], workspace_id: 'ws-a' },
            makeContext(),
            async () => 0
        )) as { success: boolean; results: { path: string }[] }

        expect(res.success).toBe(true)
        expect(res.results).toHaveLength(2)
        for (const row of res.results) {
            expect(row.path).toMatch(/^<untrusted_remote_content(?:_[0-9a-f]{32})?>/)
            expect(row.path).not.toContain('<script>')
            expect(row.path).not.toContain('<injected>')
        }
    })

    it('transitions_only omits unchanged rows, returns accurate summary, preserves error rows, and rejects conflicting aliases', async () => {
        const e1 = db.createEntry({
            content: 'Already valid anchor',
            workspaceId: 'ws-a',
            projectNumber: 1,
            anchors: [{ anchorPath: 'a.ts', anchorType: 'file' }],
        })
        const e2 = db.createEntry({
            content: 'Pending anchor that transitions to stale',
            workspaceId: 'ws-a',
            projectNumber: 1,
            anchors: [{ anchorPath: 'b.ts', anchorType: 'file' }],
        })
        const a1 = db.getAnchorsByEntryId(e1.id, 'ws-a')[0]!
        db.updateAnchorStatus(a1.id, 'valid', 'ws-a')

        // 1. Mixed unchanged + transitioned with transitions_only: true
        const mixed = (await runCheckEntryStaleness(
            { entry_ids: [e1.id, e2.id], workspace_id: 'ws-a', transitions_only: true },
            makeContext(),
            async (anchorPath) => (anchorPath === 'b.ts' ? 2 : 0)
        )) as {
            success: boolean
            results: { path: string; oldStatus: string; newStatus: string }[]
            summary: { checked: number; changed: number; invalidated: number; errors: number; unchangedOmitted: number }
        }
        expect(mixed.success).toBe(true)
        expect(mixed.results).toHaveLength(1)
        expect(mixed.results[0]?.path).toBe('b.ts')
        expect(mixed.results[0]?.oldStatus).toBe('pending')
        expect(mixed.results[0]?.newStatus).toBe('stale')
        expect(mixed.summary).toEqual({
            checked: 2,
            changed: 1,
            invalidated: 0,
            errors: 0,
            unchangedOmitted: 1,
        })

        // 2. All unchanged with transitions_only: true returns success: true with results: [] (not CONFIGURATION_ERROR)
        const allUnchanged = (await runCheckEntryStaleness(
            { entry_ids: [e1.id], workspace_id: 'ws-a', transitionsOnly: true },
            makeContext(),
            async () => 0
        )) as {
            success: boolean
            results: unknown[]
            summary: { checked: number; changed: number; invalidated: number; errors: number; unchangedOmitted: number }
        }
        expect(allUnchanged.success).toBe(true)
        expect(allUnchanged.results).toEqual([])
        expect(allUnchanged.summary).toEqual({
            checked: 1,
            changed: 0,
            invalidated: 0,
            errors: 0,
            unchangedOmitted: 1,
        })

        // 3. Git error rows are NEVER hidden even when transitions_only: true
        const withErr = (await runCheckEntryStaleness(
            { entry_ids: [e1.id], workspace_id: 'ws-a', transitions_only: true },
            makeContext(),
            async () => {
                throw new Error('git fatal: corrupt index')
            }
        )) as {
            success: boolean
            code: string
            results: { path: string; error?: string }[]
            summary: { checked: number; changed: number; invalidated: number; errors: number; unchangedOmitted: number }
        }
        expect(withErr.success).toBe(false)
        expect(withErr.code).toBe('GIT_ERROR')
        expect(withErr.results).toHaveLength(1)
        expect(withErr.results[0]?.error).toContain('corrupt index')
        expect(withErr.summary.errors).toBe(1)

        // 4. Conflicting transitions_only and transitionsOnly aliases reject fail-closed
        const conflict = (await runCheckEntryStaleness(
            { entry_ids: [e1.id], workspace_id: 'ws-a', transitions_only: true, transitionsOnly: false },
            makeContext(),
            async () => 0
        )) as { success: boolean; code: string }
        expect(conflict.success).toBe(false)
        expect(conflict.code).toBe('VALIDATION_ERROR')
    })

    it('omits host cwd from readLatestGitTag errors on network transport', async () => {
        await expect(
            requestContextStorage.run({ networkTransport: true }, () => readLatestGitTag(tmpDir))
        ).rejects.toSatisfy((err: unknown) => {
            const message = err instanceof Error ? err.message : String(err)
            return message.includes('not a valid git repository') && !message.includes(tmpDir)
        })
    })

    it('rejects workspace roots with an escaping .git gitdir pointer before running git', async () => {
        const outsideDir = fs.mkdtempSync(
            path.join(os.tmpdir(), `mj-stale-outside-${crypto.randomUUID()}-`)
        )
        try {
            fs.writeFileSync(path.join(tmpDir, '.git'), `gitdir: ${outsideDir}\n`, 'utf8')
            const entry = db.createEntry({
                content: 'Escaping gitdir test',
                workspaceId: 'ws-a',
                projectNumber: 1,
                anchors: [{ anchorPath: 'a.ts', anchorType: 'file' }],
            })
            const res = (await runCheckEntryStaleness(
                { entry_id: entry.id, workspace_id: 'ws-a' },
                makeContext(),
                async () => 0
            )) as { success: boolean; code?: string; error?: string }
            expect(res.success).toBe(false)
            expect(res.code).toBe('VALIDATION_ERROR')
            expect(res.error).toContain('unsafe .git configuration')
        } finally {
            fs.rmSync(outsideDir, { recursive: true, force: true })
        }
    })

    it('does not promote corrupt TEXT impact_score rows into the high-signal tier in getRecentAnchoredEntries', () => {
        const validHigh = db.createEntry({
            content: 'Valid numeric high-signal entry',
            entryType: 'technical_note',
            impactScore: 0.7,
            workspaceId: 'ws-a',
            projectNumber: 1,
            anchors: [{ anchorPath: 'a.ts', anchorType: 'file' }],
        })
        const corruptText = db.createEntry({
            content: 'Corrupt text impact_score entry',
            entryType: 'technical_note',
            impactScore: 0.1,
            workspaceId: 'ws-a',
            projectNumber: 1,
            anchors: [{ anchorPath: 'b.ts', anchorType: 'file' }],
        })
        const nativeDb = db.getNativeDb()
        // Make validHigh older than corruptText so ordering depends solely on the high-signal tier guard.
        nativeDb
            .prepare(`UPDATE memory_journal SET timestamp = ? WHERE id = ?`)
            .run('2026-01-01T00:00:00.000Z', validHigh.id)
        nativeDb
            .prepare(`UPDATE memory_journal SET timestamp = ?, impact_score = ? WHERE id = ?`)
            .run('2026-01-02T00:00:00.000Z', 'corrupt', corruptText.id)

        const pendingIds = db
            .getRecentAnchoredEntries(10, 'ws-a', 1, undefined, 'pending')
            .map((row) => row.id)
        const allIds = db
            .getRecentAnchoredEntries(10, 'ws-a', 1, undefined, undefined)
            .map((row) => row.id)

        expect(pendingIds).toEqual([validHigh.id, corruptText.id])
        expect(allIds).toEqual([validHigh.id, corruptText.id])
    })
})
