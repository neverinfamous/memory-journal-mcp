/**
 * In-memory, Map-based accumulator for tool call telemetry (managed per server via `ServerRuntime.metrics`).
 */

import { z } from 'zod'
import { LatencyTracker } from './latency-tracker.js'
import type { LatencyPercentiles } from './latency-tracker.js'
import { logger } from '../utils/logger.js'
import { createNullProtoRecord } from '../utils/type-guards.js'
import { readMetricsSnapshotFile, writeMetricsSnapshotFile } from './metrics-persistence.js'
import {
    SandboxMetricsSnapshotSchema,
    SandboxMetricsTracker,
    type SandboxAuditMetrics,
    type SandboxMetricsSnapshot,
} from './sandbox-metrics.js'

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

const ToolMetricsSchema = z.object({
    callCount: z.number().nonnegative(),
    errorCount: z.number().nonnegative(),
    totalDurationMs: z.number().nonnegative(),
    totalInputTokens: z.number().nonnegative(),
    totalOutputTokens: z.number().nonnegative(),
    lastCalledAt: z.string().nullable(),
})

const ResourceMetricsSchema = z.object({
    readCount: z.number().nonnegative(),
    errorCount: z.number().nonnegative(),
    lastReadAt: z.string().nullable(),
})

const MAX_METRIC_KEYS = 1000

const MetricsStateSchema = z
    .object({
        toolData: z.array(z.tuple([z.string().max(256), ToolMetricsSchema])).max(MAX_METRIC_KEYS * 2).optional(),
        resourceData: z.array(z.tuple([z.string().max(256), ResourceMetricsSchema])).max(MAX_METRIC_KEYS * 2).optional(),
        userCounts: z.array(z.tuple([z.string().max(256), z.number().nonnegative()])).max(10001).optional(),
        sandboxMetrics: SandboxMetricsSnapshotSchema.optional(),
    })
    .loose()

export interface ToolMetrics {
    callCount: number
    errorCount: number
    totalDurationMs: number
    totalInputTokens: number
    totalOutputTokens: number
    lastCalledAt: string | null
}

export interface ResourceMetrics {
    readCount: number
    errorCount: number
    lastReadAt: string | null
}

export interface MetricsSummary {
    totalCalls: number
    totalErrors: number
    totalDurationMs: number
    totalInputTokens: number
    totalOutputTokens: number
    totalResourceReads: number
    upSince: string
    toolBreakdown: Record<string, ToolMetrics>
    resourceBreakdown: Record<string, ResourceMetrics>
}

export interface SystemMetrics {
    upSince: string
    uptimeSeconds: number
    processMemoryMb: number
    nodeVersion: string
    platform: string
}

const MAX_DEPRECATION_WARNINGS = 500

function normalizeResourceUri(uri: string): string {
    const queryIdx = uri.indexOf('?')
    const hashIdx = uri.indexOf('#')
    if (queryIdx === -1 && hashIdx === -1) return uri
    const cutIdx =
        queryIdx === -1 ? hashIdx : hashIdx === -1 ? queryIdx : Math.min(queryIdx, hashIdx)
    return uri.slice(0, cutIdx)
}

export interface ToolCounters {
    callCount: number; errorCount: number; totalDurationMs: number; totalInputTokens: number; totalOutputTokens: number
}
export interface ResourceCounters { readCount: number; errorCount: number }
interface InternalToolMetrics extends ToolCounters { lastCalledAtMs: number | null }
interface InternalResourceMetrics extends ResourceCounters { lastReadAtMs: number | null }

const toIsoOrNull = (ms: number | null): string | null => (ms !== null ? new Date(ms).toISOString() : null)
const toToolMetrics = (m: InternalToolMetrics): ToolMetrics => ({
    callCount: m.callCount, errorCount: m.errorCount, totalDurationMs: m.totalDurationMs,
    totalInputTokens: m.totalInputTokens, totalOutputTokens: m.totalOutputTokens, lastCalledAt: toIsoOrNull(m.lastCalledAtMs),
})
const toResourceMetrics = (m: InternalResourceMetrics): ResourceMetrics => ({
    readCount: m.readCount, errorCount: m.errorCount, lastReadAt: toIsoOrNull(m.lastReadAtMs),
})

export class MetricsAccumulator {
    private readonly toolData = new Map<string, InternalToolMetrics>()
    private readonly resourceData = new Map<string, InternalResourceMetrics>()
    private readonly deprecationWarnings = new Set<string>()
    private readonly latencyTracker: LatencyTracker
    private readonly sandboxMetrics = new SandboxMetricsTracker()
    readonly upSince: string = new Date().toISOString()
    private readonly startTime: number = Date.now()

    constructor(maxLatencySamplesPerTool = 1000) {
        this.latencyTracker = new LatencyTracker(maxLatencySamplesPerTool)
    }

    /** Record a deprecation warning to be surfaced in the briefing. */
    recordDeprecationWarning(warning: string): void {
        if (
            this.deprecationWarnings.size >= MAX_DEPRECATION_WARNINGS &&
            !this.deprecationWarnings.has(warning)
        ) {
            return
        }
        this.deprecationWarnings.add(warning)
    }

    /** Retrieve active deprecation warnings. */
    getDeprecationWarnings(): string[] {
        return Array.from(this.deprecationWarnings)
    }

    /**
     * Record a single tool invocation result.
     */
    record(opts: {
        toolName: string
        durationMs: number
        inputTokens: number
        outputTokens: number
        isError: boolean
    }): void {
        let metricKey = opts.toolName
        let m = this.toolData.get(metricKey)
        if (m === undefined) {
            if (FORBIDDEN_KEYS.has(metricKey)) return
            if (metricKey.length > 256 || this.toolData.size >= MAX_METRIC_KEYS) {
                metricKey = 'other'
                m = this.toolData.get('other')
            }
            if (m === undefined) {
                m = {
                    callCount: 0, errorCount: 0, totalDurationMs: 0,
                    totalInputTokens: 0, totalOutputTokens: 0, lastCalledAtMs: null,
                }
                this.toolData.set(metricKey, m)
            }
        }

        const dMs = Number.isFinite(opts.durationMs) && opts.durationMs >= 0 ? opts.durationMs : 0
        const inTok = Number.isFinite(opts.inputTokens) && opts.inputTokens >= 0 ? opts.inputTokens : 0
        const outTok = Number.isFinite(opts.outputTokens) && opts.outputTokens >= 0 ? opts.outputTokens : 0
        m.callCount++; m.totalDurationMs += dMs; m.totalInputTokens += inTok; m.totalOutputTokens += outTok
        if (opts.isError) m.errorCount++
        m.lastCalledAtMs = Date.now()
        this.latencyTracker.record(metricKey, dMs)
    }

    /** Record a single resource read. */
    recordResourceRead(uri: string, isError = false): void {
        let metricUri = normalizeResourceUri(uri)
        let m = this.resourceData.get(metricUri)
        if (m === undefined) {
            if (FORBIDDEN_KEYS.has(metricUri)) return
            if (metricUri.length > 256 || this.resourceData.size >= MAX_METRIC_KEYS) {
                metricUri = 'other'
                m = this.resourceData.get('other')
            }
            if (m === undefined) {
                m = { readCount: 0, errorCount: 0, lastReadAtMs: null }
                this.resourceData.set(metricUri, m)
            }
        }

        m.readCount++
        if (isError) m.errorCount++
        m.lastReadAtMs = Date.now()
    }

    getAggregateTotals(): {
        totalCalls: number
        totalErrors: number
        totalDurationMs: number
        totalInputTokens: number
        totalOutputTokens: number
    } {
        let totalCalls = 0
        let totalErrors = 0
        let totalDurationMs = 0
        let totalInputTokens = 0
        let totalOutputTokens = 0
        for (const m of this.toolData.values()) {
            totalCalls += m.callCount
            totalErrors += m.errorCount
            totalDurationMs += m.totalDurationMs
            totalInputTokens += m.totalInputTokens
            totalOutputTokens += m.totalOutputTokens
        }
        return {
            totalCalls,
            totalErrors,
            totalDurationMs,
            totalInputTokens,
            totalOutputTokens,
        }
    }

    /** Zero-allocation read-only counter iteration for Prometheus scrapes (omits ISO timestamp formatting). */
    forEachToolCounters(cb: (toolName: string, data: Readonly<ToolCounters>) => void): void {
        this.toolData.forEach((data, toolName) => { cb(toolName, data) })
    }
    /** Zero-allocation read-only counter iteration for Prometheus scrapes (omits ISO timestamp formatting). */
    forEachResourceCounters(cb: (uri: string, data: Readonly<ResourceCounters>) => void): void {
        this.resourceData.forEach((data, uri) => { cb(uri, data) })
    }

    forEachUserCount(cb: (user: string, count: number) => void): void {
        this.userCounts.forEach((count, user) => {
            cb(user, count)
        })
    }

    /** Aggregate summary across all recorded tools and resources. */
    getSummary(): MetricsSummary {
        const totals = this.getAggregateTotals()
        let totalResourceReads = 0

        for (const m of this.resourceData.values()) {
            totalResourceReads += m.readCount
        }

        const toolBreakdown = createNullProtoRecord<ToolMetrics>()
        this.toolData.forEach((m, k) => {
            toolBreakdown[k] = toToolMetrics(m)
        })
        const resourceBreakdown = createNullProtoRecord<ResourceMetrics>()
        this.resourceData.forEach((m, k) => {
            resourceBreakdown[k] = toResourceMetrics(m)
        })

        return {
            ...totals,
            totalResourceReads,
            upSince: this.upSince,
            toolBreakdown,
            resourceBreakdown,
        }
    }

    /**
     * Per-tool token usage breakdown, sorted by total output tokens desc.
     */
    getTokenBreakdown(): {
        toolName: string
        inputTokens: number
        outputTokens: number
        callCount: number
        avgOutputTokens: number
    }[] {
        return Array.from(this.toolData.entries())
            .map(([toolName, m]) => ({
                toolName,
                inputTokens: m.totalInputTokens,
                outputTokens: m.totalOutputTokens,
                callCount: m.callCount,
                avgOutputTokens:
                    m.callCount > 0 ? Math.round(m.totalOutputTokens / m.callCount) : 0,
            }))
            .sort((a, b) => b.outputTokens - a.outputTokens)
    }

    /**
     * Per-resource read frequency breakdown, sorted by total reads desc.
     */
    getResourceBreakdown(): {
        uri: string
        readCount: number
        errorCount: number
        lastReadAt: string | null
    }[] {
        return Array.from(this.resourceData.entries())
            .map(([uri, m]) => ({
                uri,
                readCount: m.readCount,
                errorCount: m.errorCount,
                lastReadAt: toIsoOrNull(m.lastReadAtMs),
            }))
            .sort((a, b) => b.readCount - a.readCount)
    }

    /**
     * Per-user call counts, recorded by the observability interceptor from `getAuthContext()?.claims?.sub`.
     * When no user tracking is configured this returns an empty breakdown.
     */
    getUserBreakdown(): Record<string, number> {
        const out = createNullProtoRecord<number>()
        for (const [user, count] of this.userCounts) out[user] = count
        return out
    }

    private readonly userCounts = new Map<string, number>()
    private inFlightSave: Promise<void> | null = null
    private readonly pendingSavePaths = new Set<string>()

    /** Record host-sanitized Code Mode sandbox execution telemetry. */
    recordSandboxExecution(metrics: SandboxAuditMetrics): void {
        this.sandboxMetrics.record(metrics)
    }

    /** Snapshot cumulative Code Mode sandbox metrics. */
    getSandboxMetrics(): SandboxMetricsSnapshot {
        return this.sandboxMetrics.getSnapshot()
    }

    /**
     * Per-tool latency percentile summary, sorted by p99 descending.
     */
    getLatencySummary(): LatencyPercentiles[] {
        return this.latencyTracker.getLatencySummary()
    }

    recordUser(user: string): void {
        const existing = this.userCounts.get(user)
        if (existing !== undefined) {
            this.userCounts.set(user, existing + 1)
            return
        }
        if (FORBIDDEN_KEYS.has(user)) return
        const bucket = user.length > 256 || this.userCounts.size >= 10000 ? 'other' : user
        this.userCounts.set(bucket, (this.userCounts.get(bucket) ?? 0) + 1)
    }

    /** System-level metrics snapshot. */
    getSystemMetrics(): SystemMetrics {
        return {
            upSince: this.upSince,
            uptimeSeconds: Math.round((Date.now() - this.startTime) / 1000),
            processMemoryMb: Math.round(process.memoryUsage.rss() / (1024 * 1024)),
            nodeVersion: process.version,
            platform: process.platform,
        }
    }

    /**
     * Reset all accumulated data (primarily useful in tests).
     */
    reset(): void {
        this.toolData.clear()
        this.resourceData.clear()
        this.userCounts.clear()
        this.deprecationWarnings.clear()
        this.latencyTracker.reset()
        this.sandboxMetrics.reset()
    }

    /** Export the current metrics state as a JSON string. */
    exportState(): string {
        return JSON.stringify({
            toolData: Array.from(this.toolData.entries(), ([k, v]) => [k, toToolMetrics(v)]),
            resourceData: Array.from(this.resourceData.entries(), ([k, v]) => [k, toResourceMetrics(v)]),
            userCounts: Array.from(this.userCounts.entries()),
            sandboxMetrics: this.sandboxMetrics.getSnapshot(),
            upSince: this.upSince,
        })
    }

    private mergeToolMetrics(entries: [string, ToolMetrics][]): void {
        for (const [key, val] of entries) {
            if (FORBIDDEN_KEYS.has(key)) continue
            const metricKey =
                key.length > 256 || (!this.toolData.has(key) && this.toolData.size >= MAX_METRIC_KEYS)
                    ? 'other'
                    : key
            const existing = this.toolData.get(metricKey)
            const valMs = val.lastCalledAt !== null ? Date.parse(val.lastCalledAt) : null
            const safeValMs = valMs !== null && Number.isFinite(valMs) ? valMs : null
            if (!existing) {
                this.toolData.set(metricKey, {
                    callCount: val.callCount, errorCount: val.errorCount, totalDurationMs: val.totalDurationMs,
                    totalInputTokens: val.totalInputTokens, totalOutputTokens: val.totalOutputTokens, lastCalledAtMs: safeValMs,
                })
                continue
            }
            existing.callCount += val.callCount
            existing.errorCount += val.errorCount
            existing.totalDurationMs += val.totalDurationMs
            existing.totalInputTokens += val.totalInputTokens
            existing.totalOutputTokens += val.totalOutputTokens
            if (safeValMs !== null && (existing.lastCalledAtMs === null || safeValMs > existing.lastCalledAtMs)) {
                existing.lastCalledAtMs = safeValMs
            }
        }
    }

    private mergeResourceMetrics(entries: [string, ResourceMetrics][]): void {
        for (const [rawKey, val] of entries) {
            const key = normalizeResourceUri(rawKey)
            if (FORBIDDEN_KEYS.has(key)) continue
            const metricUri =
                key.length > 256 || (!this.resourceData.has(key) && this.resourceData.size >= MAX_METRIC_KEYS)
                    ? 'other'
                    : key
            const existing = this.resourceData.get(metricUri)
            const valMs = val.lastReadAt !== null ? Date.parse(val.lastReadAt) : null
            const safeValMs = valMs !== null && Number.isFinite(valMs) ? valMs : null
            if (!existing) {
                this.resourceData.set(metricUri, { readCount: val.readCount, errorCount: val.errorCount, lastReadAtMs: safeValMs })
                continue
            }
            existing.readCount += val.readCount
            existing.errorCount += val.errorCount
            if (safeValMs !== null && (existing.lastReadAtMs === null || safeValMs > existing.lastReadAtMs)) {
                existing.lastReadAtMs = safeValMs
            }
        }
    }

    /**
     * Import metrics state from a JSON string, merging with current state.
     * [INVARIANT] Best-effort non-throwing persistence: drops `FORBIDDEN_KEYS`, rejects keys `> 256` chars/oversized arrays via Zod returning `false`, buckets key-count overflow (`MAX_METRIC_KEYS` tools/resources, `10000` users) into `'other'`, and logs/swallows parse errors.
     */
    importState(jsonState: string): boolean {
        try {
            const rawParsed: unknown = JSON.parse(jsonState)
            const parsed = MetricsStateSchema.parse(rawParsed)
            if (parsed.toolData) this.mergeToolMetrics(parsed.toolData)
            if (parsed.resourceData) this.mergeResourceMetrics(parsed.resourceData)
            if (parsed.userCounts) {
                for (const [key, val] of parsed.userCounts) {
                    if (FORBIDDEN_KEYS.has(key)) continue
                    const userKey =
                        key.length > 256 || (!this.userCounts.has(key) && this.userCounts.size >= 10000)
                            ? 'other'
                            : key
                    this.userCounts.set(userKey, (this.userCounts.get(userKey) ?? 0) + val)
                }
            }
            if (parsed.sandboxMetrics) {
                this.sandboxMetrics.mergeSnapshot(parsed.sandboxMetrics)
            }
            return true
        } catch (error) {
            logger.error('Failed to import metrics state', { module: 'Metrics', error: String(error) })
            return false
        }
    }

    private async saveSnapshotSafe(path: string): Promise<void> {
        try { await writeMetricsSnapshotFile(path, this.exportState()); logger.debug('Metrics saved to disk', { module: 'Metrics', path }) }
        catch (error) { logger.error('Failed to save metrics to disk', { module: 'Metrics', error: String(error), path }) }
    }

    private async drainPendingSaves(): Promise<void> {
        const batch = [...this.pendingSavePaths]
        this.pendingSavePaths.clear()
        if (batch.length === 0) return
        await Promise.all(batch.map((p) => this.saveSnapshotSafe(p)))
        if (this.pendingSavePaths.size > 0) await this.drainPendingSaves()
    }

    /**
     * Save metrics atomically via temp file + rename (coalesced per path while in flight).
     * [INVARIANT] Best-effort non-throwing telemetry persistence: errors are logged and swallowed.
     */
    async saveToFile(path: string): Promise<void> {
        this.pendingSavePaths.add(path)
        if (this.inFlightSave !== null) return this.inFlightSave
        const loop = this.drainPendingSaves().finally(() => { this.inFlightSave = null })
        return (this.inFlightSave = loop)
    }

    /** Load metrics from disk asynchronously (best-effort, non-throwing). */
    async loadFromFile(path: string): Promise<void> {
        try {
            const data = await readMetricsSnapshotFile(path)
            if (data !== undefined && this.importState(data)) logger.info('Metrics loaded from disk', { module: 'Metrics', path })
        } catch (error: unknown) {
            logger.error('Failed to load metrics from disk', { module: 'Metrics', error: error instanceof Error ? error.message : String(error), path })
        }
    }
}
