import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { Client } from '@modelcontextprotocol/client'
import { InMemoryTransport } from '@modelcontextprotocol/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { GitHubIntegration } from '../../src/github/github-integration/index.js'
import { DEFAULT_BRIEFING_CONFIG } from '../../src/handlers/resources/shared.js'
import { getAnalyticsTools } from '../../src/handlers/tools/analytics.js'
import {
    AddToVectorIndexSchema,
    AddToVectorIndexSchemaMcp,
    RebuildVectorIndexSchemaMcp,
    RebuildVectorIndexStrictSchema,
} from '../../src/handlers/tools/admin/vector-tools.js'
import { callTool, getTools } from '../../src/handlers/tools/index.js'
import {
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

function assertAllFieldsDescribed(schema: unknown): void {
    const target =
        isRecord(schema) && 'out' in schema && isRecord(schema['out']) ? schema['out'] : schema
    if (!isRecord(target) || !isRecord(target['shape'])) {
        throw new Error('Expected ZodObject or ZodPipe wrapping ZodObject with shape')
    }
    for (const [key, field] of Object.entries(target['shape'])) {
        const description =
            isRecord(field) && typeof field['description'] === 'string'
                ? field['description']
                : undefined
        expect(description, `Missing .describe() on field '${key}'`).toBeDefined()
        expect((description ?? '').trim().length, `Blank .describe() on '${key}'`).toBeGreaterThan(0)
    }
}

describe('semantic, vector admin, and analytics strict validation coverage', () => {
    let tmpDir: string
    let db: DatabaseAdapter
    let runtime: ServerRuntime
    let config: ToolHandlerConfig

    beforeEach(async () => {
        tmpDir = path.join(os.tmpdir(), `mj-sem-analytics-${crypto.randomUUID()}`)
        fs.mkdirSync(tmpDir, { recursive: true })
        db = new DatabaseAdapter(path.join(tmpDir, 'test.db'))
        await db.initialize()
        runtime = new ServerRuntime()
        config = {
            defaultWorkspaceId: 'default',
            projectRegistry: {
                'memory-journal-mcp': { path: tmpDir, project_number: 5 },
            },
            runtime,
            io: { allowedRoots: [tmpDir] },
        }
    })

    afterEach(() => {
        db.close()
        try {
            fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
        } catch (err: unknown) {
            const code =
                err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined
            if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'ENOENT') {
                throw err
            }
        }
    })

    it('enforces tag bounds on SemanticSearchSchema and .describe() on all MCP input schemas', () => {
        expect(
            SemanticSearchSchema.safeParse({ query: 'perf', tags: ['a'.repeat(101)] }).success
        ).toBe(false)
        expect(
            SemanticSearchSchema.safeParse({ query: 'perf', tags: Array(101).fill('a') }).success
        ).toBe(false)
        expect(
            SemanticSearchSchema.safeParse({ query: 'perf', exclude_tags: ['a'.repeat(101)] }).success
        ).toBe(false)
        expect(
            SemanticSearchSchema.safeParse({
                query: 'perf',
                exclude_tags: Array(101).fill('a'),
            }).success
        ).toBe(false)
        // Relaxed *SchemaMcp intentionally omits .max() on tags so over-length values reach
        // handler-side SemanticSearchSchema and return structured VALIDATION_ERROR without -32602.
        expect(
            SemanticSearchSchemaMcp.safeParse({ query: 'perf', tags: ['a'.repeat(101)] }).success
        ).toBe(true)

        expect(
            AddToVectorIndexSchema.safeParse({ entry_id: 1, workspace_id: '   ' }).success
        ).toBe(false)
        expect(
            AddToVectorIndexSchema.safeParse({ entry_id: 1, project_number: 0 }).success
        ).toBe(false)
        expect(
            RebuildVectorIndexStrictSchema.safeParse({ workspace_id: '   ' }).success
        ).toBe(false)

        const analyticsTools = getAnalyticsTools({ db, config })
        const statsSchema = analyticsTools.find((t) => t.name === 'get_statistics')?.inputSchema
        const insightsSchema = analyticsTools.find(
            (t) => t.name === 'get_cross_project_insights'
        )?.inputSchema

        assertAllFieldsDescribed(SemanticSearchSchemaMcp)
        assertAllFieldsDescribed(AddToVectorIndexSchemaMcp)
        assertAllFieldsDescribed(RebuildVectorIndexSchemaMcp)
        assertAllFieldsDescribed(statsSchema)
        assertAllFieldsDescribed(insightsSchema)
    })

    it('fails closed on blank workspace_id, bounds, and registry conflicts across semantic/vector/analytics handlers', async () => {
        const created = db.createEntry({
            content: 'Validation boundary test entry',
            workspaceId: 'memory-journal-mcp',
            projectNumber: 5,
        })
        const vectorManager = new VectorSearchManager(db)
        const rebuildSpy = vi
            .spyOn(vectorManager, 'rebuildIndex')
            .mockResolvedValue({ success: true, indexed: 1, failed: 0 })

        const semanticCases: Array<Record<string, unknown>> = [
            { query: 'perf', tags: ['a'.repeat(101)] },
            { query: 'perf', exclude_tags: Array(101).fill('a') },
            { query: 'perf', similarity_threshold: -0.1 },
            { query: 'perf', similarity_threshold: 1.5 },
            { query: 'perf', limit: 0 },
            { query: 'perf', limit: 501 },
            { entry_id: 0 },
            { query: 'perf', start_date: '2026-02-30' },
            { query: 'perf', start_date: '2026-12-31', end_date: '2026-01-01' },
        ]
        for (const args of semanticCases) {
            const res = readPayload(
                await callTool('semantic_search', args, db, vectorManager, undefined, config)
            )
            expect(res['success'], `semantic_search ${JSON.stringify(args)}`).toBe(false)
            expect(res['code'], `semantic_search ${JSON.stringify(args)}`).toBe('VALIDATION_ERROR')
        }

        const vectorAdminInvalid: Array<[string, Record<string, unknown> | undefined]> = [
            ['add_to_vector_index', undefined],
            ['add_to_vector_index', {}],
            ['add_to_vector_index', { entry_id: 0 }],
            ['add_to_vector_index', { entry_id: created.id, workspace_id: '' }],
            ['add_to_vector_index', { entry_id: created.id, workspace_id: '   ' }],
            ['add_to_vector_index', { entry_id: created.id, project_number: 0 }],
            [
                'add_to_vector_index',
                { entry_id: created.id, workspace_id: 'memory-journal-mcp', project_number: 999 },
            ],
            ['add_to_vector_index', { entry_id: created.id, unknown_key_xyz: 123 }],
            ['rebuild_vector_index', { workspace_id: '' }],
            ['rebuild_vector_index', { workspace_id: '   ' }],
            ['rebuild_vector_index', { project_number: 0 }],
            ['rebuild_vector_index', { unknown_key_xyz: 123 }],
            ['get_vector_index_stats', { workspace_id: 'default' }],
            ['get_vector_index_stats', { unknown_key_xyz: 123 }],
        ]
        for (const [toolName, args] of vectorAdminInvalid) {
            const res = readPayload(
                await callTool(toolName, args, db, vectorManager, undefined, config)
            )
            expect(res['success'], `${toolName} ${JSON.stringify(args)}`).toBe(false)
            expect(res['code'], `${toolName} ${JSON.stringify(args)}`).toBe('VALIDATION_ERROR')
        }

        const analyticsInvalid: Array<[string, Record<string, unknown>]> = [
            ['get_statistics', { workspace_id: '' }],
            ['get_statistics', { workspace_id: '   ' }],
            ['get_statistics', { project_number: 0 }],
            ['get_statistics', { project_number: 'abc' }],
            ['get_statistics', { start_date: '2026-02-30' }],
            ['get_statistics', { start_date: '2026-12-31', end_date: '2026-01-01' }],
            ['get_statistics', { group_by: 'invalid' }],
            ['get_statistics', { group_by: 'day', period: 'month' }],
            ['get_statistics', { timeframe: 123 }],
            ['get_statistics', { timeframe: '' }],
            ['get_statistics', { timeframe: 'invalid' }],
            ['get_statistics', { timeframe: 'day', period: 'week' }],
            ['get_statistics', { unknown_key_xyz: 123 }],
            ['get_cross_project_insights', { workspace_id: '' }],
            ['get_cross_project_insights', { workspace_id: '   ' }],
            ['get_cross_project_insights', { project_number: 0 }],
            ['get_cross_project_insights', { project_number: -1 }],
            ['get_cross_project_insights', { project_number: 1.5 }],
            ['get_cross_project_insights', { project_number: '01' }],
            ['get_cross_project_insights', { project_number: 'abc' }],
            ['get_cross_project_insights', { project_number: '' }],
            ['get_cross_project_insights', { min_entries: 0 }],
            ['get_cross_project_insights', { min_entries: -1 }],
            ['get_cross_project_insights', { min_entries: 1.5 }],
            ['get_cross_project_insights', { min_entries: '0' }],
            ['get_cross_project_insights', { min_entries: 'abc' }],
            ['get_cross_project_insights', { start_date: '' }],
            ['get_cross_project_insights', { start_date: '2026-02-30' }],
            ['get_cross_project_insights', { start_date: '2026-12-31', end_date: '2026-01-01' }],
            ['get_cross_project_insights', { workspace_id: 'memory-journal-mcp', project_number: 999 }],
            ['get_cross_project_insights', { limit: 5 }],
            ['get_cross_project_insights', { query: 'x' }],
            ['get_cross_project_insights', { unknown_key_xyz: 123 }],
        ]
        for (const [toolName, args] of analyticsInvalid) {
            const res = readPayload(await callTool(toolName, args, db, undefined, undefined, config))
            expect(res['success'], `${toolName} ${JSON.stringify(args)}`).toBe(false)
            expect(res['code'], `${toolName} ${JSON.stringify(args)}`).toBe('VALIDATION_ERROR')
        }

        const rebuildUndef = readPayload(
            await callTool('rebuild_vector_index', undefined, db, vectorManager, undefined, config)
        )
        expect(rebuildUndef['success']).toBe(true)
        expect(rebuildSpy).toHaveBeenCalledOnce()

        const statsUndef = readPayload(
            await callTool('get_statistics', undefined, db, undefined, undefined, config)
        )
        expect(statsUndef['success']).toBe(true)

        const insightsUndef = readPayload(
            await callTool('get_cross_project_insights', undefined, db, undefined, undefined, config)
        )
        expect(insightsUndef['success']).toBe(true)

        const insightsFuture = readPayload(
            await callTool(
                'get_cross_project_insights',
                { start_date: '2099-01-01', end_date: '2099-12-31', min_entries: '1' },
                db,
                undefined,
                undefined,
                config
            )
        )
        expect(insightsFuture['success']).toBe(true)
        expect(insightsFuture['project_count']).toBe(0)
        expect(insightsFuture['projects']).toEqual([])

        const insightsStrProj = readPayload(
            await callTool(
                'get_cross_project_insights',
                { project_number: '5', min_entries: '1' },
                db,
                undefined,
                undefined,
                config
            )
        )
        expect(insightsStrProj['success']).toBe(true)
        expect(insightsStrProj['project_count']).toBe(1)

        const statsWildcard = readPayload(
            await callTool('get_statistics', { workspace_id: '*' }, db, undefined, undefined, config)
        )
        expect(statsWildcard['success']).toBe(true)
        expect(statsWildcard['totalEntries']).toBe(1)

        const statsTimeframeDaily = readPayload(
            await callTool(
                'get_statistics',
                { workspace_id: 'memory-journal-mcp', timeframe: 'daily' },
                db,
                undefined,
                undefined,
                config
            )
        )
        expect(statsTimeframeDaily['success']).toBe(true)
        expect(statsTimeframeDaily['groupBy']).toBe('day')

        const statsBreakdown = readPayload(
            await callTool(
                'get_statistics',
                { project_breakdown: true },
                db,
                undefined,
                undefined,
                config
            )
        )
        expect(statsBreakdown['success']).toBe(true)
        const breakdownRows = Array.isArray(statsBreakdown['projectBreakdown'])
            ? statsBreakdown['projectBreakdown']
            : []
        expect(breakdownRows).toHaveLength(1)
        expect(readPayload(breakdownRows[0])['projectName']).toBe('memory-journal-mcp')

        const statsOutputSchema = getAnalyticsTools({ db, config }).find(
            (t) => t.name === 'get_statistics'
        )?.outputSchema
        expect(
            statsOutputSchema?.safeParse({
                success: true,
                projectBreakdown: [
                    {
                        project_number: 5,
                        name: 'memory-journal-mcp',
                        projectName: 'memory-journal-mcp',
                        entry_count: 1,
                    },
                ],
            }).success
        ).toBe(true)
    })

    it('returns structured VALIDATION_ERROR without -32602 over InMemoryTransport MCP wire', async () => {
        const testBriefingConfig = {
            ...DEFAULT_BRIEFING_CONFIG,
            ...(config.projectRegistry !== undefined
                ? { projectRegistry: config.projectRegistry }
                : {}),
        }
        const configManager = new ConfigManager({
            rawToolFilter: undefined,
            toolFilterConfig: null,
            briefingConfig: testBriefingConfig,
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
            { briefingConfig: testBriefingConfig, runtime }
        )
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
        const client = new Client({ name: 'semantic-analytics-wire-test', version: '1.0.0' })
        try {
            await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])

            const wireCases: Array<[string, Record<string, unknown>]> = [
                ['semantic_search', { query: 'perf', tags: ['a'.repeat(101)] }],
                ['semantic_search', { query: 'perf', workspace_id: '   ' }],
                ['get_vector_index_stats', { unknown_key_xyz: 123 }],
                ['add_to_vector_index', { entry_id: 1, workspace_id: '   ' }],
                ['add_to_vector_index', { entry_id: 1, workspace_id: 'memory-journal-mcp', project_number: 999 }],
                ['rebuild_vector_index', { workspace_id: '   ' }],
                ['get_statistics', { workspace_id: '   ' }],
                ['get_statistics', { start_date: 123 }],
                ['get_statistics', { group_by: 'day', period: 'month' }],
                ['get_statistics', { timeframe: 123 }],
                ['get_statistics', { timeframe: 'invalid' }],
                ['get_statistics', { unknown_key_xyz: 123 }],
                ['get_cross_project_insights', { workspace_id: '   ' }],
                ['get_cross_project_insights', { start_date: 123 }],
                ['get_cross_project_insights', { end_date: 123 }],
                ['get_cross_project_insights', { min_entries: 0 }],
                ['get_cross_project_insights', { min_entries: true }],
                ['get_cross_project_insights', { min_entries: 'abc' }],
                ['get_cross_project_insights', { limit: 5 }],
                ['get_cross_project_insights', { unknown_key_xyz: 123 }],
            ]

            for (const [toolName, args] of wireCases) {
                const payload = parseMcpToolPayload(
                    await client.callTool({ name: toolName, arguments: args })
                )
                expect(payload['success'], `${toolName} ${JSON.stringify(args)}`).toBe(false)
                expect(payload['code'], `${toolName} ${JSON.stringify(args)}`).toBe(
                    'VALIDATION_ERROR'
                )
            }
        } finally {
            await Promise.all([client.close(), server.close()])
        }
    })
})
