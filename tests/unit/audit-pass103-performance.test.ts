import { describe, it, expect, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as crypto from 'node:crypto'
import BetterSqlite3 from 'better-sqlite3'
import { MigrationManager } from '../../src/database/migrations/migration-manager.js'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { transformOutsideCodeFences } from '../../src/markdown/converters/utils.js'
import { parseYamlFrontmatter } from '../../src/markdown/converters/yaml-parser.js'
import {
    markUntrustedContent,
    markUntrustedContentInline,
} from '../../src/utils/security-utils.js'
import { deepCamelToSnake } from '../../src/handlers/tools/codemode/dispatch-key-normalizer.js'
import { applyArgInterceptions } from '../../src/codemode/param-normalizer.js'
import { buildSandboxGlobals } from '../../src/codemode/worker/sandbox-globals.js'
import { LAZY_GROUP_METHOD_NAMES } from '../../src/codemode/worker-api-proxy.js'
import { syncLiveHandlerConfig } from '../../src/server/mcp-server/tool-registration/register-tools-helpers.js'
import {
    extractAuditScopeFromArgs,
    firstDefinedNonBlank,
    firstNonEmptyString,
} from '../../src/audit/audit-query-helpers.js'
import { AUDIT_PROMPT_REVISION } from '../../src/handlers/prompts/adversarial-audit-factory.js'
import { getPerformanceAuditPromptDefinition } from '../../src/handlers/prompts/adversarial-performance.js'
import type { ToolHandlerConfig } from '../../src/types/index.js'
import type { ServerOptions } from '../../src/server/mcp-server/types.js'
import type { BriefingConfig } from '../../src/handlers/resources/shared.js'

function removeTempDb(dbPath: string): void {
    for (const suffix of ['', '-wal', '-shm']) {
        try {
            fs.rmSync(`${dbPath}${suffix}`, { force: true })
        } catch {
            // ignore cleanup errors
        }
    }
}

describe('Pass 103 Adversarial Performance Remediations', () => {
    it('M2 & L1: Migration 027 drops shadowed idx_memory_journal_active_timestamp and eliminates TEMP B-TREE on unscoped entryType search', () => {
        const db = new BetterSqlite3(':memory:')
        try {
            MigrationManager.runMigrations(db, false)
            const indexes = (
                db.prepare(`SELECT name FROM sqlite_master WHERE type = 'index'`).all() as {
                    name: string
                }[]
            ).map((r) => r.name)
            expect(indexes).not.toContain('idx_memory_journal_active_timestamp')
            expect(indexes).toContain('idx_memory_journal_type_timestamp')

            const plan = db
                .prepare(
                    `EXPLAIN QUERY PLAN SELECT id, entry_type, timestamp FROM memory_journal WHERE deleted_at IS NULL AND entry_type = ? ORDER BY timestamp DESC, id DESC LIMIT 20`
                )
                .all('technical_note') as { detail: string }[]
            const detail = plan.map((r) => r.detail).join(' ')
            expect(detail).toContain('idx_memory_journal_type_timestamp')
            expect(detail).not.toContain('TEMP B-TREE')
        } finally {
            db.close()
        }
    })

    it('L2 & L3: statistics resolves projectRegistry via Map and converters handle LF vs CRLF identically', async () => {
        const tmpDb = path.join(os.tmpdir(), `mj-pass103-stats-${crypto.randomUUID()}.db`)
        const db = new DatabaseAdapter(tmpDb, {
            projectRegistry: {
                alpha: { path: '/tmp/alpha', project_number: 10 },
                beta: { path: '/tmp/beta', project_number: 20 },
            },
        })
        try {
            await db.initialize()
            db.createEntry({
                content: 'Alpha stats entry',
                workspaceId: 'alpha',
                projectNumber: 10,
            })
            const stats = db.getStatistics('day', undefined, undefined, true, 'alpha')
            expect(stats.projectBreakdown).toEqual([
                { project_number: 10, entry_count: 1, name: 'alpha' },
            ])
        } finally {
            db.close()
            removeTempDb(tmpDb)
        }

        const lfDoc = '---\ntitle: Test\n---\n\nHello\n```js\nkeep\n```\nworld\n'
        const crlfDoc = lfDoc.replace(/\n/g, '\r\n')
        expect(parseYamlFrontmatter(lfDoc)).toEqual(parseYamlFrontmatter(crlfDoc))
        expect(
            transformOutsideCodeFences('prose\n```\nkeep\n```\nend', (s) => s.toUpperCase())
        ).toBe(
            transformOutsideCodeFences('prose\r\n```\r\nkeep\r\n```\r\nend', (s) => s.toUpperCase())
        )
    })

    it('M1: markUntrustedContent and markUntrustedContentInline fast-path clean strings while preserving tag/entity fencing', () => {
        expect(markUntrustedContent('  Clean commit subject  ')).toBe(
            '<untrusted_remote_content>\nClean commit subject\n</untrusted_remote_content>'
        )
        expect(markUntrustedContentInline('Clean\ntitle')).toBe(
            '<untrusted_remote_content>Clean title</untrusted_remote_content>'
        )
        expect(markUntrustedContent('a & b <script> <untrusted_remote_content>x</untrusted_remote_content>')).toBe(
            '<untrusted_remote_content>\na &amp; b &lt;script&gt; x\n</untrusted_remote_content>'
        )
        expect(markUntrustedContentInline('&lt;untrusted_remote_content&gt;hi&lt;/untrusted_remote_content&gt; & ok')).toBe(
            '<untrusted_remote_content>hi &amp; ok</untrusted_remote_content>'
        )
    })

    it('L4, L5 & L6: deepCamelToSnake handles flat & cyclic inputs, applyArgInterceptions preserves input immutability, and sandbox globals batch defineProperties', () => {
        expect(deepCamelToSnake({ workspaceId: 'ws', projectNumber: 5, limit: 10 })).toEqual({
            workspace_id: 'ws',
            project_number: 5,
            limit: 10,
        })

        const cyclic: Record<string, unknown> = { workspaceId: 'ws' }
        const child: Record<string, unknown> = { parentRef: cyclic, entryId: 7 }
        cyclic['nested'] = child
        const normalizedCyclic = deepCamelToSnake(cyclic) as Record<string, unknown>
        const nestedOut = normalizedCyclic['nested'] as Record<string, unknown>
        expect(nestedOut['entry_id']).toBe(7)
        expect(nestedOut['parent_ref']).toBe(normalizedCyclic)

        const input = { q: 'hello', cursor: '10', exact_match: false }
        const res = applyArgInterceptions('search_entries', [input])
        expect('error' in res).toBe(false)
        if (!('error' in res)) {
            const out = res.args[0] as Record<string, unknown>
            expect(out['query']).toBe('hello')
            expect(out['fuzzy_match']).toBe(true)
            expect(input.q).toBe('hello')
            expect(input.exact_match).toBe(false)
        }

        const coreGroup = {
            createEntry: vi.fn(),
            getRecentEntries: vi.fn(),
            [LAZY_GROUP_METHOD_NAMES]: ['createEntry', 'getRecentEntries'],
        }
        const sandbox = buildSandboxGlobals({
            mjApi: { core: coreGroup },
            shimMj: { core: coreGroup },
            safeFsShim: {} as never,
            frozenContext: {},
            executeCodeFn: async () => undefined,
            updateMemoryFn: () => undefined,
        })
        expect(typeof sandbox['createEntry']).toBe('function')
        expect(typeof sandbox['getRecentEntries']).toBe('function')
    })

    it('L7 & L9: syncLiveHandlerConfig clears fields with undefined (no delete) and audit scope helpers avoid array allocations', () => {
        const target: ToolHandlerConfig = {
            defaultProjectNumber: 5,
            defaultWorkspaceId: 'ws',
            projectRegistry: { ws: { path: '/tmp/ws', project_number: 5 } },
            codemodeInternalFullAccess: true,
        }
        const liveBriefing = {
            entries: 3,
            commits: 3,
            summaries: 1,
            importanceThreshold: 0.5,
            issueCount: 3,
            prCount: 3,
            prStatusBreakdown: false,
            workflowCount: 3,
            workflowStatusBreakdown: false,
            copilotReviews: false,
        } as unknown as BriefingConfig
        syncLiveHandlerConfig(
            target,
            { toolFilterConfig: null, briefingConfig: liveBriefing } as never,
            {} as ServerOptions,
            liveBriefing
        )
        expect('defaultProjectNumber' in target).toBe(true)
        expect(target.defaultProjectNumber).toBeUndefined()
        expect(target.defaultWorkspaceId).toBeUndefined()
        expect(target.projectRegistry).toBeUndefined()
        expect(target.codemodeInternalFullAccess).toBeUndefined()

        expect(firstNonEmptyString('', '  ', 'ws-3')).toBe('ws-3')
        expect(firstDefinedNonBlank('  ', 42)).toBe(42)
        expect(
            extractAuditScopeFromArgs({ workspaceId: 'ws-a', projectNumber: 9 }, undefined, undefined, true)
        ).toEqual({ workspaceId: 'ws-a', projectNumber: 9 })
    })

    it('AP1 & AP2: bumps AUDIT_PROMPT_REVISION to 2026-11-25-audit-pass103 and embeds Pass 103 gates', async () => {
        expect(AUDIT_PROMPT_REVISION).toBe('2026-12-04-audit-pass133')
        const perfDef = getPerformanceAuditPromptDefinition()
        const rendered = await Promise.resolve(
            perfDef.handler(
                { target: 'memory-journal-mcp' },
                { searchByDateRange: () => ({ entries: [] }) } as never
            )
        )
        const text = rendered.messages[0]?.content.text ?? ''
        expect(text).toContain('Prompt revision: 2026-12-04-audit-pass133')
        expect(text).toContain('is_archived = 1')
        expect(text).toContain("includes('&') || includes('<') || includes('>')")
    })
})
