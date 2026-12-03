/**
 * E2E Tests: Audit Log
 *
 * Spawns a server with --audit-log enabled and verifies:
 * 1. Write-scoped tool calls produce JSONL audit entries on disk
 * 2. Read-scoped tool calls (core group) are NOT logged
 * 3. memory://audit resource returns recent entries
 * 4. --audit-redact omits tool arguments from entries
 * 5. --audit-reads logs read-scoped tools with compact entries
 * 6. Audit entries include tokenEstimate > 0
 * 7. memory://audit resource includes summary block
 * 8. Audit log correctly ignores corrupted entries
 */

import { readFile, rm, appendFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'

import { test, expect } from './test-fixture.js'
import {
    startServer,
    stopServer,
    createClient,
    callToolRaw,
} from './helpers.js'
import type { Client } from '@modelcontextprotocol/client'

// [INTENT] Pre-start the 4 independent audit-server configurations concurrently in beforeAll
// so even single-worker runs pay only 1x startup latency while keeping every config isolated.
test.describe.configure({ mode: 'serial', timeout: 120_000 })

const AUDIT_FILTER = 'core,admin'

function auditPort(parallelIndex: number, offset: number): number {
    return 5130 + parallelIndex * 100 + offset
}

function auditLogPath(suffix: string): string {
    return join(tmpdir(), `mj-audit-e2e-${suffix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.jsonl`)
}

async function cleanupAuditFiles(logPath: string) {
    try {
        await rm(logPath, { force: true })
    } catch {
        // Ignore cleanup errors for missing files
    }
}

async function readAuditLogWithRetry(
    path: string,
    maxAttempts = 75,
    intervalMs = 100
): Promise<Array<Record<string, unknown>>> {
    for (let i = 0; i < maxAttempts; i++) {
        try {
            const content = await readFile(path, 'utf-8')
            const lines = content.trim().split('\n').filter(Boolean)
            if (lines.length > 0) {
                return lines.map((line) => JSON.parse(line) as Record<string, unknown>)
            }
        } catch {
            // File doesn't exist yet — keep trying
        }
        await delay(intervalMs)
    }
    throw new Error(`Audit log file ${path} not found or empty after ${maxAttempts * intervalMs}ms`)
}

interface AuditServerSlot {
    port: number
    logPath: string
    client?: Client
}

test.describe('Audit Log', () => {
    let defaultSlot: AuditServerSlot
    let writeSlot: AuditServerSlot
    let readsSlot: AuditServerSlot
    let corruptedSlot: AuditServerSlot

    test.beforeAll(async ({ baseURL: _baseURL }, testInfo) => {
        defaultSlot = { port: auditPort(testInfo.parallelIndex, 0), logPath: auditLogPath('default') }
        writeSlot = { port: auditPort(testInfo.parallelIndex, 1), logPath: auditLogPath('write') }
        readsSlot = { port: auditPort(testInfo.parallelIndex, 2), logPath: auditLogPath('reads') }
        corruptedSlot = { port: auditPort(testInfo.parallelIndex, 3), logPath: auditLogPath('corrupted') }

        await appendFile(corruptedSlot.logPath, '{"tool":"create_entry","category":"wri\n') // Incomplete
        await appendFile(
            corruptedSlot.logPath,
            '{"tool":"delete_entry","category":"write","success":true,"timestamp":"2023-10-10T10:00:00.000Z","durationMs":0,"args":{}}\n'
        )

        await Promise.all([
            startServer(defaultSlot.port, ['--audit-log', defaultSlot.logPath, '--tool-filter', AUDIT_FILTER], 'audit-default'),
            startServer(writeSlot.port, ['--audit-log', writeSlot.logPath, '--no-audit-redact', '--tool-filter', AUDIT_FILTER], 'audit-write'),
            startServer(readsSlot.port, ['--audit-log', readsSlot.logPath, '--audit-reads', '--tool-filter', AUDIT_FILTER], 'audit-reads'),
            startServer(corruptedSlot.port, ['--audit-log', corruptedSlot.logPath, '--tool-filter', AUDIT_FILTER], 'audit-corrupted'),
        ])

        const [defaultClient, writeClient, readsClient, corruptedClient] = await Promise.all([
            createClient(defaultSlot.port),
            createClient(writeSlot.port),
            createClient(readsSlot.port),
            createClient(corruptedSlot.port),
        ])
        defaultSlot.client = defaultClient
        writeSlot.client = writeClient
        readsSlot.client = readsClient
        corruptedSlot.client = corruptedClient
    })

    test.afterAll(async () => {
        const slots = [defaultSlot, writeSlot, readsSlot, corruptedSlot].filter(
            (slot): slot is AuditServerSlot => slot !== undefined
        )
        await Promise.allSettled(
            slots.map(async (slot) => {
                try {
                    if (slot.client) await slot.client.close()
                } finally {
                    await stopServer(slot.port)
                    await cleanupAuditFiles(slot.logPath)
                }
            })
        )
    })

    test.describe('Default redaction and memory://audit resource', () => {
        test.describe.configure({ mode: 'serial' })

        test('read-scoped tool calls are NOT logged', async () => {
            // Runs first before any write-scoped tool call so the log file stays absent
            const client = defaultSlot.client
            if (!client) throw new Error('Default audit client not initialized')
            await callToolRaw(client, 'get_recent_entries', { project_number: 1 })

            // Wait longer than the flush interval to confirm nothing is written
            await delay(1500)

            let fileExists: boolean
            try {
                await readFile(defaultSlot.logPath, 'utf-8')
                fileExists = true
            } catch {
                fileExists = false
            }
            expect(fileExists).toBe(false)
        })

        test('--audit-redact omits tool arguments from entries', async () => {
            const client = defaultSlot.client
            if (!client) throw new Error('Default audit client not initialized')
            await callToolRaw(client, 'create_entry', {
                project_number: 1,
                content: 'redact test entry',
            })

            const entries = await readAuditLogWithRetry(defaultSlot.logPath)
            expect(entries.length).toBeGreaterThanOrEqual(1)

            const entry = entries[entries.length - 1]
            expect(entry).toBeDefined()
            expect(entry?.tool).toBe('create_entry')
            expect(entry?.success).toBe(true)
            expect(entry?.args).toBeUndefined()
        })

        test('audit entries include tokenEstimate > 0', async () => {
            const client = defaultSlot.client
            if (!client) throw new Error('Default audit client not initialized')
            await callToolRaw(client, 'create_entry', {
                project_number: 1,
                content: 'tokens test entry',
            })

            const entries = await readAuditLogWithRetry(defaultSlot.logPath)
            expect(entries.length).toBeGreaterThanOrEqual(1)

            const entry = entries[entries.length - 1]
            expect(entry).toBeDefined()
            expect(entry?.tool).toBe('create_entry')
            expect(typeof entry?.tokenEstimate).toBe('number')
            expect(entry?.tokenEstimate as number).toBeGreaterThan(0)
        })

        test('memory://audit resource returns recent entries', async () => {
            const client = defaultSlot.client
            if (!client) throw new Error('Default audit client not initialized')
            const resource = await client.readResource({ uri: 'memory://audit' })
            expect(resource.contents).toBeDefined()
            expect(resource.contents.length).toBeGreaterThan(0)

            const text = (resource.contents[0] as { text: string }).text
            expect(text).toContain('audit_log:')
            expect(text).toContain('entries_shown:')
            expect(text).toMatch(/tool:\s*"?create_entry"?/)
        })

        test('memory://audit resource includes summary block', async () => {
            const client = defaultSlot.client
            if (!client) throw new Error('Default audit client not initialized')
            const resource = await client.readResource({ uri: 'memory://audit' })
            const text = (resource.contents[0] as { text: string }).text
            expect(text).toContain('session_summary:')
            expect(text).toContain('  total_tokens: ')
            expect(text).toContain('  total_duration_ms: ')
            expect(text).toContain('  error_count: ')
            expect(text).toMatch(/tool:\s*"?create_entry"?/)
        })
    })

    test('write-scoped tool calls produce audit entries', async () => {
        const client = writeSlot.client
        if (!client) throw new Error('Write audit client not initialized')

        await callToolRaw(client, 'create_entry', {
            project_number: 1,
            content: 'audit log test entry',
            tags: ['audit-test'],
        })

        const entries = await readAuditLogWithRetry(writeSlot.logPath)
        expect(entries.length).toBeGreaterThanOrEqual(1)

        const entry = entries[entries.length - 1]
        expect(entry).toBeDefined()
        expect(entry?.tool).toBe('create_entry')
        expect(entry?.category).toBe('write')
        expect(entry?.success).toBe(true)
        expect(typeof entry?.timestamp).toBe('string')
        expect(typeof entry?.durationMs).toBe('number')
        expect(entry?.args).toBeDefined()
    })

    test('--audit-reads logs read-scoped tools with compact entries', async () => {
        const client = readsSlot.client
        if (!client) throw new Error('Reads audit client not initialized')

        await callToolRaw(client, 'get_recent_entries', { project_number: 1 })

        const entries = await readAuditLogWithRetry(readsSlot.logPath)
        expect(entries.length).toBeGreaterThanOrEqual(1)

        const readEntry = entries.find((e) => e.tool === 'get_recent_entries')
        expect(readEntry).toBeDefined()
        expect(readEntry?.category).toBe('read')
        expect(readEntry?.success).toBe(true)
        expect(readEntry?.args).toBeUndefined()
        expect(readEntry?.user == null).toBe(true)
        expect(readEntry?.scopes).toEqual([])
    })

    test('audit log correctly ignores and recovers from corrupted entries', async () => {
        const activeClient = corruptedSlot.client
        if (!activeClient) throw new Error('Corrupted audit client not initialized')

        await callToolRaw(activeClient, 'create_entry', { project_number: 1, content: 'new valid' })

        let text = ''
        await expect
            .poll(
                async () => {
                    const resource = await activeClient.readResource({ uri: 'memory://audit' })
                    text = (resource.contents[0] as { text: string }).text
                    return text
                },
                { timeout: 5000, intervals: [100, 200, 250] }
            )
            .toMatch(/tool:\s*"?create_entry"?/)

        expect(text).toMatch(/tool:\s*"?delete_entry"?/)

        const rawFile = await readFile(corruptedSlot.logPath, 'utf-8')
        expect(rawFile).toContain('category":"wri')
        expect(rawFile).toContain('delete_entry')
        expect(rawFile).toContain('create_entry')
    })
})
