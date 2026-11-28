/**
 * E2E Tests: Audit Log Rotation Stress Test
 */

import { stat, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { test, expect } from './test-fixture.js'
import {
    startServer,
    stopServer,
    createClient,
    callToolAndParse,
} from './helpers.js'
import type { Client } from '@modelcontextprotocol/client'

const AUDIT_PORT_BASE = 5140 + (Number(process.env.TEST_PARALLEL_INDEX || 0) * 100)
const AUDIT_FILTER = 'core'

function auditLogPath(suffix: string): string {
    return join(tmpdir(), `mj-audit-stress-${suffix}-${Date.now()}.jsonl`)
}

test.describe.configure({ mode: 'serial', timeout: 60000 })

test.describe('Audit Log Rotation Stress', () => {
    test('maintains 5 rotated files under high write throughput', async () => {
        const port = AUDIT_PORT_BASE + 1
        const logPath = auditLogPath('rotation-stress')

        // Max size 1024 bytes to force rapid rotation (must be >= 1024 per Zod schema)
        await startServer(
            port,
            ['--audit-log', logPath, '--audit-log-max-size', '1024', '--audit-reads'],
            'audit-rotation-stress'
        )

        let client: Client | undefined
        try {
            client = await createClient(port)

            const iterations = 40
            for (let i = 0; i < iterations; i++) {
                await callToolAndParse(client, 'test_simple', { message: `stress-${i}` })
            }

            const countRotatedFiles = async (): Promise<number> => {
                let count = 0
                for (let i = 1; i <= 6; i++) {
                    const rotatedPath = `${logPath}.${i}`
                    try {
                        const s = await stat(rotatedPath)
                        if (s.size > 0) {
                            count++
                            if (i > 5) {
                                throw new Error(`Rotation exceeded maximum limit, found ${rotatedPath}`)
                            }
                        }
                    } catch (err) {
                        if (err instanceof Error && err.message.startsWith('Rotation exceeded')) {
                            throw err
                        }
                    }
                }
                return count
            }

            await expect
                .poll(countRotatedFiles, { timeout: 5000, intervals: [100, 200, 250] })
                .toBeGreaterThanOrEqual(2)

            const rotatedCount = await countRotatedFiles()
            expect(rotatedCount).toBeLessThanOrEqual(5)
        } finally {
            try {
                if (client) await client.close()
            } finally {
                await stopServer(port)
            }

            await rm(logPath, { force: true }).catch(() => {})
            for (let i = 1; i <= 6; i++) {
                await rm(`${logPath}.${i}`, { force: true }).catch(() => {})
            }
        }
    })
})
