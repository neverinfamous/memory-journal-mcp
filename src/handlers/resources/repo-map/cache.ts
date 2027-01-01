/**
 * Repo Map — Bounded LRU+TTL Scan & Static Metadata Caches
 *
 * [INTENT] Caches bounded repository tree scans and per-root static metadata
 * (`AGENT_README.md` / `REPO_MAP.md` / `code-map.md`) so subpath/depth pivots
 * reuse parsed repo metadata without re-reading root files.
 */

import {
    SCAN_CACHE_MAX_ENTRIES,
    SCAN_CACHE_TTL_MS,
    type CodeMapSummary,
    type GitRecencyResult,
    type RepoMapScanResult,
} from './types.js'

export interface CachedScanPayload {
    scan: RepoMapScanResult
    expiresAt: number
}

export interface CachedStaticRootPayload {
    staticLabels: Map<string, string>
    staticLabelSource: string | null
    codeMap: CodeMapSummary | null
    expiresAt: number
}

export interface CachedGitRecencyPayload {
    value: GitRecencyResult | null
    expiresAt: number
}

const scanCache = new Map<string, CachedScanPayload>()
const staticRootCache = new Map<string, CachedStaticRootPayload>()
const gitRecencyCache = new Map<string, CachedGitRecencyPayload>()
const inflightGitRecency = new Map<string, Promise<GitRecencyResult>>()

function isExpired(expiresAt: number, now: number): boolean {
    // [INVARIANT] Reject remaining TTL > SCAN_CACHE_TTL_MS to guard against backward Date.now() clock skew.
    return now > expiresAt || expiresAt - now > SCAN_CACHE_TTL_MS
}

function getLruEntry<T extends { expiresAt: number }>(
    cache: Map<string, T>,
    key: string
): T | undefined {
    const entry = cache.get(key)
    if (entry === undefined) return undefined
    if (isExpired(entry.expiresAt, Date.now())) {
        cache.delete(key)
        return undefined
    }
    cache.delete(key)
    cache.set(key, entry)
    return entry
}

function setLruEntry<T extends { expiresAt: number }>(
    cache: Map<string, T>,
    key: string,
    value: T
): void {
    const now = Date.now()
    cache.delete(key)
    if (cache.size >= SCAN_CACHE_MAX_ENTRIES) {
        for (const [k, v] of cache) {
            if (isExpired(v.expiresAt, now)) cache.delete(k)
        }
        while (cache.size >= SCAN_CACHE_MAX_ENTRIES) {
            const oldest = cache.keys().next()
            if (oldest.done === true) break
            cache.delete(oldest.value)
        }
    }
    cache.set(key, value)
}

/** Clear cached FS/git scans and root static metadata (primarily for tests). */
export function clearRepoMapCache(): void {
    scanCache.clear()
    staticRootCache.clear()
    gitRecencyCache.clear()
    inflightGitRecency.clear()
}

export function getCachedScan(key: string): CachedScanPayload | undefined {
    return getLruEntry(scanCache, key)
}

export function setCachedScan(key: string, scan: RepoMapScanResult): void {
    setLruEntry(scanCache, key, { scan, expiresAt: Date.now() + SCAN_CACHE_TTL_MS })
}

export function getCachedStaticRoot(key: string): CachedStaticRootPayload | undefined {
    return getLruEntry(staticRootCache, key)
}

export function setCachedStaticRoot(
    key: string,
    staticLabels: Map<string, string>,
    staticLabelSource: string | null,
    codeMap: CodeMapSummary | null
): void {
    setLruEntry(staticRootCache, key, {
        staticLabels,
        staticLabelSource,
        codeMap,
        expiresAt: Date.now() + SCAN_CACHE_TTL_MS,
    })
}

export function getCachedGitRecency(key: string): CachedGitRecencyPayload | undefined {
    return getLruEntry(gitRecencyCache, key)
}

export function setCachedGitRecency(key: string, value: GitRecencyResult | null): void {
    // [INVARIANT] Never negative-cache transient git failures for the 60s TTL.
    if (!value?.gitAvailable) return
    setLruEntry(gitRecencyCache, key, {
        value,
        expiresAt: Date.now() + SCAN_CACHE_TTL_MS,
    })
}

export function getOrCreateInflightGitRecency(
    key: string,
    factory: () => Promise<GitRecencyResult>
): Promise<GitRecencyResult> {
    const existing = inflightGitRecency.get(key)
    if (existing !== undefined) return existing
    const promise = factory().finally(() => {
        if (inflightGitRecency.get(key) === promise) {
            inflightGitRecency.delete(key)
        }
    })
    inflightGitRecency.set(key, promise)
    return promise
}
