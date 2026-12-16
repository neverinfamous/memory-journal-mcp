import { test, expect } from './test-fixture.js'
import type { Client } from '@modelcontextprotocol/client'
import { createClient, startServer, stopServer } from './helpers.js'

interface ProgressEventItem {
    progress: number
    total?: number
}

function assertStrictlyMonotonic(events: ProgressEventItem[]): void {
    for (let i = 1; i < events.length; i++) {
        expect(events[i]!.progress).toBeGreaterThan(events[i - 1]!.progress)
    }
}

async function callToolWithProgress(
    client: Client,
    name: string,
    args: Record<string, unknown>,
    events: ProgressEventItem[]
): Promise<unknown> {
    const response = await client.callTool(
        { name, arguments: args },
        {
            onprogress: (progress) => {
                events.push({ progress: progress.progress, total: progress.total })
            },
        }
    )
    await new Promise((resolve) => setTimeout(resolve, 250))
    return response
}

test.describe.configure({ mode: 'serial' })

test.describe('Progress Notifications (Transport Layer)', () => {
    let client: Client

    test.beforeAll(async () => {
        client = await createClient()
    })

    test.afterAll(async () => {
        await client.close()
    })

    test('trigger_progress emits strictly monotonic progress events', async () => {
        const notifications: ProgressEventItem[] = []
        const response = (await callToolWithProgress(
            client,
            'trigger_progress',
            {},
            notifications
        )) as { content: unknown[]; isError?: boolean }

        expect(response.content.length).toBeGreaterThan(0)
        expect(response.isError).toBeFalsy()
        expect(notifications.length).toBeGreaterThanOrEqual(3)

        expect(notifications[0]?.progress).toBe(0)
        expect(notifications[0]?.total).toBe(3)
        assertStrictlyMonotonic(notifications)
        const last = notifications[notifications.length - 1]
        expect(last?.progress).toBeGreaterThanOrEqual(2)
        expect(last?.total).toBe(3)
    })

    test('mj_execute_code mj.reportProgress() sandbox binding emits progress notifications', async () => {
        const notifications: ProgressEventItem[] = []
        const code = [
            'const pause = () => new Promise((r) => setTimeout(r, 100));',
            'await mj.reportProgress(0, 3, "Starting workflow..."); await pause();',
            'await mj.reportProgress(1, 3, "Processing data..."); await pause();',
            'await mj.reportProgress(2, 3, "Finalizing..."); await pause();',
            'await mj.reportProgress(3, 3, "Workflow complete"); await pause();',
            'return { success: true, stepsReported: 4 };',
        ].join('\n')

        const res = (await callToolWithProgress(
            client,
            'mj_execute_code',
            { code },
            notifications
        )) as { isError?: boolean }
        expect(res.isError).toBeFalsy()
        expect(notifications.length).toBeGreaterThanOrEqual(3)
        assertStrictlyMonotonic(notifications)
    })
})

const workerIndex = Number(process.env.TEST_PARALLEL_INDEX || 0)
const STATELESS_PROGRESS_PORT = 4220 + (workerIndex * 10)
const STATELESS_PROGRESS_BASE = `http://localhost:${STATELESS_PROGRESS_PORT}`

test.describe('Progress Notifications (Stateless HTTP Mode)', () => {
    test.beforeAll(async () => {
        await startServer(STATELESS_PROGRESS_PORT, ['--stateless'], 'stateless-progress')
    })

    test.afterAll(async () => {
        await stopServer(STATELESS_PROGRESS_PORT)
    })

    test('trigger_progress streams progress notifications over stateless HTTP SSE', async () => {
        const response = await fetch(`${STATELESS_PROGRESS_BASE}/mcp`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Accept: 'application/json, text/event-stream',
                'mcp-protocol-version': '2026-07-28',
                'mcp-method': 'tools/call',
                'mcp-name': 'trigger_progress',
            },
            body: JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                method: 'tools/call',
                params: {
                    name: 'trigger_progress',
                    arguments: {},
                    _meta: {
                        progressToken: 'stateless-tok-1',
                        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
                        'io.modelcontextprotocol/clientCapabilities': {},
                    },
                },
            }),
        })

        expect(response.status).toBe(200)
        expect(response.headers.get('content-type')).toContain('text/event-stream')
        const rawBody = await response.text()
        const messages = rawBody
            .split(/\r?\n/)
            .filter((line) => line.startsWith('data: '))
            .map((line) => JSON.parse(line.slice(6)) as {
                method?: string
                id?: number
                params?: { progressToken?: string; progress?: number; total?: number }
                result?: { content?: unknown[]; isError?: boolean }
            })

        const progressEvents: ProgressEventItem[] = messages
            .filter((m) => m.method === 'notifications/progress')
            .map((m) => ({
                progress: m.params!.progress!,
                total: m.params!.total,
            }))

        expect(progressEvents.length).toBeGreaterThanOrEqual(4)
        expect(progressEvents[0]?.progress).toBe(0)
        expect(progressEvents[0]?.total).toBe(3)
        assertStrictlyMonotonic(progressEvents)
        expect(progressEvents[progressEvents.length - 1]?.progress).toBe(3)

        const terminalResult = messages.find((m) => m.id === 1)
        expect(terminalResult?.result?.isError).toBeFalsy()
        expect(terminalResult?.result?.content?.length).toBeGreaterThan(0)
    })
})
