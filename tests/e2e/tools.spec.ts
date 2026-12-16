/**
 * E2E Tests: MCP Tool Execution via SDK Client
 *
 * Uses the official @modelcontextprotocol/sdk client to connect
 * via Streamable HTTP transport and execute tools end-to-end.
 */

import { test, expect } from './test-fixture.js'
import { Client } from '@modelcontextprotocol/client'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { getAllToolNames } from '../../src/filtering/tool-filter.js'

import { getServerUrl } from './helpers.js'

test.describe.configure({ mode: 'serial' })

test.describe('E2E Tool Execution (via MCP SDK Client)', () => {
    let client: Client

    test.beforeAll(async () => {
        const transport = new StreamableHTTPClientTransport(getServerUrl('/mcp'), { protocolVersion: '2024-11-05' })
        client = new Client(
            { name: 'playwright-tool-test', version: '1.0.0' },
            { capabilities: {} }
        )
        await client.connect(transport)
    })

    test.afterAll(async () => {
        await client.close()
    })

    test('should list available tools', async () => {
        const listResponse = await client.listTools()

        expect(listResponse.tools).toBeDefined()
        expect(Array.isArray(listResponse.tools)).toBe(true)
        expect(listResponse.tools.length).toBeGreaterThan(0)

        const toolNames = listResponse.tools.map((t) => t.name)
        expect(toolNames).toContain('create_entry')
        expect(toolNames).toContain('search_entries')
        expect(toolNames).toContain('get_recent_entries')
    })

    function getOutput(response: any): string | Record<string, unknown> {
        const text = (response.content[0] as { text: string }).text
        if (text === '[Structured output attached]' && 'structuredContent' in response) {
            return response.structuredContent as Record<string, unknown>
        }
        try {
            return JSON.parse(text)
        } catch {
            return text
        }
    }

    test('should execute create_entry and get structured response', async () => {
        const response = await client.callTool({
            name: 'create_entry',
            arguments: { 
                workspace_id: 'default',
                project_number: 1, 
                content: 'Playwright e2e test entry',
                trust_score: 0.8,
                impact_score: 0.5,
                validation_status: 'passed'
            },
        })

        expect(response.isError).toBeUndefined()
        expect(Array.isArray(response.content)).toBe(true)
        expect((response.content as any[]).length).toBeGreaterThan(0)

        const parsed = getOutput(response) as any
        expect(parsed).toHaveProperty('success', true)
        expect(parsed).toHaveProperty('entry')
        expect(parsed.entry).toHaveProperty('id')
        expect(parsed.entry).toHaveProperty('trustScore', 0.8)
        expect(parsed.entry).toHaveProperty('impactScore', 0.5)
        expect(parsed.entry).toHaveProperty('validationStatus', 'passed')
    })

    test('should execute mark_anchors_stale tool and report only rows actually updated', async () => {
        const created = await client.callTool({
            name: 'create_entry',
            arguments: {
                workspace_id: 'default',
                project_number: 1,
                content: 'Playwright e2e anchor entry',
                trust_score: 0.8,
                impact_score: 0.5,
                validation_status: 'passed',
                anchors: [{ anchor_path: 'package.json', anchor_type: 'file' }],
            },
        })
        const createdParsed = getOutput(created) as any
        expect(createdParsed).toHaveProperty('success', true)

        const staleness = await client.callTool({
            name: 'check_entry_staleness',
            arguments: { entry_id: createdParsed.entry.id, workspace_id: 'default' },
        })
        const stalenessParsed = getOutput(staleness) as any
        expect(stalenessParsed).toHaveProperty('success', true)
        const anchorId = stalenessParsed.results[0].anchorId as number
        expect(anchorId).toBeGreaterThan(0)

        const response = await client.callTool({
            name: 'mark_anchors_stale',
            arguments: {
                workspace_id: 'default',
                updates: [
                    { id: anchorId, status: 'stale' },
                    { id: 999999, status: 'stale' },
                ],
            },
        })

        expect(response.isError).toBeUndefined()
        const parsed = getOutput(response) as any
        expect(parsed).toHaveProperty('success', true)
        // Only the real anchor is counted; the unknown id is reported instead of inflating the count.
        expect(parsed).toHaveProperty('updated_count', 1)
        expect(parsed.not_found_ids).toEqual([999999])
        expect(parsed.impacted_entries).toBeUndefined()

        // Link a dependent entry and transition the anchor to `invalidated` -> `impacted_entries` passes outputSchema
        const dependent = await client.callTool({
            name: 'create_entry',
            arguments: {
                workspace_id: 'default',
                project_number: 1,
                content: 'Playwright e2e dependent implementation entry',
                relationships: [{ targetId: createdParsed.entry.id, relationType: 'implements' }],
            },
        })
        const dependentParsed = getOutput(dependent) as any
        expect(dependentParsed).toHaveProperty('success', true)

        const invalidatedResp = await client.callTool({
            name: 'mark_anchors_stale',
            arguments: {
                workspace_id: 'default',
                updates: [{ id: anchorId, status: 'invalidated' }],
            },
        })
        expect(invalidatedResp.isError).toBeUndefined()
        const invalidatedParsed = getOutput(invalidatedResp) as any
        expect(invalidatedParsed).toHaveProperty('success', true)
        expect(invalidatedParsed).toHaveProperty('updated_count', 1)
        expect(invalidatedParsed.impacted_entries).toEqual([
            {
                entry_id: dependentParsed.entry.id,
                relationship_type: 'implements',
                source_entry_id: createdParsed.entry.id,
            },
        ])
    })

    test('should execute get_recent_entries and return entries array', async () => {
        const response = await client.callTool({
            name: 'get_recent_entries',
            arguments: { project_number: 1, limit: 3 },
        })

        expect(response.isError).toBeUndefined()
        expect(Array.isArray(response.content)).toBe(true)
        expect((response.content as any[]).length).toBeGreaterThan(0)

        const parsed = getOutput(response) as any
        expect(parsed).toHaveProperty('entries')
        expect(Array.isArray(parsed.entries)).toBe(true)
    })

    test('should heal invalid entry_type to other', async () => {
        const response = await client.callTool({
            name: 'create_entry',
            arguments: {
                workspace_id: 'default',
                project_number: 1,
                content: 'test validation',
                entry_type: 'invalid_type',
            },
        })

        // Should NOT be a raw MCP error — should be structured handler error
        expect(response.isError).toBeUndefined()
        expect(Array.isArray(response.content)).toBe(true)

        const parsed = getOutput(response) as any
        expect(parsed).toHaveProperty('success', true)
        expect(parsed.entry.entryType).toBe('other')
        expect(parsed.entry.tags).toContain('invalid-type')
    })

    test('every standard tool advertises outputSchema over tools/list while mj_execute_code omits it', async () => {
        const listResponse = await client.listTools()
        const canonicalSet = new Set(getAllToolNames())
        const canonicalListed = listResponse.tools.filter((t) => canonicalSet.has(t.name))
        expect(canonicalListed).toHaveLength(115)

        const codeModeTool = listResponse.tools.find((t) => t.name === 'mj_execute_code')
        expect(codeModeTool).toBeDefined()
        expect(codeModeTool?.outputSchema).toBeUndefined()

        const missingOutputSchema = listResponse.tools
            .filter((t) => t.name !== 'mj_execute_code')
            .filter((t) => typeof t.outputSchema !== 'object' || t.outputSchema === null)
            .map((t) => t.name)
        expect(missingOutputSchema).toEqual([])
    })

    test('every listed tool includes annotations and a non-empty title over tools/list', async () => {
        const listResponse = await client.listTools()
        const canonicalSet = new Set(getAllToolNames())
        const canonicalListed = listResponse.tools.filter((t) => canonicalSet.has(t.name))
        expect(canonicalListed).toHaveLength(115)

        for (const tool of listResponse.tools) {
            expect(
                typeof tool.title === 'string' && tool.title.length > 0,
                `${tool.name} missing non-empty title`
            ).toBe(true)
            expect(
                typeof tool.annotations === 'object' && tool.annotations !== null,
                `${tool.name} missing annotations`
            ).toBe(true)
            expect(typeof tool.annotations?.readOnlyHint).toBe('boolean')
            expect(
                typeof tool.annotations?.destructiveHint,
                `${tool.name} missing destructiveHint`
            ).toBe('boolean')
            expect(
                typeof tool.annotations?.idempotentHint,
                `${tool.name} missing idempotentHint`
            ).toBe('boolean')
            expect(typeof tool.annotations?.openWorldHint).toBe('boolean')
            // Note: @modelcontextprotocol/client ToolAnnotationsSchema strips custom keys like sensitiveHint;
            // sensitiveHint is verified directly in tests/handlers/tool-annotations.test.ts and memory://help/{group}.
        }
    })
})
