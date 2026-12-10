import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { handleGetPrompt, handlePrompt } from '../../src/handlers/tools/core/dummy-healing/mcp-prompt-fallbacks.js'
import { createServerInstance } from '../../src/server/mcp-server/tool-registration/register-tools.js'
import { ConfigManager } from '../../src/utils/config-manager.js'
import { ServerRuntime } from '../../src/utils/maintenance-lock.js'
import { DEFAULT_BRIEFING_CONFIG } from '../../src/handlers/resources/shared.js'
import type { ToolContext } from '../../src/types/index.js'

describe('Prompt fallback aliases and capabilities', () => {
    let tempDir: string
    let db: DatabaseAdapter
    let context: ToolContext

    beforeAll(async () => {
        tempDir = path.join(os.tmpdir(), `mj-prompt-fallback-${randomUUID()}`)
        fs.mkdirSync(tempDir, { recursive: true })
        db = new DatabaseAdapter(path.join(tempDir, 'test.db'))
        await db.initialize()
        context = { db } as unknown as ToolContext
    })

    afterAll(() => {
        db.close()
        fs.rmSync(tempDir, { recursive: true, force: true })
    })

    it('handlePrompt normalizes hyphenated and mixed-case mj- prompt aliases', async () => {
        const lower = (await handlePrompt({}, 'mj-session-summary', context)) as {
            messages?: Array<{ role: string; content: { text: string } }>
            success?: boolean
        }
        const upper = (await handlePrompt({}, 'MJ-session-summary', context)) as {
            messages?: Array<{ role: string; content: { text: string } }>
            success?: boolean
        }

        expect(lower.success).not.toBe(false)
        expect(lower.messages?.[0]?.role).toBe('user')
        expect(lower.messages?.[0]?.content.text).toContain('session summary')
        expect(upper.success).not.toBe(false)
        expect(upper.messages?.[0]?.content.text).toBe(lower.messages?.[0]?.content.text)
    })

    it('handleGetPrompt normalizes hyphenated mj- prompt aliases', async () => {
        const result = (await handleGetPrompt(
            { name: 'mj-session-summary' },
            'get_prompt',
            context
        )) as {
            messages?: Array<{ role: string; content: { text: string } }>
            success?: boolean
        }

        expect(result.success).not.toBe(false)
        expect(result.messages?.[0]?.role).toBe('user')
        expect(result.messages?.[0]?.content.text).toContain('session summary')
    })

    it('does not advertise prompts.listChanged on static prompt server capabilities', () => {
        const runtime = new ServerRuntime()
        const configManager = new ConfigManager({
            rawToolFilter: undefined,
            toolFilterConfig: null,
            briefingConfig: { ...DEFAULT_BRIEFING_CONFIG },
        })
        const server = createServerInstance(
            {
                db,
                configManager,
                allowedIoRoots: [],
                runtime,
            } as unknown as Parameters<typeof createServerInstance>[0],
            {},
            [],
            [],
            [],
            new Set(),
            {} as Parameters<typeof createServerInstance>[6]
        )

        const caps = (
            server.server as unknown as { _capabilities?: { prompts?: Record<string, unknown> } }
        )._capabilities
        expect(caps?.prompts).toEqual({ listChanged: false })
        expect(caps?.prompts?.['listChanged']).toBe(false)
    })
})
