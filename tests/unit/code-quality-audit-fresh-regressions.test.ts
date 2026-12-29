/**
 * Regression tests for the fresh 20-partition code-quality audit and hardening pass.
 */

import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'
import { resolveFallbackSchema } from '../../src/codemode/worker/api-proxy-trap.js'
import { createContextProxy } from '../../src/codemode/worker/namespace-shims.js'
import { appendOptionalQuerySearchFields } from '../../src/codemode/shared-context-parsers.js'
import { getNonEmptyString } from '../../src/handlers/tools/codemode/entry-synthesis-flags.js'
import { synthesizeNaturalLanguageOrEntryPayload } from '../../src/handlers/tools/codemode/natural-language-synthesizer.js'
import { AliasManager } from '../../src/database/sqlite-adapter/aliases.js'
import { groupItemsIntoColumns } from '../../src/github/github-integration/kanban-columns.js'
import { JournalApi, getCachedSandboxSchemas } from '../../src/codemode/api/journal-api.js'
import type { ToolDefinition } from '../../src/types/index.js'
import { z } from 'zod'

describe('fresh code-quality audit regressions', () => {
    it('resolveFallbackSchema converts PascalCase and acronym keys via toSnakeCaseKey', () => {
        const schemas = {
            core: {
                get_entry_by_id: '(entry_id: number) => Entry',
                get_recent_entries: '(limit?: number) => Entry[]',
            },
        }
        expect(resolveFallbackSchema(schemas, 'core', 'getEntryByID', 'getEntryByID')).toBe(
            '(entry_id: number) => Entry'
        )
        expect(resolveFallbackSchema(schemas, 'core', 'GetRecentEntries', 'GetRecentEntries')).toBe(
            '(limit?: number) => Entry[]'
        )
    })

    it('createContextProxy resolves acronym camelCase keys via toSnakeCaseKey', async () => {
        const proxy = createContextProxy({ get_entry_by_id: 'ok', api_url: 'https://example.test' }) as Record<
            string,
            unknown
        >
        expect(proxy['getEntryByID']).toBe('ok')
        expect(proxy['apiURL']).toBe('https://example.test')
        const getFn = proxy['get'] as (key: string) => Promise<unknown>
        expect(await getFn('getEntryByID')).toBe('ok')
    })

    it('appendOptionalQuerySearchFields forwards all 8 added search filters in snake_case and camelCase', () => {
        const snakePayload: Record<string, unknown> = {}
        appendOptionalQuerySearchFields(snakePayload, {
            issue_number: 12,
            pr_number: 34,
            pr_status: 'open',
            workflow_run_id: 56,
            include_facets: true,
            fts_weight: 2.5,
            semantic_weight: 0.75,
            exact_match: true,
        })
        expect(snakePayload).toEqual({
            issue_number: 12,
            pr_number: 34,
            pr_status: 'open',
            workflow_run_id: 56,
            include_facets: true,
            fts_weight: 2.5,
            semantic_weight: 0.75,
            exact_match: true,
        })

        const camelPayload: Record<string, unknown> = {}
        appendOptionalQuerySearchFields(camelPayload, {
            issueNumber: 1,
            prNumber: 2,
            prStatus: 'merged',
            workflowRunId: 3,
            includeFacets: true,
            ftsWeight: 1.5,
            semanticWeight: 0.5,
            exactMatch: false,
        })
        expect(camelPayload).toEqual({
            issue_number: 1,
            pr_number: 2,
            pr_status: 'merged',
            workflow_run_id: 3,
            include_facets: true,
            fts_weight: 1.5,
            semantic_weight: 0.5,
            exact_match: false,
        })
    })

    it('getNonEmptyString prefers any non-empty primary alias over earlier secondary alias', () => {
        const result = getNonEmptyString(
            { body: 'inner body' },
            { content: 'outer content' },
            ['content', 'body']
        )
        expect(result).toBe('inner body')
        expect(
            getNonEmptyString({}, { content: 'outer content' }, ['content', 'body'])
        ).toBe('outer content')
    })

    it('synthesizeNaturalLanguageOrEntryPayload captures learning/takeaway/finding/discovery aliases and auto_context parity', () => {
        for (const alias of ['learning', 'takeaway', 'finding', 'discovery'] as const) {
            const input = { code: 'Remember this insight', [alias]: 'Always validate bounds', groupName: 'audit' }
            const script = synthesizeNaturalLanguageOrEntryPayload(input.code, input, input)
            expect(script).toContain('mj.createEntry(')
            expect(script).toContain('"entry_type":"personal_reflection"')
            expect(script).toContain('"learned-context"')
            expect(script).toContain('"Always validate bounds"')
            expect(script).toContain('"auto_context":{"learned_context":"Always validate bounds","group_name":"audit"}')
        }
    })

    it('synthesizeNaturalLanguageOrEntryPayload prefers primary entry aliases over earlier outer wrapper aliases', () => {
        const params = {
            entry_id: 1,
            project_number: 1,
            trust: 0.1,
            impact: 0.2,
            entry: { entryId: 42, project: 5, trustScore: 0.8, impactScore: 0.9, content: 'inner' },
        }
        const script = synthesizeNaturalLanguageOrEntryPayload('please save this update', {}, params)
        expect(script).toContain('mj.updateEntry(')
        expect(script).toContain('"entry_id":42')
        expect(script).toContain('"project_number":5')
        expect(script).toContain('"trust_score":0.8')
        expect(script).toContain('"impact_score":0.9')
    })

    it('AliasManager.listAliases orders ties deterministically by id ASC under wildcard scope', () => {
        const db = new Database(':memory:')
        try {
            db.exec(`
                CREATE TABLE author_aliases (
                    id INTEGER PRIMARY KEY,
                    alias TEXT NOT NULL,
                    canonical_author TEXT NOT NULL,
                    workspace_id TEXT,
                    created_at TEXT NOT NULL,
                    created_by TEXT
                );
                INSERT INTO author_aliases (id, alias, canonical_author, workspace_id, created_at) VALUES
                    (30, 'c', 'Alice', 'ws-b', '2026-12-01T00:00:00Z'),
                    (10, 'c', 'Alice', 'ws-a', '2026-12-01T00:00:00Z'),
                    (20, 'c', 'Alice', 'ws-c', '2026-12-01T00:00:00Z');
            `)
            const mgr = new AliasManager({ getNativeDb: () => db } as unknown as ConstructorParameters<
                typeof AliasManager
            >[0])
            const rows = mgr.listAliases(undefined, '*')
            expect(rows.map((r) => r.id)).toEqual([10, 20, 30])
        } finally {
            db.close()
        }
    })

    it('groupItemsIntoColumns does not duplicate a custom "No Status" option', () => {
        const cols = groupItemsIntoColumns(
            [
                { id: 'opt-1', name: 'No Status' },
                { id: 'opt-2', name: 'Done' },
            ],
            [
                {
                    id: 'item-1',
                    type: 'ISSUE',
                    createdAt: '2026-12-01T00:00:00Z',
                    updatedAt: '2026-12-01T00:00:00Z',
                    fieldValues: { nodes: [] },
                    content: { title: 'Unassigned', url: 'https://example.test/1', number: 1 },
                },
            ]
        )
        const noStatusCols = cols.filter((c) => c.status === 'No Status')
        expect(noStatusCols).toHaveLength(1)
        expect(noStatusCols[0]?.statusOptionId).toBe('opt-1')
        expect(noStatusCols[0]?.items).toHaveLength(1)
    })

    it('getCachedSandboxSchemas isolates cache keys from dispatcher-enabled JournalApi instances', () => {
        const tools = [
            {
                name: 'list_projects',
                description: 'List projects',
                group: 'admin',
                inputSchema: z.object({}),
                handler: async () => ({}),
            },
        ] as unknown as ToolDefinition[]

        const noDispatcherSchemas = getCachedSandboxSchemas(tools, true)
        const withDispatcherSchemas = new JournalApi(
            tools,
            async () => ({}),
            undefined,
            undefined,
            true
        ).createSandboxSchemas()

        expect(noDispatcherSchemas).not.toBe(withDispatcherSchemas)
    })
})
