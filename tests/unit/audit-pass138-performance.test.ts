import { describe, it, expect, afterEach, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as crypto from 'node:crypto'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { buildSearchQuery } from '../../src/database/sqlite-adapter/entries/search/fts-query-builder.js'
import { applyBatchImportUpdates, type PendingImportBatchUpdate } from '../../src/markdown/importer-batch-helpers.js'
import { deepCamelToSnake } from '../../src/handlers/tools/codemode/dispatch-key-normalizer.js'
import { SDK_PREPROCESSED_ARGS } from '../../src/server/mcp-server/tool-registration/healed-args-marker.js'
import { wrapToolHandlerWithInterceptors } from '../../src/handlers/tools/arg-interceptions.js'
import { ServerRuntime } from '../../src/utils/maintenance-lock.js'
import { callTool } from '../../src/handlers/tools/index.js'
import { resolveGitWorkingDirAsync } from '../../src/handlers/tools/git-workdir-async.js'
import { AUDIT_PROMPT_REVISION } from '../../src/handlers/prompts/adversarial-audit-factory.js'
import { getPerformanceAuditPromptDefinition } from '../../src/handlers/prompts/adversarial-performance.js'

const tempPaths: string[] = []

afterEach(() => {
    while (tempPaths.length > 0) {
        const target = tempPaths.pop()
        if (target !== undefined) {
            try {
                fs.rmSync(target, { recursive: true, force: true })
            } catch {
                // Ignore cleanup errors
            }
        }
    }
})

function makeTempDir(prefix: string): string {
    const dir = path.join(os.tmpdir(), `${prefix}-${crypto.randomUUID()}`)
    fs.mkdirSync(dir, { recursive: true })
    tempPaths.push(dir)
    return dir
}

describe('Pass 138 Performance Audit Remediations', () => {
    it('A-M2 & A-L1 & A-L3: materializes top_ids for selective tagSeed & unscoped entity seeks, and avoids throwing stat on missing -wal', async () => {
        const dir = makeTempDir('mj-p138-a')
        const dbPath = path.join(dir, 'test.db')
        const db = new DatabaseAdapter(dbPath)
        await db.initialize()
        try {
            const builtTagSeed = buildSearchQuery(
                '',
                { workspaceId: 'ws-a', tags: ['rare-tag'] },
                false,
                0,
                false,
                '',
                0,
                false,
                'fts_content',
                undefined,
                undefined,
                true
            )
            expect(builtTagSeed.sql).toContain('top_ids AS MATERIALIZED')
            expect(builtTagSeed.sql).toContain('FROM tag_hits th CROSS JOIN memory_journal e ON e.id = th.entry_id')

            const builtEntity = buildSearchQuery(
                '',
                { workspaceId: '*', issueNumber: 77 },
                false,
                0,
                false,
                '',
                0
            )
            expect(builtEntity.sql).toContain('top_ids AS MATERIALIZED')
            expect(builtEntity.sql).toContain('+e.timestamp DESC, +e.id DESC')

            const created = db.createEntry({
                workspaceId: 'ws-a',
                projectNumber: 5,
                content: 'Rare tag entry for top_ids check',
                entryType: 'technical_note',
                tags: ['rare-tag'],
                issueNumber: 77,
            })
            const byIssue = db.getEntriesByIssue(77, 10, '*')
            expect(byIssue.map((e) => e.id)).toContain(created.id)
            const byTag = db.searchEntries('', { workspaceId: 'ws-a', tags: ['rare-tag'], limit: 10 })
            expect(byTag.entries.map((e) => e.id)).toContain(created.id)
            const rangeIssue = db.searchByDateRange('2020-01-01', '2030-01-01', {
                workspaceId: '*',
                issueNumber: 77,
                limit: 10,
            })
            expect(rangeIssue.entries.map((e) => e.id)).toContain(created.id)
            const health = db.getHealthStatus()
            expect(health.database.sizeBytes).toBeGreaterThanOrEqual(0)
        } finally {
            db.close()
        }
    })

    it('A-L2: forwards preValidated metadata into upsertSingle when pendingBatchUpdates.length === 1', () => {
        const fakeEntry = {
            id: 42,
            content: 'hello',
            entryType: 'technical_note',
            timestamp: '2026-12-04T00:00:00Z',
            tags: [],
            workspaceId: 'ws-a',
            projectNumber: 1,
        } as never
        const validated = {
            effectiveWsId: 'ws-a',
            effectiveProjNum: 1,
            rawEntryType: 'technical_note' as const,
            significanceType: undefined,
            existing: fakeEntry,
        }
        const pending: PendingImportBatchUpdate[] = [
            {
                file: {
                    filename: '42.md',
                    body: 'hello',
                    metadata: { mj_id: 42, tags: [] },
                },
                payload: { id: 42, content: 'hello', workspaceId: 'ws-a' },
                fallbackProj: 1,
                validated: validated as never,
            },
        ]
        const upsertSingle = vi.fn().mockReturnValue({
            entry: fakeEntry,
            entryId: 42,
            workspaceId: 'ws-a',
            projectNumber: 1,
        })
        const result = {
            success: true,
            created: 0,
            updated: 0,
            skipped: 0,
            relationshipsLinked: 0,
            vectorsIndexed: 0,
            errors: [],
            dry_run: false,
        }
        applyBatchImportUpdates({} as never, pending, result, new Map(), [], [], upsertSingle)
        expect(upsertSingle).toHaveBeenCalledTimes(1)
        expect(upsertSingle.mock.calls[0]?.[1]).toBe(validated)
    })

    it('B-L1 & C-L2: preserves canonical nested child identity on mixed-case parents and propagates SDK_PREPROCESSED_ARGS across use_test_db strip', async () => {
        const canonicalAnchors = [{ anchor_path: 'src/index.ts', anchor_type: 'file' }]
        const mixedRoot = {
            anchors: canonicalAnchors,
            workspaceId: 'ws-a',
        }
        const normalized = deepCamelToSnake(mixedRoot) as Record<string, unknown>
        expect(normalized['workspace_id']).toBe('ws-a')
        expect(normalized['anchors']).toBe(canonicalAnchors)

        const sdkArgs = { content: 'hi', use_test_db: false, workspace_id: 'ws-a' }
        SDK_PREPROCESSED_ARGS.add(sdkArgs)
        const wrapped = wrapToolHandlerWithInterceptors('search_entries', (args) => args)
        const intercepted = await wrapped(sdkArgs)
        expect(typeof intercepted === 'object' && intercepted !== null).toBe(true)
        if (typeof intercepted === 'object' && intercepted !== null) {
            expect(intercepted).not.toBe(sdkArgs)
            expect(SDK_PREPROCESSED_ARGS.has(intercepted)).toBe(true)
        }
    })

    it('D-M1 & D-L1: batch_create_entries auto_link batches anchor peers and avoids per-target getEntryById; git-workdir resolves registry roots async', async () => {
        const dir = makeTempDir('mj-p138-d')
        const subDir = path.join(dir, 'packages', 'core')
        fs.mkdirSync(subDir, { recursive: true })
        const db = new DatabaseAdapter(path.join(dir, 'test.db'))
        await db.initialize()
        try {
            db.createEntry({
                workspaceId: 'ws-d',
                projectNumber: 5,
                content: 'Seed anchored entry for shared anchor peer',
                entryType: 'technical_note',
                anchors: [{ anchorPath: 'src/index.ts', anchorType: 'file' }],
            })

            const batchAnchorSpy = vi.spyOn(db, 'getEntriesSharingAnchorsBatch')
            const perEntryAnchorSpy = vi.spyOn(db, 'getEntriesSharingAnchors')
            const getByIdSpy = vi.spyOn(db, 'getEntryById')

            const res = (await callTool(
                'batch_create_entries',
                {
                    workspace_id: 'ws-d',
                    project_number: 5,
                    entries: [
                        {
                            content: 'Batch entry 1 with shared anchor',
                            entry_type: 'technical_note',
                            auto_link: true,
                            anchors: [{ anchor_path: 'src/index.ts', anchor_type: 'file' }],
                        },
                        {
                            content: 'Batch entry 2 without anchors or session',
                            entry_type: 'technical_note',
                            auto_link: true,
                        },
                    ],
                },
                db,
                undefined,
                undefined,
                { runtime: new ServerRuntime(), projectRegistry: { 'ws-d': { path: dir, project_number: 5 } } }
            )) as Record<string, unknown>

            expect(res['success']).toBe(true)
            expect(batchAnchorSpy).toHaveBeenCalledTimes(1)
            expect(perEntryAnchorSpy).not.toHaveBeenCalled()
            expect(getByIdSpy).not.toHaveBeenCalled()

            const resolvedRoot = await resolveGitWorkingDirAsync(
                { workspace_id: subDir },
                { projectRegistry: { 'ws-d': { path: dir, project_number: 5 } }, allowedIoRoots: [dir] }
            )
            expect(resolvedRoot).toBe(dir)
        } finally {
            db.close()
        }
    })

    it('exposes bumped AUDIT_PROMPT_REVISION pass138 and Pass 138 guidance', async () => {
        expect(AUDIT_PROMPT_REVISION).toBe('2026-12-05-audit-pass142')
        const def = getPerformanceAuditPromptDefinition()
        const rendered = await Promise.resolve(
            def.handler({ target: 'all' }, { searchByDateRange: () => ({ entries: [] }) } as never)
        )
        const text = typeof rendered === 'string' ? rendered : rendered.messages[0]?.content.text ?? ''
        expect(text).toContain('Prompt revision: 2026-12-05-audit-pass142')
        expect(text).toContain('getEntriesSharingAnchorsBatch')
    })
})
