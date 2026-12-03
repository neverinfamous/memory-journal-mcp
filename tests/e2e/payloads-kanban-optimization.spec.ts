/**
 * Payload Contract Tests: Kanban Optimization (E2E)
 *
 * Validates that get_kanban_board's summary_only and item_limit parameters
 * survive HTTP transport serialization and produce well-formed responses.
 *
 * In environments without a GitHub token, tools return structured errors.
 * Tests verify the response shape is valid in both cases.
 */

import { test, expect } from './test-fixture.js'
import type { Client } from '@modelcontextprotocol/client'
import { callToolAndParse, callToolRaw, createClient, expectHandlerError } from './helpers.js'

test.describe.configure({ mode: 'serial' })

test.describe('Payload Contracts: Kanban Optimization (E2E)', () => {
    let client: Client

    test.beforeAll(async () => {
        client = await createClient()
    })

    test.afterAll(async () => {
        await client.close()
    })

    function parseResponse(text: string): Record<string, unknown> {
        try {
            return JSON.parse(text) as Record<string, unknown>
        } catch {
            return { success: false, error: text }
        }
    }

    function getText(response: Awaited<ReturnType<typeof client.callTool>>): string {
        const content = response.content as Array<{ type: string; text: string }>
        const text = content[0]!.text

        if (text === '[Structured output attached]' && content.length > 1) {
            const structural = content[1] as any
            if (structural.type === 'structuredContent') {
                return JSON.stringify(structural.content)
            }
        }
        return text
    }

    function expectValidResponse(payload: Record<string, unknown>): void {
        expect(typeof payload).toBe('object')
        expect(payload).not.toBeNull()
        expect(Object.keys(payload).length).toBeGreaterThan(0)
        if (payload.success === false) {
            expect(typeof payload.error).toBe('string')
        }
    }

    test('get_kanban_board with summary_only → valid response shape', async () => {
        const response = await client.callTool({
            name: 'get_kanban_board',
            arguments: { project_number: 1, summary_only: true },
        })
        const payload = parseResponse(getText(response))
        expectValidResponse(payload)

        // If succeeded (has columns), verify summary mode fields
        if (payload.columns && Array.isArray(payload.columns)) {
            expect(payload.summaryOnly).toBe(true)
            for (const col of payload.columns as Array<Record<string, unknown>>) {
                expect(col.items).toEqual([])
                expect(typeof col.itemCount).toBe('number')
            }
        }
    })

    test('get_kanban_board with item_limit: 0 → acts as summary_only', async () => {
        const response = await client.callTool({
            name: 'get_kanban_board',
            arguments: { project_number: 1, item_limit: 0 },
        })
        const payload = parseResponse(getText(response))
        expectValidResponse(payload)

        // If succeeded, item_limit: 0 should produce the same effect as summary_only
        if (payload.columns && Array.isArray(payload.columns)) {
            expect(payload.summaryOnly).toBe(true)
        }
    })

    test('get_kanban_board with item_limit: 3 → valid response shape', async () => {
        const response = await client.callTool({
            name: 'get_kanban_board',
            arguments: { project_number: 1, item_limit: 3 },
        })
        const payload = parseResponse(getText(response))
        expectValidResponse(payload)

        // If succeeded, verify truncation metadata fields are valid types
        if (payload.columns && Array.isArray(payload.columns)) {
            for (const col of payload.columns as Array<Record<string, unknown>>) {
                expect(typeof col.itemCount).toBe('number')
                // truncated should be boolean or undefined
                if (col.truncated !== undefined) {
                    expect(typeof col.truncated).toBe('boolean')
                }
            }
        }
    })

    test('get_kanban_board default → applies default item_limit', async () => {
        const response = await client.callTool({
            name: 'get_kanban_board',
            arguments: { project_number: 1 },
        })
        const payload = parseResponse(getText(response))
        expectValidResponse(payload)
    })

    test('get_kanban_board with no project_number → structured error', async () => {
        const response = await client.callTool({
            name: 'get_kanban_board',
            arguments: {},
        })
        const payload = parseResponse(getText(response))
        expectValidResponse(payload)

        // Without project_number and no registry, should get a structured error
        if (payload.success === false) {
            expect(typeof payload.error).toBe('string')
            if (payload.code !== undefined) {
                expect(typeof payload.code).toBe('string')
            }
        }
    })

    test('get_kanban_board with all optimization params → valid response', async () => {
        const response = await client.callTool({
            name: 'get_kanban_board',
            arguments: { project_number: 1, summary_only: false, item_limit: 10 },
        })
        const payload = parseResponse(getText(response))
        expectValidResponse(payload)
    })

    test('get_kanban_board with mode: "summary" | "full" → heals to summary_only without VALIDATION_ERROR', async () => {
        const summaryPayload = await callToolAndParse(client, 'get_kanban_board', {
            project_number: 1,
            mode: 'summary',
        })
        expectValidResponse(summaryPayload)
        expect(summaryPayload['code']).not.toBe('VALIDATION_ERROR')
        if (summaryPayload.columns && Array.isArray(summaryPayload.columns)) {
            expect(summaryPayload.summaryOnly).toBe(true)
            for (const col of summaryPayload.columns as Array<Record<string, unknown>>) {
                expect(col.items).toEqual([])
                expect(typeof col.itemCount).toBe('number')
            }
        }

        const fullPayload = await callToolAndParse(client, 'get_kanban_board', {
            project_number: 1,
            mode: 'full',
        })
        expectValidResponse(fullPayload)
        expect(fullPayload['code']).not.toBe('VALIDATION_ERROR')
        if (fullPayload.columns && Array.isArray(fullPayload.columns)) {
            expect(fullPayload.summaryOnly).toBeUndefined()
        }
    })

    test('get_kanban_board rejects out-of-range, type-mismatched, conflicting, and strict-unknown params with VALIDATION_ERROR', async () => {
        const invalidCases: Record<string, unknown>[] = [
            { project_number: 5, item_limit: 101 },
            { project_number: 5, item_limit: -1 },
            { project_number: 5, item_limit: 1.5 },
            { project_number: 5, item_limit: '05' },
            { project_number: 5, item_limit: 'abc' },
            { project_number: 5, item_limit: '' },
            { project_number: 5, summary_only: 'true' },
            { project_number: 5, summary_only: false, summaryOnly: true },
            { project_number: 5, item_limit: 2, itemLimit: 5 },
            { project_number: 5, mode: 'invalid' },
            { project_number: 5, summary_only: true, mode: 'full' },
            { project_number: 5, unknown_key_xyz: 123 },
            { project_number: 5, use_test_db: true, useTestDb: false },
        ]

        for (const args of invalidCases) {
            const raw = await callToolRaw(client, 'get_kanban_board', args)
            const rawText = getText(raw)
            expect(rawText, `${JSON.stringify(args)} leaked -32602`).not.toContain('-32602')
            const payload = parseResponse(rawText)
            expectHandlerError(payload)
            expect(payload['code'], JSON.stringify(args)).toBe('VALIDATION_ERROR')
        }
    })
})
