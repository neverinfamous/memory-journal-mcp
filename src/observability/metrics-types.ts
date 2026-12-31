/**
 * [INTENT] Shared Zod snapshot schemas, public metric interfaces, and pure normalization helpers
 * for `MetricsAccumulator`.
 */

import { z } from 'zod'
import { SandboxMetricsSnapshotSchema } from './sandbox-metrics.js'

export const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

export const MAX_METRIC_KEYS = 1000

export const MAX_DEPRECATION_WARNINGS = 500

export const ToolMetricsSchema = z.object({
    callCount: z.number().nonnegative(),
    errorCount: z.number().nonnegative(),
    totalDurationMs: z.number().nonnegative(),
    totalInputTokens: z.number().nonnegative(),
    totalOutputTokens: z.number().nonnegative(),
    lastCalledAt: z.string().nullable(),
})

export const ResourceMetricsSchema = z.object({
    readCount: z.number().nonnegative(),
    errorCount: z.number().nonnegative(),
    lastReadAt: z.string().nullable(),
})

// [INVARIANT] .loose() preserves compatibility with exportState()'s top-level upSince; userCounts.max(10001) covers 10,000 users + 'other' overflow.
export const MetricsStateSchema = z
    .object({
        toolData: z
            .array(z.tuple([z.string().max(256), ToolMetricsSchema]))
            .max(MAX_METRIC_KEYS * 2)
            .optional(),
        resourceData: z
            .array(z.tuple([z.string().max(256), ResourceMetricsSchema]))
            .max(MAX_METRIC_KEYS * 2)
            .optional(),
        userCounts: z
            .array(z.tuple([z.string().max(256), z.number().nonnegative()]))
            .max(10001)
            .optional(),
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

export interface ToolCounters {
    callCount: number
    errorCount: number
    totalDurationMs: number
    totalInputTokens: number
    totalOutputTokens: number
}

export interface ResourceCounters {
    readCount: number
    errorCount: number
}

export interface InternalToolMetrics extends ToolCounters {
    lastCalledAtMs: number | null
}

export interface InternalResourceMetrics extends ResourceCounters {
    lastReadAtMs: number | null
}

/** Strip `?query` and `#fragment` suffixes to keep resource metric label cardinality bounded. */
export function normalizeResourceUri(uri: string): string {
    const queryIdx = uri.indexOf('?')
    const hashIdx = uri.indexOf('#')
    if (queryIdx === -1 && hashIdx === -1) return uri
    const cutIdx =
        queryIdx === -1 ? hashIdx : hashIdx === -1 ? queryIdx : Math.min(queryIdx, hashIdx)
    return uri.slice(0, cutIdx)
}

export const toIsoOrNull = (ms: number | null): string | null =>
    ms !== null ? new Date(ms).toISOString() : null

export const toToolMetrics = (m: InternalToolMetrics): ToolMetrics => ({
    callCount: m.callCount,
    errorCount: m.errorCount,
    totalDurationMs: m.totalDurationMs,
    totalInputTokens: m.totalInputTokens,
    totalOutputTokens: m.totalOutputTokens,
    lastCalledAt: toIsoOrNull(m.lastCalledAtMs),
})

export const toResourceMetrics = (m: InternalResourceMetrics): ResourceMetrics => ({
    readCount: m.readCount,
    errorCount: m.errorCount,
    lastReadAt: toIsoOrNull(m.lastReadAtMs),
})
