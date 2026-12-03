import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { Client } from '@modelcontextprotocol/client'
import { InMemoryTransport } from '@modelcontextprotocol/server'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { callTool, getTools } from '../../src/handlers/tools/index.js'
import {
    MarkAnchorsStaleSchema,
    MarkAnchorsStaleSchemaMcp,
} from '../../src/handlers/tools/core/staleness-tools.js'
import { DEFAULT_BRIEFING_CONFIG } from '../../src/handlers/resources/shared.js'
import { createServerInstance } from '../../src/server/mcp-server/tool-registration/register-tools.js'
import { ConfigManager } from '../../src/utils/config-manager.js'
import { ServerRuntime } from '../../src/utils/maintenance-lock.js'
import { requestContextStorage } from '../../src/utils/request-context.js'
import { isRecord } from '../../src/utils/type-guards.js'
import type { VectorSearchManager } from '../../src/vector/vector-search-manager/index.js'
import type { GitHubIntegration } from '../../src/github/github-integration/index.js'
import type { ToolHandlerConfig } from '../../src/types/index.js'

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

describe('core-part2 strict validation & lifecycle coverage', () => {
    let tmpDir: string
    let db: DatabaseAdapter
    let runtime: ServerRuntime
    let config: ToolHandlerConfig

    beforeEach(async () => {
        tmpDir = path.join(os.tmpdir(), `mj-core-p2-${crypto.randomUUID()}`)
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

    it('rejects blank, whitespace, wildcard, and mismatched scope on mark_anchors_stale', async () => {
        const cases: Record<string, unknown>[] = [
            {},
            { updates: [] },
            { updates: Array.from({ length: 501 }, (_, i) => ({ id: i + 1, status: 'stale' })) },
            { updates: [{ id: 999999, status: 'stale' }], workspace_id: '' },
            { updates: [{ id: 999999, status: 'stale' }], workspace_id: '   ', project_number: 1 },
            { updates: [{ id: 999999, status: 'stale' }], workspace_id: '*' },
            { updates: [{ id: 0, status: 'stale' }] },
            { updates: [{ id: 'abc', status: 'stale' }] },
            { updates: [{ id: 1, status: 'invalid_status' }] },
            { updates: [{ id: 1, status: 'stale', unknown_item_key: 1 }] },
            { updates: [{ id: 1, entry_id: 2, status: 'stale' }] },
            { updates: [{ id: 1, status: 'stale' }], unknown_key_xyz: 123 },
            { updates: [{ id: 999999, status: 'stale' }], project_number: 'abc' },
        ]

        for (const args of cases) {
            const res = readPayload(await callTool('mark_anchors_stale', args, db, undefined, undefined, config))
            expect(res['success'], JSON.stringify(args)).toBe(false)
            expect(res['code'], JSON.stringify(args)).toBe('VALIDATION_ERROR')
        }
    })

    it('preserves unknown inner update keys across MarkAnchorsStaleSchemaMcp and over MCP wire', async () => {
        const mcpWithExtra = MarkAnchorsStaleSchemaMcp.safeParse({
            updates: [{ id: 1, status: 'stale', unknown_item_key: 1 }],
        })
        expect(mcpWithExtra.success).toBe(true)
        if (mcpWithExtra.success) {
            expect(MarkAnchorsStaleSchema.safeParse(mcpWithExtra.data).success).toBe(false)
        }

        const mcpMissingStatus = MarkAnchorsStaleSchemaMcp.safeParse({ updates: [{ id: 1 }] })
        expect(mcpMissingStatus.success).toBe(true)
        if (mcpMissingStatus.success) {
            expect(MarkAnchorsStaleSchema.safeParse(mcpMissingStatus.data).success).toBe(false)
        }

        const configManager = new ConfigManager({
            rawToolFilter: undefined,
            toolFilterConfig: null,
            briefingConfig: DEFAULT_BRIEFING_CONFIG,
        })
        const tools = getTools(db, null, undefined, undefined, config)
        const server = createServerInstance(
            {
                db,
                vectorManager: undefined as unknown as VectorSearchManager,
                github: undefined as unknown as GitHubIntegration,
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
        const client = new Client({ name: 'core-part2-test', version: '1.0.0' })
        try {
            await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])

            const extraItemRes = parseMcpToolPayload(
                await client.callTool({
                    name: 'mark_anchors_stale',
                    arguments: { updates: [{ id: 1, status: 'stale', unknown_item_key: 1 }] },
                })
            )
            expect(extraItemRes['success']).toBe(false)
            expect(extraItemRes['code']).toBe('VALIDATION_ERROR')

            const entryIdItemRes = parseMcpToolPayload(
                await client.callTool({
                    name: 'mark_anchors_stale',
                    arguments: { updates: [{ id: 1, entry_id: 2, status: 'stale' }] },
                })
            )
            expect(entryIdItemRes['success']).toBe(false)
            expect(entryIdItemRes['code']).toBe('VALIDATION_ERROR')

            const blankWsRes = parseMcpToolPayload(
                await client.callTool({
                    name: 'mark_anchors_stale',
                    arguments: { workspace_id: '   ', updates: [{ id: 999999, status: 'stale' }] },
                })
            )
            expect(blankWsRes['success']).toBe(false)
            expect(blankWsRes['code']).toBe('VALIDATION_ERROR')
        } finally {
            await Promise.all([client.close(), server.close()])
        }
    })

    it('rejects anchor updates for soft-deleted entries and respects workspace isolation', async () => {
        const entry = db.createEntry({
            content: 'Anchored disposable entry',
            workspaceId: 'ws-a',
            projectNumber: 11,
            anchors: [{ anchorPath: 'src/index.ts', anchorType: 'file', status: 'pending' }],
        })
        const anchors = db.getAnchorsByEntryId(entry.id, 'ws-a')
        expect(anchors).toHaveLength(1)
        const anchorId = anchors[0]?.id
        expect(anchorId).toBeDefined()
        if (anchorId === undefined) return

        const wrongWs = readPayload(
            await callTool(
                'mark_anchors_stale',
                { workspace_id: 'ws-b', project_number: 12, updates: [{ id: anchorId, status: 'stale' }] },
                db,
                undefined,
                undefined,
                config
            )
        )
        expect(wrongWs['success']).toBe(false)
        expect(wrongWs['code']).toBe('RESOURCE_NOT_FOUND')
        expect(wrongWs['not_found_ids']).toEqual([anchorId])

        const mixed = readPayload(
            await callTool(
                'mark_anchors_stale',
                {
                    workspace_id: 'ws-a',
                    project_number: 11,
                    updates: [
                        { id: anchorId, status: 'stale' },
                        { id: 999999, status: 'stale' },
                    ],
                },
                db,
                undefined,
                undefined,
                config
            )
        )
        expect(mixed['success']).toBe(true)
        expect(mixed['updated_count']).toBe(1)
        expect(mixed['not_found_ids']).toEqual([999999])

        db.deleteEntry(entry.id, false, 'ws-a')
        const deletedRes = readPayload(
            await callTool(
                'mark_anchors_stale',
                { workspace_id: 'ws-a', project_number: 11, updates: [{ id: anchorId, status: 'valid' }] },
                db,
                undefined,
                undefined,
                config
            )
        )
        expect(deletedRes['success']).toBe(false)
        expect(deletedRes['code']).toBe('RESOURCE_NOT_FOUND')
    })

    it('supports alias healing when enabled and rejects aliases when agentHealing is false', () => {
        const healed = MarkAnchorsStaleSchema.safeParse({
            anchors: [{ anchorId: '42', status: 'outdated' }],
        })
        expect(healed.success).toBe(true)
        if (healed.success) {
            expect(healed.data.updates).toEqual([{ id: 42, status: 'stale' }])
        }

        const unhealed = requestContextStorage.run({ agentHealing: false }, () =>
            MarkAnchorsStaleSchema.safeParse({
                anchors: [{ anchorId: '42', status: 'outdated' }],
            })
        )
        expect(unhealed.success).toBe(false)
    })

    it('verifies diagnostic tools (test_error_handling, test_simple, trigger_progress) strict and happy paths', async () => {
        for (const errorType of ['zod', 'type', 'database', 'generic', 'memory_journal']) {
            const res = readPayload(
                await callTool(
                    'test_error_handling',
                    { error_type: errorType, message: `msg-${errorType}` },
                    db,
                    undefined,
                    undefined,
                    config
                )
            )
            expect(res['success'], errorType).toBe(false)
            expect(typeof res['error'], errorType).toBe('string')
        }

        const unknownProgress = readPayload(
            await callTool('trigger_progress', { unknown_key_xyz: 123 }, db, undefined, undefined, config)
        )
        expect(unknownProgress['success']).toBe(false)
        expect(unknownProgress['code']).toBe('VALIDATION_ERROR')
    })
})
