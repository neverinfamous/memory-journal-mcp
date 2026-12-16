import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { buildWorkerApiProxyCore } from '../../src/codemode/worker/worker-api-proxy-core.js'
import { applyEntryAndSearchInterceptions } from '../../src/codemode/normalizers/entry-and-search-interceptions.js'
import { injectProjectNames } from '../../src/handlers/tools/arg-interceptions.js'
import { resolveMcpCreateWorkspaceScope } from '../../src/server/mcp-server/tool-registration/create-scope-interceptor.js'
import { AUDIT_PROMPT_REVISION } from '../../src/handlers/prompts/adversarial-audit-factory.js'
import { getPerformanceAuditPromptDefinition } from '../../src/handlers/prompts/adversarial-performance.js'
import { safeBuildJournalContext } from '../../src/handlers/resources/core/briefing/context-section.js'
import type { ResourceContext } from '../../src/handlers/resources/shared.js'

function createTempDb(): { db: DatabaseAdapter; cleanup: () => void } {
    const dir = path.join(os.tmpdir(), `mj-p148-${crypto.randomUUID()}`)
    fs.mkdirSync(dir, { recursive: true })
    const dbPath = path.join(dir, 'test.db')
    const db = new DatabaseAdapter(dbPath, { projectRegistry: {} })
    return {
        db,
        cleanup: () => {
            try {
                db.close()
            } catch {
                // ignore
            }
            fs.rmSync(dir, { recursive: true, force: true })
        },
    }
}

describe('Pass 148 performance audit regressions', () => {
    afterEach(() => {
        vi.restoreAllMocks()
    })

    it('A-M1: getRecentAnchoredEntries orders stale first, then high-signal, then timestamp DESC via covering CTE', async () => {
        const { db, cleanup } = createTempDb()
        try {
            await db.initialize()
            const e1 = db.createEntry({
                content: 'Valid routine entry',
                entryType: 'technical_note',
                workspaceId: 'ws-a',
                anchors: [{ anchorPath: 'src/a.ts', anchorType: 'file' }],
            })
            const e2 = db.createEntry({
                content: 'High signal valid decision',
                entryType: 'project_decision',
                significanceType: 'architecture',
                workspaceId: 'ws-a',
                anchors: [{ anchorPath: 'src/b.ts', anchorType: 'file' }],
            })
            const e3 = db.createEntry({
                content: 'Stale routine entry',
                entryType: 'technical_note',
                workspaceId: 'ws-a',
                anchors: [{ anchorPath: 'src/c.ts', anchorType: 'file' }],
            })
            db.createEntry({
                content: 'Unanchored entry',
                entryType: 'project_decision',
                workspaceId: 'ws-a',
            })

            const nativeDb = db.connection.getNativeDb()
            nativeDb.prepare("UPDATE entry_anchors SET status = 'stale' WHERE entry_id = ?").run(e3.id)

            const rows = db.getRecentAnchoredEntries(10, 'ws-a')
            expect(rows.map((r) => r.id)).toEqual([e3.id, e2.id, e1.id])

            // Session-scoped path still works
            const eSess = db.createEntry({
                content: 'Session anchored',
                entryType: 'technical_note',
                workspaceId: 'ws-a',
                sessionId: 'sess-148',
                anchors: [{ anchorPath: 'src/d.ts', anchorType: 'file' }],
            })
            const sessRows = db.getRecentAnchoredEntries(10, 'ws-a', undefined, 'sess-148')
            expect(sessRows.map((r) => r.id)).toEqual([eSess.id])
        } finally {
            cleanup()
        }
    })

    it('A-L1: mergeTags detaches > 500 entries safely and deletes exhausted source tag', async () => {
        const { db, cleanup } = createTempDb()
        try {
            await db.initialize()
            const nativeDb = db.connection.getNativeDb()
            const ids: number[] = []
            const insert = nativeDb.transaction(() => {
                for (let i = 0; i < 510; i++) {
                    const e = db.createEntry({
                        content: `Tag merge entry ${String(i)}`,
                        entryType: 'technical_note',
                        workspaceId: 'ws-tag',
                        tags: ['src-tag-148'],
                    })
                    ids.push(e.id)
                }
            })
            insert()
            expect(ids.length).toBe(510)
            const res = db.mergeTags('src-tag-148', 'dst-tag-148', 'ws-tag')
            expect(res.entriesUpdated).toBe(510)
            expect(res.sourceDeleted).toBe(true)
        } finally {
            cleanup()
        }
    })

    it('B-M1: lazy root/group proxy preserves ownKeys/in/descriptors and avoids eager group proxy allocation', () => {
        const rpc = vi.fn(async () => ({ success: true }))
        const methods = {
            core: ['create_entry', 'get_recent_entries'],
            search: ['search_entries'],
            _topLevel: ['create_entry'],
        }
        const schemas = {
            core: { create_entry: '{}', get_recent_entries: '{}' },
            search: { search_entries: '{}' },
            _topLevel: { create_entry: '{}' },
        }
        const mj = buildWorkerApiProxyCore(rpc, methods, schemas, false, { ok: true }, true, true)
        expect('core' in mj).toBe(true)
        expect('search' in mj).toBe(true)
        expect(Object.keys(mj)).toContain('core')
        expect(Object.keys(mj)).toContain('search')
        expect(Object.getOwnPropertyDescriptor(mj, 'core')?.enumerable).toBe(true)
        // Lazy group proxies should return the same cached proxy on repeated access
        expect(mj['core']).toBe(mj['core'])
    })

    it('B-L1: applyEntryAndSearchInterceptions avoids cloning canonical search input and clones at most once on aliases', () => {
        const canonical = { query: 'sqlite', workspace_id: 'default', limit: 10 }
        const cleanRes = applyEntryAndSearchInterceptions('searchEntries', [canonical])
        expect('args' in cleanRes).toBe(true)
        if ('args' in cleanRes) {
            expect(cleanRes.args[0]).toBe(canonical)
        }

        const aliased = { q: 'sqlite', workspace_id: 'default', limit: '10', exact_match: true }
        const aliasedRes = applyEntryAndSearchInterceptions('searchEntries', [aliased])
        expect('args' in aliasedRes).toBe(true)
        if ('args' in aliasedRes) {
            expect(aliasedRes.args[0]).not.toBe(aliased)
            expect(aliasedRes.args[0]).toMatchObject({ query: 'sqlite', limit: 10, fuzzy_match: false })
        }
    })

    it('C-L1 & C-L2: injectProjectNames and resolveMcpCreateWorkspaceScope resolve nested/batch items', () => {
        const registry = { 'my-repo': { path: '/tmp/my-repo', project_number: 5 } }
        const payload = {
            entries: [
                { id: 1, projectNumber: 5 },
                { id: 2, project_number: 5 },
            ],
        }
        injectProjectNames(payload, registry)
        expect((payload.entries[0] as Record<string, unknown>)['projectName']).toBe('my-repo')
        expect((payload.entries[1] as Record<string, unknown>)['projectName']).toBe('my-repo')

        const batchArgs: Record<string, unknown> = {
            workspace_id: 'my-repo',
            project_number: 5,
            entries: [{ content: 'a' }, { content: 'b' }],
        }
        resolveMcpCreateWorkspaceScope('batch_create_entries', batchArgs, {
            projectRegistry: registry,
        })
        const entries = batchArgs['entries'] as Array<Record<string, unknown>>
        expect(entries[0]?.['workspace_id']).toBe('my-repo')
        expect(entries[1]?.['project_number']).toBe(5)
    })

    it('D-M1: briefing resource passes skipImportanceAttachment: true for summaryEntries', async () => {
        const { db, cleanup } = createTempDb()
        try {
            await db.initialize()
            db.createEntry({
                content: 'Seed entry for briefing context',
                entryType: 'technical_note',
                workspaceId: 'default',
            })
            const spy = vi.spyOn(db, 'searchEntries')
            const config = {
                entryCount: 3,
                commitCount: 0,
                summaryCount: 1,
                briefingImportanceThreshold: 0.3,
                briefingGraph: false,
                briefingInsights: false,
                includeTeam: false,
                workspaceId: 'default',
                projectRegistry: {},
            }
            const ctx: ResourceContext = {
                db,
                briefingConfig: config,
            }
            safeBuildJournalContext(ctx, config, undefined, 'default')
            const summaryCall = spy.mock.calls.find((c) => c[1]?.tags?.includes('session-summary'))
            expect(summaryCall?.[1]?.skipImportanceAttachment).toBe(true)
        } finally {
            cleanup()
        }
    })

    it('AP1-AP2: bumps AUDIT_PROMPT_REVISION and embeds Pass 148 Gate 1 & Gate 2 clauses', async () => {
        expect(AUDIT_PROMPT_REVISION).toMatch(/^\d{4}-\d{2}-\d{2}-audit-pass\d+$/)
        const { db, cleanup } = createTempDb()
        try {
            await db.initialize()
            const def = getPerformanceAuditPromptDefinition()
            const out = await def.handler({ target: 'src/' }, db)
            const text = out.messages[0]?.content.text ?? ''
            expect(text).toContain(`Prompt revision: ${AUDIT_PROMPT_REVISION}`)
            expect(text).toContain('ORDER BY CASE WHEN EXISTS')
            expect(text).toContain('optional `skip*` fast-path flags')
        } finally {
            cleanup()
        }
    })
})
