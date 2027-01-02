/**
 * Briefing System Section — Types, Pure Markdown Parsers, and TTL/LRU Cache Helpers
 */

import * as path from 'node:path'

export interface TtlCacheEntry<T> {
    value: T
    expiresAt: number
}

export const CACHE_TTL_MS = 60_000
/** [INVARIANT] Bound per-repo TTL caches; least-recently-used entry is evicted first. */
export const CACHE_MAX_ENTRIES = 32

export function normalizeCacheRoot(root: string): string {
    const resolved = path.resolve(root)
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function isExpired(expiresAt: number, now: number): boolean {
    // [INVARIANT] expiresAt - now > CACHE_TTL_MS invalidates cache entries on backwards wall-clock skew.
    return now > expiresAt || expiresAt - now > CACHE_TTL_MS
}

export function getCached<T>(
    map: Map<string, TtlCacheEntry<T>>,
    key: string
): { hit: true; value: T } | { hit: false } {
    const entry = map.get(key)
    if (!entry) return { hit: false }
    if (isExpired(entry.expiresAt, Date.now())) {
        map.delete(key)
        return { hit: false }
    }
    // [INTENT] Refresh insertion order for true LRU eviction.
    map.delete(key)
    map.set(key, entry)
    return { hit: true, value: entry.value }
}

export function setCached<T>(map: Map<string, TtlCacheEntry<T>>, key: string, value: T): T {
    const now = Date.now()
    map.delete(key)
    if (map.size >= CACHE_MAX_ENTRIES) {
        for (const [k, v] of map) {
            if (isExpired(v.expiresAt, now)) map.delete(k)
        }
        while (map.size >= CACHE_MAX_ENTRIES) {
            const oldest = map.keys().next()
            if (oldest.done === true) break
            map.delete(oldest.value)
        }
    }
    map.set(key, { value, expiresAt: now + CACHE_TTL_MS })
    return value
}

export function loadWithTtlAndInFlight<T>(
    cache: Map<string, TtlCacheEntry<T>>,
    inflight: Map<string, Promise<T>>,
    key: string,
    loader: () => Promise<T>,
    shouldCache: (value: T) => boolean = () => true
): Promise<T> {
    const cached = getCached(cache, key)
    if (cached.hit) return Promise.resolve(cached.value)
    const pending = inflight.get(key)
    if (pending !== undefined) return pending
    const promise = loader()
        .then((value) => (shouldCache(value) ? setCached(cache, key, value) : value))
        .finally(() => {
            inflight.delete(key)
        })
    inflight.set(key, promise)
    return promise
}

export interface GitHistorySummary {
    stats?: {
        total: number
        highImpact: number
        lowImpact: number
        avgConfidence: number
    }
    commits: {
        hash: string
        type?: string
        size?: string
        significance?: number | string
        confidence?: number | string
        isBreaking?: boolean
        message: string
        associatedIssues?: string[]
    }[]
}

export interface TestHealth {
    unitTests: number
    e2eTests: number
    coverage: number
}

export interface SystemContext {
    version: string
    toolCount: number
    resourceCount: number
    promptCount: number
    localTime: string
    gitHistory: GitHistorySummary | null
    testHealth: TestHealth | null
    /** Compact filter summary, e.g. "codemode (2/117)", or null when all tools exposed */
    filterSummary: string | null
    /** Whether the active tool filter permits zero mutating operations */
    isReadonly: boolean
    /** Count of ALLOWED_IO_ROOTS entries */
    ioRootCount: number
    /** Whether a standard code-map.md candidate exists under the project root */
    hasCodeMap: boolean
    /** Relative POSIX path to detected code-map.md, if any */
    codeMapPath: string | null
    /** Whether a local repository root was resolved for this workspace */
    hasLocalRepo: boolean
    /** Days elapsed since the last tagged release in CHANGELOG.md */
    lastReleaseDaysAgo: number | null
    /** Status of the local lint/tsc check, if available */
    localCheck: boolean | null
    /** The active workspace ID if configured */
    workspaceId?: string | undefined
}

export const UNIT_TESTS_BADGE_RE = /(?<!E2E[_ ]|E2E%20|E2E)Tests-(\d+)[_ %]*(passed|%20passed)/i
export const E2E_TESTS_BADGE_RE = /E2E(?:(?:[_ ]|%20)*Tests)?-(\d+)[_ %]*(?:passed|passing|%20passed|%20passing)/i
const COVERAGE_BADGE_RE = /Coverage-(\d+(?:\.\d+)?)%25/i
const LAST_RELEASE_DATE_RE = /^## \[[\d.]+\].*?-\s*(\d{4}-\d{2}-\d{2})/m

export function parseSafeBadgeInt(raw: string | undefined): number {
    if (!raw) return 0
    const parsed = parseInt(raw, 10)
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0
}

/**
 * Parse README.md badge lines for test counts and coverage.
 *
 * Looks for shields.io badge patterns:
 * - `Tests-(\d+)_passed` or `Tests-(\d+)%20passed`
 * - `E2E_Tests-(\d+)_passed`, `E2E%20Tests-(\d+)_passed`, or `E2E-(\d+)%20passing`
 * - `Coverage-(\d+(?:\.\d+)?)%25`
 */
export function parseTestHealth(content: string): TestHealth | null {
    const unitMatch = UNIT_TESTS_BADGE_RE.exec(content)
    const e2eMatch = E2E_TESTS_BADGE_RE.exec(content)
    const coverageMatch = COVERAGE_BADGE_RE.exec(content)

    if (!unitMatch?.[1] && !e2eMatch?.[1] && !coverageMatch?.[1]) return null

    const parsedCov = coverageMatch?.[1] ? parseFloat(coverageMatch[1]) : 0
    return {
        unitTests: parseSafeBadgeInt(unitMatch?.[1]),
        e2eTests: parseSafeBadgeInt(e2eMatch?.[1]),
        coverage: Number.isFinite(parsedCov) ? parsedCov : 0,
    }
}

export function parseLastReleaseAge(content: string): number | null {
    const match = LAST_RELEASE_DATE_RE.exec(content)
    if (!match?.[1]) return null
    const releaseDate = new Date(match[1] + 'T00:00:00Z')
    const elapsed = Date.now() - releaseDate.getTime()
    if (!Number.isFinite(elapsed)) return null
    return Math.max(0, Math.floor(elapsed / 86_400_000))
}
