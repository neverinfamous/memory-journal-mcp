import { Octokit, graphql } from './octokit-runtime.js'
import type { OctokitClient, OctokitGraphqlFn } from './octokit-types.js'
import * as simpleGitImport from 'simple-git'
import { logger } from '../../utils/logger.js'
import type { RateLimitSnapshot } from './types.js'

export const CACHE_TTL_MS = 5 * 60 * 1000
export const TRAFFIC_CACHE_TTL_MS = 10 * 60 * 1000

export interface CacheEntry<T> {
    data: T
    timestamp: number
    sizeBytes: number
}

type SimpleGitType = typeof simpleGitImport.simpleGit
const simpleGit: SimpleGitType = simpleGitImport.simpleGit

function isObjRecord(val: unknown): val is Record<string, unknown> {
    return typeof val === 'object' && val !== null && !Array.isArray(val)
}

function isUnknownArr(val: unknown): val is readonly unknown[] {
    return Array.isArray(val)
}

function estimateSerializedBytes(value: unknown, budget: number): number {
    const stack: unknown[] = [value]
    let total = 0
    let seen: WeakSet<object> | undefined

    while (stack.length > 0) {
        if (total > budget) return total
        const curr = stack.pop()
        if (curr === null || curr === undefined) {
            total += 4
            continue
        }
        if (typeof curr === 'string') {
            total += Buffer.byteLength(curr, 'utf8') + 2
            continue
        }
        if (typeof curr === 'number') {
            total += 16
            continue
        }
        if (typeof curr === 'boolean') {
            total += curr ? 4 : 5
            continue
        }
        if (typeof curr !== 'object') {
            total += 8
            continue
        }
        if (curr instanceof Date) {
            total += 28
            continue
        }
        seen ??= new WeakSet()
        if (seen.has(curr)) {
            total += 8
            continue
        }
        seen.add(curr)
        if (isUnknownArr(curr)) {
            total += 2 + curr.length
            for (let i = curr.length - 1; i >= 0; i--) {
                stack.push(curr[i])
            }
            continue
        }
        if (!isObjRecord(curr)) {
            total += 32
            continue
        }
        total += 2
        for (const k in curr) {
            if (!Object.hasOwn(curr, k)) continue
            total += Buffer.byteLength(k, 'utf8') + 4
            if (total > budget) return total
            stack.push(curr[k])
        }
    }
    return total
}

export class GitHubClient {
    public octokit: OctokitClient | null = null
    public graphqlWithAuth: OctokitGraphqlFn | null = null
    public git: simpleGitImport.SimpleGit | null
    public readonly localGitDisabled: boolean
    public latestRateLimit: RateLimitSnapshot | null = null

    public readonly apiCache = new Map<string, CacheEntry<unknown>>()
    private totalCacheBytes = 0
    private readonly MAX_CACHE_BYTES = 50 * 1024 * 1024 // 50MB global limit
    private readonly MAX_ENTRY_BYTES = 10 * 1024 * 1024 // 10MB per-item limit

    constructor(workingDir = '.', token?: string, disableLocalGit = false) {
        const resolvedToken = token ?? process.env['GITHUB_TOKEN']
        this.localGitDisabled = disableLocalGit

        const effectiveDir = workingDir

        const resolvedDir = disableLocalGit
            ? workingDir
            : effectiveDir === '.'
              ? process.cwd()
              : effectiveDir
        logger.info('GitHub integration using directory', {
            module: 'GitHub',
            workingDir,
            effectiveDir,
            resolvedDir,
            ...(disableLocalGit ? { localGitDisabled: true } : { cwd: process.cwd() }),
        })

        // [INVARIANT] Pass '--no-optional-locks' via simple-git's binary tuple so read-only briefing
        // git probes never acquire .git/index.lock while inheriting process.env (PATH, SystemRoot, HOME)
        // and letting simple-git v4.3+ automatically strip ambient guarded GIT_*, EDITOR, and PAGER vars.
        const gitOptions: Partial<simpleGitImport.SimpleGitOptions> = {
            ...(disableLocalGit ? {} : { baseDir: effectiveDir }),
            binary: ['git', '--no-optional-locks'],
            config: ['core.fsmonitor=false'],
            allowConfig: ['core.fsmonitor'],
            timeout: { block: 15_000 },
        }
        this.git = disableLocalGit ? null : simpleGit(gitOptions)

        if (resolvedToken) {
            this.octokit = new Octokit({
                auth: resolvedToken,
                request: { timeout: 15_000 },
            })
            
            // Passively capture rate limit state from all REST API responses
            this.octokit.hook.after('request', (response) => {
                const headers = response.headers
                const parseRateHeader = (val: unknown): number | undefined => {
                    if (typeof val === 'number') {
                        return Number.isSafeInteger(val) && val >= 0 ? val : undefined
                    }
                    if (typeof val === 'string') {
                        const trimmed = val.trim()
                        if (/^\d+$/.test(trimmed)) {
                            const n = Number(trimmed)
                            return Number.isSafeInteger(n) ? n : undefined
                        }
                    }
                    return undefined
                }
                const limitNum = parseRateHeader(headers['x-ratelimit-limit'])
                const remainingNum = parseRateHeader(headers['x-ratelimit-remaining'])
                const usedNum = parseRateHeader(headers['x-ratelimit-used'])
                const resetNum = parseRateHeader(headers['x-ratelimit-reset'])
                if (
                    limitNum !== undefined &&
                    remainingNum !== undefined &&
                    usedNum !== undefined &&
                    resetNum !== undefined
                ) {
                    this.latestRateLimit = {
                        limit: limitNum,
                        remaining: remainingNum,
                        used: usedNum,
                        reset: resetNum,
                        resource: String(headers['x-ratelimit-resource'] ?? 'core'),
                        capturedAt: new Date().toISOString(),
                    }
                }
            })

            this.graphqlWithAuth = graphql.defaults({
                headers: { authorization: `token ${resolvedToken}` },
                request: { timeout: 15_000 },
            })
            logger.info('GitHub integration initialized with token', { module: 'GitHub' })
        } else {
            logger.info('GitHub integration initialized without token (limited functionality)', {
                module: 'GitHub',
            })
        }
    }

    isApiAvailable(): boolean {
        return this.octokit !== null
    }

    private normalizeCacheKey(key: string): string {
        return key.toLowerCase()
    }

    getCached(key: string): unknown {
        return this.getCachedWithTtl(key, CACHE_TTL_MS)
    }

    getCachedWithTtl(key: string, ttlMs: number): unknown {
        const normalizedKey = this.normalizeCacheKey(key)
        const entry = this.apiCache.get(normalizedKey)
        const now = Date.now()
        if (entry && now >= entry.timestamp && now - entry.timestamp < ttlMs) {
            // Map iteration order is insertion order: delete and re-set to make it newest (LRU)
            this.apiCache.delete(normalizedKey)
            this.apiCache.set(normalizedKey, entry)
            return entry.data
        }
        if (entry) {
            this.totalCacheBytes -= entry.sizeBytes
            this.apiCache.delete(normalizedKey)
        }
        return undefined
    }

    setCache(key: string, data: unknown): void {
        const normalizedKey = this.normalizeCacheKey(key)
        let sizeBytes: number
        try {
            sizeBytes = estimateSerializedBytes(data, this.MAX_ENTRY_BYTES + 1)
        } catch (err: unknown) {
            logger.debug('Skipping GitHub API cache insert: failed to estimate serialized size', {
                module: 'GitHub',
                key: normalizedKey,
                error: err instanceof Error ? err.message : String(err),
            })
            return
        }

        if (sizeBytes > this.MAX_ENTRY_BYTES) {
            return
        }

        const existing = this.apiCache.get(normalizedKey)
        if (existing) {
            this.totalCacheBytes -= existing.sizeBytes
        }

        this.apiCache.delete(normalizedKey) // Ensure it is inserted at the end of iteration order
        this.apiCache.set(normalizedKey, { data, timestamp: Date.now(), sizeBytes })
        this.totalCacheBytes += sizeBytes

        while (this.apiCache.size > 1000 || this.totalCacheBytes > this.MAX_CACHE_BYTES) {
            const oldestKey = this.apiCache.keys().next().value
            if (oldestKey !== undefined) {
                const oldestEntry = this.apiCache.get(oldestKey)
                if (oldestEntry) {
                    this.totalCacheBytes -= oldestEntry.sizeBytes
                }
                this.apiCache.delete(oldestKey)
            } else {
                break
            }
        }
    }

    // [INVARIANT] Colon-delimited boundaryPrefix prevents sibling prefix collisions (e.g., milestone: vs milestones:).
    invalidateCache(prefix: string): void {
        const normalizedPrefix = this.normalizeCacheKey(prefix)
        const boundaryPrefix = normalizedPrefix.endsWith(':')
            ? normalizedPrefix
            : `${normalizedPrefix}:`
        for (const [key, entry] of this.apiCache.entries()) {
            if (key === normalizedPrefix || key.startsWith(boundaryPrefix)) {
                this.totalCacheBytes -= entry.sizeBytes
                this.apiCache.delete(key)
            }
        }
    }

    clearCache(): void {
        this.apiCache.clear()
        this.totalCacheBytes = 0
    }
}
