import { describe, expect, it } from 'vitest'
import {
    MetricsAccumulator,
    formatPrometheusMetrics,
    wrapWithMetrics,
} from '../../src/observability/index.js'
import {
    SandboxMetricsTracker,
    extractSandboxMetricsFromResult,
    sanitizeSandboxAuditMetrics,
} from '../../src/observability/sandbox-metrics.js'
import { serializeBoundedAuditEntry } from '../../src/audit/audit-entry-serializer.js'
import { parseAuditLine } from '../../src/audit/audit-line-parser.js'
import { sanitizeAuditEntryForEgress } from '../../src/audit/audit-resource.js'
import { inspectToolResult } from '../../src/audit/audit-result-inspector.js'
import type { AuditEntry } from '../../src/audit/types.js'

describe('Code Mode sandbox telemetry (zero-migration)', () => {
    it('sanitizes sandbox metrics and rejects invalid or non-finite values', () => {
        expect(sanitizeSandboxAuditMetrics(null)).toBeUndefined()
        expect(sanitizeSandboxAuditMetrics({ wallTimeMs: -1, cpuTimeMs: 0, memoryUsedMb: 0 })).toBeUndefined()
        expect(sanitizeSandboxAuditMetrics({ wallTimeMs: Number.NaN, cpuTimeMs: 0, memoryUsedMb: 0 })).toBeUndefined()
        expect(sanitizeSandboxAuditMetrics({ wallTimeMs: 10, cpuTimeMs: Number.POSITIVE_INFINITY, memoryUsedMb: 0 })).toBeUndefined()

        const clean = sanitizeSandboxAuditMetrics({
            wallTimeMs: 42,
            cpuTimeMs: 15,
            memoryUsedMb: 4,
            rpcCalls: 3,
            timedOut: false,
            workerRestarted: true,
            extraSecret: 'must-be-dropped',
            __proto__: { polluted: true },
        })
        expect(clean).toEqual({
            wallTimeMs: 42,
            cpuTimeMs: 15,
            memoryUsedMb: 4,
            rpcCalls: 3,
            timedOut: false,
            workerRestarted: true,
        })
        expect('extraSecret' in (clean ?? {})).toBe(false)
        expect(extractSandboxMetricsFromResult({ success: false, error: 'rate limit' })).toBeUndefined()
    })

    it('accumulates, persists, merges, and resets sandbox metrics with strict Zod validation', () => {
        const acc = new MetricsAccumulator()
        acc.recordSandboxExecution({
            wallTimeMs: 100,
            cpuTimeMs: 250,
            memoryUsedMb: 8,
            rpcCalls: 5,
            timedOut: false,
            workerRestarted: false,
        })
        acc.recordSandboxExecution({
            wallTimeMs: 30000,
            cpuTimeMs: 0,
            memoryUsedMb: 12,
            rpcCalls: 2,
            timedOut: true,
            workerRestarted: true,
        })

        expect(acc.getSandboxMetrics()).toEqual({
            executionsTotal: 2,
            cpuSecondsTotal: 0.25,
            memoryBytesLast: 12 * 1024 * 1024,
            timeoutsTotal: 1,
            workerRestartsTotal: 1,
            rpcCallsTotal: 7,
        })

        const exported = acc.exportState()
        const restored = new MetricsAccumulator()
        restored.importState(exported)
        expect(restored.getSandboxMetrics()).toEqual(acc.getSandboxMetrics())

        // Legacy snapshots without sandboxMetrics remain backward-compatible
        const legacy = new MetricsAccumulator()
        legacy.importState(JSON.stringify({ toolData: [], resourceData: [], userCounts: [] }))
        expect(legacy.getSandboxMetrics().executionsTotal).toBe(0)

        // Invalid snapshot with extra key or negative counter is rejected without mutating state
        const strictCheck = new MetricsAccumulator()
        strictCheck.importState(
            JSON.stringify({
                sandboxMetrics: {
                    executionsTotal: -5,
                    cpuSecondsTotal: 0,
                    memoryBytesLast: 0,
                    timeoutsTotal: 0,
                    workerRestartsTotal: 0,
                    rpcCallsTotal: 0,
                },
            })
        )
        expect(strictCheck.getSandboxMetrics().executionsTotal).toBe(0)

        const tracker = new SandboxMetricsTracker()
        tracker.record({ wallTimeMs: 1, cpuTimeMs: 10, memoryUsedMb: 1 })
        tracker.reset()
        expect(tracker.getSnapshot().executionsTotal).toBe(0)
    })

    it('emits all 6 always-on mcp_sandbox_* Prometheus metrics', () => {
        const acc = new MetricsAccumulator()
        const prom = formatPrometheusMetrics(acc)
        expect(prom).toContain('# TYPE mcp_sandbox_executions_total counter')
        expect(prom).toContain('mcp_sandbox_executions_total 0')
        expect(prom).toContain('# TYPE mcp_sandbox_cpu_seconds_total counter')
        expect(prom).toContain('mcp_sandbox_cpu_seconds_total 0')
        expect(prom).toContain('# TYPE mcp_sandbox_memory_bytes gauge')
        expect(prom).toContain('mcp_sandbox_memory_bytes 0')
        expect(prom).toContain('# TYPE mcp_sandbox_timeouts_total counter')
        expect(prom).toContain('mcp_sandbox_timeouts_total 0')
        expect(prom).toContain('# TYPE mcp_sandbox_worker_restarts_total counter')
        expect(prom).toContain('mcp_sandbox_worker_restarts_total 0')
        expect(prom).toContain('# TYPE mcp_sandbox_rpc_calls_total counter')
        expect(prom).toContain('mcp_sandbox_rpc_calls_total 0')
    })

    it('records sandbox metrics in wrapWithMetrics only for mj_execute_code', async () => {
        const acc = new MetricsAccumulator()
        const nonSandbox = wrapWithMetrics(
            'create_entry',
            () => Promise.resolve({ success: true, metrics: { wallTimeMs: 5, cpuTimeMs: 5, memoryUsedMb: 1 } }),
            acc
        )
        await nonSandbox({})
        expect(acc.getSandboxMetrics().executionsTotal).toBe(0)

        const sandbox = wrapWithMetrics(
            'mj_execute_code',
            () =>
                Promise.resolve({
                    success: true,
                    metrics: { wallTimeMs: 20, cpuTimeMs: 10, memoryUsedMb: 2, rpcCalls: 4, timedOut: false, workerRestarted: false },
                }),
            acc
        )
        await sandbox({ code: 'return 1' })
        expect(acc.getSandboxMetrics()).toEqual({
            executionsTotal: 1,
            cpuSecondsTotal: 0.01,
            memoryBytesLast: 2 * 1024 * 1024,
            timeoutsTotal: 0,
            workerRestartsTotal: 0,
            rpcCallsTotal: 4,
        })

        // Early-return error without metrics does not increment sandbox counter
        const earlyErr = wrapWithMetrics(
            'mj_execute_code',
            () => Promise.resolve({ success: false, error: 'Rate limit exceeded' }),
            acc
        )
        await earlyErr({ code: 'return 1' })
        expect(acc.getSandboxMetrics().executionsTotal).toBe(1)
    })

    it('preserves sanitized sandboxMetrics across AuditEntry serialization, parsing, and egress', () => {
        const inspected = inspectToolResult(
            {
                success: true,
                metrics: {
                    wallTimeMs: 35,
                    cpuTimeMs: 12,
                    memoryUsedMb: 3,
                    rpcCalls: 2,
                    timedOut: false,
                    workerRestarted: false,
                    extraField: 'drop-me',
                },
            },
            true,
            'mj_execute_code'
        )
        expect(inspected.sandboxMetrics).toEqual({
            wallTimeMs: 35,
            cpuTimeMs: 12,
            memoryUsedMb: 3,
            rpcCalls: 2,
            timedOut: false,
            workerRestarted: false,
        })

        const entry: AuditEntry = {
            timestamp: '2026-12-19T12:00:00.000Z',
            requestId: 'aud-test-1',
            tool: 'mj_execute_code',
            category: 'write',
            scope: 'write',
            user: null,
            scopes: [],
            durationMs: 35,
            success: true,
            tokenEstimate: 10,
            sandboxMetrics: inspected.sandboxMetrics,
        }
        const line = serializeBoundedAuditEntry(entry)
        const parsed = parseAuditLine(line)
        expect(parsed?.sandboxMetrics).toEqual(entry.sandboxMetrics)
        const egress = sanitizeAuditEntryForEgress(parsed!)
        expect(egress.sandboxMetrics).toEqual(entry.sandboxMetrics)
    })
})
