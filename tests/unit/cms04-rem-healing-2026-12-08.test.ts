/**
 * CMS-04 REM Supervisor Regression Suite (2026-12-08)
 *
 * Covers the self-healing adaptations mined from CMS-02 (#18632) and logs/agent-issues.jsonl:
 * 1. `get_recent_entries` supports `compact`, `max_content_chars`, and `max_content_bytes`
 *    (Prevent-first fix for `Unrecognized key: "compact"` on `get_recent_entries` / `mj.core.getRecentEntries`).
 * 2. Code Mode RPC concurrency overflow (`MAX_CONCURRENT_RPC_CALLS`) emits an
 *    `🛠️ AUTONOMOUS HEALING:` hint instructing callers to chunk `Promise.all` to `<= 16`.
 * 3. `optimize-journal` prompt includes the `Promise.all <= 16` concurrent RPC cap guidance.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { MessageChannel } from 'node:worker_threads'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { getCoreTools } from '../../src/handlers/tools/core/tools.js'
import { getOptimizerPromptDefinitions } from '../../src/handlers/prompts/optimizer.js'
import { createHostRpcMessageHandler } from '../../src/codemode/worker-rpc-handler.js'
import { MAX_CONCURRENT_RPC_CALLS } from '../../src/codemode/worker/execution-rpc-bridge.js'
import { ServerRuntime } from '../../src/utils/maintenance-lock.js'
import type { ToolContext, ToolDefinition, ToolHandlerConfig } from '../../src/types/index.js'

const TEST_REGISTRY: NonNullable<ToolHandlerConfig['projectRegistry']> = {
    'memory-journal-mcp': { path: process.cwd(), project_number: 5 },
}

function createConfig(): ToolHandlerConfig {
    return {
        projectRegistry: TEST_REGISTRY,
        runtime: new ServerRuntime(),
    }
}

function findTool(tools: readonly ToolDefinition[], name: string): ToolDefinition {
    const found = tools.find((t) => t.name === name)
    if (found === undefined) {
        throw new Error(`Tool not found: ${name}`)
    }
    return found
}

describe('CMS-04 REM Healing (2026-12-08)', () => {
    let db: DatabaseAdapter
    let ctx: ToolContext

    beforeEach(async () => {
        db = new DatabaseAdapter(':memory:')
        await db.initialize()
        ctx = {
            db,
            config: createConfig(),
        }
    })

    afterEach(() => {
        db.close()
    })

    it('accepts compact, max_content_chars, and max_content_bytes on get_recent_entries without adding source', async () => {
        const longContent = 'A'.repeat(450)
        db.createEntry({
            content: longContent,
            entryType: 'technical_note',
            workspaceId: 'memory-journal-mcp',
            projectNumber: 5,
            tags: ['cms-04-test'],
        })

        const getRecent = findTool(getCoreTools(ctx), 'get_recent_entries')

        const compactRes = (await getRecent.handler({
            limit: 5,
            workspace_id: 'memory-journal-mcp',
            compact: true,
        })) as { success: boolean; error?: string; entries: Array<Record<string, unknown>> }

        expect(compactRes.error).toBeUndefined()
        expect(compactRes.success).toBe(true)
        expect(compactRes.entries).toHaveLength(1)
        const firstCompact = compactRes.entries[0]
        expect(firstCompact).toBeDefined()
        expect(String(firstCompact?.['content']).length).toBeLessThanOrEqual(301)
        expect(Object.hasOwn(firstCompact ?? {}, 'source')).toBe(false)
        expect(Object.hasOwn(firstCompact ?? {}, 'significanceType')).toBe(false)

        const bytesRes = (await getRecent.handler({
            limit: 5,
            workspace_id: 'memory-journal-mcp',
            max_content_bytes: 80,
        })) as { success: boolean; entries: Array<Record<string, unknown>> }

        expect(bytesRes.success).toBe(true)
        const firstBytes = bytesRes.entries[0]
        expect(Buffer.byteLength(String(firstBytes?.['content']), 'utf8')).toBeLessThanOrEqual(80)
        expect(Object.hasOwn(firstBytes ?? {}, 'source')).toBe(false)

        const fullRes = (await getRecent.handler({
            limit: 5,
            workspace_id: 'memory-journal-mcp',
        })) as { success: boolean; entries: Array<Record<string, unknown>> }

        expect(fullRes.success).toBe(true)
        expect(String(fullRes.entries[0]?.['content'])).toBe(longContent)
    })

    it('emits AUTONOMOUS HEALING chunking hint when host RPC exceeds MAX_CONCURRENT_RPC_CALLS', async () => {
        const { port1, port2 } = new MessageChannel()
        const overflowId = MAX_CONCURRENT_RPC_CALLS + 1
        let resolveOverflow!: (msg: { id: number; result: { success?: boolean; error?: string } }) => void
        const overflowPromise = new Promise<{ id: number; result: { success?: boolean; error?: string } }>((resolve) => {
            resolveOverflow = resolve
        })
        port2.on('message', (msg: { id: number; result: { success?: boolean; error?: string } }) => {
            if (msg.id === overflowId) resolveOverflow(msg)
        })

        let releasePending!: () => void
        const gate = new Promise<void>((resolve) => {
            releasePending = resolve
        })

        const handler = createHostRpcMessageHandler(
            {
                core: {
                    getRecentEntries: async () => {
                        await gate
                        return { success: true, entries: [] }
                    },
                },
            },
            port1,
            { core: ['getRecentEntries'] },
            undefined,
            { interceptArgs: true }
        )

        try {
            for (let i = 1; i <= overflowId; i++) {
                handler({ id: i, group: 'core', method: 'getRecentEntries', args: [{}] })
            }
            const overflow = await overflowPromise
            expect(overflow.result.success).toBe(false)
            expect(overflow.result.error).toContain('🛠️ AUTONOMOUS HEALING:')
            expect(overflow.result.error).toContain('Too many concurrent RPC calls')
            expect(overflow.result.error).toContain('<= 16')
        } finally {
            releasePending()
            port1.close()
            port2.close()
        }
    })

    it('includes Promise.all <= 16 concurrent RPC guidance in optimize-journal prompt', () => {
        const defs = getOptimizerPromptDefinitions()
        const def = defs.find((d) => d.name === 'optimize-journal')
        expect(def).toBeDefined()
        const out = def?.handler({ mode: 'full', autoRun: 'true' }, db) as {
            messages: Array<{ content: { text: string } }>
        }
        const text = out.messages[0]?.content.text ?? ''
        expect(text).toContain('<= 16')
        expect(text).toContain('32 in-flight RPC cap')
    })
})
