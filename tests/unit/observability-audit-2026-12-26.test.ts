import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import * as crypto from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { MetricsAccumulator } from '../../src/observability/metrics.js'
import { AuditLogger } from '../../src/audit/audit-logger.js'
import { auditOperation } from '../../src/audit/interceptor.js'
import { serializeBoundedAuditEntry } from '../../src/audit/audit-entry-serializer.js'
import { inspectToolResult } from '../../src/audit/audit-result-inspector.js'
import {
    scrubAuditNode,
    scrubCliArgArray,
    type AuditNodeScrubOptions,
} from '../../src/audit/audit-arg-scrubber.js'
import type { AuditEntry } from '../../src/audit/types.js'

describe('observability audit 2026-12-26 regressions', () => {
    it('coalesces concurrent MetricsAccumulator.saveToFile calls in order', async () => {
        const tmpDir = path.join(os.tmpdir(), `mj-obs-audit-${crypto.randomUUID()}`)
        await fs.mkdir(tmpDir, { recursive: true })
        const filePath = path.join(tmpDir, 'metrics.json')
        try {
            const collector = new MetricsAccumulator()
            collector.record({ toolName: 'create_entry', durationMs: 10, inputTokens: 5, outputTokens: 5, isError: false })
            const firstSave = collector.saveToFile(filePath)
            collector.record({ toolName: 'create_entry', durationMs: 20, inputTokens: 10, outputTokens: 10, isError: false })
            const secondSave = collector.saveToFile(filePath)
            await Promise.all([firstSave, secondSave])

            const raw = await fs.readFile(filePath, 'utf8')
            const parsed = JSON.parse(raw) as { toolData?: [string, { callCount?: number }][] }
            const entry = parsed.toolData?.find(([k]) => k === 'create_entry')
            expect(entry?.[1]?.callCount).toBe(2)
        } finally {
            await fs.rm(tmpDir, { recursive: true, force: true })
        }
    })

    it('returns a null-prototype object from getUserBreakdown()', () => {
        const collector = new MetricsAccumulator()
        collector.recordUser('alice')
        collector.recordUser('__proto__')
        const breakdown = collector.getUserBreakdown()
        expect(Object.getPrototypeOf(breakdown)).toBeNull()
        expect(breakdown['alice']).toBe(1)
        expect(breakdown['__proto__']).toBeUndefined()
    })

    it('records non-zero tokenEstimate when auditOperation fn() throws', async () => {
        const logSpy = vi.fn()
        const fakeLogger = {
            config: { enabled: true, auditReads: true },
            log: logSpy,
        } as unknown as AuditLogger
        await expect(
            auditOperation(
                fakeLogger,
                'resource',
                'memory://test',
                async () => {
                    throw new Error('boom failure')
                }
            )
        ).rejects.toThrow('boom failure')

        expect(logSpy).toHaveBeenCalledTimes(1)
        const logged = logSpy.mock.calls[0]?.[0] as AuditEntry
        expect(logged.success).toBe(false)
        expect(logged.tokenEstimate).toBeGreaterThan(0)
    })

    it('caps oversized scope in serializeBoundedAuditEntry without dropping entry metadata', () => {
        const entry: AuditEntry = {
            timestamp: new Date().toISOString(),
            requestId: 'req-oversized-scope',
            sessionId: 'sess-123',
            tool: 'search_entries',
            category: 'read',
            scope: 'a'.repeat(500),
            user: 'tester',
            scopes: ['read'],
            durationMs: 5,
            tokenEstimate: 10,
            workspaceId: 'ws-1',
            projectNumber: 5,
            success: false,
            error: 'err',
            args: { big: 'x'.repeat(300_000) },
        }
        const parsed = JSON.parse(serializeBoundedAuditEntry(entry)) as AuditEntry
        expect(parsed.scope.length).toBe(128)
        expect(parsed.sessionId).toBe('sess-123')
        expect(parsed.workspaceId).toBe('ws-1')
        expect(parsed.projectNumber).toBe(5)
        expect(parsed.error).toBe('err')
    })

    it('extracts sandboxMetrics for aliased Code Mode tool names and survives throwing getters', () => {
        const result = {
            success: true,
            metrics: {
                wallTimeMs: 12,
                cpuTimeMs: 5,
                memoryUsedMb: 4,
                rpcCalls: 1,
                timedOut: false,
                workerRestarted: false,
            },
        }
        for (const name of ['mj_execute_code', 'execute_code', 'executeCode']) {
            const inspected = inspectToolResult(result, false, name)
            expect(inspected.sandboxMetrics).toBeDefined()
            expect(inspected.sandboxMetrics?.wallTimeMs).toBe(12)
        }

        const throwingResult: Record<string, unknown> = {}
        Object.defineProperty(throwingResult, 'success', {
            enumerable: true,
            get() {
                throw new Error('success getter exploded')
            },
        })
        expect(inspectToolResult(throwingResult, false, 'search_entries').success).toBe(true)
    })

    it('handles throwing getters (objects, errors, arrays) and truncates huge BigInt values', () => {
        const throwingObj: Record<string, unknown> = { ok: 'yes' }
        Object.defineProperty(throwingObj, 'badGetter', {
            enumerable: true,
            get() {
                throw new Error('getter exploded')
            },
        })
        Object.defineProperty(throwingObj, 'secretToken', {
            enumerable: true,
            get() {
                throw new Error('secret getter exploded')
            },
        })

        const scrubOptions: AuditNodeScrubOptions = {
            formatString: (s: string) => (s.length > 16 ? `${s.slice(0, 16)}...[truncated]` : s),
            formatKey: (k: string) => k,
            maxArrayItems: 50,
            maxObjectKeys: 50,
            maxTotalNodes: 250,
            maxDepth: 6,
        }
        const scrubbed = scrubAuditNode(throwingObj, 0, new WeakSet(), { count: 0 }, scrubOptions) as Record<string, unknown>
        expect(scrubbed['ok']).toBe('yes')
        expect(scrubbed['badGetter']).toBe('[Unserializable]')
        expect(scrubbed['secretToken']).toBe('[REDACTED]')

        const big = BigInt('9'.repeat(100))
        const scrubbedBig = scrubAuditNode(big, 0, new WeakSet(), { count: 0 }, scrubOptions)
        expect(scrubbedBig).toBe(`${'9'.repeat(16)}...[truncated]`)

        const badErr = new Error('hidden')
        Object.defineProperty(badErr, 'message', {
            get() {
                throw new Error('message getter exploded')
            },
        })
        expect(scrubAuditNode(badErr, 0, new WeakSet(), { count: 0 }, scrubOptions)).toBe('[Unserializable]')

        const badArr: unknown[] = ['ok']
        Object.defineProperty(badArr, 1, {
            enumerable: true,
            get() {
                throw new Error('array getter exploded')
            },
        })
        expect(scrubCliArgArray(badArr, 10, (el) => el)).toEqual(['ok', '[Unserializable]'])
    })
})
