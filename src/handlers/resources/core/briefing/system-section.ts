/**
 * Briefing — System Section Builder
 *
 * Assembles system-level metadata for the briefing resource:
 * server version, tool/resource/prompt surface area counts,
 * local time, unreleased change summary, test health indicators,
 * active filter state, and operational configuration context.
 *
 * File/git metadata is stored in lazy per-repo 60s-TTL LRU caches
 * (`CACHE_TTL_MS = 60_000`, `CACHE_MAX_ENTRIES = 32`) to bound repeated I/O.
 */

import * as fsPromises from 'node:fs/promises'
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
    readLocalCheckAsync,
    resolveProjectRootAsync,
} from './system-section-helpers.js'

export { parseGitCommitLines }


// ============================================================================
// Types
// ============================================================================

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
    /** Whether the system is in a read-only state (admin tools disabled) */
    isReadonly: boolean
    /** Count of ALLOWED_IO_ROOTS entries */
    ioRootCount: number
    /** Whether code-map.md exists in the project root */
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
const COVERAGE_BADGE_RE = /Coverage-([0-9.]+)%25/i

/**
 * Parse README.md badge lines for test counts and coverage.
 *
 * Looks for shields.io badge patterns:
 * - `Tests-(\d+)_passed` or `Tests-(\d+)%20passed`
 * - `E2E_Tests-(\d+)_passed` or `E2E%20Tests-(\d+)_passed`
 * - `Coverage-([0-9.]+)%25`
 */
export function parseTestHealth(content: string): TestHealth | null {
    const unitMatch = UNIT_TESTS_BADGE_RE.exec(content)
    const e2eMatch = E2E_TESTS_BADGE_RE.exec(content)
    const coverageMatch = COVERAGE_BADGE_RE.exec(content)

    if (!unitMatch?.[1] && !e2eMatch?.[1] && !coverageMatch?.[1]) return null

    return {
        unitTests: unitMatch?.[1] ? parseInt(unitMatch[1], 10) : 0,
        e2eTests: e2eMatch?.[1] ? parseInt(e2eMatch[1], 10) : 0,
        coverage: coverageMatch?.[1] ? parseFloat(coverageMatch[1]) : 0,
    }
}

// ============================================================================
// Lazy Per-Repo TTL Caches
// ============================================================================

interface TtlCacheEntry<T> {
    value: T
    expiresAt: number
}

const CACHE_TTL_MS = 60_000
/** [INVARIANT] Bound per-repo TTL caches; least-recently-used entry is evicted first. */
const CACHE_MAX_ENTRIES = 32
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
    loader: () => Promise<T>
): Promise<T> {
    const cached = getCached(cache, key)
    if (cached.hit) return Promise.resolve(cached.value)
    const pending = inflight.get(key)
    if (pending !== undefined) return pending
    const promise = loader()
        .then((value) => setCached(cache, key, value))
        .finally(() => {
            inflight.delete(key)
        })
    inflight.set(key, promise)
    return promise
}

// ============================================================================
// Last Release Age (from CHANGELOG.md)
// ============================================================================

const cachedLastReleaseDaysAgo = new Map<string, TtlCacheEntry<number | null>>()

export function parseLastReleaseAge(content: string): number | null {
    const match = /^## \[[\d.]+\].*?-\s*(\d{4}-\d{2}-\d{2})/m.exec(content)
    if (!match?.[1]) return null
    const releaseDate = new Date(match[1] + 'T00:00:00Z')
    const elapsed = Date.now() - releaseDate.getTime()
    if (!Number.isFinite(elapsed)) return null
    return Math.max(0, Math.floor(elapsed / 86_400_000))
}

// ============================================================================
// Public API
// ============================================================================

async function loadCachedGitHistoryAsync(
    commitCount: number,
    targetPath?: string | null
): Promise<GitHistorySummary | null> {
    if (commitCount <= 0 || targetPath === null) return null
    const root = targetPath || (await resolveProjectRootAsync())
    const cacheKey = `${normalizeCacheRoot(root)}::${String(commitCount)}`
    const summary = await loadWithTtlAndInFlight(cachedGitHistory, inflightGitHistory, cacheKey, async () => {
        try {
            if (process.env['VITEST']) return null
            return await fetchGitHistoryFromRepoAsync(root, commitCount, false)
        } catch (err: unknown) {
            logger.debug('Failed to get git history via child_process (non-critical)', {
                module: 'BRIEFING',
                operation: 'git-history',
                error: err instanceof Error ? err.message : String(err),
            })
            return null
        }
    })
    return summary !== null ? fenceGitHistorySummary(summary) : null
}

async function readReadmeBadgeChunkAsync(root: string): Promise<string> {
    const handle = await fsPromises.open(path.join(root, 'README.md'), 'r')
    try {
        const buf = Buffer.allocUnsafe(2048)
        const { bytesRead } = await handle.read(buf, 0, 2048, 0)
        return buf.toString('utf-8', 0, bytesRead)
    } finally {
        await Promise.resolve(handle.close()).catch(() => undefined)
    }
}

/** Read a bounded UTF-8 prefix of an optional file: absence (`ENOENT`/`ENOTDIR`) is silent. */
async function readOptionalPrefixAsync(
    filePath: string,
    maxBytes: number,
    label: string
): Promise<string | null> {
    try {
        const handle = await fsPromises.open(filePath, 'r')
        try {
            const buf = Buffer.allocUnsafe(maxBytes)
            const { bytesRead } = await handle.read(buf, 0, maxBytes, 0)
            return buf.toString('utf-8', 0, bytesRead)
        } finally {
            await Promise.resolve(handle.close()).catch(() => undefined)
        }
    } catch (error: unknown) {
        const code = isRecord(error) ? error['code'] : undefined
        if (code !== 'ENOENT' && code !== 'ENOTDIR') {
            logger.debug('Failed to read optional briefing file prefix', {
                module: 'BRIEFING',
                operation: label,
                error: error instanceof Error ? error.message : String(error),
            })
        }
        return null
    }
}

/** Read an optional UTF-8 file: absence (`ENOENT`/`ENOTDIR`) is silent, other I/O errors are logged. */
async function readOptionalFileAsync(filePath: string, label: string): Promise<string | null> {
    try {
        return await fsPromises.readFile(filePath, 'utf-8')
    } catch (error: unknown) {
        const code = isRecord(error) ? error['code'] : undefined
        if (code !== 'ENOENT' && code !== 'ENOTDIR') {
            logger.debug('Failed to read optional briefing file', {
                module: 'BRIEFING',
                operation: label,
                error: error instanceof Error ? error.message : String(error),
            })
        }
        return null
    }
}

async function loadCachedTestHealthAsync(targetPath?: string | null): Promise<TestHealth | null> {
    if (targetPath === null) return null
    const root = targetPath || (await resolveProjectRootAsync())
    const cacheKey = normalizeCacheRoot(root)
    return loadWithTtlAndInFlight(cachedTestHealth, inflightTestHealth, cacheKey, async () => {
        try {
            const raw = await readOptionalFileAsync(
                path.join(root, '.test-output', 'coverage', 'coverage-summary.json'),
                'coverage-summary'
            )
            if (raw !== null) {
                const summary: unknown = JSON.parse(raw)
                const total = isRecord(summary) ? summary['total'] : undefined
                const lines = isRecord(total) ? total['lines'] : undefined
                const pct = isRecord(lines) ? lines['pct'] : undefined
                const coverage = typeof pct === 'number' ? pct : 0
                let unitTests = 0
                let e2eTests = 0
                try {
                    const badge = await readReadmeBadgeChunkAsync(root)
                    const unitMatch = UNIT_TESTS_BADGE_RE.exec(badge)
                    const e2eMatch = E2E_TESTS_BADGE_RE.exec(badge)
                    unitTests = unitMatch?.[1] ? parseInt(unitMatch[1], 10) : 0
                    e2eTests = e2eMatch?.[1] ? parseInt(e2eMatch[1], 10) : 0
                } catch (error: unknown) {
                    logger.debug('Failed to read README badges during test-health check', {
                        module: 'BRIEFING',
                        error: error instanceof Error ? error.message : String(error),
                    })
                }
                return { unitTests, e2eTests, coverage }
            }
            return parseTestHealth(await readReadmeBadgeChunkAsync(root))
        } catch (error: unknown) {
            logger.debug('Failed to load briefing test health summary', {
                module: 'BRIEFING',
                error: error instanceof Error ? error.message : String(error),
            })
            return null
        }
    })
}

async function loadCachedLastReleaseDaysAgoAsync(
    targetPath?: string | null
): Promise<number | null> {
    if (targetPath === null) return null
    const root = targetPath || (await resolveProjectRootAsync())
    const cacheKey = normalizeCacheRoot(root)
    return loadWithTtlAndInFlight(
        cachedLastReleaseDaysAgo,
        inflightLastReleaseDaysAgo,
        cacheKey,
        async () => {
            const content = await readOptionalPrefixAsync(
                path.join(root, 'CHANGELOG.md'),
                8192,
                'changelog'
            )
            return content !== null ? parseLastReleaseAge(content) : null
        }
    )
}

async function loadCachedCodeMapPathAsync(targetPath?: string | null): Promise<string | null> {
    if (targetPath === null) return null
    const root = targetPath || (await resolveProjectRootAsync())
    const cacheKey = normalizeCacheRoot(root)
    return loadWithTtlAndInFlight(cachedCodeMapPath, inflightCodeMapPath, cacheKey, () =>
        readCodeMapPathAsync(root).catch((error: unknown) => {
            logger.debug('Failed to probe briefing code-map path', {
                module: 'BRIEFING',
                error: error instanceof Error ? error.message : String(error),
            })
            return null
        })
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

/**
 * Build system-level context asynchronously for briefing reads.
 */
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
    const hasLocalRepo = root !== null
    if (options?.lite === true) {
        // [INTENT] Skip localTime/toolCount/filterSummary in lite briefing mode: never rendered.
        const litePromise = Promise.all([
            loadCachedGitHistoryAsync(config?.commitCount ?? 3, root),
            loadCachedCodeMapPathAsync(root),
        ])
        // [SIDE-EFFECT] Signal the briefing fan-out gate once `git log`/fs probes are in flight.
        options.onFanOutStarted?.()
        const [gitHistory, codeMapPath] = await litePromise
        return {
            version: VERSION,
            toolCount: 0,
            resourceCount: resourceCount ?? 0,
            promptCount: 0,
            localTime: '',
            gitHistory,
            testHealth: null,
            filterSummary: null,
            isReadonly,
            ioRootCount,
            hasCodeMap: codeMapPath !== null,
            codeMapPath,
            hasLocalRepo,
            lastReleaseDaysAgo: null,
            localCheck: null,
            workspaceId: activeWorkspaceId ?? config?.defaultWorkspaceId,
        }
    }
    const localTime = formatBriefingLocalTime()
    const totalTools = getAllToolNames().length
    let filterSummary: string | null = null
    if (filterConfig) {
        const enabled = filterConfig.enabledTools.size
        if (enabled < totalTools) {
            filterSummary = `${filterConfig.raw} (${String(enabled)}/${String(totalTools)})`
        }
    }
    const fullPromise = Promise.all([
        loadCachedCodeMapPathAsync(root),
        readLocalCheckAsync(root),
        loadCachedGitHistoryAsync(config?.commitCount ?? 3, root),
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
        hasLocalRepo,
        lastReleaseDaysAgo,
        localCheck,
        workspaceId: activeWorkspaceId ?? config?.defaultWorkspaceId,
    }
}
