import type { Statement } from 'better-sqlite3'
import type { ImportanceBreakdown, ImportanceResult, JournalEntry } from '../../../types/index.js'
import { effectiveWorkspace } from '../../workspace-scope.js'
import { type EntriesSharedContext, rowToObject } from './shared.js'
import { getEntriesByIds } from './crud.js'
import { SCOPED_IN_PARAM_BUCKETS, bucketInParams } from '../row-helpers.js'
import {
    DEFAULT_IMPORTANCE_STATS,
    computeBreakdownScore,
    loadImportanceStats,
} from './importance-stats-helpers.js'
import {
    computeFeedbackMultiplier,
    hydrateFeedbackDetailFromRow,
} from './feedback.js'
import { normalizeSqliteUtcTimestamp } from '../../../handlers/tools/git-staleness-noise.js'
import {
    ARCHIVED_PEER_CITATION_FACTOR,
    CAUSAL_RELATIONSHIP_TYPES,
    DEFAULT_DIRECTIONAL_WEIGHT,
    DEFAULT_TRUST_BASELINE,
    IMPORTANCE_WEIGHTS,
    INBOUND_DIRECTIONAL_WEIGHTS,
    MAX_WEIGHTED_CAUSAL_AT,
    MAX_WEIGHTED_REL_AT,
    OUTBOUND_DIRECTIONAL_WEIGHTS,
    RECENCY_WINDOW_DAYS,
    SIGNIFICANCE_TYPE_BASELINE,
    SUPERSESSION_MAX_DISCOUNT,
    SUP_NOISE_TAGS_CTE_SQL,
    WEIGHT_MICRO_SCALE,
    buildImportanceCte,
    buildImportanceSqlExpression,
    buildInboundRelBranchSelectSql,
    buildOutboundRelBranchSelectSql,
    buildPeerTrustSql,
    buildRelStatsOuterAggColumnsSql,
    buildScopedFtsImportanceCte,
    buildStatsCteBody,
    buildSupersedingNoiseExclusionSql,
    type PeerSqlAlias,
    type StatsSeedCte,
} from './importance-sql.js'

export {
    ARCHIVED_PEER_CITATION_FACTOR,
    CAUSAL_RELATIONSHIP_TYPES,
    DEFAULT_DIRECTIONAL_WEIGHT,
    DEFAULT_TRUST_BASELINE,
    IMPORTANCE_WEIGHTS,
    INBOUND_DIRECTIONAL_WEIGHTS,
    MAX_WEIGHTED_CAUSAL_AT,
    MAX_WEIGHTED_REL_AT,
    OUTBOUND_DIRECTIONAL_WEIGHTS,
    RECENCY_WINDOW_DAYS,
    SIGNIFICANCE_TYPE_BASELINE,
    SUPERSESSION_MAX_DISCOUNT,
    SUP_NOISE_TAGS_CTE_SQL,
    WEIGHT_MICRO_SCALE,
    buildImportanceCte,
    buildImportanceSqlExpression,
    buildInboundRelBranchSelectSql,
    buildOutboundRelBranchSelectSql,
    buildPeerTrustSql,
    buildRelStatsOuterAggColumnsSql,
    buildScopedFtsImportanceCte,
    buildStatsCteBody,
    buildSupersedingNoiseExclusionSql,
    type PeerSqlAlias,
    type StatsSeedCte,
}

function round2(n: number): number {
    return Math.round(n * 100) / 100
}

function clampUnitScore(value: number | null, fallback: number): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
    return Math.min(1.0, Math.max(0.0, value))
}

// [INVARIANT] Weights, clamping, validation penalty (-0.55), trust factor (0.65 + 1.15 * trust), anchor/supersession modifiers, and rounding order must match `buildImportanceSqlExpression()` in `importance-sql.ts`.
export function computeImportanceBreakdownAndScore(params: {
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
}): ImportanceResult {
    const safeImpact = clampUnitScore(params.impactScore, 0.0)
    const safeTrust = clampUnitScore(params.trustScore, DEFAULT_TRUST_BASELINE)
    const hasSignificance =
        typeof params.significanceType === 'string' && params.significanceType.length > 0
    const significanceRaw = Math.max(safeImpact, hasSignificance ? SIGNIFICANCE_TYPE_BASELINE : 0.0)
    const relationshipsRaw = Math.min(params.relWeight / MAX_WEIGHTED_REL_AT, 1.0)
    const causalRaw = Math.min(params.causalWeight / MAX_WEIGHTED_CAUSAL_AT, 1.0)

    const entryMs =
        typeof params.timestamp === 'string'
            ? Date.parse(normalizeSqliteUtcTimestamp(params.timestamp))
            : Number.NaN
    const daysSince = Number.isFinite(entryMs)
        ? Math.max(0, (params.nowMs - entryMs) / 86_400_000)
        : RECENCY_WINDOW_DAYS
    const recencyRaw = Math.min(1, Math.max(0, 1 - daysSince / RECENCY_WINDOW_DAYS))

    const anchorMultiplier =
        params.worstStatusRank === 1 ? 0.1 : params.worstStatusRank === 2 ? 0.8 : 1.0
    const validationStatus = params.validationStatus ?? 'none'
    const validationPenalty = validationStatus === 'failed' ? -0.55 : 0.0
    const trustMultiplier = Math.max(0.1, 0.65 + 1.15 * safeTrust + validationPenalty)
    const trustAnchorModifier = anchorMultiplier * trustMultiplier
    const feedbackMultiplier = computeFeedbackMultiplier(params.usefulCount, params.notUsefulCount)
    const rawSupTrust =
        params.entryType === 'maintenance' ? params.maxAnySupTrust : params.maxNonMaintSupTrust
    const effectiveSupTrust = clampUnitScore(rawSupTrust, 0.0)
    const supersessionMultiplier = 1.0 - SUPERSESSION_MAX_DISCOUNT * effectiveSupTrust
    const totalModifier = trustAnchorModifier * feedbackMultiplier * supersessionMultiplier

    const w = IMPORTANCE_WEIGHTS
    const breakdown: ImportanceBreakdown = {
        significance: round2(significanceRaw * w.significance),
        relationships: round2(relationshipsRaw * w.relationships),
        causal: round2(causalRaw * w.causal),
        recency: round2(recencyRaw * w.recency),
        trustModifier: round2(trustAnchorModifier),
        feedbackModifier: round2(feedbackMultiplier),
        supersessionModifier: round2(supersessionMultiplier),
    }

    const baseScore =
        significanceRaw * w.significance +
        relationshipsRaw * w.relationships +
        causalRaw * w.causal +
        recencyRaw * w.recency

    return { score: round2(baseScore * totalModifier), breakdown }
}

function buildCalculateImportanceSql(scoped: boolean): string {
    const peerWsClause = scoped ? ' AND p.workspace_id = ?' : ''
    return `SELECT
        m.entry_type as entryType,
        m.significance_type as significanceType,
        m.impact_score as impactScore,
        m.trust_score as trustScore,
        m.validation_status as validationStatus,
        m.timestamp,
        COALESCE(rel.rel_count, 0) AS rel_count,
        COALESCE(rel.rel_weight, 0.0) AS rel_weight,
        COALESCE(rel.causal_weight, 0.0) AS rel_weight_causal,
        COALESCE(rel.max_non_maint_sup_trust, 0.0) AS max_non_maint_sup_trust,
        COALESCE(rel.max_any_sup_trust, 0.0) AS max_any_sup_trust,
        COALESCE(ef.useful_count, 0) AS useful_count,
        COALESCE(ef.not_useful_count, 0) AS not_useful_count,
        ef.entry_id AS fb_entry_id,
        ef.last_query_id AS fb_last_query_id,
        ef.last_feedback_at AS fb_last_feedback_at,
        (SELECT MIN(
            CASE status
                WHEN 'invalidated' THEN 1
                WHEN 'stale' THEN 2
                ELSE 3
            END
         ) FROM entry_anchors WHERE entry_id = ?) AS worst_status_rank
    FROM memory_journal m
    CROSS JOIN (
        SELECT
            ${buildRelStatsOuterAggColumnsSql()}
        FROM (
            SELECT ${buildOutboundRelBranchSelectSql('p')}
            FROM relationships r
            CROSS JOIN memory_journal p ON p.id = r.to_entry_id AND p.deleted_at IS NULL AND r.from_entry_id != r.to_entry_id${peerWsClause}
            WHERE r.from_entry_id = ?
            UNION ALL
            SELECT ${buildInboundRelBranchSelectSql('p', false)}
            FROM relationships r
            CROSS JOIN memory_journal p ON p.id = r.from_entry_id AND p.deleted_at IS NULL${peerWsClause}
            WHERE r.to_entry_id = ? AND r.from_entry_id != ?
        )
    ) rel
    LEFT JOIN entry_feedback ef ON ef.entry_id = m.id
    WHERE m.id = ? AND m.deleted_at IS NULL${scoped ? ' AND m.workspace_id = ?' : ''}`
}

const SCOPED_CALCULATE_IMPORTANCE_SQL = buildCalculateImportanceSql(true)
const UNSCOPED_CALCULATE_IMPORTANCE_SQL = buildCalculateImportanceSql(false)
const calculateImportanceStmtCache = new WeakMap<
    EntriesSharedContext['db'],
    {
        scoped?: Statement
        unscoped?: Statement
    }
>()

function getCalculateImportanceStmt(
    db: EntriesSharedContext['db'],
    scoped: boolean
): Statement {
    let entry = calculateImportanceStmtCache.get(db)
    if (entry === undefined) {
        entry = {}
        calculateImportanceStmtCache.set(db, entry)
    }
    if (scoped) {
        entry.scoped ??= db.prepare(SCOPED_CALCULATE_IMPORTANCE_SQL)
        return entry.scoped
    }
    entry.unscoped ??= db.prepare(UNSCOPED_CALCULATE_IMPORTANCE_SQL)
    return entry.unscoped
}

export function calculateImportance(
    context: EntriesSharedContext,
    entryId: number,
    workspaceId?: string
): ImportanceResult | null {
    if (!Number.isSafeInteger(entryId) || entryId <= 0) return null
    const { db } = context
    const scopeId = effectiveWorkspace(workspaceId)
    const scoped = scopeId !== '*'
    const stmt = getCalculateImportanceStmt(db, scoped)

    const params = scoped
        ? [entryId, scopeId, entryId, scopeId, entryId, entryId, entryId, scopeId]
        : [entryId, entryId, entryId, entryId, entryId]
    const row = rowToObject(stmt.get(...params))

    if (!row) return null

    const computed = computeImportanceBreakdownAndScore({
        entryType: typeof row['entryType'] === 'string' ? row['entryType'] : null,
        impactScore: typeof row['impactScore'] === 'number' ? row['impactScore'] : 0.0,
        significanceType:
            typeof row['significanceType'] === 'string' ? row['significanceType'] : null,
        trustScore:
            typeof row['trustScore'] === 'number' ? row['trustScore'] : DEFAULT_TRUST_BASELINE,
        validationStatus:
            typeof row['validationStatus'] === 'string' ? row['validationStatus'] : 'none',
        timestamp: typeof row['timestamp'] === 'string' ? row['timestamp'] : '',
        relCount: typeof row['rel_count'] === 'number' ? row['rel_count'] : 0,
        relWeight: typeof row['rel_weight'] === 'number' ? row['rel_weight'] : 0.0,
        causalWeight: typeof row['rel_weight_causal'] === 'number' ? row['rel_weight_causal'] : 0.0,
        maxNonMaintSupTrust:
            typeof row['max_non_maint_sup_trust'] === 'number' ? row['max_non_maint_sup_trust'] : 0.0,
        maxAnySupTrust: typeof row['max_any_sup_trust'] === 'number' ? row['max_any_sup_trust'] : 0.0,
        worstStatusRank: typeof row['worst_status_rank'] === 'number' ? row['worst_status_rank'] : 3,
        usefulCount: typeof row['useful_count'] === 'number' ? row['useful_count'] : 0,
        notUsefulCount: typeof row['not_useful_count'] === 'number' ? row['not_useful_count'] : 0,
        nowMs: Date.now(),
    })
    return { ...computed, feedback: hydrateFeedbackDetailFromRow(row) }
}

/**
 * Batch-attaches rounded importanceScore values directly onto an array of hydrated JournalEntry objects.
 * Uses 3 bucketed SQL query sets (`relationships`, `entry_anchors`, and `entry_feedback`) via `loadImportanceStats`.
 * [BOUNDARY] Omitting `workspaceId` applies `'scoped'` per-entry same-workspace peer isolation (not `'default'`); `'*'` disables peer isolation.
 */
export function attachImportanceScoresToEntries(
    context: EntriesSharedContext,
    entries: JournalEntry[],
    workspaceId?: string
): void {
    if (entries.length === 0) return

    const { db } = context
    const scopeId = workspaceId !== undefined ? effectiveWorkspace(workspaceId) : 'scoped'
    const firstWs = entries[0]?.workspaceId
    const concreteWs =
        workspaceId !== undefined && scopeId !== '*'
            ? scopeId
            : scopeId !== '*' &&
                firstWs !== undefined &&
                firstWs !== '' &&
                entries.every((e) => e.workspaceId === firstWs)
              ? firstWs
              : undefined
    const validIds = entries.map((e) => e.id)
    const relData = loadImportanceStats(db, validIds, scopeId !== '*', concreteWs)
    const nowMs = Date.now()

    for (const entry of entries) {
        const stats = relData.get(entry.id) ?? DEFAULT_IMPORTANCE_STATS
        entry.importanceScore = computeBreakdownScore(
            entry,
            stats,
            nowMs,
            computeImportanceBreakdownAndScore
        ).score
    }
}

interface ImportanceScalarRow {
    id: number
    entryType: unknown
    significanceType: unknown
    impactScore: unknown
    trustScore: unknown
    validationStatus: unknown
    timestamp: unknown
}

/**
 * Lightweight batch importance calculation fetching only scalar importance columns (no content/tags).
 */
export function getImportanceScoresByIds(
    context: EntriesSharedContext,
    entryIds: number[],
    workspaceId?: string
): Map<number, ImportanceResult> {
    const result = new Map<number, ImportanceResult>()
    const safeIds = Array.from(new Set(entryIds.filter((id) => Number.isSafeInteger(id) && id > 0)))
    if (safeIds.length === 0) return result

    const { db } = context
    const scopeId = effectiveWorkspace(workspaceId)
    const wsClause = scopeId !== '*' ? ' AND workspace_id = ?' : ''
    const wsParams = scopeId !== '*' ? [scopeId] : []
    const scalarRows: ImportanceScalarRow[] = []

    for (const { placeholders, params } of bucketInParams(safeIds, SCOPED_IN_PARAM_BUCKETS)) {
        const rows = db
            .prepare<unknown[], ImportanceScalarRow>(
                `SELECT id, entry_type as entryType, significance_type as significanceType, impact_score as impactScore, trust_score as trustScore, validation_status as validationStatus, timestamp
                 FROM memory_journal
                 WHERE deleted_at IS NULL${wsClause} AND id IN (${placeholders})`
            )
            .all(...wsParams, ...params)
        for (const r of rows) scalarRows.push(r)
    }
    if (scalarRows.length === 0) return result

    const relData = loadImportanceStats(
        db,
        scalarRows.map((r) => r.id),
        scopeId !== '*',
        scopeId !== '*' ? scopeId : undefined
    )
    const nowMs = Date.now()
    for (const row of scalarRows) {
        result.set(
            row.id,
            computeBreakdownScore(
                {
                    entryType: typeof row.entryType === 'string' ? row.entryType : null,
                    significanceType:
                        typeof row.significanceType === 'string' ? row.significanceType : null,
                    impactScore: typeof row.impactScore === 'number' ? row.impactScore : null,
                    trustScore: typeof row.trustScore === 'number' ? row.trustScore : null,
                    validationStatus:
                        typeof row.validationStatus === 'string' ? row.validationStatus : null,
                    timestamp: typeof row.timestamp === 'string' ? row.timestamp : '',
                },
                relData.get(row.id) ?? DEFAULT_IMPORTANCE_STATS,
                nowMs,
                computeImportanceBreakdownAndScore
            )
        )
    }
    return result
}

export function getEntriesByIdsWithImportance(
    context: EntriesSharedContext,
    entryIds: number[],
    workspaceId?: string
): Map<number, { entry: JournalEntry; importance: ImportanceResult }> {
    const result = new Map<number, { entry: JournalEntry; importance: ImportanceResult }>()
    if (entryIds.length === 0) return result

    const entriesMap = getEntriesByIds(context, entryIds, workspaceId)
    if (entriesMap.size === 0) return result

    const { db } = context
    const scopeId = effectiveWorkspace(workspaceId)
    const validIds = Array.from(entriesMap.keys())
    let concreteWs: string | undefined = scopeId !== '*' ? scopeId : undefined
    if (workspaceId === undefined) {
        const firstEntry = entriesMap.values().next().value
        const firstWs = firstEntry?.workspaceId
        if (firstWs !== undefined && firstWs !== '') {
            let allSame = true
            for (const e of entriesMap.values()) {
                if (e.workspaceId !== firstWs) {
                    allSame = false
                    break
                }
            }
            if (allSame) concreteWs = firstWs
        }
    }
    const relData = loadImportanceStats(db, validIds, scopeId !== '*', concreteWs)
    const nowMs = Date.now()

    for (const [id, entry] of entriesMap.entries()) {
        const stats = relData.get(id) ?? DEFAULT_IMPORTANCE_STATS
        result.set(id, {
            entry,
            importance: computeBreakdownScore(
                entry,
                stats,
                nowMs,
                computeImportanceBreakdownAndScore
            ),
        })
    }

    return result
}
