/**
 * Prometheus Metrics Formatter
 *
 * Formats MetricsAccumulator telemetry data into Prometheus exposition format (text/plain).
 * Complies with Prometheus 0.0.4 text format specification.
 * Zero external dependencies.
 */

import type { MetricsAccumulator } from './metrics.js'

const LABEL_ESCAPE_CHECK_RE = /[\\\n\r"]/
const LABEL_SANITIZE_CHECK_RE = /[^a-zA-Z0-9_]/

/**
 * Escapes characters for Prometheus 0.0.4 label values: \, ", and \n (\r / \r\n normalized to \n).
 */
function escapeLabelValue(value: string): string {
    if (!LABEL_ESCAPE_CHECK_RE.test(value)) return value
    return value.replace(/\\/g, '\\\\').replace(/\r\n?/g, '\\n').replace(/\n/g, '\\n').replace(/"/g, '\\"')
}

/**
 * Converts a string to a valid Prometheus 0.0.4 label name (`[a-zA-Z_][a-zA-Z0-9_]*`).
 * Replaces invalid characters with underscores and prefixes `_` if empty or digit-leading.
 */
function sanitizeLabelName(name: string): string {
    const sanitized = LABEL_SANITIZE_CHECK_RE.test(name)
        ? name.replace(/[^a-zA-Z0-9_]/g, '_')
        : name
    if (sanitized.length === 0) return '_'
    const first = sanitized.charCodeAt(0)
    return first >= 48 && first <= 57 ? `_${sanitized}` : sanitized
}

function formatSafeMetricValue(value: number): string {
    return Number.isFinite(value) && value >= 0 ? String(value) : '0'
}

function formatMetric(name: string, value: number, labels?: Record<string, string>): string {
    const safeVal = formatSafeMetricValue(value)
    if (!labels) return `${name} ${safeVal}`
    let labelPairs = ''
    for (const k in labels) {
        if (!Object.hasOwn(labels, k)) continue
        const pair = `${sanitizeLabelName(k)}="${escapeLabelValue(labels[k] ?? '')}"`
        labelPairs = labelPairs.length === 0 ? pair : `${labelPairs},${pair}`
    }
    return labelPairs.length === 0 ? `${name} ${safeVal}` : `${name}{${labelPairs}} ${safeVal}`
}

function formatMetricBlock(
    name: string,
    help: string,
    type: 'counter' | 'gauge' | 'summary',
    metrics: { value: number; labels?: Record<string, string> }[]
): string {
    if (metrics.length === 0) return ''

    let block = `# HELP ${name} ${help}\n`
    block += `# TYPE ${name} ${type}\n`
    
    for (const m of metrics) {
        block += formatMetric(name, m.value, m.labels) + '\n'
    }
    
    return block
}

function formatPreformattedBlock(
    name: string,
    help: string,
    type: 'counter' | 'gauge' | 'summary',
    lines: readonly string[]
): string {
    if (lines.length === 0) return ''
    return `# HELP ${name} ${help}\n# TYPE ${name} ${type}\n${lines.join('')}`
}

function buildToolAndTokenBlocks(metrics: MetricsAccumulator): string[] {
    const blocks: string[] = []
    const callsLines: string[] = []
    const tokensLines: string[] = []
    const errorsLines: string[] = []
    const avgLines: string[] = []

    metrics.forEachToolCounters((toolName, toolData) => {
        const escapedTool = escapeLabelValue(toolName)
        callsLines.push(`mcp_tool_calls_by_name_total{tool="${escapedTool}"} ${formatSafeMetricValue(toolData.callCount)}\n`)
        if (toolData.errorCount > 0) {
            errorsLines.push(`mcp_tool_errors_by_name_total{tool="${escapedTool}"} ${formatSafeMetricValue(toolData.errorCount)}\n`)
        }
        tokensLines.push(
            `mcp_tool_tokens_by_name_total{tool="${escapedTool}",type="input"} ${formatSafeMetricValue(toolData.totalInputTokens)}\n`,
            `mcp_tool_tokens_by_name_total{tool="${escapedTool}",type="output"} ${formatSafeMetricValue(toolData.totalOutputTokens)}\n`
        )
        if (toolData.callCount > 0) {
            const avg = Math.round((toolData.totalInputTokens + toolData.totalOutputTokens) / toolData.callCount)
            avgLines.push(`mcp_tool_tokens_per_call{tool="${escapedTool}"} ${formatSafeMetricValue(avg)}\n`)
        }
    })

    if (callsLines.length > 0) {
        blocks.push(
            formatPreformattedBlock(
                'mcp_tool_calls_by_name_total',
                'Total tool calls partitioned by tool name',
                'counter',
                callsLines
            )
        )
    }
    if (tokensLines.length > 0) {
        blocks.push(
            formatPreformattedBlock(
                'mcp_tool_tokens_by_name_total',
                'Total tokens partitioned by tool name and token type (input/output)',
                'counter',
                tokensLines
            )
        )
    }
    if (errorsLines.length > 0) {
        blocks.push(
            formatPreformattedBlock(
                'mcp_tool_errors_by_name_total',
                'Total tool errors partitioned by tool name',
                'counter',
                errorsLines
            )
        )
    }
    if (avgLines.length > 0) {
        blocks.push(
            formatPreformattedBlock(
                'mcp_tool_tokens_per_call',
                'Average total tokens per call partitioned by tool name',
                'gauge',
                avgLines
            )
        )
    }
    return blocks
}

function buildUserAndLatencyBlocks(
    metrics: MetricsAccumulator,
    latencySummary: ReturnType<MetricsAccumulator['getLatencySummary']>,
    includeUsers = false
): string[] {
    const blocks: string[] = []
    if (includeUsers) {
        const userLines: string[] = []
        metrics.forEachUserCount((user, count) => {
            userLines.push(`mcp_user_calls_total{user="${escapeLabelValue(user)}"} ${formatSafeMetricValue(count)}\n`)
        })
        if (userLines.length > 0) {
            blocks.push(
                formatPreformattedBlock(
                    'mcp_user_calls_total',
                    'Total tool calls partitioned by user',
                    'counter',
                    userLines
                )
            )
        }
    }

    const p50Lines: string[] = []
    const p95Lines: string[] = []
    const p99Lines: string[] = []

    for (const l of latencySummary) {
        const escapedTool = escapeLabelValue(l.toolName)
        p50Lines.push(`mcp_tool_latency_ms_p50{tool="${escapedTool}"} ${formatSafeMetricValue(l.p50Ms)}\n`)
        p95Lines.push(`mcp_tool_latency_ms_p95{tool="${escapedTool}"} ${formatSafeMetricValue(l.p95Ms)}\n`)
        p99Lines.push(`mcp_tool_latency_ms_p99{tool="${escapedTool}"} ${formatSafeMetricValue(l.p99Ms)}\n`)
    }

    if (p50Lines.length > 0) {
        blocks.push(
            formatPreformattedBlock('mcp_tool_latency_ms_p50', 'Median (p50) latency in milliseconds', 'gauge', p50Lines),
            formatPreformattedBlock('mcp_tool_latency_ms_p95', '95th percentile (p95) latency in milliseconds', 'gauge', p95Lines),
            formatPreformattedBlock('mcp_tool_latency_ms_p99', '99th percentile (p99) latency in milliseconds', 'gauge', p99Lines)
        )
    }
    return blocks
}

function formatScalarMetricBlock(
    name: string,
    help: string,
    type: 'counter' | 'gauge',
    value: number
): string {
    return `# HELP ${name} ${help}\n# TYPE ${name} ${type}\n${name} ${formatSafeMetricValue(value)}\n`
}

function buildSandboxMetricBlocks(metrics: MetricsAccumulator): string[] {
    const snap = metrics.getSandboxMetrics()
    return [
        formatScalarMetricBlock(
            'mcp_sandbox_executions_total',
            'Total number of Code Mode sandbox executions',
            'counter',
            snap.executionsTotal
        ),
        formatScalarMetricBlock(
            'mcp_sandbox_cpu_seconds_total',
            'Total CPU time consumed inside Code Mode sandboxes in seconds',
            'counter',
            snap.cpuSecondsTotal
        ),
        formatScalarMetricBlock(
            'mcp_sandbox_memory_bytes',
            'Last observed Code Mode sandbox RSS memory delta in bytes',
            'gauge',
            snap.memoryBytesLast
        ),
        formatScalarMetricBlock(
            'mcp_sandbox_timeouts_total',
            'Total Code Mode sandbox executions terminated by hard timeout',
            'counter',
            snap.timeoutsTotal
        ),
        formatScalarMetricBlock(
            'mcp_sandbox_worker_restarts_total',
            'Total Code Mode worker thread evictions and restarts',
            'counter',
            snap.workerRestartsTotal
        ),
        formatScalarMetricBlock(
            'mcp_sandbox_rpc_calls_total',
            'Total inner mj.* RPC calls dispatched from Code Mode sandboxes',
            'counter',
            snap.rpcCallsTotal
        ),
    ]
}

/**
 * Transforms all MetricsAccumulator state into Prometheus exposition format.
 * Returns a complete text/plain payload ready for HTTP transmission.
 * Per-user breakdowns (`mcp_user_calls_total`) are opt-in (`includeUserBreakdown` defaults to `false`).
 */
export function formatPrometheusMetrics(
    metrics: MetricsAccumulator,
    options?: { includeUserBreakdown?: boolean }
): string {
    const totals = metrics.getAggregateTotals()
    const system = metrics.getSystemMetrics()
    const includeUsers = options?.includeUserBreakdown === true

    const resourceLines: string[] = []
    metrics.forEachResourceCounters((uri, data) => {
        resourceLines.push(`mcp_resource_reads_total{resource="${escapeLabelValue(uri)}"} ${formatSafeMetricValue(data.readCount)}\n`)
    })

    const blocks: string[] = [
        formatMetricBlock(
            'mcp_server_info',
            'Constant 1 with labels providing identifying information about the server',
            'gauge',
            [{ value: 1, labels: { version: system.nodeVersion, platform: system.platform } }]
        ),
        formatScalarMetricBlock('mcp_tool_calls_total', 'Total number of tool invocations', 'counter', totals.totalCalls),
        formatScalarMetricBlock(
            'mcp_tool_errors_total',
            'Total number of tool invocations resulting in an error',
            'counter',
            totals.totalErrors
        ),
        formatScalarMetricBlock(
            'mcp_tool_duration_seconds_total',
            'Total duration of all tool invocations in seconds',
            'counter',
            totals.totalDurationMs / 1000
        ),
        formatScalarMetricBlock(
            'mcp_tool_input_tokens_total',
            'Total estimated input tokens across all tool invocations',
            'counter',
            totals.totalInputTokens
        ),
        formatScalarMetricBlock(
            'mcp_tool_output_tokens_total',
            'Total estimated output tokens across all tool invocations',
            'counter',
            totals.totalOutputTokens
        ),
        formatPreformattedBlock(
            'mcp_resource_reads_total',
            'Total number of MCP resource reads by URI',
            'counter',
            resourceLines
        ),
        formatScalarMetricBlock(
            'mcp_process_memory_bytes',
            'Process RSS memory usage in bytes',
            'gauge',
            system.processMemoryMb * 1024 * 1024
        ),
        formatScalarMetricBlock(
            'mcp_process_uptime_seconds',
            'Server process uptime in seconds',
            'gauge',
            system.uptimeSeconds
        ),
        ...buildSandboxMetricBlocks(metrics),
        ...buildToolAndTokenBlocks(metrics),
        ...buildUserAndLatencyBlocks(metrics, metrics.getLatencySummary(), includeUsers),
    ]

    const nonEmptyBlocks = blocks.filter((b) => b.length > 0)
    return nonEmptyBlocks.length > 0 ? nonEmptyBlocks.join('\n') : '\n'
}
