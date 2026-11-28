/**
 * E2E Tests: OAuth 2.1 Discovery Endpoint
 *
 * Tests the RFC 9728 Protected Resource Metadata endpoint
 * (/.well-known/oauth-protected-resource) behavior with
 * and without OAuth enabled.
 */

import { test, expect } from './test-fixture.js'
import { startServer, stopServer } from './helpers.js'

import express from 'express'
import { Server } from 'node:http'

const OAUTH_PORT = 5199 + (Number(process.env.TEST_PARALLEL_INDEX || 0) * 100)
const MOCK_ISSUER_PORT = 5198 + (Number(process.env.TEST_PARALLEL_INDEX || 0) * 100)

test.describe('OAuth 2.1 Discovery', () => {
    test.describe('Without OAuth enabled (default)', () => {
        test('/.well-known/oauth-protected-resource should return 404', async ({ request }) => {
            // Default webServer on port 3105 does not have OAuth enabled
            const response = await request.get('/.well-known/oauth-protected-resource')

            // Without OAuth, the endpoint should not be registered
            expect(response.status()).toBe(404)
        })
    })

    test.describe('With OAuth enabled', () => {
        let mockIssuerServer: Server

        test.beforeAll(async () => {
            // Start a mock JWKS server to prevent jwks-preload from timing out
            const app = express()
            app.get('/.well-known/jwks.json', (req, res) => {
                res.json({ keys: [] })
            })
            await new Promise<void>((resolve) => {
                mockIssuerServer = app.listen(MOCK_ISSUER_PORT, '127.0.0.1', () => resolve())
            })

            await startServer(
                OAUTH_PORT,
                [
                    '--oauth-enabled',
                    '--oauth-issuer',
                    `http://127.0.0.1:${MOCK_ISSUER_PORT}`,
                    '--oauth-audience',
                    'memory-journal-mcp',
                    '--oauth-allow-plaintext-loopback',
                ],
                'oauth'
            )
        })

        test.afterAll(async () => {
            try {
                await stopServer(OAUTH_PORT)
            } finally {
                if (mockIssuerServer) mockIssuerServer.close()
            }
        })

        test('/.well-known/oauth-protected-resource should return RFC 9728 metadata', async () => {
            const response = await fetch(
                `http://localhost:${OAUTH_PORT}/.well-known/oauth-protected-resource`
            )

            expect(response.status).toBe(200)
            const body = await response.json()

            // RFC 9728 required fields
            expect(body).toHaveProperty('resource')
            expect(body).toHaveProperty('authorization_servers')
            expect(Array.isArray(body.authorization_servers)).toBe(true)
            expect(body.authorization_servers.length).toBeGreaterThan(0)

            // Should include the issuer we configured
            expect(body.authorization_servers).toContain(`http://127.0.0.1:${MOCK_ISSUER_PORT}`)
        })

        test('/.well-known/oauth-protected-resource should include scopes', async () => {
            const response = await fetch(
                `http://localhost:${OAUTH_PORT}/.well-known/oauth-protected-resource`
            )

            const body = await response.json()
            expect(body).toHaveProperty('scopes_supported')
            expect(Array.isArray(body.scopes_supported)).toBe(true)

            // Should include the 3 scope levels
            const scopes = body.scopes_supported as string[]
            expect(scopes).toContain('read')
            expect(scopes).toContain('write')
            expect(scopes).toContain('admin')
        })

        test('MCP endpoints should require authentication with OAuth enabled', async () => {
            // POST to /mcp without a token should be rejected
            const response = await fetch(`http://localhost:${OAUTH_PORT}/mcp`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    Accept: 'application/json, text/event-stream',
                    'mcp-protocol-version': '2024-11-05',
                },
                body: JSON.stringify({
                    jsonrpc: '2.0',
                    id: 1,
                    method: 'initialize',
                    params: {
                        protocolVersion: '2025-03-26',
                        capabilities: {},
                        clientInfo: { name: 'oauth-test', version: '1.0' },
                    },
                }),
            })

            // Should be 401 (unauthorized) since no valid JWT is provided
            expect(response.status).toBe(401)
        })
    })
})
