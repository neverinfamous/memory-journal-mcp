/**
 * [INTENT]: Cohesive zero-migration Code Mode sandbox telemetry accumulator,
 * strict snapshot schema, and shared egress/parser sanitizer.
 *
 * [BOUNDARY]: Never trusts worker-supplied non-finite/negative values or extra
 * keys; reconstructs clean plain objects with strict numeric/boolean types.
 */

import { z } from 'zod'
import { isRecord } from '../utils/type-guards.js'

/** Sanitized sandbox execution metrics attached to `mj_execute_code` audit entries. */
export interface SandboxAuditMetrics {
    wallTimeMs: number
    cpuTimeMs: number
    memoryUsedMb: number
    rpcCalls?: number | undefined
    timedOut?: boolean | undefined
    workerRestarted?: boolean | undefined
}

/** Snapshot of cumulative Code Mode sandbox metrics persisted alongside Prometheus state. */
export interface SandboxMetricsSnapshot {
    executionsTotal: number
    cpuSecondsTotal: number
    memoryBytesLast: number
    timeoutsTotal: number
    workerRestartsTotal: number
    rpcCallsTotal: number
}

/** Strict Zod schema rejecting NaN, Infinity, negative numbers, and unknown keys. */
export const SandboxMetricsSnapshotSchema = z
    .object({
        executionsTotal: z.number().nonnegative(),
        cpuSecondsTotal: z.number().nonnegative(),
        memoryBytesLast: z.number().nonnegative(),
        timeoutsTotal: z.number().nonnegative(),
        workerRestartsTotal: z.number().nonnegative(),
        rpcCallsTotal: z.number().nonnegative(),
    })
    .strict()

function isNonNegativeFinite(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

/**
 * Validate and normalize an untrusted sandbox metrics object into a fresh plain record.
 * Returns `undefined` if required timing/memory fields are missing or invalid.
 */
export function sanitizeSandboxAuditMetrics(raw: unknown): SandboxAuditMetrics | undefined {
    if (!isRecord(raw)) return undefined
    const wallTimeMs = raw['wallTimeMs']
    const cpuTimeMs = raw['cpuTimeMs']
    const memoryUsedMb = raw['memoryUsedMb']
    if (
        !isNonNegativeFinite(wallTimeMs) ||
        !isNonNegativeFinite(cpuTimeMs) ||
        !isNonNegativeFinite(memoryUsedMb)
    ) {
        return undefined
    }
    const clean: SandboxAuditMetrics = { wallTimeMs, cpuTimeMs, memoryUsedMb }
    const rpcCalls = raw['rpcCalls']
    if (isNonNegativeFinite(rpcCalls)) clean.rpcCalls = rpcCalls
    if (typeof raw['timedOut'] === 'boolean') clean.timedOut = raw['timedOut']
    if (typeof raw['workerRestarted'] === 'boolean') clean.workerRestarted = raw['workerRestarted']
    return clean
}

/** Extract sanitized sandbox metrics from a `mj_execute_code` tool result payload. */
export function extractSandboxMetricsFromResult(result: unknown): SandboxAuditMetrics | undefined {
    if (!isRecord(result)) return undefined
    return sanitizeSandboxAuditMetrics(result['metrics'])
}

/** In-memory accumulator for host-authored Code Mode sandbox metrics. */
export class SandboxMetricsTracker {
    private executionsTotal = 0
    private cpuSecondsTotal = 0
    private memoryBytesLast = 0
    private timeoutsTotal = 0
    private workerRestartsTotal = 0
    private rpcCallsTotal = 0

    record(metrics: SandboxAuditMetrics): void {
        this.executionsTotal += 1
        if (Number.isFinite(metrics.cpuTimeMs) && metrics.cpuTimeMs >= 0) {
            this.cpuSecondsTotal += metrics.cpuTimeMs / 1000
        }
        if (Number.isFinite(metrics.memoryUsedMb) && metrics.memoryUsedMb >= 0) {
            this.memoryBytesLast = Math.round(metrics.memoryUsedMb * 1024 * 1024)
        }
        if (metrics.timedOut === true) this.timeoutsTotal += 1
        if (metrics.workerRestarted === true) this.workerRestartsTotal += 1
        if (metrics.rpcCalls !== undefined && Number.isFinite(metrics.rpcCalls) && metrics.rpcCalls >= 0) {
            this.rpcCallsTotal += metrics.rpcCalls
        }
    }

    getSnapshot(): SandboxMetricsSnapshot {
        return {
            executionsTotal: this.executionsTotal,
            cpuSecondsTotal: this.cpuSecondsTotal,
            memoryBytesLast: this.memoryBytesLast,
            timeoutsTotal: this.timeoutsTotal,
            workerRestartsTotal: this.workerRestartsTotal,
            rpcCallsTotal: this.rpcCallsTotal,
        }
    }

    mergeSnapshot(snapshot: SandboxMetricsSnapshot): void {
        this.executionsTotal += snapshot.executionsTotal
        this.cpuSecondsTotal += snapshot.cpuSecondsTotal
        if (snapshot.memoryBytesLast > 0) this.memoryBytesLast = snapshot.memoryBytesLast
        this.timeoutsTotal += snapshot.timeoutsTotal
        this.workerRestartsTotal += snapshot.workerRestartsTotal
        this.rpcCallsTotal += snapshot.rpcCallsTotal
    }

    reset(): void {
        this.executionsTotal = 0
        this.cpuSecondsTotal = 0
        this.memoryBytesLast = 0
        this.timeoutsTotal = 0
        this.workerRestartsTotal = 0
        this.rpcCallsTotal = 0
    }
}
