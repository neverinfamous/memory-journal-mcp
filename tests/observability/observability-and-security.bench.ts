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
import { markUntrustedContent, stripNestedFenceTags } from '../../src/utils/untrusted-fencing.js'

let obsBenchSink = 0

describe('MetricsAccumulator & Prometheus', () => {
    const accumulator = new MetricsAccumulator()
    for (let i = 0; i < 20; i++) {
        accumulator.record({
            toolName: `mj_tool_${String(i)}`,
            durationMs: 12,
            inputTokens: 80,
            outputTokens: 320,
            isError: i % 5 === 0,
        })
    }
    const sampleRecord = {
        toolName: 'search_entries',
        durationMs: 8,
        inputTokens: 48,
        outputTokens: 256,
        isError: false,
    }

    test('MetricsAccumulator.record()', async ({ bench }) => {
        await bench('MetricsAccumulator.record()', () => {
            accumulator.record(sampleRecord)
        }).run({ iterations: 5000, warmupIterations: 50, time: 100, warmupTime: 20 })
    })

    test('formatPrometheusMetrics()', async ({ bench }) => {
        await bench('formatPrometheusMetrics()', () => {
            obsBenchSink ^= formatPrometheusMetrics(accumulator).length
        }).run({ iterations: 1000, warmupIterations: 20, time: 100, warmupTime: 20 })
        if (obsBenchSink === Number.MIN_SAFE_INTEGER) throw new Error('unreachable')
    })
})

describe('Token Estimation', () => {
    const sampleMarkdown =
        '## Decision\nImplemented graph-first hybrid recall with anchor validation across 15 micro-partitions.'
    const smallPayload = { entries: [{ id: 1, content: 'short note' }], count: 1 }
    const entries50Payload = {
        entries: Array.from({ length: 50 }, (_, i) => ({
            id: i + 1,
            workspace_id: 'memory-journal-mcp',
            content: `Entry ${String(i + 1)} summary text`,
            tags: ['architecture', 'decision'],
        })),
        count: 50,
    }

    test('estimateTokens(prose)', async ({ bench }) => {
        await bench('estimateTokens(prose)', () => {
            obsBenchSink ^= estimateTokens(sampleMarkdown, 'prose')
        }).run({ iterations: 10000, warmupIterations: 100, time: 100, warmupTime: 20 })
        if (obsBenchSink === Number.MIN_SAFE_INTEGER) throw new Error('unreachable')
    })

    test('estimatePayloadTokens(small payload)', async ({ bench }) => {
        await bench('estimatePayloadTokens(small payload)', () => {
            obsBenchSink ^= estimatePayloadTokens(smallPayload)
        }).run({ iterations: 5000, warmupIterations: 50, time: 100, warmupTime: 20 })
        if (obsBenchSink === Number.MIN_SAFE_INTEGER) throw new Error('unreachable')
    })

    test('estimatePayloadTokens(50-entry payload)', async ({ bench }) => {
        await bench('estimatePayloadTokens(50-entry payload)', () => {
            obsBenchSink ^= estimatePayloadTokens(entries50Payload)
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
        await bench('markUntrustedContent(clean)', () => {
            obsBenchSink ^= markUntrustedContent(cleanText).length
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
            const pub = isPrivateOrLoopbackAddress('203.0.113.10')
            obsBenchSink ^= safeRoot && stripped.length > 0 && priv && !pub ? 1 : 0
        }).run({ iterations: 5000, warmupIterations: 50, time: 100, warmupTime: 20 })
        if (obsBenchSink === Number.MIN_SAFE_INTEGER) throw new Error('unreachable')
    })
})
