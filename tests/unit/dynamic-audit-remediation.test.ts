import { describe, it, expect, vi, afterEach } from 'vitest'
import { z } from 'zod'
import { McpServer, InMemoryTransport, ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server'
import { Client } from '@modelcontextprotocol/client'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/database-adapter.js'
import { CreateEntrySchema, CreateEntrySchemaMcp } from '../../src/handlers/tools/core/schemas.js'
import { TeamCreateEntrySchema, TeamCreateEntrySchemaMcp } from '../../src/handlers/tools/team/schemas/core-search-schemas.js'
import {
    LinkEntriesSchema,
    LinkEntriesSchemaMcp,
    VisualizeInputSchemaMcp,
} from '../../src/handlers/tools/relationship-schemas.js'
import {
    GitAnalyzePatternsOptionsSchema,
    GitHistoryOptionsSchemaMcp,
    GitReleaseInfoOptionsSchemaMcp,
    GitSearchOptionsSchemaMcp,
    GitUnreleasedOptionsSchema,
} from '../../src/handlers/tools/git-schemas.js'
import { FROM_ENTRY_ID_RELATIONSHIP_ERROR } from '../../src/handlers/tools/schemas/entry-constants.js'
import { callTool, getTools } from '../../src/handlers/tools/index.js'
import { getCoreTools } from '../../src/handlers/tools/core/tools.js'
import { getTeamCoreTools } from '../../src/handlers/tools/team/core-tools.js'
import { createJournalApi } from '../../src/codemode/api/journal-api.js'
import { ServerRuntime } from '../../src/utils/maintenance-lock.js'
import { getResources, readResource } from '../../src/handlers/resources/index.js'
import { toResourceDefinitions } from '../../src/server/definition-parsers.js'
import { registerResources } from '../../src/server/registration.js'
import { METHOD_ALIASES } from '../../src/codemode/constants/method-aliases.js'
import { handleGetPrompt } from '../../src/handlers/tools/core/dummy-healing/mcp-prompt-fallbacks.js'
import { normalizeAndAliasToolCall } from '../../src/server/mcp-server/tool-registration/call-arg-normalizer.js'
import {
    isStandardSchemaWithJson,
    relaxInputSchemaForMcp,
} from '../../src/server/mcp-server/tool-registration/schema-relaxation.js'
import { logger } from '../../src/utils/logger.js'

describe('Dynamic Audit Remediation (2026-11-26)', () => {
    it('B-L1: normalizes continues/evolves synonyms and rejects from_entry_id with directional guidance', () => {
        const parsed = CreateEntrySchema.parse({
            workspace_id: 'memory-journal-mcp',
            content: 'Follow-up note',
            relationships: [
                { target_id: 16541, relation_type: 'continues' },
                { target_id: 16597, relation_type: 'evolves' },
            ],
        })
        expect(parsed.relationships).toEqual([
            { targetId: 16541, relationType: 'evolves_from' },
            { targetId: 16597, relationType: 'evolves_from' },
        ])

        const linkParsed = LinkEntriesSchema.parse(
            LinkEntriesSchemaMcp.parse({ from_entry_id: 1, to_entry_id: 2, relationship_type: 'continues' })
        )
        expect(linkParsed.relationship_type).toBe('evolves_from')

        for (const schema of [CreateEntrySchema, CreateEntrySchemaMcp, TeamCreateEntrySchema, TeamCreateEntrySchemaMcp]) {
            const res = schema.safeParse({
                workspace_id: 'memory-journal-mcp',
                content: 'Directional mistake',
                relationships: [{ from_entry_id: 16597, relation_type: 'evolves' }],
            })
            expect(res.success).toBe(false)
            if (!res.success) {
                expect(res.error.issues.map((i) => i.message).join(' ')).toContain(
                    FROM_ENTRY_ID_RELATIONSHIP_ERROR
                )
            }
        }
    })

    it('B-L2: get_recent_entries and team_get_recent honor exclude_tags across timestamp and importance modes', async () => {
        const db = new DatabaseAdapter(':memory:')
        await db.initialize()
        const teamDb = new DatabaseAdapter(':memory:')
        await teamDb.initialize()
        try {
            const commitEntry = db.createEntry({
                content: 'Commit log entry',
                tags: ['commit-narrative'],
                workspaceId: 'ws-recent',
                projectNumber: 5,
            })
            const archEntry = db.createEntry({
                content: 'Architecture decision',
                tags: ['architecture'],
                entryType: 'project_decision',
                significanceType: 'architecture',
                workspaceId: 'ws-recent',
                projectNumber: 5,
            })

            const coreTools = getCoreTools({ db, config: { projectRegistry: { 'ws-recent': { path: '.', project_number: 5 } } } })
            const getRecent = coreTools.find((t) => t.name === 'get_recent_entries')
            expect(getRecent).toBeDefined()
            if (!getRecent) return

            for (const sort_by of ['timestamp', 'importance'] as const) {
                const res = (await getRecent.handler({
                    workspace_id: 'ws-recent',
                    limit: 10,
                    sort_by,
                    exclude_tags: ['commit-narrative'],
                })) as { success: boolean; entries: Array<{ id: number }> }
                expect(res.success).toBe(true)
                expect(res.entries.map((e) => e.id)).toEqual([archEntry.id])
                expect(res.entries.map((e) => e.id)).not.toContain(commitEntry.id)
            }

            const tCommit = teamDb.createEntry({
                content: 'Team commit',
                tags: ['commit-narrative'],
                workspaceId: 'ws-recent',
                projectNumber: 5,
            })
            const tNote = teamDb.createEntry({
                content: 'Team decision',
                tags: ['architecture'],
                workspaceId: 'ws-recent',
                projectNumber: 5,
            })
            const teamTools = getTeamCoreTools({
                db,
                teamDb,
                config: { projectRegistry: { 'ws-recent': { path: '.', project_number: 5 } } },
            })
            const teamGetRecent = teamTools.find((t) => t.name === 'team_get_recent')
            expect(teamGetRecent).toBeDefined()
            if (!teamGetRecent) return

            const teamRes = (await teamGetRecent.handler({
                workspace_id: 'ws-recent',
                project_number: 5,
                limit: 10,
                exclude_tags: ['commit-narrative'],
            })) as { success: boolean; entries: Array<{ id: number }> }
            expect(teamRes.success).toBe(true)
            expect(teamRes.entries.map((e) => e.id)).toEqual([tNote.id])
            expect(teamRes.entries.map((e) => e.id)).not.toContain(tCommit.id)
        } finally {
            db.close()
            teamDb.close()
        }
    })

    it('B-M1: --no-agent-healing (agentHealing: false) bypasses healAgentHallucinations', async () => {
        const db = new DatabaseAdapter(':memory:')
        await db.initialize()
        const runtime = new ServerRuntime()
        try {
            const res = (await callTool(
                'create_entry',
                { workspace_id: 'default', text: 'Should not heal content alias' },
                db,
                undefined,
                undefined,
                { agentHealing: false, runtime }
            )) as { success: boolean; code?: string }
            expect(res.success).toBe(false)
            expect(res.code).toBe('VALIDATION_ERROR')
        } finally {
            db.close()
        }
    })

    it('B-M2: wireCrossGroupAliases attaches getStatistics onto core and admin groups for METHOD_ALIASES parity', async () => {
        const db = new DatabaseAdapter(':memory:')
        await db.initialize()
        try {
            const api = createJournalApi(getTools(db, null))
            const coreApi = api.core as unknown as Record<string, unknown>
            const adminApi = api.admin as unknown as Record<string, unknown>
            expect(typeof coreApi['getStatistics']).toBe('function')
            expect(typeof adminApi['getStatistics']).toBe('function')
            expect(typeof coreApi['health']).toBe('function')
            expect(typeof adminApi['health']).toBe('function')
        } finally {
            db.close()
        }
    })

    it('C-M1: SEP-2549 cache hints (ttlMs, cacheScope) forward via resource _meta over MCP', async () => {
        const db = new DatabaseAdapter(':memory:')
        await db.initialize()
        const runtime = new ServerRuntime()
        const defs = toResourceDefinitions(getResources())
        const server = new McpServer(
            { name: 'memory-journal-mcp', version: '1.0.0' },
            { capabilities: { resources: {} } }
        )
        registerResources(
            server,
            defs,
            async (uri) => {
                const res = await readResource(uri.href, db)
                const text = typeof res.data === 'string' ? res.data : JSON.stringify(res.data)
                return { contents: [{ uri: uri.href, mimeType: 'text/plain', text }] }
            },
            runtime
        )
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
        const client = new Client({ name: 'test-sep2549-client', version: '1.0.0' })
        await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
        try {
            const listed = await client.listResources()
            const help = listed.resources.find((r) => r.uri === 'memory://help')
            const briefing = listed.resources.find((r) => r.uri === 'memory://briefing')
            expect(help?._meta).toMatchObject({ ttlMs: 300_000, cacheScope: 'session' })
            expect(briefing?._meta).toMatchObject({ ttlMs: 0, cacheScope: 'none' })
            const noCacheUris = [
                'memory://repo-map',
                'memory://briefing',
                'memory://skills',
                'memory://audit',
                'memory://metrics/summary',
                'memory://metrics/tokens',
                'memory://metrics/resources',
                'memory://metrics/system',
                'memory://metrics/users',
                'memory://metrics/latency',
            ]
            for (const uri of noCacheUris) {
                const entry = listed.resources.find((r) => r.uri === uri)
                expect(entry?._meta, `${uri} must disable client caching`).toMatchObject({
                    ttlMs: 0,
                    cacheScope: 'none',
                })
            }
            const listedTemplates = await client.listResourceTemplates()
            for (const tmpl of ['memory://repo-map/{+repo}', 'memory://briefing/{+repo}', 'memory://graph/{+repo}']) {
                const entry = listedTemplates.resourceTemplates.find((t) => t.uriTemplate === tmpl)
                expect(entry?._meta, `${tmpl} must disable client caching`).toMatchObject({
                    ttlMs: 0,
                    cacheScope: 'none',
                })
            }
        } finally {
            await Promise.all([client.close(), server.close()])
            db.close()
        }
    })

    it('P1-C-H1: SEP-2549 cacheHint emits ttlMs and cacheScope on 2026-07-28 wire resources/read', async () => {
        const db = new DatabaseAdapter(':memory:')
        await db.initialize()
        const runtime = new ServerRuntime()
        const defs = toResourceDefinitions(getResources())
        const server = new McpServer(
            { name: 'memory-journal-mcp', version: '1.0.0' },
            { capabilities: { resources: {} } }
        )
        registerResources(
            server,
            defs,
            async (uri) => {
                const res = await readResource(uri.href, db)
                const text = typeof res.data === 'string' ? res.data : JSON.stringify(res.data)
                return { contents: [{ uri: uri.href, mimeType: 'text/plain', text }] }
            },
            runtime
        )
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
        const responses = new Map<number, Record<string, unknown>>()
        const waiters = new Map<number, (res: Record<string, unknown>) => void>()
        const waitForResponse = (id: number): Promise<Record<string, unknown>> => {
            const existing = responses.get(id)
            if (existing !== undefined) return Promise.resolve(existing)
            return new Promise((resolve) => {
                waiters.set(id, resolve)
            })
        }
        clientTransport.onmessage = (msg): void => {
            if ('id' in msg && typeof msg.id === 'number' && 'result' in msg) {
                const res = msg.result as Record<string, unknown>
                responses.set(msg.id, res)
                const waiter = waiters.get(msg.id)
                if (waiter !== undefined) {
                    waiters.delete(msg.id)
                    waiter(res)
                }
            }
        }
        await Promise.all([server.connect(serverTransport), clientTransport.start()])
        try {
            const modernMeta = {
                'io.modelcontextprotocol/protocolVersion': '2026-07-28',
                'io.modelcontextprotocol/clientCapabilities': {},
            }
            const p101 = waitForResponse(101)
            const p102 = waitForResponse(102)
            await clientTransport.send({
                jsonrpc: '2.0',
                id: 101,
                method: 'resources/read',
                params: { uri: 'memory://help', _meta: modernMeta },
            })
            await clientTransport.send({
                jsonrpc: '2.0',
                id: 102,
                method: 'resources/read',
                params: { uri: 'memory://briefing', _meta: modernMeta },
            })
            const [res101, res102] = await Promise.all([p101, p102])
            const getFallback = (obj: Record<string, unknown>): unknown => {
                const sym = Object.getOwnPropertySymbols(obj).find((s) =>
                    s.description?.includes('resultCacheHintFallback')
                )
                return sym !== undefined ? Reflect.get(obj, sym) : undefined
            }
            expect(getFallback(res101)).toEqual({ ttlMs: 300_000, cacheScope: 'private' })
            expect(getFallback(res102)).toEqual({ ttlMs: 0, cacheScope: 'private' })
        } finally {
            await Promise.all([clientTransport.close(), server.close()])
            db.close()
        }
    })

    it('P1-B-H1: METHOD_ALIASES avoids analytics->listProjects and git->markStale cross-group shadowing', () => {
        expect(METHOD_ALIASES['analytics']?.['listProjects']).toBeUndefined()
        expect(METHOD_ALIASES['analytics']?.['getProjects']).toBeUndefined()
        expect(METHOD_ALIASES['git']?.['markStale']).toBeUndefined()
        expect(METHOD_ALIASES['git']?.['markAnchorsStale']).toBeUndefined()
    })

    it('P1-B-H2: --no-agent-healing bypasses Zod search, update, and delete preprocessors', async () => {
        const db = new DatabaseAdapter(':memory:')
        await db.initialize()
        const runtime = new ServerRuntime()
        try {
            const searchRes = (await callTool(
                'search_entries',
                { workspace_id: 'default', q: 'hello' },
                db,
                undefined,
                undefined,
                { agentHealing: false, runtime }
            )) as { success: boolean; code?: string }
            expect(searchRes.success).toBe(false)
            expect(searchRes.code).toBe('VALIDATION_ERROR')

            const updateRes = (await callTool(
                'update_entry',
                { id: 1, text: 'Should not heal' },
                db,
                undefined,
                undefined,
                { agentHealing: false, runtime }
            )) as { success: boolean; code?: string }
            expect(updateRes.success).toBe(false)
            expect(updateRes.code).toBe('VALIDATION_ERROR')

            const deleteRes = (await callTool(
                'delete_entry',
                { id: 1 },
                db,
                undefined,
                undefined,
                { agentHealing: false, runtime }
            )) as { success: boolean; code?: string }
            expect(deleteRes.success).toBe(false)
            expect(deleteRes.code).toBe('VALIDATION_ERROR')
        } finally {
            db.close()
        }
    })

    it('P1-C-M3: handleGetPrompt normalizes underscored names and preserves camelCase prompt args', async () => {
        const db = new DatabaseAdapter(':memory:')
        await db.initialize()
        try {
            const callParams = {
                name: 'get_prompt',
                arguments: {
                    name: 'cms_rem_supervisor',
                    lookbackHours: '12',
                    autoRestore: 'false',
                },
            }
            normalizeAndAliasToolCall(callParams, {})
            expect(callParams.arguments['lookbackHours']).toBe('12')
            expect(callParams.arguments['autoRestore']).toBe('false')

            const res = (await handleGetPrompt(
                { name: 'prepare_standup' },
                'get_prompt',
                { db }
            )) as { success: boolean; messages?: unknown[] }
            expect(res.success).toBe(true)
            expect(Array.isArray(res.messages)).toBe(true)
        } finally {
            db.close()
        }
    })

    describe('Dynamic Audit 2026-11-29 (B1-B3)', () => {
        afterEach(() => {
            vi.restoreAllMocks()
        })

        it('B1 & B2: relaxInputSchemaForMcp relaxes all 115 registered tool schemas and refined ZodPipe schemas without fallback warnings', async () => {
            const warnSpy = vi.spyOn(logger, 'warning')
            const db = new DatabaseAdapter(':memory:')
            await db.initialize()
            try {
                const tools = getTools(db, null)
                expect(tools.length).toBeGreaterThanOrEqual(115)

                for (const tool of tools) {
                    const relaxed = relaxInputSchemaForMcp(tool.inputSchema)
                    expect(isStandardSchemaWithJson(relaxed)).toBe(true)
                    if (isStandardSchemaWithJson(relaxed)) {
                        const jsonSchema = relaxed['~standard'].jsonSchema.input({
                            target: 'draft-2020-12',
                        })
                        expect(typeof jsonSchema).toBe('object')
                    }
                    if (relaxed instanceof z.ZodType) {
                        const parsed = relaxed.safeParse({ unknown_extra_key: 'allow-to-handler' })
                        expect(parsed.success).toBe(true)
                    }
                }

                // Refined ZodObject + ZodTransform schemas must relax cleanly and accept unknown keys + alias conflicts
                const directSamples: Array<[unknown, Record<string, unknown>]> = [
                    [LinkEntriesSchemaMcp, { from_entry_id: 1, source_id: 2, use_test_db: true }],
                    [VisualizeInputSchemaMcp, { entry_id: 1, id: 2, use_test_db: true }],
                    [GitHistoryOptionsSchemaMcp, { maxCount: 5, limit: 10, use_test_db: true }],
                    [GitSearchOptionsSchemaMcp, { query: 'x', sortBy: 'date', sort_by: 'impact', use_test_db: true }],
                    [GitUnreleasedOptionsSchema, { maxCount: 5, limit: 10, use_test_db: true }],
                    [GitAnalyzePatternsOptionsSchema, { maxCount: 5, limit: 10, use_test_db: true }],
                    [GitReleaseInfoOptionsSchemaMcp, { project_number: 'not-a-num', use_test_db: true }],
                ]
                for (const [schema, sample] of directSamples) {
                    const relaxed = relaxInputSchemaForMcp(schema)
                    expect(relaxed).toBeInstanceOf(z.ZodType)
                    if (relaxed instanceof z.ZodType) {
                        expect(relaxed.safeParse(sample).success).toBe(true)
                    }
                }
                expect(warnSpy).not.toHaveBeenCalled()
            } finally {
                db.close()
            }
        })

        it('B3: unknown memory://help/{group} throws InvalidParams (-32602) with not-found guidance', async () => {
            const db = new DatabaseAdapter(':memory:')
            await db.initialize()
            let caught: unknown
            try {
                await readResource('memory://help/nonexistentgroup', db)
            } catch (err: unknown) {
                caught = err
            } finally {
                db.close()
            }
            expect(caught).toBeInstanceOf(ProtocolError)
            if (caught instanceof ProtocolError) {
                expect(caught.code).toBe(ProtocolErrorCode.InvalidParams)
                expect(caught.message).toContain('not found')
            }
        })
    })
})
