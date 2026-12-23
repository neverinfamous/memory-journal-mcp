/**
 * Briefing — System Section Builder
 *
 * Assembles system-level metadata for the briefing resource:
 * server version, tool/resource/prompt surface area counts,
 * local time, git commit history, last release age, test health indicators,
 * active filter state, and operational configuration context.
 *
 * File/git metadata is stored in lazy per-repo 60s-TTL LRU caches
 * (`CACHE_TTL_MS = 60_000`, `CACHE_MAX_ENTRIES = 32`) to bound repeated I/O.
 */

import * as path from 'node:path'

import { VERSION } from '../../../../version.js'
import {
    getAllToolNames,
    isFilterEffectivelyReadOnly,
} from '../../../../filtering/tool-filter.js'
import type { ToolFilterConfig } from '../../../../filtering/tool-filter.js'
import { getPrompts } from '../../../prompts/index.js'
import { logger } from '../../../../utils/logger.js'
import { isRecord } from '../../../../utils/type-guards.js'
import type { BriefingConfig } from '../../shared.js'
import {
    fenceGitHistorySummary,
    fetchGitHistoryFromRepoAsync,
    formatBriefingLocalTime,
    parseGitCommitLines,
    readCodeMapPathAsync,
    readContainedBoundedFileAsync,
    readLocalCheckAsync,
    resolveProjectRootAsync,
} from './system-section-helpers.js'

export { parseGitCommitLines }

export interface GitHistorySummary {
    stats?: {
        total: number;
        highImpact: number;
        lowImpact: number;
        avgConfidence: number;
    }
    commits: { 
        hash: string; 
        type?: string;
        size?: string;
        significance?: number | string;
        confidence?: number | string;
        isBreaking?: boolean;
        message: string; 
        associatedIssues?: string[];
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
    /** Compact filter summary, e.g. "codemode (1/70)", or null when all tools exposed */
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

const UNIT_TESTS_BADGE_RE = /(?<!E2E[_ ]|E2E%20|E2E)Tests-(\d+)[_ %]*(passed|%20passed)/i
const E2E_TESTS_BADGE_RE = /E2E(?:[_ ]|%20)*Tests-(\d+)[_ %]*(passed|%20passed)/i
const COVERAGE_BADGE_RE = /Coverage-(\d+(?:\.\d+)?)%25/i

/**
 * Parse README.md badge lines for test counts and coverage.
 *
 * Looks for shields.io badge patterns:
 * - `Tests-(\d+)_passed` or `Tests-(\d+)%20passed`
 * - `E2E_Tests-(\d+)_passed` or `E2E%20Tests-(\d+)_passed`
 * - `Coverage-(\d+(?:\.\d+)?)%25`
 */
export function parseTestHealth(content: string): TestHealth | null {
    const unitMatch = UNIT_TESTS_BADGE_RE.exec(content)
    const e2eMatch = E2E_TESTS_BADGE_RE.exec(content)
    const coverageMatch = COVERAGE_BADGE_RE.exec(content)

    if (!unitMatch?.[1] && !e2eMatch?.[1] && !coverageMatch?.[1]) return null

    const parsedCov = coverageMatch?.[1] ? parseFloat(coverageMatch[1]) : 0
    return {
        unitTests: unitMatch?.[1] ? parseInt(unitMatch[1], 10) : 0,
        e2eTests: e2eMatch?.[1] ? parseInt(e2eMatch[1], 10) : 0,
        coverage: Number.isFinite(parsedCov) ? parsedCov : 0,
    }
}

interface TtlCacheEntry<T> {
    value: T
    expiresAt: number
}

const CACHE_TTL_MS = 60_000
/** [INVARIANT] Bound per-repo TTL caches; least-recently-used entry is evicted first. */
const CACHE_MAX_ENTRIES = 32
// [INVARIANT] Cached summaries stay unfenced so fenceGitHistorySummary() applies per-request 128-bit fence nonces after lookup.
const cachedGitHistory = new Map<string, TtlCacheEntry<GitHistorySummary | null>>()
const cachedTestHealth = new Map<string, TtlCacheEntry<TestHealth | null>>()
const cachedCodeMapPath = new Map<string, TtlCacheEntry<string | null>>()
const inflightGitHistory = new Map<string, Promise<GitHistorySummary | null>>()
const inflightTestHealth = new Map<string, Promise<TestHealth | null>>()
const inflightCodeMapPath = new Map<string, Promise<string | null>>()
const inflightLastReleaseDaysAgo = new Map<string, Promise<number | null>>()

function normalizeCacheRoot(root: string): string {
    const resolved = path.resolve(root)
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function getCached<T>(map: Map<string, TtlCacheEntry<T>>, key: string): { hit: true; value: T } | { hit: false } {
    const entry = map.get(key)
    if (!entry) return { hit: false }
    if (Date.now() > entry.expiresAt) {
        map.delete(key)
        return { hit: false }
    }
    // [INTENT] Refresh insertion order for true LRU eviction.
    map.delete(key)
    map.set(key, entry)
    return { hit: true, value: entry.value }
}

function setCached<T>(map: Map<string, TtlCacheEntry<T>>, key: string, value: T): T {
    const now = Date.now()
    map.delete(key)
    if (map.size >= CACHE_MAX_ENTRIES) {
        for (const [k, v] of map) {
            if (now > v.expiresAt) map.delete(k)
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

function loadWithTtlAndInFlight<T>(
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

const cachedLastReleaseDaysAgo = new Map<string, TtlCacheEntry<number | null>>()

export function parseLastReleaseAge(content: string): number | null {
    const match = /^## \[[\d.]+\].*?-\s*(\d{4}-\d{2}-\d{2})/m.exec(content)
    if (!match?.[1]) return null
    const releaseDate = new Date(match[1] + 'T00:00:00Z')
    const elapsed = Date.now() - releaseDate.getTime()
    if (!Number.isFinite(elapsed)) return null
    return Math.max(0, Math.floor(elapsed / 86_400_000))
}

async function loadCachedGitHistoryAsync(
    commitCount: number,
    targetPath?: string | null,
    allowedIoRoots?: readonly string[]
): Promise<GitHistorySummary | null> {
    if (commitCount <= 0 || targetPath === null) return null
    const root =
        targetPath !== undefined && targetPath.length > 0
            ? targetPath
            : await resolveProjectRootAsync()
    const rootsKey =
        allowedIoRoots !== undefined && allowedIoRoots.length > 0
            ? [...new Set(allowedIoRoots.filter((r) => r.length > 0).map(normalizeCacheRoot))]
                  .sort()
                  .join('\0')
            : ''
    const cacheKey = `${normalizeCacheRoot(root)}::${String(commitCount)}::${rootsKey}`
    const summary = await loadWithTtlAndInFlight(
        cachedGitHistory,
        inflightGitHistory,
        cacheKey,
        async () => {
            try {
                if (process.env['VITEST']) return null
                return await fetchGitHistoryFromRepoAsync(root, commitCount, false, allowedIoRoots)
            } catch (err: unknown) {
                logger.debug('Failed to get git history via child_process (non-critical)', {
                    module: 'BRIEFING',
                    operation: 'git-history',
                    error: err instanceof Error ? err.message : String(err),
                })
                return null
            }
        },
        // [INVARIANT] Do not negative-cache transient git probe failures (matching repo-map/cache.ts and audit-section.ts).
        (value) => value !== null
    )
    return summary !== null ? fenceGitHistorySummary(summary) : null
}

async function readReadmeBadgeChunkAsync(root: string): Promise<string> {
    return (await readContainedBoundedFileAsync(root, ['README.md'], 2048, 'prefix')) ?? ''
}

async function parseCoverageSummaryHealthAsync(
    root: string,
    raw: string
): Promise<{ health: TestHealth | null; hadError: boolean }> {
    let summary: unknown
    try {
        summary = JSON.parse(raw)
    } catch (error: unknown) {
        logger.debug('Failed to parse coverage-summary.json; falling back to README badges', {
            module: 'BRIEFING',
            error: error instanceof Error ? error.message : String(error),
        })
        return { health: null, hadError: true }
    }
    const total = isRecord(summary) ? summary['total'] : undefined
    const lines = isRecord(total) ? total['lines'] : undefined
    const pct = isRecord(lines) ? lines['pct'] : undefined
    if (typeof pct !== 'number' || !Number.isFinite(pct)) {
        return { health: null, hadError: false }
    }
    const coverage = pct
    let unitTests = 0
    let e2eTests = 0
    let hadError = false
    try {
        const badge = await readReadmeBadgeChunkAsync(root)
        const unitMatch = UNIT_TESTS_BADGE_RE.exec(badge)
        const e2eMatch = E2E_TESTS_BADGE_RE.exec(badge)
        unitTests = unitMatch?.[1] ? parseInt(unitMatch[1], 10) : 0
        e2eTests = e2eMatch?.[1] ? parseInt(e2eMatch[1], 10) : 0
    } catch (error: unknown) {
        hadError = true
        logger.debug('Failed to read README badges during test-health check', {
            module: 'BRIEFING',
            error: error instanceof Error ? error.message : String(error),
        })
    }
    return { health: { unitTests, e2eTests, coverage }, hadError }
}

async function loadCachedTestHealthAsync(targetPath?: string | null): Promise<TestHealth | null> {
    if (targetPath === null) return null
    const root =
        targetPath !== undefined && targetPath.length > 0
            ? targetPath
            : await resolveProjectRootAsync()
    const cacheKey = normalizeCacheRoot(root)
    let hadError = false
    return loadWithTtlAndInFlight(
        cachedTestHealth,
        inflightTestHealth,
        cacheKey,
        async () => {
            try {
                const raw = await readContainedBoundedFileAsync(
                    root,
                    ['.test-output', 'coverage', 'coverage-summary.json'],
                    262_144,
                    'exact'
                )
                if (raw !== null) {
                    const parsed = await parseCoverageSummaryHealthAsync(root, raw)
                    if (parsed.hadError) hadError = true
                    if (parsed.health !== null) return parsed.health
                }
                const readmeBadge = await readReadmeBadgeChunkAsync(root)
                return readmeBadge === '' ? null : parseTestHealth(readmeBadge)
            } catch (error: unknown) {
                hadError = true
                logger.debug('Failed to load briefing test health summary', {
                    module: 'BRIEFING',
                    error: error instanceof Error ? error.message : String(error),
                })
                return null
            }
        },
        () => !hadError
    )
}

async function loadCachedLastReleaseDaysAgoAsync(
    targetPath?: string | null
): Promise<number | null> {
    if (targetPath === null) return null
    const root =
        targetPath !== undefined && targetPath.length > 0
            ? targetPath
            : await resolveProjectRootAsync()
    const cacheKey = normalizeCacheRoot(root)
    let hadError = false
    return loadWithTtlAndInFlight(
        cachedLastReleaseDaysAgo,
        inflightLastReleaseDaysAgo,
        cacheKey,
        async () => {
            try {
                const content = await readContainedBoundedFileAsync(
                    root,
                    ['CHANGELOG.md'],
                    8192,
                    'prefix',
                    'changelog'
                )
                return content !== null ? parseLastReleaseAge(content) : null
            } catch (error: unknown) {
                hadError = true
                logger.debug('Failed to read CHANGELOG.md for briefing release age', {
                    module: 'BRIEFING',
                    error: error instanceof Error ? error.message : String(error),
                })
                return null
            }
        },
        () => !hadError
    )
}

async function loadCachedCodeMapPathAsync(targetPath?: string | null): Promise<string | null> {
    if (targetPath === null) return null
    const root =
        targetPath !== undefined && targetPath.length > 0
            ? targetPath
            : await resolveProjectRootAsync()
    const cacheKey = normalizeCacheRoot(root)
    let hadError = false
    return loadWithTtlAndInFlight(
        cachedCodeMapPath,
        inflightCodeMapPath,
        cacheKey,
        () =>
            readCodeMapPathAsync(root).catch((error: unknown) => {
                hadError = true
                logger.debug('Failed to probe briefing code-map path', {
                    module: 'BRIEFING',
                    error: error instanceof Error ? error.message : String(error),
                })
                return null
            }),
        () => !hadError
    )
}

async function resolveTargetRootForSummary(
    targetRepoPath: string | null | undefined,
    onFanOutStarted?: () => void
): Promise<string | null> {
    if (targetRepoPath === null) return null
    if (targetRepoPath !== undefined && targetRepoPath !== '') return targetRepoPath
    try {
        return await resolveProjectRootAsync()
    } catch (error: unknown) {
        onFanOutStarted?.()
        throw error
    }
}

async function buildLiteBriefingSystemSummary(
    root: string | null,
    config: BriefingConfig | undefined,
    params: { isReadonly: boolean; ioRootCount: number; resourceCount: number; workspaceId: string | undefined; onFanOutStarted?: (() => void) | undefined }
): Promise<SystemContext> {
    // [INTENT] Skip localTime/toolCount/filterSummary in lite briefing mode: never rendered.
    const litePromise = Promise.all([
        loadCachedGitHistoryAsync(config?.commitCount ?? 3, root, config?.allowedIoRoots),
        loadCachedCodeMapPathAsync(root),
    ])
    // [SIDE-EFFECT] Signal the briefing fan-out gate once `git log`/fs probes are in flight.
    params.onFanOutStarted?.()
    const [gitHistory, codeMapPath] = await litePromise
    return {
        version: VERSION,
        toolCount: 0,
        resourceCount: params.resourceCount,
        promptCount: 0,
        localTime: '',
        gitHistory,
        testHealth: null,
        filterSummary: null,
        isReadonly: params.isReadonly,
        ioRootCount: params.ioRootCount,
        hasCodeMap: codeMapPath !== null,
        codeMapPath,
        hasLocalRepo: root !== null,
        lastReleaseDaysAgo: null,
        localCheck: null,
        workspaceId: params.workspaceId,
    }
}

/** Build system-level context asynchronously for briefing reads. */
export async function buildBriefingSystemSummary(
    config?: BriefingConfig,
    filterConfig?: ToolFilterConfig | null,
    targetRepoPath?: string | null,
    resourceCount?: number,
    activeWorkspaceId?: string,
    options?: { lite?: boolean; onFanOutStarted?: () => void }
): Promise<SystemContext> {
    const isReadonly = filterConfig ? isFilterEffectivelyReadOnly(filterConfig) : false
    const ioRootCount = config?.allowedIoRoots?.length ?? 0
    const root = await resolveTargetRootForSummary(targetRepoPath, options?.onFanOutStarted)
    const workspaceId = activeWorkspaceId ?? config?.defaultWorkspaceId
    if (options?.lite === true) {
        return buildLiteBriefingSystemSummary(root, config, {
            isReadonly,
            ioRootCount,
            resourceCount: resourceCount ?? 0,
            workspaceId,
            onFanOutStarted: options.onFanOutStarted,
        })
    }
    const localTime = formatBriefingLocalTime()
    const totalTools = getAllToolNames().length
    const filterSummary =
        filterConfig && filterConfig.enabledTools.size < totalTools
            ? `${filterConfig.raw} (${String(filterConfig.enabledTools.size)}/${String(totalTools)})`
            : null
    const fullPromise = Promise.all([
        loadCachedCodeMapPathAsync(root),
        readLocalCheckAsync(root),
        loadCachedGitHistoryAsync(config?.commitCount ?? 3, root, config?.allowedIoRoots),
        loadCachedTestHealthAsync(root),
        loadCachedLastReleaseDaysAgoAsync(root),
    ])
    options?.onFanOutStarted?.()
    const [codeMapPath, localCheck, gitHistory, testHealth, lastReleaseDaysAgo] = await fullPromise
    return {
        version: VERSION,
        toolCount: totalTools,
        resourceCount: resourceCount ?? 0,
        promptCount: getPrompts().length,
        localTime,
        gitHistory,
        testHealth,
        filterSummary,
        isReadonly,
        ioRootCount,
        hasCodeMap: codeMapPath !== null,
        codeMapPath,
        hasLocalRepo: root !== null,
        lastReleaseDaysAgo,
        localCheck,
        workspaceId,
    }
}
