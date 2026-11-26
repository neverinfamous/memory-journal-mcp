import { describe, it, expect } from 'vitest'
import { McpServer, InMemoryTransport } from '@modelcontextprotocol/server'
import { Client } from '@modelcontextprotocol/client'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/database-adapter.js'
import { CreateEntrySchema, CreateEntrySchemaMcp } from '../../src/handlers/tools/core/schemas.js'
import { TeamCreateEntrySchema, TeamCreateEntrySchemaMcp } from '../../src/handlers/tools/team/schemas/core-search-schemas.js'
import { LinkEntriesSchema, LinkEntriesSchemaMcp } from '../../src/handlers/tools/relationship-schemas.js'
import { FROM_ENTRY_ID_RELATIONSHIP_ERROR } from '../../src/handlers/tools/schemas/entry-constants.js'
import { callTool, getTools } from '../../src/handlers/tools/index.js'
import { getCoreTools } from '../../src/handlers/tools/core/tools.js'
import { getTeamCoreTools } from '../../src/handlers/tools/team/core-tools.js'
import { createJournalApi } from '../../src/codemode/api/journal-api.js'
import { ServerRuntime } from '../../src/utils/maintenance-lock.js'
import { getResources, readResource } from '../../src/handlers/resources/index.js'
import { toResourceDefinitions } from '../../src/server/definition-parsers.js'
import { registerResources } from '../../src/server/registration.js'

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
        const defs = toResourceDefinitions(getResources())
        const server = new McpServer(
            { name: 'memory-journal-mcp', version: '1.0.0' },
            { capabilities: { resources: {} } }
        )
        registerResources(server, defs, async (uri) => {
            const res = await readResource(uri.href, db)
            const text = typeof res.data === 'string' ? res.data : JSON.stringify(res.data)
            return { contents: [{ uri: uri.href, mimeType: 'text/plain', text }] }
        })
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
        const client = new Client({ name: 'test-sep2549-client', version: '1.0.0' })
        await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
        try {
            const listed = await client.listResources()
            const help = listed.resources.find((r) => r.uri === 'memory://help')
            const briefing = listed.resources.find((r) => r.uri === 'memory://briefing')
            expect(help?._meta).toMatchObject({ ttlMs: 300_000, cacheScope: 'session' })
            expect(briefing?._meta).toMatchObject({ ttlMs: 0, cacheScope: 'none' })
        } finally {
            await Promise.all([client.close(), server.close()])
            db.close()
        }
    })
})
