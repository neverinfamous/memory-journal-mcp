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
import {
    FROM_ENTRY_ID_RELATIONSHIP_ERROR,
    IMPLEMENTED_BY_RELATIONSHIP_ERROR,
    RELATIONSHIP_TARGET_KEYS,
    RELATIONSHIP_TYPE_KEYS,
    relationshipTypeEnumError,
} from '../../src/handlers/tools/schemas/entry-constants.js'
import { applyDomainToolInterceptions } from '../../src/codemode/normalizers/domain-tool-interceptions.js'
import { callTool, getTools } from '../../src/handlers/tools/index.js'
import { getCoreTools } from '../../src/handlers/tools/core/tools.js'
import { getTeamCoreTools } from '../../src/handlers/tools/team/core-tools.js'
import { createJournalApi } from '../../src/codemode/api/journal-api.js'
import { ServerRuntime } from '../../src/utils/maintenance-lock.js'
import { getResources, readResource } from '../../src/handlers/resources/index.js'
import { toResourceDefinitions } from '../../src/server/definition-parsers.js'
import { registerResources } from '../../src/server/registration.js'
import { METHOD_ALIASES } from '../../src/codemode/constants/method-aliases.js'
import { GROUP_EXAMPLES } from '../../src/codemode/constants/examples-and-params.js'
import { TOOL_GROUPS } from '../../src/filtering/tool-constants.js'
import { verifyGitCommitShaAsync } from '../../src/handlers/tools/audit-trust-git.js'
import { RecordAuditRunSchemaMcp, parseRecordAuditRunInput } from '../../src/handlers/tools/audit-trust-schemas.js'
import {
    RegisterProjectSchemaMcp,
    UpdateProjectSchemaMcp,
} from '../../src/handlers/tools/admin/schemas/project-schemas.js'
import { applyGitInterceptions } from '../../src/codemode/api/git-api.js'
import { optimizeJournalArgsSchema } from '../../src/handlers/prompts/optimizer.js'
import { handleGetPrompt } from '../../src/handlers/tools/core/dummy-healing/mcp-prompt-fallbacks.js'
import { normalizeAndAliasToolCall } from '../../src/server/mcp-server/tool-registration/call-arg-normalizer.js'
import {
    isStandardSchemaWithJson,
    relaxInputSchemaForMcp,
} from '../../src/server/mcp-server/tool-registration/schema-relaxation.js'
import { logger } from '../../src/utils/logger.js'
import Database from 'better-sqlite3'
import { checkAuditLedgerAnomalies } from '../../src/database/sqlite-adapter/consolidation-plan.js'
import {
    captureActiveProjectRegistryState,
    restoreActiveProjectRegistryState,
    setActiveProjectRegistry,
} from '../../src/codemode/worker/registry-state.js'
import { healAgentHallucinations, healSearchPayload } from '../../src/handlers/tools/schemas/hallucination-healer.js'
import { createContextNamespaceProxy } from '../../src/codemode/proxy-namespaces.js'
import * as workspaceResolver from '../../src/utils/workspace-resolver.js'
import { parseAuditLine } from '../../src/audit/audit-line-parser.js'
import { MAX_AUDIT_LINE_BYTES, serializeBoundedAuditEntry } from '../../src/audit/audit-entry-serializer.js'
import { isCanonicalDirectAgentRecord } from '../../src/handlers/tools/schemas/hallucination-healer-fast-path.js'
import { isCleanCanonicalGenericRecord } from '../../src/codemode/normalizers/generic-interceptions-fastpath.js'
import {
    formatTimedOutExecutionError,
    type InFlightRpcEntry,
} from '../../src/codemode/worker-sandbox-helpers.js'
import { handleRpcRequest } from '../../src/codemode/worker-rpc-handler.js'
import { applyEntryLinkRecentTagInterceptions } from '../../src/codemode/normalizers/link-recent-tag-interceptions.js'
import { GetRecentEntriesSchema } from '../../src/handlers/tools/core/read-schemas.js'
import { requestContextStorage } from '../../src/utils/request-context.js'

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

    describe('Dynamic Audit 2026-12-22 (M1, L1, Passes 2–13)', () => {
        it('M1: unbound active registry does not bypass healAgentHallucinations fast-path for registered workspace_id', () => {
            const prevSnapshot = captureActiveProjectRegistryState()
            const spy = vi.spyOn(workspaceResolver, 'loadProjectRegistryFromConfig').mockReturnValue({
                'alpha-repo': { path: '/tmp/alpha-repo', project_number: 42 },
            })
            try {
                setActiveProjectRegistry(undefined, false)
                const healed = healAgentHallucinations({
                    content: 'note',
                    workspace_id: 'alpha-repo',
                }) as Record<string, unknown>
                expect(spy).toHaveBeenCalled()
                expect(healed['project_number']).toBe(42)
            } finally {
                spy.mockRestore()
                restoreActiveProjectRegistryState(prevSnapshot)
            }
        })

        it('L1: checkAuditLedgerAnomalies orders grouped anomalies deterministically by (workspace_id, project_number, audit_kind)', () => {
            const db = new Database(':memory:')
            try {
                db.exec(`
                    CREATE TABLE audit_runs (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        workspace_id TEXT NOT NULL,
                        project_number INTEGER,
                        audit_kind TEXT NOT NULL,
                        open_critical INTEGER NOT NULL DEFAULT 0
                    );
                    INSERT INTO audit_runs (workspace_id, project_number, audit_kind) VALUES
                        ('alpha-repo', 9, 'code-quality'),
                        ('alpha-repo', 3, 'code-quality'),
                        ('alpha-repo', 7, 'code-quality');
                `)
                const result = checkAuditLedgerAnomalies(db, {
                    'alpha-repo': { path: '/tmp/alpha-repo', project_number: 1 },
                })
                expect(result.checked).toBe(true)
                expect(result.anomalies.map((a) => a.projectNumber)).toEqual([3, 7, 9])
            } finally {
                db.close()
            }
        })

        it('Pass 2/3: parseAuditLine rejects lines > MAX_AUDIT_LINE_BYTES before trimming or JSON.parse', () => {
            const huge = ' '.repeat(MAX_AUDIT_LINE_BYTES + 1)
            expect(parseAuditLine(huge)).toBeNull()
            const hugeJson = JSON.stringify({
                timestamp: '2026-12-22T00:00:00.000Z',
                tool: 'x',
                success: true,
                error: 'a'.repeat(MAX_AUDIT_LINE_BYTES),
            })
            expect(parseAuditLine(hugeJson)).toBeNull()
        })

        it('Pass 2/3: healAgentHallucinations trims padded entry_type and preserves conflicting/forbidden nested entry', () => {
            const trimmed = healAgentHallucinations({
                content: 'note',
                workspace_id: 'default',
                entry_type: '  Technical_Note  ',
            }) as Record<string, unknown>
            expect(trimmed['entry_type']).toBe('technical_note')

            const searchTrimmed = healSearchPayload({
                query: 'x',
                entry_type: '  Technical_Note  ',
            }) as Record<string, unknown>
            expect(searchTrimmed['entry_type']).toBe('technical_note')

            const searchAlias = healSearchPayload({
                query: 'x',
                entry_type: '  adr  ',
            }) as Record<string, unknown>
            expect(searchAlias['entry_type']).toBe('project_decision')

            const filterConflict = healAgentHallucinations({
                workspace_id: 'alpha-repo',
                filters: { workspace_id: 'beta-repo', query: 'x' },
            }) as Record<string, unknown>
            expect(filterConflict['filters']).toBeDefined()
            expect(filterConflict['query']).toBeUndefined()

            const filterForbiddenPayload: Record<string, unknown> = { workspace_id: 'default' }
            const filterNested: Record<string, unknown> = {}
            Object.defineProperty(filterNested, 'constructor', { value: { evil: true }, enumerable: true })
            filterNested['query'] = 'blocked'
            filterForbiddenPayload['filters'] = filterNested
            const healedFilterForbidden = healAgentHallucinations(filterForbiddenPayload) as Record<string, unknown>
            expect(healedFilterForbidden['filters']).toBeDefined()
            expect(healedFilterForbidden['query']).toBeUndefined()

            const conflict = healAgentHallucinations({
                workspace_id: 'alpha-repo',
                entry: { workspace_id: 'beta-repo', content: 'from nested' },
            }) as Record<string, unknown>
            expect(conflict['entry']).toBeDefined()
            expect(conflict['content']).toBeUndefined()

            const forbiddenPayload: Record<string, unknown> = { workspace_id: 'default' }
            const nested: Record<string, unknown> = {}
            Object.defineProperty(nested, 'constructor', { value: { evil: true }, enumerable: true })
            nested['content'] = 'blocked'
            forbiddenPayload['entry'] = nested
            const healedForbidden = healAgentHallucinations(forbiddenPayload) as Record<string, unknown>
            expect(healedForbidden['entry']).toBeDefined()
            expect(healedForbidden['content']).toBeUndefined()
        })

        it('Pass 2/3: isCleanCanonicalGenericRecord rejects forbidden keys, bad target_workspace_id, and padded workspace_id/entry_type', () => {
            const ctorPayload: Record<string, unknown> = { content: 'ok', workspace_id: 'default' }
            Object.defineProperty(ctorPayload, 'constructor', { value: 'x', enumerable: true })
            expect(isCleanCanonicalGenericRecord(ctorPayload, 'createEntry')).toBe(false)

            const protoPayload: Record<string, unknown> = { content: 'ok', workspace_id: 'default' }
            Object.defineProperty(protoPayload, 'prototype', { value: 'x', enumerable: true })
            expect(isCleanCanonicalGenericRecord(protoPayload, 'createEntry')).toBe(false)

            expect(
                isCleanCanonicalGenericRecord(
                    { content: 'ok', workspace_id: 'default', target_workspace_id: 'bad\nws' },
                    'createEntry'
                )
            ).toBe(false)
            expect(
                isCleanCanonicalGenericRecord(
                    { content: 'ok', workspace_id: '  default  ' },
                    'createEntry'
                )
            ).toBe(false)
            expect(
                isCleanCanonicalGenericRecord(
                    { content: 'ok', workspace_id: 'default', entry_type: 'Technical_Note' },
                    'createEntry'
                )
            ).toBe(false)
            for (const method of ['updateEntry', 'searchEntries'] as const) {
                expect(
                    isCleanCanonicalGenericRecord({ workspace_id: '  default  ' }, method)
                ).toBe(false)
                expect(
                    isCleanCanonicalGenericRecord({ target_workspace_id: '  alpha  ' }, method)
                ).toBe(false)
                expect(
                    isCleanCanonicalGenericRecord({ target_workspace_id: '' }, method)
                ).toBe(false)
                expect(
                    isCleanCanonicalGenericRecord({ entry_type: '  technical_note  ' }, method)
                ).toBe(false)
                expect(
                    isCleanCanonicalGenericRecord({ entry_type: 'Technical_Note' }, method)
                ).toBe(false)
            }
            expect(
                isCleanCanonicalGenericRecord({ content: 'ok', project_number: 5 }, 'createEntry')
            ).toBe(false)
            const nonPlain = Object.assign(
                Object.create({ content: 'inherited' }) as Record<string, unknown>,
                { workspace_id: 'default' }
            )
            expect(isCleanCanonicalGenericRecord(nonPlain, 'createEntry')).toBe(false)
        })

        it('Deferred Low fixes: serializeBoundedAuditEntry caps scope in tier-2 and drops sandboxMetrics in tier-3 overflow fallback; nested anchor/relationship prototype & forbidden-key guards', () => {
            const hugeScopeSerialized = serializeBoundedAuditEntry({
                timestamp: '2026-12-22T00:00:00.000Z',
                requestId: 'req-1',
                tool: 'create_entry',
                category: 'write',
                scope: 's'.repeat(MAX_AUDIT_LINE_BYTES + 100),
                user: 'u',
                scopes: [],
                durationMs: 1,
                success: true,
                sandboxMetrics: {
                    wallTimeMs: 1,
                    cpuTimeMs: 1,
                    memoryUsedMb: 1,
                    rpcCalls: 1,
                    timedOut: false,
                    workerRestarted: false,
                },
            })
            expect(Buffer.byteLength(hugeScopeSerialized, 'utf8')).toBeLessThanOrEqual(MAX_AUDIT_LINE_BYTES)
            const parsedTier2 = JSON.parse(hugeScopeSerialized) as Record<string, unknown>
            expect(parsedTier2['scope']).toBe('s'.repeat(128))
            expect(parsedTier2['sandboxMetrics']).toBeDefined()

            const hugeMetricsOverflow = serializeBoundedAuditEntry({
                timestamp: '2026-12-22T00:00:00.000Z',
                requestId: 'req-2',
                tool: 'mj_execute_code',
                category: 'write',
                scope: 's'.repeat(500),
                user: 'u',
                scopes: [],
                durationMs: 1,
                success: true,
                sandboxMetrics: {
                    wallTimeMs: 1,
                    cpuTimeMs: 1,
                    memoryUsedMb: 1,
                    rpcCalls: 1,
                    timedOut: false,
                    workerRestarted: false,
                    oversized: 'm'.repeat(MAX_AUDIT_LINE_BYTES + 100),
                } as unknown as {
                    wallTimeMs: number
                    cpuTimeMs: number
                    memoryUsedMb: number
                    rpcCalls: number
                    timedOut: boolean
                    workerRestarted: boolean
                },
            })
            expect(Buffer.byteLength(hugeMetricsOverflow, 'utf8')).toBeLessThanOrEqual(MAX_AUDIT_LINE_BYTES)
            const parsedOverflow = JSON.parse(hugeMetricsOverflow) as Record<string, unknown>
            expect(parsedOverflow['scope']).toBe('s'.repeat(128))
            expect(parsedOverflow['sandboxMetrics']).toBeUndefined()

            const nonPlainAnchor = Object.assign(
                Object.create({ anchor_path: 'src/a.ts', anchor_type: 'file' }) as Record<string, unknown>,
                {}
            )
            expect(
                isCanonicalDirectAgentRecord(
                    { content: 'ok', workspace_id: 'default', anchors: [nonPlainAnchor] },
                    false
                )
            ).toBe(false)

            const ctorAnchor: Record<string, unknown> = { anchor_path: 'src/a.ts', anchor_type: 'file' }
            Object.defineProperty(ctorAnchor, 'constructor', { value: 'x', enumerable: true })
            expect(
                isCanonicalDirectAgentRecord(
                    { content: 'ok', workspace_id: 'default', anchors: [ctorAnchor] },
                    false
                )
            ).toBe(false)

            const nonPlainRel = Object.assign(
                Object.create({ to_entry_id: 1, relationship_type: 'references' }) as Record<string, unknown>,
                {}
            )
            expect(
                isCanonicalDirectAgentRecord(
                    { content: 'ok', workspace_id: 'default', relationships: [nonPlainRel] },
                    false
                )
            ).toBe(false)

            const protoRel: Record<string, unknown> = { to_entry_id: 1, relationship_type: 'references' }
            Object.defineProperty(protoRel, 'prototype', { value: 'x', enumerable: true })
            expect(
                isCanonicalDirectAgentRecord(
                    { content: 'ok', workspace_id: 'default', relationships: [protoRel] },
                    false
                )
            ).toBe(false)
        })
    })

    describe('Dynamic Audit 2026-12-24 (DP1)', () => {
        it('prevents METHOD_ALIASES shadowing on team.listProjects and core.updateMemory', () => {
            expect(METHOD_ALIASES['team']?.['listProjects']).toBeUndefined()
            expect(METHOD_ALIASES['team']?.['getProjects']).toBeUndefined()
            expect(METHOD_ALIASES['team']?.['searchProjects']).toBeUndefined()

            for (const key of [
                'updateMemory',
                'update_memory',
                'saveMemory',
                'save_memory',
                'setMemory',
                'set_memory',
                'updateJournal',
                'update_journal',
            ]) {
                expect(METHOD_ALIASES['core']?.[key]).toBe('updateEntry')
            }
        })

        it('returns actionable AUTONOMOUS HEALING VALIDATION_ERROR for hallucinated get_commit_history flags', () => {
            const rangeRes = applyGitInterceptions('getCommitHistory', [
                { range: 'HEAD~3..HEAD', stats: true },
            ])
            expect(rangeRes).not.toBeNull()
            expect('error' in rangeRes!).toBe(true)
            if (rangeRes && 'error' in rangeRes) {
                expect(rangeRes.error['code']).toBe('VALIDATION_ERROR')
                expect(String(rangeRes.error['suggestion'])).toContain('AUTONOMOUS HEALING:')
            }

            const filesRes = applyGitInterceptions('get_commit_history', [
                { include_files: true },
            ])
            expect(filesRes).not.toBeNull()
            expect('error' in filesRes!).toBe(true)
        })

        it('rejects unknown keys on standalone optimizeJournalArgsSchema', () => {
            const res = optimizeJournalArgsSchema.safeParse({ unknownKey: 'x' })
            expect(res.success).toBe(false)
        })
    })

    describe('Dynamic Audit 2026-12-26 (B-M1, B-L1, B-L2)', () => {
        it('B-M1: verifyGitCommitShaAsync returns explicit git/getAuditTrust suggestion instead of generic not-found fallback', async () => {
            let caught: unknown
            try {
                await verifyGitCommitShaAsync(process.cwd(), '000000000000000000000000000000000000dead')
            } catch (err: unknown) {
                caught = err
            }
            expect(caught).toBeInstanceOf(Error)
            const errObj = caught as { code?: string; suggestion?: string }
            expect(errObj.code).toBe('VALIDATION_ERROR')
            expect(errObj.suggestion).toContain('git rev-parse HEAD')
            expect(errObj.suggestion).toContain('getAuditTrust')
            expect(errObj.suggestion).not.toContain('Verify the resource identifier')
        })

        it('B-L1: RecordAuditRunSchemaMcp and strict parser emit directory-scope guidance for > 200 scope_paths', () => {
            const tooMany = Array.from({ length: 201 }, (_, i) => `src/file-${String(i)}.ts`)
            const mcpRes = RecordAuditRunSchemaMcp.safeParse({
                workspace_id: 'memory-journal-mcp',
                project_number: 5,
                audit_kind: 'code-quality',
                scope_paths: tooMany,
                head_sha: 'abcdef1',
                pass_count: 1,
                outcome: 'passed',
            })
            expect(mcpRes.success).toBe(false)
            if (!mcpRes.success) {
                expect(mcpRes.error.issues.map((i) => i.message).join(' ')).toContain(
                    'compact directory scopes'
                )
            }

            const aliasRes = RecordAuditRunSchemaMcp.safeParse({
                scopePaths: tooMany,
                outcome: 'passed',
            })
            expect(aliasRes.success).toBe(false)
            if (!aliasRes.success) {
                expect(aliasRes.error.issues.map((i) => i.message).join(' ')).toContain(
                    'compact directory scopes'
                )
            }

            expect(() =>
                parseRecordAuditRunInput({
                    workspace_id: 'memory-journal-mcp',
                    project_number: 5,
                    audit_kind: 'code-quality',
                    scope_paths: tooMany,
                    head_sha: 'abcdef1',
                    pass_count: 1,
                    outcome: 'passed',
                })
            ).toThrow('compact directory scopes')
        })

        it('B-L2: METHOD_ALIASES.admin and GROUP_EXAMPLES.admin include getConsolidationPlan', () => {
            for (const key of [
                'consolidation',
                'consolidationPlan',
                'consolidation_plan',
                'get_consolidation_plan',
            ]) {
                expect(METHOD_ALIASES['admin']?.[key]).toBe('getConsolidationPlan')
            }
            expect(
                GROUP_EXAMPLES['admin']?.some((ex) => ex.includes('mj.admin.getConsolidationPlan('))
            ).toBe(true)
        })

        it('GROUP_EXAMPLES and METHOD_ALIASES maintain full callable parity across all non-codemode groups', async () => {
            const testFixtures = new Set(['test_simple', 'test_error_handling', 'trigger_progress'])
            const exampleCallRe = /^mj\.([a-z]+)\.([a-zA-Z0-9_]+)\(/
            const snakeToCamel = (s: string): string =>
                s.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase())
            const db = new DatabaseAdapter(':memory:')
            await db.initialize()
            try {
                const api = createJournalApi(getTools(db, null)) as unknown as Record<
                    string,
                    Record<string, unknown>
                >
                for (const [group, tools] of Object.entries(TOOL_GROUPS)) {
                    if (group === 'codemode') continue
                    const examples = GROUP_EXAMPLES[group] ?? []
                    expect(examples.length, `GROUP_EXAMPLES.${group} must be non-empty`).toBeGreaterThan(0)
                    for (const ex of examples) {
                        const match = exampleCallRe.exec(ex)
                        expect(match, `Invalid example format: ${ex}`).not.toBeNull()
                        if (!match) continue
                        const [, exGroup, method] = match
                        expect(exGroup, `Example group mismatch: ${ex}`).toBe(group)
                        expect(
                            typeof api[group]?.[method ?? ''],
                            `Example target mj.${group}.${method} must be callable`
                        ).toBe('function')
                    }
                    const aliases = METHOD_ALIASES[group] ?? {}
                    const aliasTargets = new Set(Object.values(aliases))
                    for (const target of aliasTargets) {
                        expect(
                            typeof api[group]?.[target],
                            `METHOD_ALIASES.${group} target '${target}' must be callable`
                        ).toBe('function')
                    }
                    for (const tool of tools) {
                        if (testFixtures.has(tool)) continue
                        const camel = snakeToCamel(tool)
                        expect(
                            aliasTargets.has(camel),
                            `METHOD_ALIASES.${group} missing target '${camel}' for tool '${tool}'`
                        ).toBe(true)
                    }
                }
            } finally {
                db.close()
            }
        })

        it('dynamic-audit: guides implemented_by, accepts related_entry_id alias, keeps GROUP_EXAMPLES.core canonical, and heals RECENT_METHODS filter keys', () => {
            for (const variant of ['implemented_by', 'implemented-by', 'implementedBy']) {
                expect(relationshipTypeEnumError({ input: variant })).toBe(IMPLEMENTED_BY_RELATIONSHIP_ERROR)
            }

            const parsed = CreateEntrySchema.parse({
                workspace_id: 'memory-journal-mcp',
                content: 'Related entry alias check',
                relationships: [
                    { related_entry_id: 42, relation_type: 'references' },
                    { relatedEntryId: 99, relation_type: 'clarifies' },
                ],
            })
            expect(parsed.relationships).toEqual([
                { targetId: 42, relationType: 'references' },
                { targetId: 99, relationType: 'clarifies' },
            ])

            const conflict = CreateEntrySchema.safeParse({
                workspace_id: 'memory-journal-mcp',
                content: 'Conflicting target alias check',
                relationships: [{ targetId: 42, related_entry_id: 99, relation_type: 'references' }],
            })
            expect(conflict.success).toBe(false)

            expect(GROUP_EXAMPLES['core']).toBeDefined()
            expect(GROUP_EXAMPLES['core']?.join('\n')).not.toContain('createEntryMinimal')

            for (const method of ['get_recent_entries', 'team_get_recent']) {
                for (const key of ['entry_type', 'tags']) {
                    const res = applyDomainToolInterceptions(method, [{ [key]: key === 'tags' ? ['a'] : 'technical_note' }])
                    expect(res.error?.['code']).toBe('VALIDATION_ERROR')
                    expect(String(res.error?.['error'])).toContain('🛠️ AUTONOMOUS HEALING:')
                }
            }
        })

        it('dynamic-audit (2026-12-27): preserves own __proto__ in audit_matchers and remaps source_entry_id/target_entry_id', () => {
            for (const toolName of ['register_project', 'update_project', 'registerProject', 'updateProject']) {
                const rawMatchers = JSON.parse('{"__proto__":{"doc-audit":["docs/"]}}') as Record<string, unknown>
                const params = {
                    name: toolName,
                    arguments: {
                        name: 'demo',
                        ...(toolName.toLowerCase().includes('register') ? { absolute_path: '/tmp/demo' } : {}),
                        audit_matchers: rawMatchers,
                    },
                }
                normalizeAndAliasToolCall(params)
                const normalized = params.arguments as Record<string, unknown>
                const matchers = normalized['audit_matchers'] as Record<string, unknown>
                expect(Object.hasOwn(matchers, '__proto__')).toBe(true)

                const schema = toolName.toLowerCase().includes('register')
                    ? RegisterProjectSchemaMcp
                    : UpdateProjectSchemaMcp
                expect(schema.safeParse(normalized).success).toBe(false)
            }

            for (const method of ['link_entries', 'unlink_entries']) {
                const res = applyDomainToolInterceptions(method, [
                    { source_entry_id: 10, target_entry_id: 20, relationship_type: 'references' },
                ])
                expect(res.error).toBeUndefined()
                expect(res.args?.[0]).toEqual({
                    from_entry_id: 10,
                    to_entry_id: 20,
                    relationship_type: 'references',
                })
            }
        })

        it('formats active in-flight RPC timeout diagnostics and invokes lifecycle hooks post-allowlist', async () => {
            expect(formatTimedOutExecutionError(new Map(), 1000)).toContain(
                'No active RPC was in flight'
            )

            const one = new Map<number, InFlightRpcEntry>([
                [1, { label: 'mj.git.getAuditTrust', startedAt: 500 }],
            ])
            expect(formatTimedOutExecutionError(one, 12800)).toContain(
                'Active RPC: mj.git.getAuditTrust (12.3s).'
            )

            const many = new Map<number, InFlightRpcEntry>([
                [1, { label: 'mj.a.one', startedAt: 100 }],
                [2, { label: 'mj.b.two', startedAt: 200 }],
                [3, { label: 'mj.c.three', startedAt: 300 }],
                [4, { label: 'mj.d.four', startedAt: 400 }],
            ])
            const manyMsg = formatTimedOutExecutionError(many, 2100)
            expect(manyMsg).toContain('mj.a.one (2.0s), mj.b.two (1.9s), mj.c.three (1.8s) (+1 more).')
            expect(manyMsg).not.toContain('mj.d.four')

            const badClock = new Map<number, InFlightRpcEntry>([
                [1, { label: 'mj.git.getAuditTrust', startedAt: Number.NaN }],
            ])
            expect(formatTimedOutExecutionError(badClock, 1000)).toContain(
                'Active RPC: mj.git.getAuditTrust (0.0s).'
            )

            const events: string[] = []
            const posted: unknown[] = []
            const fakePort = { postMessage: (msg: unknown) => posted.push(msg) } as unknown as MessagePort
            const lifecycle = {
                onStart: (id: number, label: string) => events.push(`start:${String(id)}:${label}`),
                onEnd: (id: number) => events.push(`end:${String(id)}`),
            }
            const bindings = {
                git: {
                    ok: async () => 'done',
                    fail: async () => {
                        throw new Error('boom')
                    },
                },
            }
            const allowed = { git: new Set(['ok', 'fail']) }

            await handleRpcRequest(
                { id: 1, group: 'git', method: 'ok', args: [] },
                bindings,
                fakePort,
                allowed,
                undefined,
                undefined,
                lifecycle
            )
            await handleRpcRequest(
                { id: 2, group: 'git', method: 'fail', args: [] },
                bindings,
                fakePort,
                allowed,
                undefined,
                undefined,
                lifecycle
            )
            await handleRpcRequest(
                { id: 3, group: 'git', method: 'evil', args: [] },
                bindings,
                fakePort,
                allowed,
                undefined,
                undefined,
                lifecycle
            )
            await handleRpcRequest(
                { id: 4, group: 'git', method: 'missing', args: [] },
                bindings,
                fakePort,
                { git: new Set(['missing']) },
                undefined,
                undefined,
                lifecycle
            )

            expect(events).toEqual([
                'start:1:mj.git.ok',
                'end:1',
                'start:2:mj.git.fail',
                'end:2',
            ])
            expect(posted).toHaveLength(4)
        })

        it('dynamic-audit (2026-12-28): heals recent include_team no-ops and rejects mismatched flags with guidance', () => {
            const personalNoOp = { limit: 5, include_team: false }
            const personalRes = applyEntryLinkRecentTagInterceptions('getRecentEntries', [personalNoOp])
            expect(personalRes.error).toBeUndefined()
            expect(personalRes.args?.[0]).toEqual({ limit: 5 })
            expect(Object.hasOwn(personalNoOp, 'include_team')).toBe(true)

            const personalTrue = applyEntryLinkRecentTagInterceptions('getRecentEntries', [
                { limit: 5, include_team: true },
            ])
            expect(personalTrue.error?.['code']).toBe('VALIDATION_ERROR')
            expect(String(personalTrue.error?.['error'])).toContain('🛠️ AUTONOMOUS HEALING:')
            expect(String(personalTrue.error?.['suggestion'])).toContain('team_get_recent')
            expect(String(personalTrue.error?.['suggestion'])).toContain('search_entries')

            const teamNoOp = { limit: 5, include_team: true }
            const teamRes = applyEntryLinkRecentTagInterceptions('teamGetRecent', [teamNoOp])
            expect(teamRes.error).toBeUndefined()
            expect(teamRes.args?.[0]).toEqual({ limit: 5 })
            expect(Object.hasOwn(teamNoOp, 'include_team')).toBe(true)

            const teamFalse = applyEntryLinkRecentTagInterceptions('teamGetRecent', [
                { limit: 5, include_team: false },
            ])
            expect(teamFalse.error?.['code']).toBe('VALIDATION_ERROR')
            expect(String(teamFalse.error?.['suggestion'])).toContain('get_recent_entries')

            const conflict = applyEntryLinkRecentTagInterceptions('getRecentEntries', [
                { limit: 5, include_team: false, includeTeam: true },
            ])
            expect(conflict.error?.['code']).toBe('VALIDATION_ERROR')

            for (const badVal of ['true', 1]) {
                expect(
                    applyEntryLinkRecentTagInterceptions('getRecentEntries', [{ limit: 5, include_team: badVal }]).error?.['code']
                ).toBe('VALIDATION_ERROR')
                expect(
                    applyEntryLinkRecentTagInterceptions('teamGetRecent', [{ limit: 5, include_team: badVal }]).error?.['code']
                ).toBe('VALIDATION_ERROR')
                expect(GetRecentEntriesSchema.safeParse({ limit: 5, include_team: badVal }).success).toBe(false)
            }

            const parsedDirect = GetRecentEntriesSchema.parse({ limit: 5, include_team: false })
            expect(parsedDirect.limit).toBe(5)
            expect(Object.hasOwn(parsedDirect, 'include_team')).toBe(false)

            const parsedDirectCamel = GetRecentEntriesSchema.parse({ limit: 5, includeTeam: false })
            expect(parsedDirectCamel.limit).toBe(5)
            expect(Object.hasOwn(parsedDirectCamel, 'includeTeam')).toBe(false)

            expect(GetRecentEntriesSchema.safeParse({ limit: 5, include_team: true }).success).toBe(false)
            expect(
                GetRecentEntriesSchema.safeParse({ limit: 5, include_team: false, includeTeam: true }).success
            ).toBe(false)

            const strictResult = requestContextStorage.run({ agentHealing: false }, () =>
                GetRecentEntriesSchema.safeParse({ limit: 5, include_team: false })
            )
            expect(strictResult.success).toBe(false)
        })

        it('dynamic-audit: createContextNamespaceProxy resolves PascalCase and acronym keys via toSnakeCaseKey', async () => {
            const { contextProxy, getContextRpc } = createContextNamespaceProxy(
                { workspace_id: 'memory-journal-mcp', project_number: 5, session_id: 'sess-1' },
                false
            )
            expect(await getContextRpc('WorkspaceId')).toBe('memory-journal-mcp')
            expect(await getContextRpc('workspaceID')).toBe('memory-journal-mcp')
            expect(await getContextRpc('ProjectNumber')).toBe(5)
            const missing = (await getContextRpc('nonExistentKey')) as Record<string, unknown>
            expect(missing['success']).toBe(false)
            expect(missing['code']).toBe('RESOURCE_NOT_FOUND')
            const rec = contextProxy as Record<string, unknown>
            expect(rec['constructor']).toBeUndefined()
            expect(rec['prototype']).toBeUndefined()
            expect('constructor' in contextProxy).toBe(false)
            expect('__proto__' in contextProxy).toBe(false)
        })

        it('fast-path: rejects every non-canonical relationship alias key from entry-constants.ts', () => {
            expect(
                isCanonicalDirectAgentRecord(
                    {
                        content: 'canonical',
                        workspace_id: 'default',
                        relationships: [{ to_entry_id: 1, relationship_type: 'references' }],
                    },
                    false
                )
            ).toBe(true)

            const aliasKeys = [
                ...RELATIONSHIP_TARGET_KEYS,
                ...RELATIONSHIP_TYPE_KEYS,
                'rel',
            ].filter((k) => k !== 'to_entry_id' && k !== 'relationship_type')

            for (const aliasKey of aliasKeys) {
                expect(
                    isCanonicalDirectAgentRecord(
                        {
                            content: 'with alias',
                            workspace_id: 'default',
                            relationships: [
                                {
                                    to_entry_id: 1,
                                    relationship_type: 'references',
                                    [aliasKey]: 2,
                                },
                            ],
                        },
                        false
                    )
                ).toBe(false)
            }
        })
    })
})
