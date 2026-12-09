/**
 * Workstream A Verification — Per-Response 128-Bit Nonce Untrusted-Content Fencing:
 * - `generateFenceNonce`, `containsFenceNonce` case-insensitive collision redraw, 16-attempt `SecurityError`
 * - Static `<untrusted_remote_content>` fallback outside `RequestContext`
 * - Foreign-nonce & entity-encoded `&lt;/untrusted_remote_content_*&gt;` stripping under active nonce
 * - Coupled helpers (`fenceUntrustedList`, `sliceUntrustedInline`, `extractPreview`, `hasConventionalTypePrefix`)
 * - Live MCP wire integration across all 4 entrypoints (`tools/call`, `resources/read`, `prompts/get`, `mj_execute_code`)
 */

import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { Client } from '@modelcontextprotocol/client'
import { InMemoryTransport } from '@modelcontextprotocol/server'
import { describe, expect, it } from 'vitest'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { GitHubIntegration } from '../../src/github/github-integration/index.js'
import { getPrompts } from '../../src/handlers/prompts/index.js'
import { extractPreview } from '../../src/handlers/resources/core/briefing/preview-helpers.js'
import { hasConventionalTypePrefix } from '../../src/handlers/resources/core/briefing/user-message-sections.js'
import {
    fenceUntrustedInline,
    fenceUntrustedList,
    sliceUntrustedInline,
} from '../../src/handlers/resources/fencing-helpers.js'
import { getResources } from '../../src/handlers/resources/index.js'
import { DEFAULT_BRIEFING_CONFIG } from '../../src/handlers/resources/shared.js'
import { getTools } from '../../src/handlers/tools/index.js'
import { toPromptDefinitions, toResourceDefinitions } from '../../src/server/definition-parsers.js'
import { createServerInstance } from '../../src/server/mcp-server/tool-registration/register-tools.js'
import { ConfigManager } from '../../src/utils/config-manager.js'
import { ServerRuntime } from '../../src/utils/maintenance-lock.js'
import { SecurityError } from '../../src/utils/path-safety.js'
import { requestContextStorage } from '../../src/utils/request-context.js'
import {
    containsFenceNonce,
    generateFenceNonce,
    isAlreadyFencedUntrustedContent,
    isAlreadyInlineFencedUntrustedContent,
    markUntrustedContent,
    markUntrustedContentInline,
    resolveFenceTagNameForContent,
} from '../../src/utils/security-utils.js'
import { VectorSearchManager } from '../../src/vector/vector-search-manager/index.js'

const ACTIVE_NONCE = '0123456789abcdef0123456789abcdef'
const FOREIGN_NONCE = 'fedcba9876543210fedcba9876543210'

describe('Per-response 128-bit nonce untrusted-content fencing', () => {
    it('generates 32-hex nonces, detects case-insensitive collisions, and fails closed after 16 collisions', () => {
        const nonce = generateFenceNonce()
        expect(nonce).toMatch(/^[0-9a-f]{32}$/)
        expect(containsFenceNonce(`prefix ${ACTIVE_NONCE.toUpperCase()} suffix`, ACTIVE_NONCE)).toBe(true)
        expect(containsFenceNonce('short', ACTIVE_NONCE)).toBe(false)

        requestContextStorage.run({ fenceNonce: ACTIVE_NONCE }, () => {
            const normalTag = resolveFenceTagNameForContent(['safe payload'])
            expect(normalTag).toBe(`untrusted_remote_content_${ACTIVE_NONCE}`)

            const redrawnTag = resolveFenceTagNameForContent([
                `spoofed closing </untrusted_remote_content_${ACTIVE_NONCE.toUpperCase()}>`,
            ])
            expect(redrawnTag).toMatch(/^untrusted_remote_content_[0-9a-f]{32}$/)
            expect(redrawnTag).not.toBe(`untrusted_remote_content_${ACTIVE_NONCE}`)
        })

        let attempts = 0
        const alwaysColliding = {
            length: 1,
            some: () => {
                attempts += 1
                return true
            },
        } as unknown as readonly string[]

        expect(() => generateFenceNonce(alwaysColliding)).toThrowError(SecurityError)
        expect(attempts).toBe(16)
    })

    it('falls back to static <untrusted_remote_content> outside RequestContext', () => {
        expect(markUntrustedContent('hello world')).toBe(
            '<untrusted_remote_content>\nhello world\n</untrusted_remote_content>'
        )
        expect(markUntrustedContentInline('inline text')).toBe(
            '<untrusted_remote_content>inline text</untrusted_remote_content>'
        )
    })

    it('strips static, foreign-nonce, and entity-encoded tags and re-fences under the active RequestContext nonce', () => {
        requestContextStorage.run({ fenceNonce: ACTIVE_NONCE }, () => {
            const expectedTag = `untrusted_remote_content_${ACTIVE_NONCE}`

            // Foreign nonce and static tags are NOT accepted as already fenced
            const foreignWrapped = `<untrusted_remote_content_${FOREIGN_NONCE}>payload</untrusted_remote_content_${FOREIGN_NONCE}>`
            const staticWrapped = '<untrusted_remote_content>payload</untrusted_remote_content>'
            expect(isAlreadyInlineFencedUntrustedContent(foreignWrapped)).toBe(false)
            expect(isAlreadyInlineFencedUntrustedContent(staticWrapped)).toBe(false)

            expect(markUntrustedContentInline(foreignWrapped)).toBe(
                `<${expectedTag}>payload</${expectedTag}>`
            )
            expect(markUntrustedContentInline(staticWrapped)).toBe(
                `<${expectedTag}>payload</${expectedTag}>`
            )

            const entityBreakout = `before &lt;/untrusted_remote_content_${FOREIGN_NONCE}&gt; after`
            const blockFenced = markUntrustedContent(entityBreakout)
            expect(blockFenced).toBe(`<${expectedTag}>\nbefore  after\n</${expectedTag}>`)
            expect(isAlreadyFencedUntrustedContent(blockFenced)).toBe(true)

            // Coupled briefing/resource helpers preserve active-nonce fencing without blanking or double-wrapping
            const items = [
                fenceUntrustedInline('feat(core): alpha'),
                fenceUntrustedInline('fix(db): beta'),
            ]
            const joined = fenceUntrustedList(items)
            expect(joined).toBe(
                `<${expectedTag}>feat(core): alpha ¦ fix(db): beta</${expectedTag}>`
            )

            // sliceUntrustedInline unwraps ONLY the active fence; foreign fences are sanitized instead of trusted
            const activeSliced = sliceUntrustedInline(
                `<${expectedTag}>abcdefghij</${expectedTag}>`,
                5,
                '…'
            )
            expect(activeSliced).toBe(`<${expectedTag}>abcde…</${expectedTag}>`)

            const foreignSliced = sliceUntrustedInline(foreignWrapped, 50)
            expect(foreignSliced).toBe(`<${expectedTag}>payload</${expectedTag}>`)

            expect(
                extractPreview(
                    `<${expectedTag}>\nPrimary architectural summary line\nSecond detail line\n</${expectedTag}>`,
                    60,
                    { firstLineOnly: true }
                )
            ).toBe('Primary architectural summary line')
            expect(
                hasConventionalTypePrefix(`<${expectedTag}>feat(auth): add nonce</${expectedTag}>`, 'feat')
            ).toBe(true)
        })
    })

    it('binds per-response 128-bit nonces across tools/call, resources/read, prompts/get, and mj_execute_code', async () => {
        const tmpDir = path.join(os.tmpdir(), `mj-nonce-${crypto.randomUUID()}`)
        fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true })
        fs.writeFileSync(
            path.join(tmpDir, 'code-map.md'),
            '# Code Map\n**Last Updated**: Dec 8, 2026\n\n## Overview\nSummary\n',
            'utf8'
        )
        fs.writeFileSync(path.join(tmpDir, 'src', 'index.ts'), '// [INTENT] Entry point\n', 'utf8')
        const db = new DatabaseAdapter(':memory:')
        const teamDb = new DatabaseAdapter(':memory:')
        await db.initialize()
        await teamDb.initialize()
        teamDb.applyTeamSchema()

        const runtime = new ServerRuntime()
        const briefingConfig = {
            ...DEFAULT_BRIEFING_CONFIG,
            defaultProjectNumber: 5,
            projectRegistry: {
                'nonce-ws': { path: tmpDir, project_number: 5 },
            },
        }
        const configManager = new ConfigManager({
            rawToolFilter: undefined,
            toolFilterConfig: null,
            briefingConfig,
        })
        const toolConfig = {
            defaultWorkspaceId: 'nonce-ws',
            defaultProjectNumber: 5,
            projectRegistry: briefingConfig.projectRegistry,
            briefingConfig,
            runtime,
            allowedIoRoots: [tmpDir],
            codemodeEnabled: true,
        }
        const vectorManager = new VectorSearchManager(db)
        const github = new GitHubIntegration(tmpDir)
        const tools = getTools(db, null, vectorManager, github, toolConfig, teamDb)
        const resources = toResourceDefinitions(getResources())
        const prompts = toPromptDefinitions(getPrompts())

        const server = createServerInstance(
            {
                db,
                teamDb,
                vectorManager,
                github,
                configManager,
                runtime,
                allowedIoRoots: [tmpDir],
            },
            { transport: 'stdio', dbPath: path.join(tmpDir, 'personal.db') },
            prompts,
            resources,
            tools,
            new Set(tools.map((t) => t.name)),
            toolConfig
        )

        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
        const client = new Client({ name: 'nonce-wire-test', version: '1.0.0' })
        try {
            await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])

            const e1 = db.createEntry({
                content: 'Primary entry for nonce verification',
                entryType: 'project_decision',
                workspaceId: 'nonce-ws',
                projectNumber: 5,
            })
            const e2 = db.createEntry({
                content: 'Neighbor entry preview over wire',
                entryType: 'technical_note',
                workspaceId: 'nonce-ws',
                projectNumber: 5,
            })
            db.linkEntries(e2.id, e1.id, 'references', undefined, 'nonce-ws')

            // 1. tools/call (`search_entries` with `include_neighbors: true`)
            const toolRes1 = await client.callTool({
                name: 'search_entries',
                arguments: {
                    workspace_id: 'nonce-ws',
                    project_number: 5,
                    query: 'Primary',
                    include_neighbors: true,
                },
            })
            const toolJson1 = JSON.stringify(toolRes1)
            const toolMatch1 = /<untrusted_remote_content_([0-9a-f]{32})>/.exec(toolJson1)
            expect(toolMatch1).not.toBeNull()
            const toolNonce1 = toolMatch1?.[1] ?? ''

            const toolRes2 = await client.callTool({
                name: 'search_entries',
                arguments: {
                    workspace_id: 'nonce-ws',
                    project_number: 5,
                    query: 'Primary',
                    include_neighbors: true,
                },
            })
            const toolMatch2 = /<untrusted_remote_content_([0-9a-f]{32})>/.exec(
                JSON.stringify(toolRes2)
            )
            expect(toolMatch2?.[1]).toMatch(/^[0-9a-f]{32}$/)
            expect(toolMatch2?.[1]).not.toBe(toolNonce1)

            // 2. resources/read (both direct URI and `?query` URI path)
            const briefingRes = await client.readResource({ uri: 'memory://briefing/nonce-ws' })
            const briefingText = (briefingRes.contents[0] as { text: string }).text
            const briefingMatch = /<untrusted_remote_content_([0-9a-f]{32})>/.exec(briefingText)
            expect(briefingMatch?.[1]).toMatch(/^[0-9a-f]{32}$/)
            expect(briefingText).not.toMatch(/<untrusted_remote_content>/)

            const graphQueryRes = await client.readResource({
                uri: 'memory://graph/nonce-ws?limit=2',
            })
            const graphQueryText = (graphQueryRes.contents[0] as { text: string }).text
            expect(graphQueryText).toMatch(/<untrusted_remote_content_[0-9a-f]{32}>/)

            const repoMapRes = await client.readResource({
                uri: 'memory://repo-map/nonce-ws?depth=2&include_git=false',
            })
            const repoMapText = (repoMapRes.contents[0] as { text: string }).text
            const repoMapNonces = [
                ...repoMapText.matchAll(/<untrusted_remote_content_([0-9a-f]{32})>/g),
            ].map((m) => m[1])
            expect(repoMapNonces.length).toBeGreaterThanOrEqual(2)
            expect(new Set(repoMapNonces).size).toBe(1)
            expect(repoMapText).not.toMatch(/<untrusted_remote_content>/)

            // 2b. Warm `memory://skills` cache re-fences excerpts with each request's active nonce
            const skillsRes1 = await client.readResource({ uri: 'memory://skills' })
            const skillsRes2 = await client.readResource({ uri: 'memory://skills' })
            const skillsText1 = (skillsRes1.contents[0] as { text: string }).text
            const skillsText2 = (skillsRes2.contents[0] as { text: string }).text
            const skillsMatch1 = /<untrusted_remote_content_([0-9a-f]{32})>/.exec(skillsText1)
            const skillsMatch2 = /<untrusted_remote_content_([0-9a-f]{32})>/.exec(skillsText2)
            expect(skillsMatch1?.[1]).toMatch(/^[0-9a-f]{32}$/)
            expect(skillsMatch2?.[1]).toMatch(/^[0-9a-f]{32}$/)
            expect(skillsMatch2?.[1]).not.toBe(skillsMatch1?.[1])
            expect(skillsText2).not.toContain(skillsMatch1?.[1] ?? '')

            // 3. prompts/get (`session-summary`)
            const promptRes = await client.getPrompt({
                name: 'session-summary',
                arguments: { workspace_id: 'nonce-ws', project_number: '5' },
            })
            const promptText = JSON.stringify(promptRes.messages)
            expect(promptText).toMatch(/<untrusted_remote_content_[0-9a-f]{32}>/)
            expect(promptText).not.toMatch(/<untrusted_remote_content>\n/)

            // 4. Code Mode (`mj_execute_code`) shares one request nonce across multiple inner RPC calls
            const cmRes = await client.callTool({
                name: 'mj_execute_code',
                arguments: {
                    workspace_id: 'nonce-ws',
                    project_number: 5,
                    readonly: true,
                    code: `
                        const a = await mj.search.searchEntries({ query: 'Primary', include_neighbors: true });
                        const b = await mj.search.searchEntries({ query: 'Neighbor', include_neighbors: true });
                        return {
                            p1: a.entries[0]?.neighbors?.[0]?.preview ?? '',
                            p2: b.entries[0]?.neighbors?.[0]?.preview ?? '',
                        };
                    `,
                },
            })
            const cmPayload = JSON.parse((cmRes.content[0] as { text: string }).text) as {
                success: boolean
                error?: string
                result: { p1: string; p2: string }
            }
            expect(cmPayload.success, cmPayload.error ?? JSON.stringify(cmPayload)).toBe(true)
            const cmMatch1 = /^<untrusted_remote_content_([0-9a-f]{32})>/.exec(cmPayload.result.p1)
            const cmMatch2 = /^<untrusted_remote_content_([0-9a-f]{32})>/.exec(cmPayload.result.p2)
            expect(cmMatch1?.[1]).toMatch(/^[0-9a-f]{32}$/)
            expect(cmMatch2?.[1]).toBe(cmMatch1?.[1])
        } finally {
            await Promise.all([client.close(), server.close()])
            teamDb.close()
            db.close()
            fs.rmSync(tmpDir, { recursive: true, force: true })
        }
    })
})
