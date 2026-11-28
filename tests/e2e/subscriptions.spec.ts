import { test, expect } from './test-fixture.js'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { startServer, stopServer } from './helpers.js'

const PORT = 5129 + (Number(process.env.TEST_PARALLEL_INDEX || 0) * 100)

test.describe.configure({ mode: 'serial' })

test.describe('E2E MCP Subscriptions', () => {
    let client: Client
    let receivedNotifications: string[] = []

    test.beforeAll(async () => {
        await startServer(PORT, ['--tool-filter', 'core'], 'subscriptions')

        const transport = new StreamableHTTPClientTransport(new URL(`http://localhost:${PORT}/sse`), {
            protocolVersion: '2024-11-05',
        })
        client = new Client(
            { name: 'playwright-subscription-test', version: '1.0.0' },
            { capabilities: {} }
        )

        client.setNotificationHandler('notifications/resources/updated', (notification) => {
            if (notification.params?.uri) {
                receivedNotifications.push(notification.params.uri as string)
            }
        })

        await client.connect(transport)
    })

    test.afterAll(async () => {
        try {
            if (client) await client.close()
        } finally {
            await stopServer(PORT)
        }
    })

    test.beforeEach(() => {
        receivedNotifications = []
    })

    test('should successfully subscribe to memory://recent', async () => {
        await client.subscribeResource({ uri: 'memory://recent' })
    })

    test('should fail to subscribe to unsupported uri', async () => {
        await expect(client.subscribeResource({ uri: 'memory://nonexistent' })).rejects.toThrow()
    })

    test('should receive resource update notification on mutation', async () => {
        // Trigger a mutation which should invalidate cache and emit update for subscribed resources
        await client.callTool({
            name: 'create_entry',
            arguments: {
                workspace_id: 'default',
                project_number: 1,
                content: 'test subscription entry'
            },
        })

        await expect
            .poll(() => receivedNotifications, { timeout: 3000, intervals: [50, 100, 200] })
            .toContain('memory://recent')
    })

    test('should successfully unsubscribe from memory://recent', async () => {
        await client.unsubscribeResource({ uri: 'memory://recent' })
        receivedNotifications = []

        await client.callTool({
            name: 'create_entry',
            arguments: {
                workspace_id: 'default',
                project_number: 1,
                content: 'test another entry'
            },
        })

        await new Promise((resolve) => setTimeout(resolve, 250))

        expect(receivedNotifications).not.toContain('memory://recent')
    })

    test('subscribes to memory://briefing, receives update notification on mutation, and stays quiet after unsubscribe', async () => {
        await client.subscribeResource({ uri: 'memory://briefing' })

        await client.callTool({
            name: 'create_entry',
            arguments: {
                workspace_id: 'default',
                project_number: 1,
                content: 'briefing subscription test',
            },
        })

        await expect
            .poll(() => receivedNotifications, { timeout: 3000, intervals: [50, 100, 200] })
            .toContain('memory://briefing')

        await client.unsubscribeResource({ uri: 'memory://briefing' })
        receivedNotifications = []

        await client.callTool({
            name: 'create_entry',
            arguments: {
                workspace_id: 'default',
                project_number: 1,
                content: 'briefing post-unsubscribe test',
            },
        })

        await new Promise((resolve) => setTimeout(resolve, 250))
        expect(receivedNotifications).not.toContain('memory://briefing')
    })
})
