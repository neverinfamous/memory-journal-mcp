/**
 * Pass 168 Adversarial Code-Quality Audit Regressions
 * Covers M1 (O_EXCL backup copy cleanup), L1 (0-byte short-write guard),
 * L2 (getRecentAnchoredEntries safe-int guards), L3 (consolidateAuthors safe-int guard),
 * and L4 (applyTargetWorkspaceScope sameWorkspaceScope alias parity).
 */

import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { copyRegularFileNoFollow } from '../../src/database/sqlite-adapter/backup-schema-guard.js'
import { getRecentAnchoredEntries } from '../../src/database/sqlite-adapter/entries/anchors.js'
import { AliasManager } from '../../src/database/sqlite-adapter/aliases.js'
import { NativeConnectionManager } from '../../src/database/sqlite-adapter/native-connection.js'
import { normalizeDispatchParams } from '../../src/handlers/tools/codemode/dispatch-scope.js'
import type { ToolContext, ToolDefinition } from '../../src/types/index.js'

function createTempDir(): string {
    const dir = path.join(os.tmpdir(), `mj-pass168-${crypto.randomUUID()}`)
    fs.mkdirSync(dir, { recursive: true })
    return dir
}

describe('Pass 168 Code-Quality Audit Regressions', () => {
    afterEach(() => {
        vi.restoreAllMocks()
    })

    it('M1: copyRegularFileNoFollow preserves pre-existing destPath on EEXIST', async () => {
        const dir = createTempDir()
        try {
            const src = path.join(dir, 'src.db')
            const dest = path.join(dir, 'existing.db')
            fs.writeFileSync(src, 'source-bytes')
            fs.writeFileSync(dest, 'do-not-delete')

            await expect(copyRegularFileNoFollow(src, dest)).rejects.toThrow(/EEXIST/)
            expect(fs.existsSync(dest)).toBe(true)
            expect(fs.readFileSync(dest, 'utf8')).toBe('do-not-delete')
        } finally {
            fs.rmSync(dir, { recursive: true, force: true })
        }
    })

    it('L1: copyRegularFileNoFollow rejects 0-byte short writes without infinite recursion', async () => {
        const dir = createTempDir()
        try {
            const src = path.join(dir, 'src.db')
            const dest = path.join(dir, 'dest.db')
            fs.writeFileSync(src, 'payload')

            const realOpen = fs.promises.open.bind(fs.promises)
            vi.spyOn(fs.promises, 'open').mockImplementation(async (filePath, flags, mode) => {
                const fh = await realOpen(filePath, flags, mode)
                if (String(filePath) === dest) {
                    vi.spyOn(fh, 'write').mockResolvedValue({
                        bytesWritten: 0,
                        buffer: Buffer.alloc(0),
                    })
                }
                return fh
            })

            await expect(copyRegularFileNoFollow(src, dest)).rejects.toThrow(
                /Short write: 0 bytes written/
            )
            expect(fs.existsSync(dest)).toBe(false)
        } finally {
            fs.rmSync(dir, { recursive: true, force: true })
        }
    })

    it('L2: getRecentAnchoredEntries rejects non-positive or non-safe-integer limit and projectNumber', async () => {
        const conn = new NativeConnectionManager(':memory:')
        await conn.initialize()
        conn.applyTeamSchema()
        try {
            const db = conn.getNativeDb()
            db.prepare(
                `INSERT INTO memory_journal (id, entry_type, content, workspace_id, project_number)
                 VALUES (1, 'technical_note', 'anchored entry', 'memory-journal-mcp', 5)`
            ).run()
            db.prepare(
                `INSERT INTO entry_anchors (entry_id, anchor_path, anchor_type, status)
                 VALUES (1, 'src/index.ts', 'file', 'valid')`
            ).run()

            const ctx = { db, cache: undefined } as unknown as Parameters<
                typeof getRecentAnchoredEntries
            >[0]

            for (const badLimit of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1.5]) {
                expect(
                    getRecentAnchoredEntries(ctx, badLimit, 'memory-journal-mcp', 5)
                ).toEqual([])
            }

            for (const badProject of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1.5]) {
                expect(
                    getRecentAnchoredEntries(ctx, 10, 'memory-journal-mcp', badProject)
                ).toEqual([])
            }

            const valid = getRecentAnchoredEntries(ctx, 10, 'memory-journal-mcp', 5)
            expect(valid.map((r) => r.id)).toEqual([1])
        } finally {
            conn.close()
        }
    })

    it('L3: AliasManager.consolidateAuthors returns 0 on non-positive or non-safe-integer projectNumber', async () => {
        const conn = new NativeConnectionManager(':memory:')
        await conn.initialize()
        conn.applyTeamSchema()
        try {
            const db = conn.getNativeDb()
            const aliasMgr = new AliasManager(conn)
            aliasMgr.addAlias('alex', 'alexander', 'admin', 'memory-journal-mcp')
            db.prepare(
                `INSERT INTO memory_journal (id, entry_type, content, author, workspace_id, project_number)
                 VALUES (1, 'technical_note', 'note', 'alex', 'memory-journal-mcp', 5)`
            ).run()

            for (const badProject of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1.5]) {
                expect(
                    aliasMgr.consolidateAuthors('alexander', 'memory-journal-mcp', badProject)
                ).toBe(0)
            }

            const rowBefore = db
                .prepare<[], { author: string }>('SELECT author FROM memory_journal WHERE id = 1')
                .get()
            expect(rowBefore?.author).toBe('alex')

            expect(aliasMgr.consolidateAuthors('alexander', 'memory-journal-mcp', 5)).toBe(1)
            const rowAfter = db
                .prepare<[], { author: string }>('SELECT author FROM memory_journal WHERE id = 1')
                .get()
            expect(rowAfter?.author).toBe('alexander')
        } finally {
            conn.close()
        }
    })

    it('L4: normalizeDispatchParams preserves session project_number when target_workspace_id is a same-workspace alias', async () => {
        const tool: ToolDefinition = {
            name: 'update_entry',
            description: 'Update entry',
            annotations: { readOnlyHint: false },
            inputSchema: z.object({
                entry_id: z.number(),
                workspace_id: z.string().optional(),
                project_number: z.number().optional(),
                target_workspace_id: z.string().optional(),
            }),
            handler: vi.fn(),
        }
        const sessionContext = {
            config: {
                projectRegistry: {
                    'memory-journal-mcp': {
                        path: process.cwd(),
                        project_number: 5,
                    },
                },
            },
        } as unknown as ToolContext

        const res = await normalizeDispatchParams(
            tool,
            {
                entry_id: 42,
                target_workspace_id: 'memory_journal_mcp',
            },
            {
                sessionContext,
                workspaceId: 'memory-journal-mcp',
                projectId: 5,
                explicitWorkspace: true,
                deferSideEffects: true,
            }
        )

        expect('errorResult' in res).toBe(false)
        if (!('errorResult' in res)) {
            const params = res.params as Record<string, unknown>
            expect(params['workspace_id']).toBe('memory-journal-mcp')
            expect(params['project_number']).toBe(5)
        }
    })
})
