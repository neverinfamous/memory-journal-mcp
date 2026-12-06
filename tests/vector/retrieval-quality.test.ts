import { describe, it, expect, beforeAll } from 'vitest'
import type { JournalEntry } from '../../src/types/index.js'
import { formatEntryForEmbedding } from '../../src/vector/vector-search-manager/candidate-search.js'
import { embedEntriesWithChunkPooling } from '../../src/vector/vector-search-manager/chunk-pooling.js'
import { loadPipelineWithRetry } from '../../src/vector/vector-search-manager/lifecycle-helpers.js'
import {
    invokeSingleEmbeddingPipeline,
    isModelCachedOnDisk,
    loadTransformersModule,
    resolveEmbeddingCacheDir,
} from '../../src/vector/vector-search-manager/model-cache.js'

type QueryCategory = 'longTail' | 'shortPrecision' | 'codeAnchors' | 'sixChunkHead'

interface CorpusDoc {
    id: number
    entryType: JournalEntry['entryType']
    tags: string[]
    anchors: string[]
    content: string
}

interface EvalQuery {
    category: QueryCategory
    query: string
    expectedId: number
}

const LEAD_FILLER_A =
    'Weekly engineering session notes covering sprint backlog grooming, issue triage, release train scheduling, reviewer assignments, dependency updates, changelog formatting, and CI queue monitoring across core workspaces. '
const LEAD_FILLER_B =
    'Reviewed milestone checklists, merged routine lint cleanups, verified staging health dashboards, updated local developer setup instructions, and confirmed automated nightly snapshots completed cleanly. '

function makeLongTailDoc(id: number, tailFact: string): CorpusDoc {
    return {
        id,
        entryType: 'technical_note',
        tags: ['engineering', 'session-notes'],
        anchors: [],
        content:
            `# Session Log #${String(id)}\n\n` +
            LEAD_FILLER_A.repeat(5) +
            '\n\n' +
            LEAD_FILLER_B.repeat(5) +
            '\n\n## Final Root Cause & Resolution\n' +
            tailFact,
    }
}

function makeSixChunkHeadDoc(id: number, headConcept: string): CorpusDoc {
    const bodyNoise =
        'Operational telemetry rollout log: verified staging dashboards, updated alert routing labels, checked metric cardinality bounds, confirmed staging smoke tests passed, and archived temporary migration scratch notes for auditability. '
    return {
        id,
        entryType: 'project_decision',
        tags: ['architecture'],
        anchors: [],
        content: `${headConcept}\n\n${bodyNoise.repeat(16)}`,
    }
}

function makeDistractor(id: number, content: string, tags: string[]): CorpusDoc {
    return {
        id,
        entryType: 'technical_note',
        tags,
        anchors: [],
        content,
    }
}

const CORPUS: readonly CorpusDoc[] = [
    // Category 1: Long-entry tail sections (> 2,200 chars, shared tags so baseline cannot cheat on header tags)
    makeLongTailDoc(
        1,
        'Fixed SSRF vulnerability during OAuth PKCE token exchange by pinning resolved DNS IPv4/IPv6 addresses, disabling HTTP 302 redirects, and rejecting private RFC1918 and link-local CIDR ranges before opening sockets.'
    ),
    makeLongTailDoc(
        2,
        'Prevented WAL file bloat by running PRAGMA wal_checkpoint(TRUNCATE) inside maintenance and failing closed whenever the busy flag is non-zero before reclaiming disk pages via conditional VACUUM.'
    ),
    makeLongTailDoc(
        3,
        'Resolved Redis cluster MOVED slot migration timeouts by enabling RESP3 protocol negotiation, setting per-command socket timeouts to 1500ms, and jittering key TTL expiration to eliminate cache stampedes.'
    ),
    makeLongTailDoc(
        4,
        'Made Cloudflare Durable Object alarm handlers idempotent by persisting monotonic sequence tokens in transactional SQLite storage so retried alarm invocations never double-charge invoices.'
    ),
    makeLongTailDoc(
        5,
        'Unblocked Kubernetes node drain deadlocks by setting PodDisruptionBudget minAvailable to 1 on 3-replica stateless deployments and adding preStop sleep hooks for graceful Envoy endpoint deregistration.'
    ),
    makeLongTailDoc(
        6,
        'Eliminated Playwright E2E runner out-of-memory crashes by switching trace retention from always to retain-on-failure and bounding worker concurrency to PLAYWRIGHT_WORKERS=1 on CI.'
    ),
    makeLongTailDoc(
        7,
        'Hardened GraphQL persisted query cache invalidation by keying CDN surrogate keys on schema hash plus tenant ID and rejecting arbitrary ad-hoc query strings in production.'
    ),
    makeLongTailDoc(
        8,
        'Stabilized gRPC long-lived streaming connections across L4 load balancers by tuning HTTP/2 keepalive pings, respecting server GOAWAY frames, and adding exponential jittered reconnect backoff.'
    ),

    // Category 2: Short-entry precision (150–350 chars)
    {
        id: 9,
        entryType: 'bug_fix',
        tags: ['unicode', 'truncation'],
        anchors: [],
        content: 'Fixed UTF-16 surrogate pair splitting in string truncation by checking for dangling high surrogates (0xD800–0xDBFF) at the slice boundary before appending an ellipsis.',
    },
    {
        id: 10,
        entryType: 'project_decision',
        tags: ['passkeys', 'webauthn'],
        anchors: [],
        content: 'Adopted WebAuthn passkeys with resident discoverable credentials and strict origin + RP ID verification to replace legacy SMS one-time password MFA.',
    },
    {
        id: 11,
        entryType: 'bug_fix',
        tags: ['docker', 'buildkit'],
        anchors: [],
        content: 'Cut Alpine Docker image size by 65% using BuildKit multi-stage builds, pnpm prune --prod, and cache mounts so devDependencies never ship in the runtime layer.',
    },
    {
        id: 12,
        entryType: 'technical_note',
        tags: ['css', 'tailwind'],
        anchors: [],
        content: 'Migrated Tailwind CSS v3 javascript config to CSS-first @theme design tokens and OKLCH color variables for consistent dark mode contrast ratios.',
    },
    {
        id: 13,
        entryType: 'bug_fix',
        tags: ['zod', 'validation'],
        anchors: [],
        content: 'Replaced throwing Zod transform callbacks with z.superRefine issue emission so malformed MCP tool arguments return structured VALIDATION_ERROR payloads instead of unhandled exceptions.',
    },
    {
        id: 14,
        entryType: 'project_decision',
        tags: ['metrics', 'prometheus'],
        anchors: [],
        content: 'Bound Prometheus metric label cardinality by mapping dynamic error strings and user IDs into a fixed enum of status codes before exporting /metrics.',
    },

    // Category 3: Code identifiers + file anchors (shared tags + generic prose disambiguated by [Anchors: ...])
    {
        id: 15,
        entryType: 'technical_note',
        tags: ['refactor'],
        anchors: ['src/database/sqlite-adapter/backup-schema-guard.ts', 'src/database/sqlite-adapter/backup-ddl-validators.ts'],
        content: 'Tightened strict allowlist validation and error reporting paths during module hardening pass with regression unit coverage.',
    },
    {
        id: 16,
        entryType: 'technical_note',
        tags: ['refactor'],
        anchors: ['src/auth/pkce-token-verifier.ts', 'src/auth/jwks-key-rotator.ts'],
        content: 'Tightened strict allowlist validation and error reporting paths during module hardening pass with regression unit coverage.',
    },
    {
        id: 17,
        entryType: 'technical_note',
        tags: ['refactor'],
        anchors: ['src/observability/otel-span-exporter.ts', 'src/observability/genai-semantic-attrs.ts'],
        content: 'Tightened strict allowlist validation and error reporting paths during module hardening pass with regression unit coverage.',
    },
    {
        id: 18,
        entryType: 'technical_note',
        tags: ['refactor'],
        anchors: ['src/billing/stripe-webhook-idempotency.ts'],
        content: 'Tightened strict allowlist validation and error reporting paths during module hardening pass with regression unit coverage.',
    },
    {
        id: 19,
        entryType: 'technical_note',
        tags: ['refactor'],
        anchors: ['src/scheduler/cron-jitter-planner.ts'],
        content: 'Tightened strict allowlist validation and error reporting paths during module hardening pass with regression unit coverage.',
    },
    {
        id: 20,
        entryType: 'technical_note',
        tags: ['refactor'],
        anchors: ['src/vector/vector-search-manager/chunk-pooling.ts'],
        content: 'Tightened strict allowlist validation and error reporting paths during module hardening pass with regression unit coverage.',
    },

    // Category 4: 6-chunk mean-pooling dilution stress tests (distinct primary concept in chunk 1)
    makeSixChunkHeadDoc(
        21,
        'Enforced PostgreSQL Row-Level Security (RLS) tenant isolation policies with FORCE ROW LEVEL SECURITY and session-scoped app.tenant_id GUC checks on every multi-tenant table.'
    ),
    makeSixChunkHeadDoc(
        22,
        'Configured ProxySQL read/write query routing rules across InnoDB Cluster hostgroups with causal read GTID tracking and connection multiplexing.'
    ),
    makeSixChunkHeadDoc(
        23,
        'Improved Core Web Vitals Interaction to Next Paint (INP) under 200ms by breaking up long main-thread hydration tasks with scheduler.yield and deferring third-party analytics scripts.'
    ),
    makeSixChunkHeadDoc(
        24,
        'Hardened local commit orchestration to block staging scratch artifacts, private secrets files, and raw git commit bypasses while attaching structured History trailers.'
    ),

    // Category 5: 16 topical distractors (realistic corpus noise across overlapping domains)
    makeDistractor(25, 'Updated OAuth login button styling and session cookie SameSite attributes for web clients.', ['auth', 'frontend']),
    makeDistractor(26, 'Documented SQLite foreign key cascade rules and composite index column ordering for analytics queries.', ['sqlite', 'schema']),
    makeDistractor(27, 'Benchmarked Redis hash vs string memory footprint for user preference caching.', ['redis', 'perf']),
    makeDistractor(28, 'Added Cloudflare KV namespace bindings and wrangler preview environment configuration.', ['cloudflare', 'deploy']),
    makeDistractor(29, 'Tuned Kubernetes HorizontalPodAutoscaler CPU target utilization and readiness probe intervals.', ['kubernetes', 'ops']),
    makeDistractor(30, 'Added Playwright visual regression screenshot snapshots for dark mode navigation bar.', ['playwright', 'ui']),
    makeDistractor(31, 'Generated TypeScript client types from GraphQL SDL schema using codegen plugins.', ['graphql', 'tooling']),
    makeDistractor(32, 'Configured protobuf linter rules and buf breaking-change checks in CI for gRPC services.', ['grpc', 'ci']),
    makeDistractor(33, 'Reviewed PostgreSQL autovacuum scale factor settings and bloat monitoring queries.', ['postgres', 'ops']),
    makeDistractor(34, 'Audited MySQL slow query log digest and composite covering indexes on reporting tables.', ['mysql', 'perf']),
    makeDistractor(35, 'Updated sitemap XML generator and canonical meta tags for blog articles.', ['seo', 'content']),
    makeDistractor(36, 'Cleaned up stale feature branches and updated branch protection rules in repository settings.', ['git', 'maintenance']),
    makeDistractor(37, 'Refactored Vitest fixture cleanup helpers to use os.tmpdir() with crypto.randomUUID().', ['testing', 'refactor']),
    makeDistractor(38, 'Standardized structured JSON logging fields and redaction patterns for API gateways.', ['observability', 'security']),
    makeDistractor(39, 'Documented Stripe test-mode sandbox webhook CLI forwarding for local development.', ['payments', 'docs']),
    makeDistractor(40, 'Added ESLint max-lines and strict-boolean-expressions checks across monorepo packages.', ['lint', 'typescript']),
]

const EVAL_QUERIES: readonly EvalQuery[] = [
    // Long-entry tail queries
    { category: 'longTail', query: 'SSRF DNS pinning private CIDR redirects during OAuth PKCE', expectedId: 1 },
    { category: 'longTail', query: 'SQLite WAL checkpoint truncate busy flag vacuum disk reclamation', expectedId: 2 },
    { category: 'longTail', query: 'Redis cluster MOVED slot migration timeout RESP3 cache stampede', expectedId: 3 },
    { category: 'longTail', query: 'Cloudflare Durable Object alarm idempotency monotonic invoice charging', expectedId: 4 },
    { category: 'longTail', query: 'Kubernetes PodDisruptionBudget node drain deadlock Envoy preStop', expectedId: 5 },
    { category: 'longTail', query: 'Playwright E2E out of memory trace retain-on-failure worker concurrency', expectedId: 6 },
    { category: 'longTail', query: 'GraphQL persisted query CDN surrogate key invalidation schema hash', expectedId: 7 },
    { category: 'longTail', query: 'gRPC HTTP/2 keepalive GOAWAY reconnect backoff load balancer', expectedId: 8 },

    // Short-entry precision queries
    { category: 'shortPrecision', query: 'UTF-16 surrogate pair boundary splitting truncation ellipsis', expectedId: 9 },
    { category: 'shortPrecision', query: 'WebAuthn passkeys discoverable credentials replacing SMS MFA', expectedId: 10 },
    { category: 'shortPrecision', query: 'Docker BuildKit multi-stage Alpine image size pnpm prune', expectedId: 11 },
    { category: 'shortPrecision', query: 'Tailwind CSS v4 @theme OKLCH dark mode design tokens', expectedId: 12 },
    { category: 'shortPrecision', query: 'Zod superRefine validation error instead of throwing in transform', expectedId: 13 },
    { category: 'shortPrecision', query: 'Prometheus metric label cardinality enum bounding /metrics', expectedId: 14 },

    // Code identifiers + file anchors queries
    { category: 'codeAnchors', query: 'backup-schema-guard.ts backup-ddl-validators.ts sqlite backup validation', expectedId: 15 },
    { category: 'codeAnchors', query: 'pkce-token-verifier.ts jwks-key-rotator.ts auth token verification', expectedId: 16 },
    { category: 'codeAnchors', query: 'otel-span-exporter.ts genai-semantic-attrs.ts observability exporter', expectedId: 17 },
    { category: 'codeAnchors', query: 'stripe-webhook-idempotency.ts billing webhook validation', expectedId: 18 },
    { category: 'codeAnchors', query: 'cron-jitter-planner.ts scheduler hardening', expectedId: 19 },
    { category: 'codeAnchors', query: 'chunk-pooling.ts vector search manager hardening', expectedId: 20 },

    // 6-chunk head-concept dilution queries
    { category: 'sixChunkHead', query: 'PostgreSQL Row-Level Security RLS tenant isolation app.tenant_id', expectedId: 21 },
    { category: 'sixChunkHead', query: 'ProxySQL InnoDB Cluster hostgroups GTID connection multiplexing', expectedId: 22 },
    { category: 'sixChunkHead', query: 'Core Web Vitals INP scheduler.yield main-thread hydration', expectedId: 23 },
    { category: 'sixChunkHead', query: 'commit orchestration blocking scratch secrets History trailers', expectedId: 24 },
]

function toJournalEntry(doc: CorpusDoc): JournalEntry {
    return {
        id: doc.id,
        entryType: doc.entryType,
        content: doc.content,
        timestamp: '2026-12-03T00:00:00.000Z',
        isPersonal: false,
        tags: doc.tags,
    }
}

function cosineSimilarity(a: Float32Array, b: Float32Array): number {
    let dot = 0
    let normA = 0
    let normB = 0
    for (let i = 0; i < a.length; i++) {
        const av = a[i] ?? 0
        const bv = b[i] ?? 0
        dot += av * bv
        normA += av * av
        normB += bv * bv
    }
    const denom = Math.sqrt(normA) * Math.sqrt(normB)
    return denom > 0 ? dot / denom : 0
}

interface CategoryRecall {
    recallAt1: number
    recallAt5: number
    recallAt10: number
    total: number
}

interface RecallMetrics {
    recallAt1: number
    recallAt5: number
    recallAt10: number
    byCategory: Record<QueryCategory, CategoryRecall>
}

function evaluateRecall(
    docVectors: ReadonlyMap<number, Float32Array>,
    queryVectors: readonly { evalQ: EvalQuery; vec: Float32Array }[]
): RecallMetrics {
    let hits1 = 0
    let hits5 = 0
    let hits10 = 0
    const counts: Record<QueryCategory, { h1: number; h5: number; h10: number; total: number }> = {
        longTail: { h1: 0, h5: 0, h10: 0, total: 0 },
        shortPrecision: { h1: 0, h5: 0, h10: 0, total: 0 },
        codeAnchors: { h1: 0, h5: 0, h10: 0, total: 0 },
        sixChunkHead: { h1: 0, h5: 0, h10: 0, total: 0 },
    }

    for (const { evalQ, vec } of queryVectors) {
        const scored: Array<{ id: number; sim: number }> = []
        for (const [id, docVec] of docVectors.entries()) {
            scored.push({ id, sim: cosineSimilarity(vec, docVec) })
        }
        scored.sort((a, b) => b.sim - a.sim || a.id - b.id)
        const rankIdx = scored.findIndex((s) => s.id === evalQ.expectedId)
        const cat = counts[evalQ.category]
        cat.total += 1
        if (rankIdx === 0) {
            hits1 += 1
            cat.h1 += 1
        }
        if (rankIdx !== -1 && rankIdx < 5) {
            hits5 += 1
            cat.h5 += 1
        }
        if (rankIdx !== -1 && rankIdx < 10) {
            hits10 += 1
            cat.h10 += 1
        }
    }

    const total = queryVectors.length
    const pct = (n: number, d: number): number => (d > 0 ? Number((n / d).toFixed(4)) : 0)
    const toCat = (c: { h1: number; h5: number; h10: number; total: number }): CategoryRecall => ({
        recallAt1: pct(c.h1, c.total),
        recallAt5: pct(c.h5, c.total),
        recallAt10: pct(c.h10, c.total),
        total: c.total,
    })
    return {
        recallAt1: pct(hits1, total),
        recallAt5: pct(hits5, total),
        recallAt10: pct(hits10, total),
        byCategory: {
            longTail: toCat(counts.longTail),
            shortPrecision: toCat(counts.shortPrecision),
            codeAnchors: toCat(counts.codeAnchors),
            sixChunkHead: toCat(counts.sixChunkHead),
        },
    }
}

describe('Phase 3 Retrieval-Quality Harness (Recall@5 & Recall@10)', () => {
    const modelName = 'Xenova/all-MiniLM-L6-v2'
    let pipeline: unknown = null
    let dimensions = 384

    beforeAll(async () => {
        const cacheDir = resolveEmbeddingCacheDir(undefined)
        const mod = await loadTransformersModule()
        const cachedLocally = isModelCachedOnDisk(cacheDir, modelName)
        mod.env['allowRemoteModels'] = !cachedLocally
        mod.env['cacheDir'] = cacheDir
        mod.env['localModelPath'] = cacheDir
        pipeline = await loadPipelineWithRetry(mod, modelName, cacheDir, cachedLocally)
        const probe = await invokeSingleEmbeddingPipeline(pipeline, 'probe')
        dimensions = probe.length
    }, 60_000)

    it('improves Recall@5 and Recall@10 via anchor-enriched chunk pooling without short-entry or 6-chunk head dilution regressions', async () => {
        const embeddingCache = new Map<string, Float32Array>()

        const embedBatch = async (
            texts: readonly string[]
        ): Promise<PromiseSettledResult<Float32Array>[]> => {
            const out: PromiseSettledResult<Float32Array>[] = []
            for (const t of texts) {
                const cached = embeddingCache.get(t)
                if (cached !== undefined) {
                    out.push({ status: 'fulfilled', value: cached })
                    continue
                }
                try {
                    const vec = await invokeSingleEmbeddingPipeline(pipeline, t)
                    embeddingCache.set(t, vec)
                    out.push({ status: 'fulfilled', value: vec })
                } catch (reason: unknown) {
                    out.push({ status: 'rejected', reason })
                }
            }
            return out
        }

        const baselineVectors = new Map<number, Float32Array>()
        const baselineTexts = CORPUS.map((doc) => formatEntryForEmbedding(toJournalEntry(doc)))
        const baselineSettled = await embedBatch(baselineTexts)
        for (let i = 0; i < CORPUS.length; i++) {
            const doc = CORPUS[i]
            const res = baselineSettled[i]
            if (doc !== undefined && res?.status === 'fulfilled') {
                baselineVectors.set(doc.id, res.value)
            }
        }

        const upgradedVectors = new Map<number, Float32Array>()
        const upgradedTexts = CORPUS.map((doc) =>
            formatEntryForEmbedding(toJournalEntry(doc), doc.anchors)
        )
        const upgradedSettled = await embedEntriesWithChunkPooling(
            upgradedTexts,
            dimensions,
            embedBatch
        )
        for (let i = 0; i < CORPUS.length; i++) {
            const doc = CORPUS[i]
            const res = upgradedSettled[i]
            if (doc !== undefined && res?.status === 'fulfilled') {
                upgradedVectors.set(doc.id, res.value)
            }
        }

        const querySettled = await embedBatch(EVAL_QUERIES.map((q) => q.query))
        const queryVectors: Array<{ evalQ: EvalQuery; vec: Float32Array }> = []
        for (let i = 0; i < EVAL_QUERIES.length; i++) {
            const evalQ = EVAL_QUERIES[i]
            const res = querySettled[i]
            if (evalQ !== undefined && res?.status === 'fulfilled') {
                queryVectors.push({ evalQ, vec: res.value })
            }
        }

        const baseline = evaluateRecall(baselineVectors, queryVectors)
        const upgraded = evaluateRecall(upgradedVectors, queryVectors)

        console.info('[RetrievalQualityHarness]', JSON.stringify({ baseline, upgraded }))

        expect(upgraded.recallAt5).toBeGreaterThan(baseline.recallAt5)
        expect(upgraded.recallAt10).toBeGreaterThan(baseline.recallAt10)
        expect(upgraded.byCategory.longTail.recallAt5).toBeGreaterThan(
            baseline.byCategory.longTail.recallAt5
        )
        expect(upgraded.byCategory.codeAnchors.recallAt5).toBeGreaterThan(
            baseline.byCategory.codeAnchors.recallAt5
        )
        expect(upgraded.byCategory.shortPrecision.recallAt5).toBeGreaterThanOrEqual(
            baseline.byCategory.shortPrecision.recallAt5
        )
        expect(upgraded.byCategory.sixChunkHead.recallAt1).toBeGreaterThanOrEqual(
            baseline.byCategory.sixChunkHead.recallAt1
        )
        expect(upgraded.byCategory.sixChunkHead.recallAt5).toBeGreaterThanOrEqual(
            baseline.byCategory.sixChunkHead.recallAt5
        )
    }, 60_000)
})
