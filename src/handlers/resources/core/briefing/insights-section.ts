/**
 * Briefing Insights Section
 *
 * Formats a DigestSnapshot into a compact briefing section (~50 tokens).
 * Uses live compute with a 60s TTL cache, falling back to persisted DB snapshots.
 */

import {
    parseDigestSnapshot,
    type DigestSnapshot,
} from '../../../../database/sqlite-adapter/entries/digest.js'
import type { ResourceContext } from '../../shared.js'
import { resourceWorkspace, sliceUntrustedInline } from '../../shared.js'
import { extractPreview } from './preview-helpers.js'
import { logger } from '../../../../utils/logger.js'
import { getRequestContext } from '../../../../utils/request-context.js'

/** Compact insights payload for the briefing markdown renderer */
export interface BriefingInsights {
    activityTrend: string
    significanceSpike: string | null
    staleProjects: { projectNumber: number; daysSilent: number }[]
    topImportance: { id: number; score: number; preview: string }[]
    relationshipDensity?: number
}

/** Cached live digest by DB instance and `(lane, dbPath, workspaceId)`, with bounded expiry */
let liveDigestCache = new WeakMap<
    object,
    Map<string, { snapshot: DigestSnapshot; expiresAt: number }>
>()

/** Reset cached briefing live digest snapshots (e.g. after `restore_backup`). */
export function clearBriefingInsightsCache(): void {
    liveDigestCache = new WeakMap<
        object,
        Map<string, { snapshot: DigestSnapshot; expiresAt: number }>
    >()
}

/** Cache TTL in milliseconds (60 seconds) */
const LIVE_DIGEST_TTL_MS = 60_000
const MAX_DIGEST_CACHE_WORKSPACES = 64

function writeLiveDigestCache(
    dbCacheKey: object | undefined,
    existingByWs: Map<string, { snapshot: DigestSnapshot; expiresAt: number }> | undefined,
    effectiveWorkspace: string,
    snapshot: DigestSnapshot,
    expiresAt: number,
    now: number
): void {
    if (dbCacheKey === undefined) return
    let wsMap = existingByWs
    if (wsMap === undefined) {
        wsMap = new Map()
        liveDigestCache.set(dbCacheKey, wsMap)
    }
    wsMap.delete(effectiveWorkspace)
    if (wsMap.size >= MAX_DIGEST_CACHE_WORKSPACES) {
        for (const [k, v] of wsMap) {
            if (now >= v.expiresAt || v.expiresAt - now > LIVE_DIGEST_TTL_MS) wsMap.delete(k)
        }
        while (wsMap.size >= MAX_DIGEST_CACHE_WORKSPACES) {
            const oldest = wsMap.keys().next().value
            if (oldest === undefined) break
            wsMap.delete(oldest)
        }
    }
    wsMap.set(effectiveWorkspace, { snapshot, expiresAt })
}

function resolvePersistedDigest(
    context: ResourceContext,
    effectiveWorkspace: string,
    allowRawPersisted: boolean
): { snapshot: unknown; source: 'persisted'; computedAt?: string } | null {
    try {
        const dbSnapshot = context.db?.getLatestAnalyticsSnapshot?.('digest', effectiveWorkspace)
        if (!dbSnapshot) return null
        const parsed = parseDigestSnapshot(dbSnapshot.data)
        if (parsed !== null) {
            return { snapshot: parsed, source: 'persisted', computedAt: dbSnapshot.createdAt }
        }
        if (allowRawPersisted && dbSnapshot.data !== undefined && dbSnapshot.data !== null) {
            return {
                snapshot: dbSnapshot.data,
                source: 'persisted',
                computedAt: dbSnapshot.createdAt,
            }
        }
        return null
    } catch (error) {
        logger.debug('Failed to read persisted digest snapshot (non-critical)', {
            module: 'BRIEFING',
            operation: 'insights-persisted-read',
            error: error instanceof Error ? error.message : String(error),
        })
        return null
    }
}

/**
 * Resolve and cache the latest live digest snapshot for (`context.db`, `lane`, `dbPath`, `effectiveWorkspace`) (60s TTL),
 * or return the persisted DB snapshot when live compute is unavailable.
 */
export function resolveCachedOrLiveDigest(
    context: ResourceContext,
    workspaceId?: string
): { snapshot: DigestSnapshot; source: 'computed' | 'persisted'; computedAt?: string } | null
export function resolveCachedOrLiveDigest(
    context: ResourceContext,
    workspaceId: string | undefined,
    options: { allowRawPersisted: true }
): { snapshot: unknown; source: 'computed' | 'persisted'; computedAt?: string } | null
export function resolveCachedOrLiveDigest(
    context: ResourceContext,
    workspaceId?: string,
    options?: { allowRawPersisted?: boolean }
): { snapshot: unknown; source: 'computed' | 'persisted'; computedAt?: string } | null {
    const trimmedWorkspace = workspaceId?.trim()
    const effectiveWorkspace =
        trimmedWorkspace !== undefined && trimmedWorkspace !== ''
            ? trimmedWorkspace
            : resourceWorkspace(context)
    const dbObj: unknown = context.db
    const dbCacheKey = typeof dbObj === 'object' && dbObj !== null ? dbObj : undefined
    const lane = getRequestContext()?.useTestDb === true ? 'test' : 'primary'
    const wsCacheKey = `${lane}\0${context.db?.getDbPath?.() ?? ''}\0${effectiveWorkspace}`
    const byWs = dbCacheKey !== undefined ? liveDigestCache.get(dbCacheKey) : undefined
    const cachedDigest = byWs?.get(wsCacheKey)
    const now = Date.now()
    if (cachedDigest !== undefined) {
        if (now < cachedDigest.expiresAt && cachedDigest.expiresAt - now <= LIVE_DIGEST_TTL_MS) {
            // [INTENT] Refresh insertion order for true LRU eviction.
            byWs?.delete(wsCacheKey)
            byWs?.set(wsCacheKey, cachedDigest)
            return { snapshot: cachedDigest.snapshot, source: 'computed' }
        }
        byWs?.delete(wsCacheKey)
    }

    try {
        const liveDigest = context.db?.computeDigest?.(effectiveWorkspace)
        if (liveDigest !== undefined) {
            writeLiveDigestCache(
                dbCacheKey,
                byWs,
                wsCacheKey,
                liveDigest,
                now + LIVE_DIGEST_TTL_MS,
                now
            )
            logger.debug('Live digest computed for briefing', {
                module: 'BRIEFING',
                operation: 'insights-live-compute',
            })
            return { snapshot: liveDigest, source: 'computed' }
        }
    } catch (error) {
        logger.debug('Failed to compute live digest (non-critical)', {
            module: 'BRIEFING',
            operation: 'insights-live-compute',
            error: error instanceof Error ? error.message : String(error),
        })
    }

    return resolvePersistedDigest(context, effectiveWorkspace, options?.allowRawPersisted === true)
}

/**
 * Build the insights section from the latest digest snapshot.
 *
 * Resolution order:
 * 1. Live compute with 60s TTL cache
 * 2. Persisted DB snapshot (survives server restarts / fallback if compute fails)
 *
 * Returns null only when `resolveCachedOrLiveDigest` returns null (live `computeDigest`
 * unavailable/throws and no valid persisted `'digest'` snapshot exists); empty-DB gating
 * happens in caller `buildBriefingSyncSections`.
 */
export function buildInsightsSection(
    context: ResourceContext,
    workspaceId?: string,
    options?: { includeTopImportance?: boolean }
): BriefingInsights | null {
    const resolved = resolveCachedOrLiveDigest(context, workspaceId)
    if (!resolved) return null
    return formatDigest(resolved.snapshot, options?.includeTopImportance !== false)
}

function formatDigest(
    snapshot: DigestSnapshot,
    includeTopImportance = true
): BriefingInsights {
    let activityTrend: string
    if (snapshot.activityGrowthPercent !== null) {
        const sign = snapshot.activityGrowthPercent >= 0 ? '+' : ''
        activityTrend = `${sign}${String(snapshot.activityGrowthPercent)}% vs. last period (${String(snapshot.currentPeriodEntries)} entries)`
    } else {
        activityTrend = `${String(snapshot.currentPeriodEntries)} entries this period`
    }

    let significanceSpike: string | null = null
    if (snapshot.currentPeriodSignificant > 0) {
        if (snapshot.significanceMultiplier !== null && snapshot.significanceMultiplier > 1.5) {
            significanceSpike = `${String(snapshot.currentPeriodSignificant)} significant entries (${String(snapshot.significanceMultiplier)}× avg)`
        } else {
            significanceSpike = `${String(snapshot.currentPeriodSignificant)} significant entries this period`
        }
    }

    return {
        activityTrend,
        significanceSpike,
        staleProjects: snapshot.staleProjects.map((p) => ({
            projectNumber: p.projectNumber,
            daysSilent: p.daysSilent,
        })),
        topImportance: includeTopImportance
            ? snapshot.topImportanceEntries.map((e) => ({
                  id: e.id,
                  score: e.score,
                  preview: sliceUntrustedInline(extractPreview(e.preview, 80), 81),
              }))
            : [],
        ...(snapshot.currentRelDensity > 0
            ? { relationshipDensity: snapshot.currentRelDensity }
            : {}),
    }
}
