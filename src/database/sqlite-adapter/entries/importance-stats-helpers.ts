import type { Database, Statement } from 'better-sqlite3'
import type { ImportanceResult } from '../../../types/index.js'
import type { EntriesSharedContext } from './shared.js'
import { DUAL_IN_PARAM_BUCKETS, bucketInParams } from '../row-helpers.js'
import { loadFeedbackStatsChunk } from './feedback.js'
import {
    SUP_NOISE_TAGS_CTE_SQL,
    buildInboundRelBranchSelectSql,
    buildOutboundRelBranchSelectSql,
    buildRelStatsOuterAggColumnsSql,
} from './importance-sql.js'

/** Per-entry relationship/anchor/feedback statistics feeding the importance score. */
export interface ImportanceStats {
    relCount: number
    relWeight: number
    causalWeight: number
    maxNonMaintSupTrust: number
    maxAnySupTrust: number
    worstStatusRank: number
    usefulCount: number
    notUsefulCount: number
}

export const DEFAULT_IMPORTANCE_STATS: Readonly<ImportanceStats> = Object.freeze({
    relCount: 0,
    relWeight: 0,
    causalWeight: 0,
    maxNonMaintSupTrust: 0,
    maxAnySupTrust: 0,
    worstStatusRank: 3,
    usefulCount: 0,
    notUsefulCount: 0,
})

interface RelStatsAggRow {
    entry_id: number
    rel_count: number
    rel_weight: number | null
    causal_weight: number | null
    max_non_maint_sup_trust: number | null
    max_any_sup_trust: number | null
}

const REL_STATS_CHUNK_SQL_CACHE = new Map<string, string>()
const ANCHOR_STATS_CHUNK_SQL_CACHE = new Map<number, string>()
const relStatsStmtCache = new WeakMap<Database, Map<string, Statement<unknown[], RelStatsAggRow>>>()
const anchorStatsStmtCache = new WeakMap<
    Database,
    Map<number, Statement<unknown[], { entry_id: number; worst_status_rank: number }>>
>()

function getRelStatsStmt(
    db: EntriesSharedContext['db'],
    marks: string,
    bucketLen: number,
    useConcreteWs: boolean,
    scopedPeerWorkspace: boolean
): Statement<unknown[], RelStatsAggRow> {
    const mode = useConcreteWs ? 'c' : scopedPeerWorkspace ? 's' : 'w'
    const cacheKey = `${mode}:${String(bucketLen)}`
    let byKey = relStatsStmtCache.get(db)
    if (byKey === undefined) {
        byKey = new Map()
        relStatsStmtCache.set(db, byKey)
    }
    let stmt = byKey.get(cacheKey)
    if (stmt === undefined) {
        const sql = getRelStatsChunkSql(marks, bucketLen, useConcreteWs, scopedPeerWorkspace)
        stmt = db.prepare<unknown[], RelStatsAggRow>(sql)
        byKey.set(cacheKey, stmt)
    }
    return stmt
}

function getAnchorStatsStmt(
    db: EntriesSharedContext['db'],
    marks: string,
    bucketLen: number
): Statement<unknown[], { entry_id: number; worst_status_rank: number }> {
    let byLen = anchorStatsStmtCache.get(db)
    if (byLen === undefined) {
        byLen = new Map()
        anchorStatsStmtCache.set(db, byLen)
    }
    let stmt = byLen.get(bucketLen)
    if (stmt === undefined) {
        let anchorSql = ANCHOR_STATS_CHUNK_SQL_CACHE.get(bucketLen)
        if (anchorSql === undefined) {
            anchorSql = `
        SELECT entry_id,
               MIN(CASE status WHEN 'invalidated' THEN 1 WHEN 'stale' THEN 2 ELSE 3 END) AS worst_status_rank
        FROM entry_anchors WHERE entry_id IN (${marks})
        GROUP BY entry_id
    `
            ANCHOR_STATS_CHUNK_SQL_CACHE.set(bucketLen, anchorSql)
        }
        stmt = db.prepare<unknown[], { entry_id: number; worst_status_rank: number }>(anchorSql)
        byLen.set(bucketLen, stmt)
    }
    return stmt
}

// [INVARIANT] Cache key is `mode:bucketLen` ('c'|'s'|'w'); bind order matches `loadRelStatsChunk`, `CROSS JOIN` preserves peer scoping, and `bucketLen >= 8` materializes `SUP_NOISE_TAGS_CTE_SQL`.
function getRelStatsChunkSql(
    marks: string,
    bucketLen: number,
    useConcreteWs: boolean,
    scopedPeerWorkspace: boolean
): string {
    const mode = useConcreteWs ? 'c' : scopedPeerWorkspace ? 's' : 'w'
    const cacheKey = `${mode}:${String(bucketLen)}`
    const cached = REL_STATS_CHUNK_SQL_CACHE.get(cacheKey)
    if (cached !== undefined) return cached

    const useMaterializedNoiseCte = bucketLen >= 8
    const fromJoin = useConcreteWs
        ? 'CROSS JOIN memory_journal peer ON peer.id = r.to_entry_id AND peer.deleted_at IS NULL AND peer.workspace_id = ? AND r.from_entry_id != r.to_entry_id'
        : scopedPeerWorkspace
          ? 'CROSS JOIN memory_journal self_e ON self_e.id = r.from_entry_id CROSS JOIN memory_journal peer ON peer.id = r.to_entry_id AND peer.deleted_at IS NULL AND peer.workspace_id = self_e.workspace_id AND r.from_entry_id != r.to_entry_id'
          : 'CROSS JOIN memory_journal peer ON peer.id = r.to_entry_id AND peer.deleted_at IS NULL AND r.from_entry_id != r.to_entry_id'
    const toJoin = useConcreteWs
        ? 'CROSS JOIN memory_journal peer ON peer.id = r.from_entry_id AND peer.deleted_at IS NULL AND peer.workspace_id = ? AND r.from_entry_id != r.to_entry_id'
        : scopedPeerWorkspace
          ? 'CROSS JOIN memory_journal self_e ON self_e.id = r.to_entry_id CROSS JOIN memory_journal peer ON peer.id = r.from_entry_id AND peer.deleted_at IS NULL AND peer.workspace_id = self_e.workspace_id AND r.from_entry_id != r.to_entry_id'
          : 'CROSS JOIN memory_journal peer ON peer.id = r.from_entry_id AND peer.deleted_at IS NULL AND r.from_entry_id != r.to_entry_id'
    const ctePrefix = useMaterializedNoiseCte ? `WITH ${SUP_NOISE_TAGS_CTE_SQL}\n        ` : ''
    const sql = `
        ${ctePrefix}SELECT entry_id,
               ${buildRelStatsOuterAggColumnsSql()}
        FROM (
            SELECT ${buildOutboundRelBranchSelectSql('peer')}
            FROM relationships r
            ${fromJoin}
            WHERE r.from_entry_id IN (${marks})
            UNION ALL
            SELECT ${buildInboundRelBranchSelectSql('peer', useMaterializedNoiseCte)}
            FROM relationships r
            ${toJoin}
            WHERE r.to_entry_id IN (${marks})
        )
        GROUP BY entry_id
    `
    REL_STATS_CHUNK_SQL_CACHE.set(cacheKey, sql)
    return sql
}

function loadRelStatsChunk(
    db: EntriesSharedContext['db'],
    marks: string,
    bucket: number[],
    relData: Map<number, ImportanceStats>,
    scopedPeerWorkspace: boolean,
    concreteWorkspaceId?: string
): void {
    const useConcreteWs =
        scopedPeerWorkspace &&
        concreteWorkspaceId !== undefined &&
        concreteWorkspaceId !== '' &&
        concreteWorkspaceId !== '*'
    const stmt = getRelStatsStmt(db, marks, bucket.length, useConcreteWs, scopedPeerWorkspace)
    const queryParams: unknown[] = useConcreteWs
        ? [concreteWorkspaceId, ...bucket, concreteWorkspaceId, ...bucket]
        : [...bucket, ...bucket]
    const rows = stmt.all(...queryParams)
    for (const row of rows) {
        const d = relData.get(row.entry_id)
        if (d) {
            d.relCount = row.rel_count
            d.relWeight = row.rel_weight ?? 0
            d.causalWeight = row.causal_weight ?? 0
            d.maxNonMaintSupTrust = row.max_non_maint_sup_trust ?? 0
            d.maxAnySupTrust = row.max_any_sup_trust ?? 0
        }
    }
}

function loadAnchorStatsChunk(
    db: EntriesSharedContext['db'],
    marks: string,
    bucket: number[],
    relData: Map<number, ImportanceStats>
): void {
    const anchorRows = getAnchorStatsStmt(db, marks, bucket.length).all(...bucket)
    for (const row of anchorRows) {
        const d = relData.get(row.entry_id)
        if (d) {
            d.worstStatusRank = row.worst_status_rank
        }
    }
}

/**
 * Load directional peer-trust-weighted relationship stats, worst anchor status, and `entry_feedback`
 * usefulness counts for a set of entries using bucketed batched queries.
 * When `scopedPeerWorkspace` is true, foreign-workspace relationship peers are excluded.
 */
export function loadImportanceStats(
    db: EntriesSharedContext['db'],
    validIds: number[],
    scopedPeerWorkspace = true,
    concreteWorkspaceId?: string
): Map<number, ImportanceStats> {
    const relData = new Map<number, ImportanceStats>()
    for (const id of validIds) {
        if (!Number.isSafeInteger(id) || id <= 0 || relData.has(id)) continue
        relData.set(id, {
            relCount: 0,
            relWeight: 0,
            causalWeight: 0,
            maxNonMaintSupTrust: 0,
            maxAnySupTrust: 0,
            worstStatusRank: 3,
            usefulCount: 0,
            notUsefulCount: 0,
        })
    }
    const uniqueIds = Array.from(relData.keys())
    if (uniqueIds.length === 0) return relData
    for (const { placeholders, params } of bucketInParams(uniqueIds, DUAL_IN_PARAM_BUCKETS)) {
        loadRelStatsChunk(db, placeholders, params, relData, scopedPeerWorkspace, concreteWorkspaceId)
    }
    for (const { placeholders, params } of bucketInParams(uniqueIds)) {
        loadAnchorStatsChunk(db, placeholders, params, relData)
        loadFeedbackStatsChunk(db, placeholders, params, (entryId, usefulCount, notUsefulCount) => {
            const d = relData.get(entryId)
            if (d !== undefined) {
                d.usefulCount = usefulCount
                d.notUsefulCount = notUsefulCount
            }
        })
    }
    return relData
}

export function computeBreakdownScore(
    entry: {
        entryType?: string | null | undefined
        impactScore?: number | null | undefined
        significanceType?: string | null | undefined
        trustScore?: number | null | undefined
        validationStatus?: string | null | undefined
        timestamp: string
    },
    stats: ImportanceStats,
    nowMs: number,
    computeFn: (params: {
        entryType: string | null
        impactScore: number | null
        significanceType: string | null
        trustScore: number | null
        validationStatus: string | null
        timestamp: string
        relCount: number
        relWeight: number
        causalWeight: number
        maxNonMaintSupTrust: number
        maxAnySupTrust: number
        worstStatusRank: number
        usefulCount: number
        notUsefulCount: number
        nowMs: number
    }) => ImportanceResult
): ImportanceResult {
    return computeFn({
        entryType: entry.entryType ?? null,
        impactScore: entry.impactScore ?? null,
        significanceType: entry.significanceType ?? null,
        trustScore: entry.trustScore ?? null,
        validationStatus: entry.validationStatus ?? null,
        timestamp: entry.timestamp,
        relCount: stats.relCount,
        relWeight: stats.relWeight,
        causalWeight: stats.causalWeight,
        maxNonMaintSupTrust: stats.maxNonMaintSupTrust,
        maxAnySupTrust: stats.maxAnySupTrust,
        worstStatusRank: stats.worstStatusRank,
        usefulCount: stats.usefulCount,
        notUsefulCount: stats.notUsefulCount,
        nowMs,
    })
}
