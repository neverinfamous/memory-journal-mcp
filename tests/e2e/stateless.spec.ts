/**
 * E2E Tests: Stateless HTTP Mode
 *
 * Tests the --stateless mode behavior. Uses a test-local server
 * on port 3102 to avoid conflicting with the main webServer.
 */

import { test, expect } from './test-fixture.js'
import { startServer, stopServer } from './helpers.js'

const workerIndex = Number(process.env.TEST_PARALLEL_INDEX || 0)
const STATELESS_PORT = 4200 + (workerIndex * 10)
const STATELESS_BASE = `http://localhost:${STATELESS_PORT}`

test.describe('Stateless HTTP Mode', () => {
    test.beforeAll(async () => {
        await startServer(STATELESS_PORT, ['--stateless'], 'stateless')
    })

    test.afterAll(async () => {
        await stopServer(STATELESS_PORT)
    })

    test('POST /mcp should accept requests without session ID (stateless)', async () => {
        const response = await fetch(`${STATELESS_BASE}/mcp`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Accept: 'application/json',
                'mcp-protocol-version': '2026-07-28',
                'mcp-method': 'tools/list'
            },
            body: JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                method: 'tools/list',
                params: {
                    _meta: {
                        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
                        'io.modelcontextprotocol/clientCapabilities': {}
                    }
                }
            }),
        })

        const text = await response.text()
        if (response.status !== 200) {
            console.error('SERVER RESPONDED WITH:', response.status, text)
        }
        
        expect(response.status).toBe(200)
        const body = JSON.parse(text)
        expect(body).toHaveProperty('jsonrpc', '2.0')
        expect(body).toHaveProperty('id', 1)
        expect(body.result).toBeDefined()
    })

    test('GET /mcp should return 405 (SSE not available in stateless)', async () => {
        const response = await fetch(`${STATELESS_BASE}/mcp`)

        expect(response.status).toBe(405)
        const body = await response.json()
        expect(body.error).toHaveProperty(
            'message',
            'SSE streaming not available in stateless mode'
        )
    })

    test('DELETE /mcp should return 204 (no-op in stateless)', async () => {
        const response = await fetch(`${STATELESS_BASE}/mcp`, {
            method: 'DELETE',
        })

        expect(response.status).toBe(204)
    })

    test('GET /sse should return 404 (legacy SSE not available in stateless)', async () => {
        const response = await fetch(`${STATELESS_BASE}/sse`)

        expect(response.status).toBe(404)
        const body = await response.json()
        expect(body).toHaveProperty('error', 'Not found')
    })

    test('POST /sse and POST /messages should return 404 in stateless mode', async () => {
        const postSse = await fetch(`${STATELESS_BASE}/sse`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
        })
        expect(postSse.status).toBe(404)

        const postMessages = await fetch(`${STATELESS_BASE}/messages`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
        })
        expect(postMessages.status).toBe(404)
    })

    test('POST /mcp should accept legacy 2025-03-26 initialize in stateless mode and omit x-powered-by', async () => {
        const response = await fetch(`${STATELESS_BASE}/mcp`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Accept: 'application/json, text/event-stream',
                'mcp-protocol-version': '2025-03-26',
            },
            body: JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                method: 'initialize',
                params: {
                    protocolVersion: '2025-03-26',
                    capabilities: {},
                    clientInfo: { name: 'legacy-stateless-e2e', version: '1.0.0' },
                },
            }),
        })

        expect(response.status).toBe(200)
        expect(response.headers.get('x-powered-by')).toBeNull()
        await response.body?.cancel()
    })

    test('/health should still work in stateless mode', async () => {
        const response = await fetch(`${STATELESS_BASE}/health`)
        expect(response.status).toBe(200)

        const body = await response.json()
        expect(body).toHaveProperty('status', 'healthy')
    })
})
