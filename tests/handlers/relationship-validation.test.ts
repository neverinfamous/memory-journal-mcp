import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { Client } from '@modelcontextprotocol/client'
import { InMemoryTransport } from '@modelcontextprotocol/server'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { GitHubIntegration } from '../../src/github/github-integration/index.js'
import { readResource } from '../../src/handlers/resources/index.js'
import { DEFAULT_BRIEFING_CONFIG, type BriefingConfig } from '../../src/handlers/resources/shared.js'
import { callTool, getTools } from '../../src/handlers/tools/index.js'
import {
    LinkEntriesSchema,
    LinkEntriesSchemaMcp,
    VisualizeInputSchema,
    VisualizeInputSchemaMcp,
} from '../../src/handlers/tools/relationship-schemas.js'
import { getRelationshipTools } from '../../src/handlers/tools/relationships.js'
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

function unwrapShapeTarget(schema: unknown): Record<string, unknown> {
    let cur: unknown = schema
    for (let i = 0; i < 4 && isRecord(cur); i++) {
        if ('shape' in cur && isRecord(cur['shape'])) {
            return cur['shape']
        }
        cur = 'in' in cur ? cur['in'] : undefined
    }
    throw new Error('Expected ZodObject or ZodPipe wrapping ZodObject with shape')
}

function assertAllFieldsDescribed(schema: unknown): void {
    const shape = unwrapShapeTarget(schema)
    for (const [key, field] of Object.entries(shape)) {
        const description =
            isRecord(field) && typeof field['description'] === 'string'
                ? field['description']
                : undefined
        expect(description, `Missing .describe() on field '${key}'`).toBeDefined()
        expect((description ?? '').trim().length, `Blank .describe() on '${key}'`).toBeGreaterThan(0)
    }
}

describe('relationship strict schema, handler, and wire validation coverage', () => {
    let tmpDir: string
    let db: DatabaseAdapter
    let teamDb: DatabaseAdapter
    let runtime: ServerRuntime
    let config: ToolHandlerConfig
    let briefingConfig: BriefingConfig

    beforeEach(async () => {
        tmpDir = path.join(os.tmpdir(), `mj-rel-val-${crypto.randomUUID()}`)
        fs.mkdirSync(tmpDir, { recursive: true })
        db = new DatabaseAdapter(path.join(tmpDir, 'personal.db'))
        teamDb = new DatabaseAdapter(path.join(tmpDir, 'team.db'))
        await db.initialize()
        await teamDb.initialize()
        teamDb.applyTeamSchema()
        runtime = new ServerRuntime()
        const projectRegistry = {
            'memory-journal-mcp': { path: tmpDir, project_number: 5 },
            'test-ws': { path: tmpDir, project_number: 999 },
        }
        config = {
            defaultWorkspaceId: 'test-ws',
            defaultProjectNumber: 999,
            projectRegistry,
            runtime,
            io: { allowedRoots: [tmpDir] },
        }
        briefingConfig = {
            ...DEFAULT_BRIEFING_CONFIG,
            defaultWorkspaceId: 'test-ws',
            defaultProjectNumber: 999,
            projectRegistry,
        }
    })

    afterEach(() => {
        teamDb.close()
        db.close()
        fs.rmSync(tmpDir, { recursive: true, force: true })
    })

    it('enforces StrictWorkspaceIdSchema, StrictTagNameSchema, bounds, and .describe() coverage', () => {
        expect(LinkEntriesSchema.safeParse({ from_entry_id: 1, to_entry_id: 2, workspace_id: '' }).success).toBe(false)
        expect(LinkEntriesSchema.safeParse({ from_entry_id: 1, to_entry_id: 2, workspace_id: '   ' }).success).toBe(false)
        expect(LinkEntriesSchema.safeParse({ from_entry_id: 1, to_entry_id: 2, workspace_id: 'a'.repeat(256) }).success).toBe(false)
        expect(LinkEntriesSchema.safeParse({ from_entry_id: 1, to_entry_id: 2, project_number: 0 }).success).toBe(false)
        expect(LinkEntriesSchema.safeParse({ from_entry_id: 1, to_entry_id: 2, unknown_key_xyz: 1 }).success).toBe(false)

        expect(VisualizeInputSchema.safeParse({ workspace_id: '' }).success).toBe(false)
        expect(VisualizeInputSchema.safeParse({ workspace_id: '   ' }).success).toBe(false)
        expect(VisualizeInputSchema.safeParse({ workspace_id: '*' }).success).toBe(true)
        expect(VisualizeInputSchema.safeParse({ tags: [] }).success).toBe(false)
        expect(VisualizeInputSchema.safeParse({ tags: [''] }).success).toBe(false)
        expect(VisualizeInputSchema.safeParse({ tags: ['   '] }).success).toBe(false)
        expect(VisualizeInputSchema.safeParse({ tags: ['bad\u0001tag'] }).success).toBe(false)
        expect(VisualizeInputSchema.safeParse({ tags: ['a'.repeat(101)] }).success).toBe(false)
        expect(VisualizeInputSchema.safeParse({ depth: 0 }).success).toBe(false)
        expect(VisualizeInputSchema.safeParse({ depth: 4 }).success).toBe(false)
        expect(VisualizeInputSchema.safeParse({ limit: 0 }).success).toBe(false)
        expect(VisualizeInputSchema.safeParse({ unknown_key_xyz: 1 }).success).toBe(false)

        assertAllFieldsDescribed(LinkEntriesSchemaMcp)
        assertAllFieldsDescribed(VisualizeInputSchemaMcp)
    })

    it('rejects blank workspace_id/tags/conflicts, normalizes aliases, and renders causal graph edges', async () => {
        const a = db.createEntry({ content: 'Node A', tags: ['release'], workspaceId: 'test-ws', projectNumber: 999 })
        const b = db.createEntry({ content: 'Node B', tags: ['release'], workspaceId: 'test-ws', projectNumber: 999 })
        const c = db.createEntry({ content: 'Node C', workspaceId: 'test-ws', projectNumber: 999 })
        const d = db.createEntry({ content: 'Node D', workspaceId: 'test-ws', projectNumber: 999 })

        const relTools = getRelationshipTools({ db, config })
        const linkTool = relTools.find((t) => t.name === 'link_entries')
        const vizTool = relTools.find((t) => t.name === 'visualize_relationships')
        expect(readPayload(await linkTool?.handler(undefined))['code']).toBe('VALIDATION_ERROR')
        expect(readPayload(await vizTool?.handler(undefined))['entry_count']).toBe(0)

        const invalidLinkCases: Array<Record<string, unknown>> = [
            {},
            { from_entry_id: a.id, to_entry_id: a.id, workspace_id: 'test-ws', project_number: 999 },
            { from_entry_id: a.id, to_entry_id: b.id, workspace_id: '' },
            { from_entry_id: a.id, to_entry_id: b.id, workspace_id: '   ', project_number: 999 },
            { from_entry_id: a.id, to_entry_id: b.id, workspace_id: '*' },
            { from_entry_id: a.id, to_entry_id: b.id, workspace_id: 'test-ws', project_number: 5 },
            { from_entry_id: 'abc', to_entry_id: b.id, workspace_id: 'test-ws', project_number: 999 },
            { from_entry_id: a.id, to_entry_id: b.id, from: b.id, workspace_id: 'test-ws', project_number: 999 },
            { from_entry_id: a.id, to_entry_id: b.id, relationship_type: 'resolves', type: 'references', workspace_id: 'test-ws', project_number: 999 },
            { from_entry_id: a.id, to_entry_id: b.id, description: 'A'.repeat(2001), workspace_id: 'test-ws', project_number: 999 },
            { from_entry_id: a.id, to_entry_id: b.id, unknown_key_xyz: 123, workspace_id: 'test-ws', project_number: 999 },
        ]
        for (const args of invalidLinkCases) {
            const res = readPayload(await callTool('link_entries', args, db, undefined, undefined, config))
            expect(res['success'], `link_entries ${JSON.stringify(args)}`).toBe(false)
            expect(res['code'], `link_entries ${JSON.stringify(args)}`).toBe('VALIDATION_ERROR')
        }

        const invalidVizCases: Array<Record<string, unknown>> = [
            { workspace_id: '' },
            { workspace_id: '   ' },
            { workspace_id: 'test-ws', project_number: 5 },
            { entry_id: 'abc', workspace_id: 'test-ws', project_number: 999 },
            { entry_id: a.id, id: b.id, workspace_id: 'test-ws', project_number: 999 },
            { depth: 0, workspace_id: 'test-ws', project_number: 999 },
            { depth: 4, workspace_id: 'test-ws', project_number: 999 },
            { limit: 0, workspace_id: 'test-ws', project_number: 999 },
            { tags: [], workspace_id: 'test-ws', project_number: 999 },
            { tags: ['   '], workspace_id: 'test-ws', project_number: 999 },
            { q: '', workspace_id: 'test-ws', project_number: 999 },
            { q: '   ', workspace_id: 'test-ws', project_number: 999 },
            { tags: ['release'], q: 'other', workspace_id: 'test-ws', project_number: 999 },
            { tags: ['a'.repeat(101)], workspace_id: 'test-ws', project_number: 999 },
            { relationship_type: 'invalid_rel', workspace_id: 'test-ws', project_number: 999 },
            { relationship_type: 'resolves', type: 'references', workspace_id: 'test-ws', project_number: 999 },
            { format: 'invalid', workspace_id: 'test-ws', project_number: 999 },
            { source: 'invalid', workspace_id: 'test-ws', project_number: 999 },
            { unknown_key_xyz: 123, workspace_id: 'test-ws', project_number: 999 },
        ]
        for (const args of invalidVizCases) {
            const res = readPayload(await callTool('visualize_relationships', args, db, undefined, undefined, config))
            expect(res['success'], `visualize_relationships ${JSON.stringify(args)}`).toBe(false)
            expect(res['code'], `visualize_relationships ${JSON.stringify(args)}`).toBe('VALIDATION_ERROR')
        }

        // Alias normalization + causal links + depth 3 vs depth 2 + memory://graph causal edges
        const l1 = readPayload(
            await callTool('link_entries', { from_entry_id: a.id, to_entry_id: b.id, relationship_type: 'depends_on', workspace_id: 'test-ws', project_number: 999 }, db, undefined, undefined, config)
        )
        const l2 = readPayload(
            await callTool('link_entries', { from_entry_id: a.id, to_entry_id: b.id, relationship_type: 'resolves', workspace_id: 'test-ws', project_number: 999 }, db, undefined, undefined, config)
        )
        const l3 = readPayload(
            await callTool('link_entries', { from_entry_id: a.id, to_entry_id: b.id, relationship_type: 'caused', workspace_id: 'test-ws', project_number: 999 }, db, undefined, undefined, config)
        )
        await callTool('link_entries', { from_entry_id: b.id, to_entry_id: c.id, relationship_type: 'references', workspace_id: 'test-ws', project_number: 999 }, db, undefined, undefined, config)
        await callTool('link_entries', { from_entry_id: c.id, to_entry_id: d.id, relationship_type: 'implements', workspace_id: 'test-ws', project_number: 999 }, db, undefined, undefined, config)

        expect(readPayload(l1['relationship'])['relationshipType']).toBe('blocked_by')
        expect(readPayload(l2['relationship'])['relationshipType']).toBe('resolved')
        expect(readPayload(l3['relationship'])['relationshipType']).toBe('caused')

        const vizAlias = readPayload(
            await callTool('visualize_relationships', { entry_id: a.id, relationship_type: 'resolves', workspace_id: 'test-ws', project_number: 999 }, db, undefined, undefined, config)
        )
        expect(vizAlias['relationship_count']).toBe(1)
        expect(String(vizAlias['mermaid'])).toContain('==>|resolved|')

        const vizDepth2 = readPayload(
            await callTool('visualize_relationships', { entry_id: a.id, depth: 2, workspace_id: 'test-ws', project_number: 999 }, db, undefined, undefined, config)
        )
        const vizDepth3 = readPayload(
            await callTool('visualize_relationships', { entry_id: a.id, depth: 3, workspace_id: 'test-ws', project_number: 999 }, db, undefined, undefined, config)
        )
        expect(vizDepth2['entry_count']).toBe(3)
        expect(vizDepth3['entry_count']).toBe(4)

        const graphRes = await readResource('memory://graph/test-ws', db, undefined, undefined, undefined, teamDb, briefingConfig, runtime)
        const graphMd = String(graphRes.data)
        expect(graphMd).toContain(`#${String(a.id)} -blocked_by-> #${String(b.id)}`)
        expect(graphMd).toContain(`#${String(a.id)} -resolved-> #${String(b.id)}`)
        expect(graphMd).toContain(`#${String(a.id)} -caused-> #${String(b.id)}`)
    })

    it('returns structured VALIDATION_ERROR without -32602 over InMemoryTransport MCP wire', async () => {
        const testBriefingConfig = {
            ...DEFAULT_BRIEFING_CONFIG,
            ...(config.projectRegistry !== undefined ? { projectRegistry: config.projectRegistry } : {}),
        }
        const configManager = new ConfigManager({
            rawToolFilter: undefined,
            toolFilterConfig: null,
            briefingConfig: testBriefingConfig,
        })
        const tools = getTools(db, null, undefined, undefined, config, teamDb)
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

        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
        const client = new Client({ name: 'relationship-wire-test', version: '1.0.0' })
        try {
            await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])

            const wireCases: Array<[string, Record<string, unknown>]> = [
                ['link_entries', {}],
                ['link_entries', { from_entry_id: 'abc', to_entry_id: 1, workspace_id: 'test-ws', project_number: 999 }],
                ['link_entries', { from_entry_id: 1, to_entry_id: 2, workspace_id: '   ' }],
                ['link_entries', { from_entry_id: 1, to_entry_id: 2, workspaceId: '   ' }],
                ['link_entries', { from_entry_id: 1, to_entry_id: 2, workspace_id: 'test-ws', workspaceId: 'other' }],
                ['link_entries', { from_entry_id: 1, to_entry_id: 2, workspace_id: '*' }],
                ['link_entries', { from_entry_id: 1, to_entry_id: 2, description: 'A'.repeat(2001), workspace_id: 'test-ws', project_number: 999 }],
                ['link_entries', { from_entry_id: 1, to_entry_id: 2, unknown_key_xyz: 123 }],
                ['visualize_relationships', { entry_id: 'abc' }],
                ['visualize_relationships', { workspace_id: '   ' }],
                ['visualize_relationships', { workspaceId: '   ' }],
                ['visualize_relationships', { workspace_id: 'test-ws', workspaceId: 'other' }],
                ['visualize_relationships', { depth: 4 }],
                ['visualize_relationships', { limit: 0 }],
                ['visualize_relationships', { tags: [] }],
                ['visualize_relationships', { tags: ['   '] }],
                ['visualize_relationships', { tags: ['a'.repeat(101)] }],
                ['visualize_relationships', { q: '   ' }],
                ['visualize_relationships', { q: 'a'.repeat(501) }],
                ['visualize_relationships', { unknown_key_xyz: 123 }],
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
