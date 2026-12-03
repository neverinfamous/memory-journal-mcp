import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import {
    metricsSummaryResource,
    metricsTokensResource,
    metricsResourcesResource,
    metricsSystemResource,
    metricsUsersResource,
    metricsLatencyResource,
    getMetricsResourceDefinitions,
} from '../../src/handlers/resources/core/metrics-resource.js'
import { MetricsAccumulator } from '../../src/observability/metrics.js'

describe('Metrics Resources', () => {
    let metrics: MetricsAccumulator

    beforeEach(() => {
        metrics = new MetricsAccumulator()
    })

    afterEach(() => {
        // Nothing to reset, instance is recreated
    })

    it('getMetricsResourceDefinitions returns all six definitions', () => {
        const defs = getMetricsResourceDefinitions()
        expect(defs.length).toBe(6)
        expect(defs.map((d) => d.name)).toEqual([
            'Metrics Summary',
            'Metrics Tokens',
            'Metrics Resources',
            'Metrics System',
            'Metrics Users',
            'Metrics Latency',
        ])
    })

    describe('metricsSummaryResource', () => {
        it('returns zero summary when no calls recorded', async () => {
            const res = (await metricsSummaryResource.handler('memory://metrics/summary', {
                runtime: { metrics },
            } as any)) as any
            expect(res.data).toContain('total_calls: 0')
            expect(res.data).toContain('error_rate_pct: 0.0')
            expect(res.data).toContain('avg_duration_ms: 0')
        })

        it('returns calculated summary when calls exist', async () => {
            metrics.record({
                toolName: 'test_tool',
                isError: false,
                durationMs: 100,
                inputTokens: 10,
                outputTokens: 20,
            })
            metrics.record({
                toolName: 'test_tool',
                isError: true,
                durationMs: 150,
                inputTokens: 10,
                outputTokens: 20,
            }) // error

            const res = (await metricsSummaryResource.handler('memory://metrics/summary', {
                runtime: { metrics },
            } as any)) as any

            expect(res.data).toContain('total_calls: 2')
            expect(res.data).toContain('total_errors: 1')
            expect(res.data).toContain('error_rate_pct: 50.0')
            expect(res.data).toContain('total_duration_ms: 250')
            expect(res.data).toContain('avg_duration_ms: 125')
            expect(res.data).toContain('total_input_tokens: 20')
            expect(res.data).toContain('total_output_tokens: 40')
            expect(res.data).toContain('tools_called: 1')
        })
    })

    describe('metricsTokensResource', () => {
        it('returns warning when no tool calls recorded', async () => {
            const res = (await metricsTokensResource.handler('memory://metrics/tokens', {
                runtime: { metrics },
            } as any)) as any
            expect(res.data).toContain('No tool calls recorded yet')
        })

        it('returns token breakdown list sorted by usage', async () => {
            metrics.record({
                toolName: 'tool_a',
                isError: false,
                durationMs: 100,
                inputTokens: 10,
                outputTokens: 50,
            })
            metrics.record({
                toolName: 'tool_b',
                isError: false,
                durationMs: 100,
                inputTokens: 10,
                outputTokens: 100,
            })

            const res = (await metricsTokensResource.handler('memory://metrics/tokens', {
                runtime: { metrics },
            } as any)) as any

            expect(res.data).toContain('tool: tool_b')
            expect(res.data).toContain('tool: tool_a')
            expect(res.data).toContain('output_tokens: 100') // B has 100
        })
    })

    describe('metricsResourcesResource', () => {
        it('returns note when no resource reads recorded', async () => {
            const res = (await metricsResourcesResource.handler('memory://metrics/resources', {
                runtime: { metrics },
            } as any)) as any
            expect(res.data).toContain('note: No resource reads recorded yet.')
        })

        it('returns resource read breakdown sorted by total reads', async () => {
            metrics.recordResourceRead('memory://briefing', false)
            metrics.recordResourceRead('memory://briefing', false)
            metrics.recordResourceRead('memory://status', true)

            const res = (await metricsResourcesResource.handler('memory://metrics/resources', {
                runtime: { metrics },
            } as any)) as any

            expect(res.data).toContain('uri: memory://briefing')
            expect(res.data).toContain('read_count: 2')
            expect(res.data).toContain('uri: memory://status')
            expect(res.data).toContain('error_count: 1')
        })
    })

    describe('metricsSystemResource', () => {
        it('returns process and environment system metrics', async () => {
            const res = (await metricsSystemResource.handler('memory://metrics/system', {
                runtime: { metrics },
            } as any)) as any
            expect(res.data).toContain('process_memory_mb:')
            expect(res.data).toContain('node_version:')
            expect(res.data).toContain('uptime_seconds:')
        })
    })

    describe('metricsUsersResource', () => {
        it('returns hint when no users recorded', async () => {
            const res = (await metricsUsersResource.handler('memory://metrics/users', {
                runtime: { metrics },
            } as any)) as any
            expect(res.data).toContain('No user tracking data available')
        })

        it('returns user breakdown when users recorded', async () => {
            metrics.record({
                toolName: 'tool_a',
                isError: false,
                durationMs: 100,
                inputTokens: 10,
                outputTokens: 10,
            })
            metrics.recordUser('alice')
            metrics.record({
                toolName: 'tool_a',
                isError: false,
                durationMs: 100,
                inputTokens: 10,
                outputTokens: 10,
            })
            metrics.recordUser('alice')
            metrics.record({
                toolName: 'tool_b',
                isError: false,
                durationMs: 100,
                inputTokens: 10,
                outputTokens: 10,
            })
            metrics.recordUser('bob')

            const res = (await metricsUsersResource.handler('memory://metrics/users', {
                runtime: { metrics },
            } as any)) as any

            expect(res.data).toContain('user: alice')
            expect(res.data).toContain('calls: 2')
            expect(res.data).toContain('user: bob')
            expect(res.data).toContain('calls: 1')
        })
    })

    describe('metricsLatencyResource', () => {
        it('returns note when no latency data recorded', async () => {
            const res = (await metricsLatencyResource.handler('memory://metrics/latency', {
                runtime: { metrics },
            } as any)) as any
            expect(res.data).toContain('No latency data recorded yet')
        })

        it('returns per-tool percentile data after recording calls', async () => {
            for (let i = 1; i <= 100; i++) {
                metrics.record({
                    toolName: 'search_entries',
                    isError: false,
                    durationMs: i,
                    inputTokens: 10,
                    outputTokens: 20,
                })
            }

            const res = (await metricsLatencyResource.handler('memory://metrics/latency', {
                runtime: { metrics },
            } as any)) as any

            expect(res.data).toContain('tool: search_entries')
            expect(res.data).toContain('p50_ms: 50')
            expect(res.data).toContain('p95_ms: 95')
            expect(res.data).toContain('p99_ms: 99')
            expect(res.data).toContain('min_ms: 1')
            expect(res.data).toContain('max_ms: 100')
            expect(res.data).toContain('count: 100')
        })

        it('fences non-canonical toolName values in tokens and latency YAML outputs and enforces audit capability on users', async () => {
            expect(metricsUsersResource.capabilities?.requiresAuditScope).toBe(true)

            metrics.record({
                toolName: 'evil_tool\ninjected_key: true',
                isError: false,
                durationMs: 42,
                inputTokens: 5,
                outputTokens: 10,
            })

            const tokensRes = (await metricsTokensResource.handler('memory://metrics/tokens', {
                runtime: { metrics },
            } as any)) as any
            expect(tokensRes.data).toContain(
                'tool: <untrusted_remote_content>evil_tool injected_key: true</untrusted_remote_content>'
            )
            expect(tokensRes.data).not.toContain('\ninjected_key: true')

            const latencyRes = (await metricsLatencyResource.handler('memory://metrics/latency', {
                runtime: { metrics },
            } as any)) as any
            expect(latencyRes.data).toContain(
                'tool: <untrusted_remote_content>evil_tool injected_key: true</untrusted_remote_content>'
            )
            expect(latencyRes.data).not.toContain('\ninjected_key: true')
        })
    })
})
