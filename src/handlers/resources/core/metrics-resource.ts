/**
 * Metrics Resource Handlers
 *
 * Serves the six memory://metrics/* resources from
 * ServerRuntime.metrics. All payloads use YAML/key-value text
 * for token efficiency.
 *
 * Resources:
 *   memory://metrics/summary   — HIGH_PRIORITY   — aggregate call/error/token stats
 *   memory://metrics/tokens    — MEDIUM_PRIORITY — per-tool token usage breakdown
 *   memory://metrics/resources — MEDIUM_PRIORITY — per-resource read frequency breakdown
 *   memory://metrics/system    — MEDIUM_PRIORITY — process memory, uptime, Node version
 *   memory://metrics/users     — LOW_PRIORITY    — per-user call count breakdown
 *   memory://metrics/latency   — MEDIUM_PRIORITY — per-tool p50/p95/p99 latency percentiles
 */

import {
    withCacheHints,
    withPriority,
    ASSISTANT_FOCUSED,
} from '../../../utils/resource-annotations.js'
import { fenceNonCanonicalRefOrKey } from '../../../utils/security-utils.js'
import { sliceUntrustedInline } from '../uri-and-fencing.js'
import { ICON_ANALYTICS } from '../../../constants/icons.js'
import {
    parseAllowedResourceQuery,
    type InternalResourceDef,
    type ResourceContext,
    type ResourceResult,
} from '../shared.js'

const EMPTY_METRICS_QUERY_KEYS = new Set<string>()
const CANONICAL_RESOURCE_URI_RE = /^memory:\/\/[A-Za-z0-9_./-]+$/

function nowIso(): string {
    return new Date().toISOString()
}

export const metricsSummaryResource: InternalResourceDef = {
    uri: 'memory://metrics/summary',
    name: 'Metrics Summary',
    title: 'Tool Call Metrics Summary',
    description:
        'Aggregate metrics across all tool calls since server start. ' +
        'Includes total calls, errors, duration, and token estimates.',
    mimeType: 'text/plain',
    icons: [ICON_ANALYTICS],
    annotations: withCacheHints(0, 'none', withPriority(0.9, ASSISTANT_FOCUSED)),
    handler: (uri: string, ctx: ResourceContext): ResourceResult => {
        parseAllowedResourceQuery(uri, EMPTY_METRICS_QUERY_KEYS, 'memory://metrics/summary')
        const lastModified = nowIso()
        const s = ctx.runtime?.metrics.getSummary()

        if (!s) {
            return {
                data: 'metrics_summary:\n  error: Metrics not available\n',
                annotations: { lastModified },
            }
        }

        const errorRate =
            s.totalCalls > 0 ? ((s.totalErrors / s.totalCalls) * 100).toFixed(1) : '0.0'
        const avgDuration = s.totalCalls > 0 ? Math.round(s.totalDurationMs / s.totalCalls) : 0

        const text =
            `metrics_summary:\n` +
            `  up_since: ${s.upSince}\n` +
            `  as_of: ${lastModified}\n` +
            `  total_calls: ${String(s.totalCalls)}\n` +
            `  total_errors: ${String(s.totalErrors)}\n` +
            `  error_rate_pct: ${errorRate}\n` +
            `  total_duration_ms: ${String(s.totalDurationMs)}\n` +
            `  avg_duration_ms: ${String(avgDuration)}\n` +
            `  total_input_tokens: ${String(s.totalInputTokens)}\n` +
            `  total_output_tokens: ${String(s.totalOutputTokens)}\n` +
            `  total_resource_reads: ${String(s.totalResourceReads)}\n` +
            `  tools_called: ${String(Object.keys(s.toolBreakdown).length)}\n` +
            `  resources_read: ${String(Object.keys(s.resourceBreakdown).length)}\n`

        return { data: text, annotations: { lastModified } }
    },
}

export const metricsTokensResource: InternalResourceDef = {
    uri: 'memory://metrics/tokens',
    name: 'Metrics Tokens',
    title: 'Token Usage Breakdown by Tool',
    description:
        'Per-tool token usage breakdown sorted by total output tokens. ' +
        'Use this to identify which tools are consuming the most context window.',
    mimeType: 'text/plain',
    icons: [ICON_ANALYTICS],
    annotations: withCacheHints(0, 'none', withPriority(0.6, ASSISTANT_FOCUSED)),
    handler: (uri: string, ctx: ResourceContext): ResourceResult => {
        parseAllowedResourceQuery(uri, EMPTY_METRICS_QUERY_KEYS, 'memory://metrics/tokens')
        const lastModified = nowIso()
        const breakdown = ctx.runtime?.metrics.getTokenBreakdown() ?? []

        if (breakdown.length === 0) {
            return {
                data: `token_breakdown:\n  note: No tool calls recorded yet.\n  as_of: ${lastModified}\n`,
                annotations: { lastModified },
            }
        }

        const rows = breakdown
            .map(
                (t) =>
                    `  - tool: ${fenceNonCanonicalRefOrKey(t.toolName)}\n` +
                    `    calls: ${String(t.callCount)}\n` +
                    `    input_tokens: ${String(t.inputTokens)}\n` +
                    `    output_tokens: ${String(t.outputTokens)}\n` +
                    `    avg_output_tokens: ${String(t.avgOutputTokens)}`
            )
            .join('\n')

        const text = `token_breakdown:\n  as_of: ${lastModified}\n${rows}\n`

        return { data: text, annotations: { lastModified } }
    },
}

export const metricsResourcesResource: InternalResourceDef = {
    uri: 'memory://metrics/resources',
    name: 'Metrics Resources',
    title: 'Resource Read Frequency',
    description:
        'Per-resource read frequency breakdown sorted by total reads. ' +
        'Use this to identify which resources are accessed most often.',
    mimeType: 'text/plain',
    icons: [ICON_ANALYTICS],
    annotations: withCacheHints(0, 'none', withPriority(0.6, ASSISTANT_FOCUSED)),
    handler: (uri: string, ctx: ResourceContext): ResourceResult => {
        parseAllowedResourceQuery(uri, EMPTY_METRICS_QUERY_KEYS, 'memory://metrics/resources')
        const lastModified = nowIso()
        const breakdown = ctx.runtime?.metrics.getResourceBreakdown() ?? []

        if (breakdown.length === 0) {
            return {
                data: `resource_breakdown:\n  note: No resource reads recorded yet.\n  as_of: ${lastModified}\n`,
                annotations: { lastModified },
            }
        }

        const rows = breakdown
            .map((r) => {
                const safeUri = CANONICAL_RESOURCE_URI_RE.test(r.uri)
                    ? r.uri
                    : JSON.stringify(sliceUntrustedInline(r.uri, 256, '...'))
                return (
                    `  - uri: ${safeUri}\n` +
                    `    read_count: ${String(r.readCount)}\n` +
                    `    error_count: ${String(r.errorCount)}`
                )
            })
            .join('\n')

        const text = `resource_breakdown:\n  as_of: ${lastModified}\n${rows}\n`

        return { data: text, annotations: { lastModified } }
    },
}

export const metricsSystemResource: InternalResourceDef = {
    uri: 'memory://metrics/system',
    name: 'Metrics System',
    title: 'System Metrics',
    description:
        'Process-level system metrics: memory usage, uptime, Node.js version, and platform.',
    mimeType: 'text/plain',
    icons: [ICON_ANALYTICS],
    annotations: withCacheHints(0, 'none', withPriority(0.6, ASSISTANT_FOCUSED)),
    handler: (uri: string, ctx: ResourceContext): ResourceResult => {
        parseAllowedResourceQuery(uri, EMPTY_METRICS_QUERY_KEYS, 'memory://metrics/system')
        const lastModified = nowIso()
        const sys = ctx.runtime?.metrics.getSystemMetrics()

        if (!sys) {
            return {
                data: 'system_metrics:\n  error: Metrics not available\n',
                annotations: { lastModified },
            }
        }

        const text =
            `system_metrics:\n` +
            `  up_since: ${sys.upSince}\n` +
            `  uptime_seconds: ${String(sys.uptimeSeconds)}\n` +
            `  process_memory_mb: ${String(sys.processMemoryMb)}\n` +
            `  node_version: ${sys.nodeVersion}\n` +
            `  platform: ${sys.platform}\n` +
            `  as_of: ${lastModified}\n`

        return { data: text, annotations: { lastModified } }
    },
}

// [BOUNDARY] Only metrics resource gated by requiresAuditScope: true (protects per-user activity counts).
export const metricsUsersResource: InternalResourceDef = {
    uri: 'memory://metrics/users',
    name: 'Metrics Users',
    title: 'Per-User Call Counts',
    description:
        'Per-user tool call counts. Populated when user identifiers are provided ' +
        'via OAuth or request metadata. Returns empty breakdown when no user tracking configured.',
    mimeType: 'text/plain',
    icons: [ICON_ANALYTICS],
    annotations: withCacheHints(0, 'none', withPriority(0.4, ASSISTANT_FOCUSED)),
    capabilities: { requiresAuditScope: true },
    handler: (uri: string, ctx: ResourceContext): ResourceResult => {
        parseAllowedResourceQuery(uri, EMPTY_METRICS_QUERY_KEYS, 'memory://metrics/users')
        const lastModified = nowIso()
        const userBreakdown = ctx.runtime?.metrics.getUserBreakdown() ?? {}
        const users = Object.entries(userBreakdown)

        if (users.length === 0) {
            return {
                data:
                    `user_metrics:\n` +
                    `  note: No user tracking data available.\n` +
                    `  hint: User tracking activates when OAuth user identifiers are present.\n` +
                    `  as_of: ${lastModified}\n`,
                annotations: { lastModified },
            }
        }

        const sorted = users.sort(([, a], [, b]) => b - a)
        const rows = sorted
            .map(([user, count]) => {
                const safeUser = fenceNonCanonicalRefOrKey(user)
                return `  - user: ${safeUser}\n    calls: ${String(count)}`
            })
            .join('\n')

        const text = `user_metrics:\n  as_of: ${lastModified}\n${rows}\n`

        return { data: text, annotations: { lastModified } }
    },
}

export const metricsLatencyResource: InternalResourceDef = {
    uri: 'memory://metrics/latency',
    name: 'Metrics Latency',
    title: 'Latency Percentile Breakdown by Tool',
    description:
        'Per-tool latency percentiles (p50, p95, p99) with min/max bounds. ' +
        'Use this to identify tools with problematic tail latency.',
    mimeType: 'text/plain',
    icons: [ICON_ANALYTICS],
    annotations: withCacheHints(0, 'none', withPriority(0.6, ASSISTANT_FOCUSED)),
    handler: (uri: string, ctx: ResourceContext): ResourceResult => {
        parseAllowedResourceQuery(uri, EMPTY_METRICS_QUERY_KEYS, 'memory://metrics/latency')
        const lastModified = nowIso()
        const summary = ctx.runtime?.metrics.getLatencySummary() ?? []

        if (summary.length === 0) {
            return {
                data: `latency_percentiles:\n  note: No latency data recorded yet.\n  as_of: ${lastModified}\n`,
                annotations: { lastModified },
            }
        }

        const rows = summary
            .map(
                (t) =>
                    `  - tool: ${fenceNonCanonicalRefOrKey(t.toolName)}\n` +
                    `    count: ${String(t.count)}\n` +
                    `    p50_ms: ${String(t.p50Ms)}\n` +
                    `    p95_ms: ${String(t.p95Ms)}\n` +
                    `    p99_ms: ${String(t.p99Ms)}\n` +
                    `    min_ms: ${String(t.minMs)}\n` +
                    `    max_ms: ${String(t.maxMs)}`
            )
            .join('\n')

        const text = `latency_percentiles:\n  as_of: ${lastModified}\n${rows}\n`

        return { data: text, annotations: { lastModified } }
    },
}

export function getMetricsResourceDefinitions(): InternalResourceDef[] {
    return [
        metricsSummaryResource,
        metricsTokensResource,
        metricsResourcesResource,
        metricsSystemResource,
        metricsUsersResource,
        metricsLatencyResource,
    ]
}
