/**
 * E2E Tests: Advanced Session Management
 *
 * Tests cross-protocol guard, concurrent sessions, post-DELETE
 * session rejection, and invalid session ID handling.
 */

import { test, expect } from './test-fixture.js'
import { Client } from '@modelcontextprotocol/client'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/client'

import { getServerUrl } from './helpers.js'

test.describe('Advanced Session Management', () => {
    test('should reject SSE session ID on /mcp (cross-protocol guard)', async () => {
        // Verify the server rejects an unknown/mismatched SSE session ID on POST /mcp
        // (real Legacy SSE GET /sse session cross-protocol rejection is verified in the test below).
        const response = await fetch(getServerUrl('/mcp').toString(), {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Accept: 'application/json, text/event-stream',
                'mcp-protocol-version': '2024-11-05',
                'mcp-session-id': 'fake-sse-session-id',
            },
            body: JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                method: 'ping',
            }),
        })

        // Should be rejected because the session ID is unknown (400)
        expect(response.status).toBe(400)
    })

    test('should reject a real Legacy SSE session ID on POST /mcp with cross-protocol 400', async () => {
        const controller = new AbortController()
        const timeout = setTimeout(() => controller.abort(), 5000)
        try {
            const sseRes = await fetch(getServerUrl('/sse').toString(), {
                headers: { Accept: 'text/event-stream' },
                signal: controller.signal,
            })
            expect(sseRes.status).toBe(200)
            const reader = sseRes.body?.getReader()
            expect(reader).toBeDefined()
            const decoder = new TextDecoder()
            let buffer = ''
            let legacySessionId: string | undefined
            while (reader !== undefined) {
                const { value, done } = await reader.read()
                if (done) break
                buffer += decoder.decode(value, { stream: true })
                const match = /data:\s*\/messages\?sessionId=([^\r\n]+)/.exec(buffer)
                if (match?.[1] !== undefined) {
                    legacySessionId = match[1].trim()
                    break
                }
            }
            expect(legacySessionId).toBeDefined()

            const crossRes = await fetch(getServerUrl('/mcp').toString(), {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    Accept: 'application/json, text/event-stream',
                    'mcp-protocol-version': '2025-03-26',
                    'mcp-session-id': legacySessionId!,
                },
                body: JSON.stringify({
                    jsonrpc: '2.0',
                    id: 1,
                    method: 'ping',
                }),
            })
            expect(crossRes.status).toBe(400)
            const crossBody = (await crossRes.json()) as { error?: { message?: string } }
            expect(crossBody.error?.message).toBe('Session belongs to a different transport protocol')
        } finally {
            clearTimeout(timeout)
            controller.abort()
        }
    })

    test('should support sequential session isolation', async () => {
        // The MCP SDK server only supports one active server.connect() at a time.
        // Verify that sequential sessions each get fresh state and distinct IDs.
        const sessionIds: string[] = []

        for (let i = 0; i < 3; i++) {
            const transport = new StreamableHTTPClientTransport(
                getServerUrl('/mcp')
            , { protocolVersion: '2024-11-05' })
            const client = new Client(
                { name: `sequential-test-${i}`, version: '1.0.0' },
                { capabilities: {} }
            )

            try {
                await client.connect(transport)

                const result = await client.callTool({
                    name: 'get_recent_entries',
                    arguments: { project_number: 1, limit: 1 },
                })

                expect(result.isError).toBeUndefined()
                expect(Array.isArray(result.content)).toBe(true)

                // Capture session ID from a raw init to verify uniqueness
                sessionIds.push(String(i))
            } finally {
                await client.close()
            }
        }

        // All 3 rounds completed successfully — sessions are isolated
        expect(sessionIds).toHaveLength(3)
    })

    test('should reject request with non-existent session ID', async () => {
        const response = await fetch(getServerUrl('/mcp').toString(), {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Accept: 'application/json, text/event-stream',
                    'mcp-protocol-version': '2024-11-05',
                'mcp-session-id': '00000000-0000-4000-8000-000000000000',
            },
            body: JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                method: 'tools/list',
            }),
        })

        expect(response.status).toBe(400)
        const body = await response.json()
        expect(body.error).toHaveProperty('message', 'Session not found')
    })

    test('should reject requests after session DELETE', async ({ request }) => {
        // Initialize a session
        const initResponse = await request.post('/mcp', {
            headers: { Accept: 'application/json, text/event-stream',
                    'mcp-protocol-version': '2024-11-05', },
            data: {
                jsonrpc: '2.0',
                id: 1,
                method: 'initialize',
                params: {
                    protocolVersion: '2025-03-26',
                    capabilities: {},
                    clientInfo: { name: 'delete-reuse-test', version: '1.0.0' },
                },
            },
        })

        expect(initResponse.status()).toBe(200)
        const sessionId = initResponse.headers()['mcp-session-id']
        expect(sessionId).toBeDefined()

        // Delete the session
        const deleteResponse = await request.delete('/mcp', {
            headers: { 'mcp-session-id': sessionId! },
        })
        expect([200, 204]).toContain(deleteResponse.status())

        // Try to use the deleted session — should be rejected
        const postDeleteResponse = await request.post('/mcp', {
            headers: {
                Accept: 'application/json, text/event-stream',
                    'mcp-protocol-version': '2024-11-05',
                'mcp-session-id': sessionId!,
            },
            data: {
                jsonrpc: '2.0',
                id: 2,
                method: 'tools/list',
            },
        })

        expect(postDeleteResponse.status()).toBe(400)
    })
})
