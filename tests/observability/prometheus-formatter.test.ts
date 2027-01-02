import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest'
import { formatPrometheusMetrics } from '../../src/observability/prometheus-formatter.js'
import { MetricsAccumulator } from '../../src/observability/metrics.js'

describe('formatPrometheusMetrics', () => {
    let metrics: MetricsAccumulator

    beforeEach(() => {
        metrics = new MetricsAccumulator()
        vi.useFakeTimers()
        vi.setSystemTime(new Date('2026-06-06T12:00:00Z'))
    })

    afterEach(() => {
        vi.useRealTimers()
    })

    it('formats an empty metrics accumulator', () => {
        const output = formatPrometheusMetrics(metrics)

        expect(output).toContain('# HELP mcp_process_uptime_seconds')
        expect(output).toContain('# TYPE mcp_process_uptime_seconds gauge')
        expect(output).toContain('mcp_process_uptime_seconds')

        expect(output).toContain('# HELP mcp_process_memory_bytes')
        expect(output).toContain('# TYPE mcp_process_memory_bytes gauge')
        expect(output).toContain('mcp_process_memory_bytes')

        expect(output).toContain('# HELP mcp_tool_calls_total')
        expect(output).toContain('# TYPE mcp_tool_calls_total counter')

        expect(output).toContain('# HELP mcp_tool_errors_total')
        expect(output).toContain('# TYPE mcp_tool_errors_total counter')

        expect(output).toContain('# HELP mcp_tool_duration_seconds_total')
        expect(output).toContain('# TYPE mcp_tool_duration_seconds_total counter')
    })

    it('formats tool calls and latency metrics', () => {
        metrics.record({ toolName: 'create_entry', durationMs: 150, inputTokens: 50, outputTokens: 0, isError: false })
        metrics.record({ toolName: 'search_entries', durationMs: 45, inputTokens: 60, outputTokens: 0, isError: false })
        metrics.record({ toolName: 'search_entries', durationMs: 25, inputTokens: 10, outputTokens: 0, isError: true })

        const output = formatPrometheusMetrics(metrics)

        // Tool calls
        expect(output).toContain('mcp_tool_calls_by_name_total{tool="create_entry"} 1')
        expect(output).toContain('mcp_tool_calls_by_name_total{tool="search_entries"} 2')

        // Tool errors (aggregate + per-tool)
        expect(output).toContain('mcp_tool_errors_total 1')
        expect(output).toContain('mcp_tool_errors_by_name_total{tool="search_entries"} 1')
        expect(output).not.toContain('mcp_tool_errors_by_name_total{tool="create_entry"}')

        // Token estimates
        expect(output).toContain('mcp_tool_tokens_by_name_total{tool="create_entry",type="input"}')
        expect(output).toContain('mcp_tool_tokens_by_name_total{tool="create_entry",type="output"}')
        expect(output).toContain('mcp_tool_tokens_per_call{tool="create_entry"}')
        expect(output).toContain('mcp_tool_tokens_per_call{tool="search_entries"}')

        // Latency percentiles in MS
        expect(output).toContain('mcp_tool_latency_ms_p50{tool="create_entry"} 150')
        expect(output).toContain('mcp_tool_latency_ms_p95{tool="create_entry"} 150')
        expect(output).toContain('mcp_tool_latency_ms_p99{tool="create_entry"} 150')
    })

    it('escapes \\, ", and \\n while normalizing \\r and \\r\\n to \\n in label values', () => {
        metrics.recordUser('user\\1"line1\r\nline2\nline3\rend')
        const output = formatPrometheusMetrics(metrics, { includeUserBreakdown: true })

        expect(output).toContain(
            'mcp_user_calls_total{user="user\\\\1\\"line1\\nline2\\nline3\\nend"} 1'
        )
        expect(output).not.toContain('\\r')
    })

    it('formats resource read counters when resource reads are recorded', () => {
        metrics.recordResourceRead('memory://briefing')
        metrics.recordResourceRead('memory://briefing')
        metrics.recordResourceRead('memory://recent')

        const output = formatPrometheusMetrics(metrics)

        expect(output).toContain('# HELP mcp_resource_reads_total')
        expect(output).toContain('# TYPE mcp_resource_reads_total counter')
        expect(output).toContain('mcp_resource_reads_total{resource="memory://briefing"} 2')
        expect(output).toContain('mcp_resource_reads_total{resource="memory://recent"} 1')
    })

    it('omits empty metric families and query/fragment suffixes from resource labels', () => {
        const emptyOutput = formatPrometheusMetrics(metrics)
        const lines = emptyOutput.split('\n')
        for (let i = 0; i < lines.length; i++) {
            const line = lines[i] ?? ''
            if (line.startsWith('# TYPE ')) {
                const metricName = line.slice('# TYPE '.length).split(' ')[0] ?? ''
                const nextLine = lines[i + 1] ?? ''
                expect(nextLine.startsWith(metricName)).toBe(true)
            }
        }
        expect(emptyOutput).not.toContain('mcp_resource_reads_total')
        expect(emptyOutput).not.toContain('mcp_tool_calls_by_name_total')

        metrics.recordResourceRead('memory://agent-context/sample-repo?session_id=123#anchor')
        metrics.recordResourceRead('memory://agent-context/sample-repo?session_id=456')

        const normalizedOutput = formatPrometheusMetrics(metrics)
        expect(normalizedOutput).not.toContain('session_id=')
        expect(normalizedOutput).toContain(
            'mcp_resource_reads_total{resource="memory://agent-context/sample-repo"} 2'
        )
    })

    it('clamps negative numeric metric values to 0', () => {
        const totalsSpy = vi.spyOn(metrics, 'getAggregateTotals').mockReturnValue({
            totalCalls: -1,
            totalErrors: -2,
            totalDurationMs: -25,
            totalInputTokens: -10,
            totalOutputTokens: -5,
            totalResourceReads: 0,
        })
        try {
            const output = formatPrometheusMetrics(metrics)
            expect(output).toContain('mcp_tool_calls_total 0')
            expect(output).toContain('mcp_tool_errors_total 0')
            expect(output).toContain('mcp_tool_duration_seconds_total 0')
            expect(output).toContain('mcp_tool_input_tokens_total 0')
            expect(output).toContain('mcp_tool_output_tokens_total 0')
            expect(output).not.toMatch(/mcp_tool_\w+\s+-\d/)
        } finally {
            totalsSpy.mockRestore()
        }
    })
})
