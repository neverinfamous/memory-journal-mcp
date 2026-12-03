/**
 * E2E Tests: Tool Filtering
 *
 * Launches a server with --tool-filter starter and validates that
 * only the expected subset of tools is exposed.
 *
 * Uses a dedicated server on port 3104.
 */

import { test, expect } from './test-fixture.js'
import { Client } from '@modelcontextprotocol/client'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { startServer, stopServer } from './helpers.js'

const FILTER_PORT = 5104 + (Number(process.env.TEST_PARALLEL_INDEX || 0) * 100)

test.describe('Tool Filtering', () => {
    let client: Client

    test.beforeAll(async () => {
        await startServer(FILTER_PORT, ['--tool-filter', 'starter'], 'tool-filter')

        const transport = new StreamableHTTPClientTransport(
            new URL(`http://localhost:${FILTER_PORT}/mcp`)
        , { protocolVersion: '2024-11-05' })
        client = new Client({ name: 'tool-filter-test', version: '1.0.0' }, { capabilities: {} })
        await client.connect(transport)
    })

    test.afterAll(async () => {
        try {
            if (client) await client.close()
        } finally {
            await stopServer(FILTER_PORT)
        }
    })

    test('should expose only starter tools (not all 44)', async () => {
        const response = await client.listTools()

        expect(response.tools).toBeDefined()
        expect(Array.isArray(response.tools)).toBe(true)
        // Starter preset has ~15 tools (core+search+codemode+always enabled), not the full 100+
        expect(response.tools.length).toBeLessThan(30)
        expect(response.tools.length).toBeGreaterThan(3)
    })

    test('should include core tools in starter preset', async () => {
        const response = await client.listTools()
        const names = response.tools.map((t) => t.name)

        expect(names).toContain('create_entry')
        expect(names).toContain('get_recent_entries')
    })

    test('should include codemode in starter preset', async () => {
        const response = await client.listTools()
        const names = response.tools.map((t) => t.name)

        // starter = ['core', 'search', 'codemode'] — codemode is always auto-injected into shortcuts
        expect(names).toContain('mj_execute_code')
    })

    test('should exclude github tools in starter preset', async () => {
        const response = await client.listTools()
        const names = response.tools.map((t) => t.name)

        expect(names).not.toContain('get_github_issues')
        expect(names).not.toContain('get_github_prs')
        expect(names).not.toContain('get_kanban_board')
    })

    test('should exclude admin tools in starter preset', async () => {
        const response = await client.listTools()
        const names = response.tools.map((t) => t.name)

        expect(names).not.toContain('delete_entry')
        expect(names).not.toContain('rebuild_vector_index')
    })
})
