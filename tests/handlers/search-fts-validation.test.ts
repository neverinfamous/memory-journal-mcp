import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { Client } from '@modelcontextprotocol/client'
import { InMemoryTransport } from '@modelcontextprotocol/server'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { GitHubIntegration } from '../../src/github/github-integration/index.js'
import { DEFAULT_BRIEFING_CONFIG } from '../../src/handlers/resources/shared.js'
import { callTool, getTools } from '../../src/handlers/tools/index.js'
import {
    SearchByDateRangeSchema,
    SearchByDateRangeSchemaMcp,
    SearchEntriesSchema,
    SearchEntriesSchemaMcp,
    SemanticSearchSchema,
    SemanticSearchSchemaMcp,
} from '../../src/handlers/tools/search/schemas.js'
import { createServerInstance } from '../../src/server/mcp-server/tool-registration/register-tools.js'
import type { ToolHandlerConfig } from '../../src/types/index.js'
import { ConfigManager } from '../../src/utils/config-manager.js'
import { ServerRuntime } from '../../src/utils/maintenance-lock.js'
import { isRecord } from '../../src/utils/type-guards.js'
import { VectorSearchManager } from '../../src/vector/vector-search-manager/index.js'

function readPayload(value: unknown): Record<string, unknown> {
    return isRecord(value) ? value : {}
}

function parseMcpToolPayload(res: Awaited<ReturnType<Client['callTool']>>): Record<string, unknown> {
    if ('structuredContent' in res && isRecord(res.structuredContent)) {
        return res.structuredContent
    }
    if (Array.isArray(res.content) && res.content.length > 0) {
        const first: unknown = res.content[0]
        if (isRecord(first) && typeof first['text'] === 'string') {
            const parsed: unknown = JSON.parse(first['text'])
            return isRecord(parsed) ? parsed : {}
        }
    }
    return {}
}

function assertAllShapeFieldsDescribed(schema: { out: unknown }): void {
    const out = schema.out
    if (!isRecord(out) || !isRecord(out['shape'])) {
        throw new Error('Expected ZodPipe wrapping ZodObject with shape')
    }
    for (const [key, field] of Object.entries(out['shape'])) {
        const description =
            isRecord(field) && typeof field['description'] === 'string'
                ? field['description']
                : undefined
        expect(description, `Missing .describe() on field '${key}'`).toBeDefined()
        expect((description ?? '').trim().length, `Blank .describe() on '${key}'`).toBeGreaterThan(0)
    }
}

describe('search FTS, date-range, and semantic strict validation coverage', () => {
    let tmpDir: string
    let db: DatabaseAdapter
    let runtime: ServerRuntime
    let config: ToolHandlerConfig

    beforeEach(async () => {
        tmpDir = path.join(os.tmpdir(), `mj-search-fts-${crypto.randomUUID()}`)
        fs.mkdirSync(tmpDir, { recursive: true })
        db = new DatabaseAdapter(path.join(tmpDir, 'test.db'))
        await db.initialize()
        runtime = new ServerRuntime()
        config = {
            defaultWorkspaceId: 'default',
            runtime,
            io: { allowedRoots: [tmpDir] },
        }
    })

    afterEach(() => {
        db.close()
        fs.rmSync(tmpDir, { recursive: true, force: true })
    })

    it('enforces StrictWorkspaceIdSchema and StrictProjectNumberSchema on search schemas', () => {
        expect(SearchEntriesSchema.safeParse({ query: 'arch', workspace_id: '' }).success).toBe(false)
        expect(SearchEntriesSchema.safeParse({ query: 'arch', workspace_id: '   ' }).success).toBe(false)
        expect(SearchEntriesSchema.safeParse({ query: 'arch', workspace_id: '*' }).success).toBe(true)
        expect(SearchEntriesSchema.safeParse({ query: 'arch', project_number: 0 }).success).toBe(false)

        expect(
            SearchByDateRangeSchema.safeParse({
                start_date: '2026-01-01',
                end_date: '2026-01-31',
                workspace_id: '',
            }).success
        ).toBe(false)
        expect(
            SearchByDateRangeSchema.safeParse({
                start_date: '2026-01-01',
                end_date: '2026-01-31',
                workspace_id: '   ',
            }).success
        ).toBe(false)
        expect(
            SearchByDateRangeSchema.safeParse({
                start_date: '2026-01-01',
                end_date: '2026-01-31',
                workspace_id: '*',
                project_number: 0,
            }).success
        ).toBe(false)

        expect(SemanticSearchSchema.safeParse({ query: 'arch', workspace_id: '' }).success).toBe(false)
        expect(SemanticSearchSchema.safeParse({ query: 'arch', workspace_id: '   ' }).success).toBe(false)
        expect(SemanticSearchSchema.safeParse({ query: 'arch', workspace_id: '*' }).success).toBe(true)
        expect(SemanticSearchSchema.safeParse({ query: 'arch', project_number: 'abc' }).success).toBe(false)
    })

    it('provides .describe() on all *SchemaMcp fields and preserves include_team undefined default', () => {
        assertAllShapeFieldsDescribed(SearchEntriesSchemaMcp)
        assertAllShapeFieldsDescribed(SearchByDateRangeSchemaMcp)
        assertAllShapeFieldsDescribed(SemanticSearchSchemaMcp)

        expect(SearchEntriesSchemaMcp.parse({ query: 'test' }).include_team).toBeUndefined()
        expect(
            SearchByDateRangeSchemaMcp.parse({ start_date: '2026-01-01', end_date: '2026-01-02' })
                .include_team
        ).toBeUndefined()
        expect(SemanticSearchSchemaMcp.parse({ query: 'test' }).include_team).toBeUndefined()
    })

    it('fails closed on blank/whitespace workspace_id, undefined params, and strict bounds', async () => {
        db.createEntry({
            content: 'Search boundary test entry about architecture',
            workspaceId: 'default',
            projectNumber: 1,
        })

        const searchCases: Array<Record<string, unknown> | undefined> = [
            undefined,
            {},
            { query: '   ' },
            { query: '', mode: 'semantic' },
            { query: 'architecture', workspace_id: '' },
            { query: 'architecture', workspace_id: '   ', project_number: 1 },
            { query: 'architecture', unknown_key_xyz: 123 },
            { query: 'a'.repeat(251) },
            { query: 'architecture', limit: 0 },
            { query: 'architecture', limit: 501 },
            { query: 'architecture', limit: 'abc' },
            { query: 'architecture', project_number: 0 },
            { query: 'architecture', project_number: 'abc' },
            { query: 'architecture', mode: 'bogus' },
            { query: 'architecture', sort_by: 'bogus' },
            { query: 'architecture', entry_type: 'bogus' },
            { query: 'architecture', pr_status: 'bogus' },
            { query: 'architecture', mode: 'hybrid', fts_weight: 101 },
            { query: 'architecture', cursor: 'bad-cursor' },
            { start_date: '2026-12-31', end_date: '2026-01-01' },
        ]

        for (const args of searchCases) {
            const res = readPayload(
                await callTool('search_entries', args, db, undefined, undefined, config)
            )
            expect(res['success'], `search_entries ${JSON.stringify(args)}`).toBe(false)
            expect(res['code'], `search_entries ${JSON.stringify(args)}`).toBe('VALIDATION_ERROR')
        }

        const dateRangeCases: Array<Record<string, unknown> | undefined> = [
            undefined,
            {},
            { start_date: '2026-01-01', end_date: '2026-01-31', workspace_id: '' },
            { start_date: '2026-01-01', end_date: '2026-01-31', workspace_id: '   ' },
            { start_date: '2026-01-01', end_date: '2026-01-31', unknown_key_xyz: 123 },
            { start_date: '2026-01-01', end_date: '2026-01-31', limit: 0 },
            { start_date: '2026-01-01', end_date: '2026-01-31', limit: 501 },
            { start_date: '2026-01-01', end_date: '2026-01-31', limit: 'abc' },
            { start_date: '2026-01-01', end_date: '2026-01-31', project_number: 0 },
            { start_date: '2026-01-01', end_date: '2026-01-31', sort_by: 'blended' },
            { start_date: '2026-02-30', end_date: '2026-03-01' },
            { start_date: 'Jan 1', end_date: 'Jan 31' },
            { start_date: '2026-01-01', end_date: '2026-01-31', cursor: 'bad-cursor' },
        ]

        for (const args of dateRangeCases) {
            const res = readPayload(
                await callTool('search_by_date_range', args, db, undefined, undefined, config)
            )
            expect(res['success'], `search_by_date_range ${JSON.stringify(args)}`).toBe(false)
            expect(res['code'], `search_by_date_range ${JSON.stringify(args)}`).toBe('VALIDATION_ERROR')
        }

        const semanticBlank = readPayload(
            await callTool(
                'semantic_search',
                { query: 'architecture', workspace_id: '   ' },
                db,
                undefined,
                undefined,
                config
            )
        )
        expect(semanticBlank['success']).toBe(false)
        expect(semanticBlank['code']).toBe('VALIDATION_ERROR')

        const semanticUndef = readPayload(
            await callTool('semantic_search', undefined, db, undefined, undefined, config)
        )
        expect(semanticUndef['success']).toBe(false)
        expect(semanticUndef['code']).toBe('VALIDATION_ERROR')
    })

    it('returns structured VALIDATION_ERROR without -32602 over InMemoryTransport MCP wire', async () => {
        const configManager = new ConfigManager({
            rawToolFilter: undefined,
            toolFilterConfig: null,
            briefingConfig: DEFAULT_BRIEFING_CONFIG,
        })
        const tools = getTools(db, null, undefined, undefined, config)
        const server = createServerInstance(
            {
                db,
                vectorManager: new VectorSearchManager(db),
                github: new GitHubIntegration(tmpDir),
                configManager,
                runtime,
                allowedIoRoots: [tmpDir],
            },
            { transport: 'stdio', dbPath: path.join(tmpDir, 'test.db') },
            [],
            [],
            tools,
            new Set(tools.map((t) => t.name)),
            { briefingConfig: DEFAULT_BRIEFING_CONFIG, runtime }
        )
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
        const client = new Client({ name: 'search-fts-wire-test', version: '1.0.0' })
        try {
            await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])

            const wireCases: Array<[string, Record<string, unknown>]> = [
                ['search_entries', {}],
                ['search_entries', { query: 'arch', workspace_id: '   ' }],
                ['search_entries', { query: 'arch', unknown_key_xyz: 123 }],
                ['search_entries', { query: 'arch', limit: 'abc' }],
                ['search_entries', { query: 'a'.repeat(251) }],
                ['search_by_date_range', {}],
                ['search_by_date_range', { start_date: '2026-01-01', end_date: '2026-01-31', workspace_id: '   ' }],
                ['search_by_date_range', { start_date: '2026-01-01', end_date: '2026-01-31', unknown_key_xyz: 123 }],
                ['search_by_date_range', { start_date: '2026-01-01', end_date: '2026-01-31', limit: 501 }],
                ['search_by_date_range', { start_date: '2026-02-30', end_date: '2026-03-01' }],
            ]

            for (const [toolName, args] of wireCases) {
                const payload = parseMcpToolPayload(
                    await client.callTool({ name: toolName, arguments: args })
                )
                expect(payload['success'], `${toolName} ${JSON.stringify(args)}`).toBe(false)
                expect(payload['code'], `${toolName} ${JSON.stringify(args)}`).toBe('VALIDATION_ERROR')
            }
        } finally {
            await Promise.all([client.close(), server.close()])
        }
    })
})
