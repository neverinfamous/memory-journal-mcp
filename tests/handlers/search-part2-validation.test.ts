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
    CrossTeamSearchSchema,
    CrossTeamSearchSchemaMcp,
    getCrossTeamTools,
    resetCrossTeamCacheForTests,
} from '../../src/handlers/tools/search/cross-team.js'
import {
    EmptyStrictSchema,
    getMiscSearchTools,
    ListDeletedEntriesMcpSchema,
    ListDeletedEntriesStrictSchema,
} from '../../src/handlers/tools/search/misc-tools.js'
import { createServerInstance } from '../../src/server/mcp-server/tool-registration/register-tools.js'
import { deepCamelToSnake } from '../../src/server/mcp-server/tool-registration/call-arg-normalizer.js'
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

describe('search-part2 strict schema, handler, and wire validation coverage', () => {
    let tmpDir: string
    let db: DatabaseAdapter
    let teamDb: DatabaseAdapter
    let extraTeamDb: DatabaseAdapter
    let extraTeamDbPath: string
    let runtime: ServerRuntime
    let config: ToolHandlerConfig

    beforeEach(async () => {
        tmpDir = path.join(os.tmpdir(), `mj-search-part2-${crypto.randomUUID()}`)
        fs.mkdirSync(tmpDir, { recursive: true })
        db = new DatabaseAdapter(path.join(tmpDir, 'personal.db'))
        teamDb = new DatabaseAdapter(path.join(tmpDir, 'team.db'))
        extraTeamDbPath = path.join(tmpDir, 'team-b.db')
        extraTeamDb = new DatabaseAdapter(extraTeamDbPath)
        await db.initialize()
        await teamDb.initialize()
        teamDb.applyTeamSchema()
        await extraTeamDb.initialize()
        extraTeamDb.applyTeamSchema()
        runtime = new ServerRuntime()
        config = {
            defaultWorkspaceId: 'default',
            projectRegistry: {
                'memory-journal-mcp': { path: tmpDir, project_number: 5 },
            },
            additionalTeamDbs: { 'team-b': extraTeamDbPath },
            runtime,
            io: { allowedRoots: [tmpDir] },
        }
    })

    afterEach(() => {
        resetCrossTeamCacheForTests()
        extraTeamDb.close()
        teamDb.close()
        db.close()
        fs.rmSync(tmpDir, { recursive: true, force: true })
    })

    it('enforces StrictWorkspaceIdSchema, non-whitespace query, bounds, and .describe() coverage', () => {
        expect(CrossTeamSearchSchema.safeParse({}).success).toBe(false)
        expect(CrossTeamSearchSchema.safeParse({ query: '' }).success).toBe(false)
        expect(CrossTeamSearchSchema.safeParse({ query: '   ' }).success).toBe(false)
        expect(CrossTeamSearchSchema.safeParse({ query: 'a'.repeat(251) }).success).toBe(false)
        expect(CrossTeamSearchSchema.safeParse({ query: 'auth', workspace_id: '' }).success).toBe(false)
        expect(CrossTeamSearchSchema.safeParse({ query: 'auth', workspace_id: '   ' }).success).toBe(false)
        expect(CrossTeamSearchSchema.safeParse({ query: 'auth', workspace_id: '*' }).success).toBe(true)
        expect(CrossTeamSearchSchema.safeParse({ query: 'auth', project_number: 0 }).success).toBe(false)
        expect(CrossTeamSearchSchema.safeParse({ query: 'auth', project_number: 'abc' }).success).toBe(false)
        expect(CrossTeamSearchSchema.safeParse({ query: 'auth', limit: 0 }).success).toBe(false)
        expect(CrossTeamSearchSchema.safeParse({ query: 'auth', limit: 501 }).success).toBe(false)
        expect(CrossTeamSearchSchema.safeParse({ query: 'auth', sort_by: 'bogus' }).success).toBe(false)
        expect(CrossTeamSearchSchema.safeParse({ query: 'auth', start_date: 'Jan 1' }).success).toBe(false)
        expect(CrossTeamSearchSchema.safeParse({ query: 'auth', end_date: '2026-02-30' }).success).toBe(false)
        expect(
            CrossTeamSearchSchema.safeParse({ query: 'auth', tags: ['a'.repeat(101)] }).success
        ).toBe(false)
        expect(
            CrossTeamSearchSchema.safeParse({ query: 'auth', unknown_key_xyz: 123 }).success
        ).toBe(false)

        expect(ListDeletedEntriesStrictSchema.safeParse({ workspace_id: '' }).success).toBe(false)
        expect(ListDeletedEntriesStrictSchema.safeParse({ workspace_id: '   ' }).success).toBe(false)
        expect(ListDeletedEntriesStrictSchema.safeParse({ workspaceId: '' }).success).toBe(false)
        expect(ListDeletedEntriesStrictSchema.safeParse({ workspaceId: '   ' }).success).toBe(false)
        expect(ListDeletedEntriesStrictSchema.safeParse({ workspace_id: ' * ' }).success).toBe(true)
        expect(ListDeletedEntriesStrictSchema.safeParse({ limit: 0 }).success).toBe(false)
        expect(ListDeletedEntriesStrictSchema.safeParse({ limit: 501 }).success).toBe(false)
        expect(ListDeletedEntriesStrictSchema.safeParse({ offset: -1 }).success).toBe(false)
        expect(ListDeletedEntriesStrictSchema.safeParse({ project_number: 0 }).success).toBe(false)
        expect(ListDeletedEntriesStrictSchema.safeParse({ project_number: 'abc' }).success).toBe(false)
        expect(ListDeletedEntriesStrictSchema.safeParse({ unknown_key_xyz: 123 }).success).toBe(false)
        expect(EmptyStrictSchema.safeParse({ workspace_id: 'default' }).success).toBe(false)

        assertAllFieldsDescribed(CrossTeamSearchSchemaMcp)
        assertAllFieldsDescribed(ListDeletedEntriesMcpSchema)
    })

    it('validates cross_team_search sorting, boundaries, get_vector_index_stats, and list_deleted_entries', async () => {
        const lowPrimary = teamDb.createEntry({
            content: 'ImpSort cross team low signal entry',
            entryType: 'technical_note',
            workspaceId: 'memory-journal-mcp',
            projectNumber: 5,
            impactScore: 0.1,
            trustScore: 0.2,
            validationStatus: 'none',
        })
        const highExtra = extraTeamDb.createEntry({
            content: 'ImpSort cross team high significance entry',
            entryType: 'project_decision',
            significanceType: 'architecture',
            workspaceId: 'memory-journal-mcp',
            projectNumber: 5,
            impactScore: 0.9,
            trustScore: 0.9,
            validationStatus: 'passed',
        })

        const sortedRes = readPayload(
            await callTool(
                'cross_team_search',
                {
                    query: 'ImpSort',
                    workspace_id: 'memory-journal-mcp',
                    project_number: 5,
                    sort_by: 'importance',
                },
                db,
                undefined,
                undefined,
                config,
                undefined,
                teamDb
            )
        )
        expect(sortedRes['success']).toBe(true)
        expect(sortedRes['count']).toBe(2)
        expect(sortedRes['searched_dbs']).toEqual(['team-b', 'primary'])
        const entries = Array.isArray(sortedRes['entries']) ? sortedRes['entries'] : []
        expect(entries).toHaveLength(2)
        const firstEntry = readPayload(entries[0])
        const secondEntry = readPayload(entries[1])
        expect(firstEntry['id']).toBe(highExtra.id)
        expect(firstEntry['team_db']).toBe('team-b')
        expect(secondEntry['id']).toBe(lowPrimary.id)
        expect(secondEntry['team_db']).toBe('primary')
        expect(typeof firstEntry['importanceScore']).toBe('number')
        expect(typeof secondEntry['importanceScore']).toBe('number')
        expect(Number(firstEntry['importanceScore'])).toBeGreaterThan(
            Number(secondEntry['importanceScore'])
        )

        const crossInvalid: Array<Record<string, unknown> | undefined> = [
            undefined,
            {},
            { query: '   ', workspace_id: 'memory-journal-mcp', project_number: 5 },
            { query: 'ImpSort', workspace_id: '', project_number: 5 },
            { query: 'ImpSort', workspace_id: '   ', project_number: 5 },
            { query: 'ImpSort', workspace_id: '*' },
            { query: 'ImpSort', workspace_id: 'memory-journal-mcp', project_number: 999 },
            { query: 'ImpSort', workspace_id: 'memory-journal-mcp', project_number: 5, limit: 501 },
            { query: 'ImpSort', workspace_id: 'memory-journal-mcp', project_number: 5, limit: 'abc' },
            {
                query: 'ImpSort',
                workspace_id: 'memory-journal-mcp',
                project_number: 5,
                sort_by: 'bogus',
            },
            {
                query: 'ImpSort',
                workspace_id: 'memory-journal-mcp',
                project_number: 5,
                start_date: 'Jan 1',
            },
            {
                query: 'ImpSort',
                workspace_id: 'memory-journal-mcp',
                project_number: 5,
                start_date: '2026-12-31',
                end_date: '2026-01-01',
            },
            {
                query: 'ImpSort',
                workspace_id: 'memory-journal-mcp',
                project_number: 5,
                unknown_key_xyz: 123,
            },
        ]
        for (const args of crossInvalid) {
            const res = readPayload(
                await callTool(
                    'cross_team_search',
                    args ?? {},
                    db,
                    undefined,
                    undefined,
                    config,
                    undefined,
                    teamDb
                )
            )
            expect(res['success'], `cross_team_search ${JSON.stringify(args)}`).toBe(false)
            expect(res['code'], `cross_team_search ${JSON.stringify(args)}`).toBe('VALIDATION_ERROR')
        }

        const crossTools = getCrossTeamTools({ db, teamDb, config })
        const crossUndefRes = readPayload(await crossTools[0]?.handler(undefined))
        expect(crossUndefRes['success']).toBe(false)
        expect(crossUndefRes['code']).toBe('VALIDATION_ERROR')

        const unavailableStats = readPayload(
            await callTool('get_vector_index_stats', {}, db, undefined, undefined, config)
        )
        expect(unavailableStats['success']).toBe(false)
        expect(unavailableStats['available']).toBe(false)
        expect(unavailableStats['code']).toBe('CONFIGURATION_ERROR')

        const statsInvalid = readPayload(
            await callTool(
                'get_vector_index_stats',
                { workspace_id: 123 },
                db,
                undefined,
                undefined,
                config
            )
        )
        expect(statsInvalid['success']).toBe(false)
        expect(statsInvalid['code']).toBe('VALIDATION_ERROR')
        expect(String(statsInvalid['suggestion'])).toContain('AUTONOMOUS HEALING')

        const created = db.createEntry({
            content: 'Soft delete isolation probe alpha7722',
            entryType: 'technical_note',
            workspaceId: 'memory-journal-mcp',
            projectNumber: 5,
        })
        db.deleteEntry(created.id, false, 'memory-journal-mcp')

        const miscTools = getMiscSearchTools({ db, config })
        const listDeletedTool = miscTools.find((t) => t.name === 'list_deleted_entries')
        const deletedUndef = readPayload(await listDeletedTool?.handler(undefined))
        expect(deletedUndef['success']).toBe(true)

        const deletedDefault = readPayload(
            await callTool('list_deleted_entries', {}, db, undefined, undefined, config)
        )
        expect(deletedDefault['success']).toBe(true)

        const deletedScoped = readPayload(
            await callTool(
                'list_deleted_entries',
                { workspace_id: 'memory-journal-mcp', project_number: 5 },
                db,
                undefined,
                undefined,
                config
            )
        )
        expect(deletedScoped['success']).toBe(true)
        expect(deletedScoped['count']).toBe(1)

        const ftsAfterSoftDelete = readPayload(
            await callTool(
                'search_entries',
                { query: 'alpha7722', workspace_id: 'memory-journal-mcp', project_number: 5 },
                db,
                undefined,
                undefined,
                config
            )
        )
        expect(ftsAfterSoftDelete['success']).toBe(true)
        expect(ftsAfterSoftDelete['count']).toBe(0)

        const listDeletedInvalid: Array<Record<string, unknown>> = [
            { workspace_id: '' },
            { workspace_id: '   ' },
            { workspaceId: '' },
            { workspaceId: '   ' },
            { workspace_id: 'alpha', workspaceId: 'beta' },
            { project_number: 5, projectNumber: 9 },
            { workspace_id: 'memory-journal-mcp', project_number: 999 },
            { limit: 0 },
            { limit: 501 },
            { limit: 'abc' },
            { offset: -1 },
            { offset: 'abc' },
            { project_number: 0 },
            { project_number: 'abc' },
            { unknown_key_xyz: 123 },
        ]
        for (const args of listDeletedInvalid) {
            const res = readPayload(
                await callTool('list_deleted_entries', args, db, undefined, undefined, config)
            )
            expect(res['success'], `list_deleted_entries ${JSON.stringify(args)}`).toBe(false)
            expect(res['code'], `list_deleted_entries ${JSON.stringify(args)}`).toBe('VALIDATION_ERROR')
        }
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
        const tools = getTools(db, null, teamDb, undefined, config)
        const server = createServerInstance(
            {
                db,
                teamDb,
                vectorManager: new VectorSearchManager(db),
                github: new GitHubIntegration(tmpDir),
                configManager,
                runtime,
                allowedIoRoots: [tmpDir],
            },
            { transport: 'stdio', dbPath: path.join(tmpDir, 'personal.db') },
            [],
            [],
            tools,
            new Set(tools.map((t) => t.name)),
            { briefingConfig: testBriefingConfig, runtime }
        )
        expect(
            deepCamelToSnake({ workspace_id: 'alpha', workspaceId: 'beta' })
        ).toEqual({ workspace_id: 'alpha', workspaceId: 'beta' })
        expect(
            deepCamelToSnake({ workspaceId: 'beta', workspace_id: 'alpha' })
        ).toEqual({ workspace_id: 'alpha', workspaceId: 'beta' })
        expect(
            deepCamelToSnake({ workspace_id: 'alpha', workspaceId: 'alpha', WorkspaceId: 'beta' })
        ).toEqual({ workspace_id: 'alpha', workspaceId: 'beta' })
        expect(
            deepCamelToSnake({ workspace_id: 'alpha', workspaceId: 'alpha' })
        ).toEqual({ workspace_id: 'alpha' })
        expect(
            deepCamelToSnake({ project_number: 5, projectNumber: 9 })
        ).toEqual({ project_number: 5, projectNumber: 9 })
        expect(
            deepCamelToSnake({ projectNumber: 9, project_number: 5 })
        ).toEqual({ project_number: 5, projectNumber: 9 })

        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
        const client = new Client({ name: 'search-part2-wire-test', version: '1.0.0' })
        try {
            await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])

            const wireCases: Array<[string, Record<string, unknown>]> = [
                ['cross_team_search', {}],
                ['cross_team_search', { query: '   ', workspace_id: 'memory-journal-mcp', project_number: 5 }],
                ['cross_team_search', { query: 123, workspace_id: 'memory-journal-mcp', project_number: 5 }],
                ['cross_team_search', { query: 'auth', workspace_id: '   ' }],
                ['cross_team_search', { query: 'auth', workspace_id: 'memory-journal-mcp', project_number: 5, limit: 501 }],
                ['cross_team_search', { query: 'auth', workspace_id: 'memory-journal-mcp', project_number: 5, limit: 'abc' }],
                ['cross_team_search', { query: 'auth', workspace_id: 'memory-journal-mcp', project_number: 5, sort_by: 'bogus' }],
                ['cross_team_search', { query: 'auth', workspace_id: 'memory-journal-mcp', project_number: 5, start_date: 'Jan 1' }],
                [
                    'cross_team_search',
                    {
                        query: 'auth',
                        workspace_id: 'memory-journal-mcp',
                        project_number: 5,
                        start_date: '2026-12-31',
                        end_date: '2026-01-01',
                    },
                ],
                ['cross_team_search', { query: 'auth', unknown_key_xyz: 123 }],
                ['get_vector_index_stats', { workspace_id: 123 }],
                ['get_vector_index_stats', { unknown_key_xyz: 123 }],
                ['list_deleted_entries', { workspace_id: '   ' }],
                ['list_deleted_entries', { workspaceId: '   ' }],
                ['list_deleted_entries', { workspace_id: 'memory-journal-mcp', workspaceId: 'other' }],
                ['list_deleted_entries', { workspaceId: 'other', workspace_id: 'memory-journal-mcp' }],
                ['list_deleted_entries', { project_number: 5, projectNumber: 9 }],
                ['list_deleted_entries', { projectNumber: 9, project_number: 5 }],
                ['list_deleted_entries', { limit: 501 }],
                ['list_deleted_entries', { limit: 'abc' }],
                ['list_deleted_entries', { offset: -1 }],
                ['list_deleted_entries', { project_number: 0 }],
                ['list_deleted_entries', { unknown_key_xyz: 123 }],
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
