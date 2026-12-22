import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as crypto from 'node:crypto'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { runCheckEntryStaleness } from '../../src/handlers/tools/git-staleness.js'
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
})
