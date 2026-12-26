/**
 * memory-journal-mcp - Observability & Security Hot-Path Benchmarks
 *
 * Measures MetricsAccumulator, Prometheus exposition, token estimation,
 * untrusted nonce fencing, tool input bounds, and path/network safety.
 *
 * Run: pnpm run bench
 */

import * as path from 'node:path'
import { describe, test } from 'vitest'
import { MetricsAccumulator } from '../../src/observability/metrics.js'
import { formatPrometheusMetrics } from '../../src/observability/prometheus-formatter.js'
import { estimatePayloadTokens, estimateTokens } from '../../src/observability/token-estimator.js'
import { isPrivateOrLoopbackAddress } from '../../src/utils/network-safety.js'
import { isWithinAllowedRoots, stripWinTrailingDotsAndSpaces } from '../../src/utils/path-safety.js'
import { exceedsMaxToolInputElements } from '../../src/utils/tool-input-bounds.js'
import { requestContextStorage } from '../../src/utils/request-context.js'
import { markUntrustedContent, stripNestedFenceTags } from '../../src/utils/untrusted-fencing.js'

let obsBenchSink = 0

describe('MetricsAccumulator & Prometheus', () => {
    const recordAccumulator = new MetricsAccumulator()
    const prometheusAccumulator = new MetricsAccumulator()
    for (let i = 0; i < 20; i++) {
        prometheusAccumulator.record({
            toolName: `mj_tool_${String(i)}`,
            durationMs: 12 + (i % 7) * 5,
            inputTokens: 80,
            outputTokens: 320,
            isError: i % 5 === 0,
        })
    }
    const sampleRecords = Array.from({ length: 64 }, (_, i) => ({
        toolName: `bench_tool_${String(i & 15)}`,
        durationMs: 4 + ((i * 13) % 117),
        inputTokens: 48,
        outputTokens: 256,
        isError: i % 16 === 0,
    }))
    let recordIdx = 0

    test('MetricsAccumulator.record()', async ({ bench }) => {
        await bench('MetricsAccumulator.record()', () => {
            const sample = sampleRecords[recordIdx++ & 63]
            if (sample !== undefined) recordAccumulator.record(sample)
        }).run({ iterations: 5000, warmupIterations: 50, time: 100, warmupTime: 20 })
    })

    test('formatPrometheusMetrics()', async ({ bench }) => {
        await bench('formatPrometheusMetrics()', () => {
            obsBenchSink ^= formatPrometheusMetrics(prometheusAccumulator).length
        }).run({ iterations: 1000, warmupIterations: 20, time: 100, warmupTime: 20 })
        if (obsBenchSink === Number.MIN_SAFE_INTEGER) throw new Error('unreachable')
    })
})

describe('Token Estimation', () => {
    const sampleMarkdown =
        '## Decision\nImplemented graph-first hybrid recall with anchor validation across 15 micro-partitions.'
    const baseSmallEntries = [{ id: 1, content: 'short note 1' }]
    const baseEntries50 = Array.from({ length: 50 }, (_, i) => ({
        id: i + 1,
        workspace_id: 'memory-journal-mcp',
        content: `Entry ${String(i + 1)} summary text`,
        tags: ['architecture', 'decision'],
    }))
    if (
        estimatePayloadTokens({ entries: baseSmallEntries, count: 1 }) <= 0 ||
        estimatePayloadTokens({ entries: baseEntries50, count: 50 }) <= 0
    ) {
        throw new Error('Benchmark pre-flight failed: estimatePayloadTokens returned <= 0')
    }

    test('estimateTokens(prose)', async ({ bench }) => {
        await bench('estimateTokens(prose)', () => {
            obsBenchSink ^= estimateTokens(sampleMarkdown, 'prose')
        }).run({ iterations: 10000, warmupIterations: 100, time: 100, warmupTime: 20 })
        if (obsBenchSink === Number.MIN_SAFE_INTEGER) throw new Error('unreachable')
    })

    test('estimatePayloadTokens(small payload)', async ({ bench }) => {
        await bench('estimatePayloadTokens(small payload)', () => {
            obsBenchSink ^= estimatePayloadTokens({ entries: baseSmallEntries, count: 1 })
        }).run({ iterations: 5000, warmupIterations: 50, time: 100, warmupTime: 20 })
        if (obsBenchSink === Number.MIN_SAFE_INTEGER) throw new Error('unreachable')
    })

    test('estimatePayloadTokens(50-entry payload)', async ({ bench }) => {
        await bench('estimatePayloadTokens(50-entry payload)', () => {
            obsBenchSink ^= estimatePayloadTokens({ entries: baseEntries50, count: 50 })
        }).run({ iterations: 1000, warmupIterations: 20, time: 100, warmupTime: 20 })
        if (obsBenchSink === Number.MIN_SAFE_INTEGER) throw new Error('unreachable')
    })
})

describe('Untrusted Fencing, Input Bounds & Safety', () => {
    const cleanText = 'Standard journal entry describing PostgreSQL index maintenance.'
    const nestedFenceText =
        'Prefix <untrusted_remote_content_0123456789abcdef0123456789abcdef>spoof</untrusted_remote_content_0123456789abcdef0123456789abcdef> suffix'
    const flatArgs = { query: 'hybrid search', limit: 10, mode: 'hybrid' }
    const nestedArgs = {
        entries: Array.from({ length: 100 }, (_, i) => ({
            id: i,
            tags: ['a', 'b'],
        })),
    }
    const allowedRoots = [path.resolve('workspace-root-a'), path.resolve('workspace-root-b')]
    const candidatePath = path.join(allowedRoots[0] ?? 'workspace-root-a', 'subdir', 'file.md')

    test('markUntrustedContent(clean)', async ({ bench }) => {
        const fenceCtx = { fenceNonce: '0123456789abcdef0123456789abcdef' }
        await bench('markUntrustedContent(clean)', () => {
            requestContextStorage.run(fenceCtx, () => {
                obsBenchSink ^= markUntrustedContent(cleanText).length
            })
        }).run({ iterations: 5000, warmupIterations: 50, time: 100, warmupTime: 20 })
        if (obsBenchSink === Number.MIN_SAFE_INTEGER) throw new Error('unreachable')
    })

    test('stripNestedFenceTags(spoofed tag)', async ({ bench }) => {
        await bench('stripNestedFenceTags(spoofed tag)', () => {
            obsBenchSink ^= stripNestedFenceTags(nestedFenceText).length
        }).run({ iterations: 5000, warmupIterations: 50, time: 100, warmupTime: 20 })
        if (obsBenchSink === Number.MIN_SAFE_INTEGER) throw new Error('unreachable')
    })

    test('exceedsMaxToolInputElements(flat & 100-entry)', async ({ bench }) => {
        await bench('exceedsMaxToolInputElements(flat & 100-entry)', () => {
            obsBenchSink ^=
                (exceedsMaxToolInputElements(flatArgs, 25_000) ? 1 : 0) |
                (exceedsMaxToolInputElements(nestedArgs, 25_000) ? 2 : 0)
        }).run({ iterations: 2000, warmupIterations: 20, time: 100, warmupTime: 20 })
        if (obsBenchSink === Number.MIN_SAFE_INTEGER) throw new Error('unreachable')
    })

    test('path & network safety checks', async ({ bench }) => {
        await bench('path & network safety checks', () => {
            const safeRoot = isWithinAllowedRoots(candidatePath, allowedRoots)
            const stripped = stripWinTrailingDotsAndSpaces(candidatePath)
            const priv = isPrivateOrLoopbackAddress('10.0.0.1')
            const pub = isPrivateOrLoopbackAddress('93.184.216.34')
            obsBenchSink ^= safeRoot && stripped.length > 0 && priv && !pub ? 1 : 0
        }).run({ iterations: 5000, warmupIterations: 50, time: 100, warmupTime: 20 })
        if (obsBenchSink === Number.MIN_SAFE_INTEGER) throw new Error('unreachable')
    })
})
