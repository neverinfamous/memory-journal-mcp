import type { ImportanceBreakdown, ImportanceResult, JournalEntry } from '../../../types/index.js'
import { effectiveWorkspace } from '../../workspace-scope.js'
import { type EntriesSharedContext, rowToObject } from './shared.js'
import { getEntriesByIds } from './crud.js'
import { SCOPED_IN_PARAM_BUCKETS, bucketInParams } from '../row-helpers.js'
import {
    type ImportanceStats,
    computeBreakdownScore,
    loadImportanceStats,
} from './importance-stats-helpers.js'
import {
    buildFeedbackMultiplierSql,
    computeFeedbackMultiplier,
    hydrateFeedbackDetailFromRow,
} from './feedback.js'
import { normalizeSqliteUtcTimestamp } from '../../../handlers/tools/git-staleness-noise.js'

export const IMPORTANCE_WEIGHTS = {
    significance: 0.3,
    relationships: 0.35,
    causal: 0.2,
    recency: 0.15,
} as const

/** Relationship count at which the relationships component reaches its maximum score (1.0) */
export const MAX_RELATIONSHIP_SCORE_AT = 5
/** Causal relationship count at which the causal component reaches its maximum score (1.0) */
export const MAX_CAUSAL_SCORE_AT = 3
/** Number of days after which the recency component decays to zero */
export const RECENCY_WINDOW_DAYS = 90
/** Baseline significance value when significance_type is set without a higher impact_score */
export const SIGNIFICANCE_TYPE_BASELINE = 0.5
/** Neutral baseline trust score assumed when mechanical gates pass with 0 recorded audits */
export const DEFAULT_TRUST_BASELINE = 0.25

export function buildStatsCteBody(
    seedCte?: { name: string; col: string },
    scopedPeerWorkspace = false
): string {
    const seedRelFrom = seedCte
        ? `FROM ${seedCte.name} s CROSS JOIN relationships r ON r.from_entry_id = s.${seedCte.col}`
        : 'FROM relationships r'
    const seedRelTo = seedCte
        ? `FROM ${seedCte.name} s CROSS JOIN relationships r ON r.to_entry_id = s.${seedCte.col}`
        : 'FROM relationships r'
    const anchorFrom = seedCte
        ? `FROM ${seedCte.name} s CROSS JOIN entry_anchors ea ON ea.entry_id = s.${seedCte.col}`
        : 'FROM entry_anchors ea'
    const peerWsClause =
        seedCte !== undefined && scopedPeerWorkspace ? ' AND peer.workspace_id = s.workspace_id' : ''
    return `
        rel_stats AS (
            SELECT entry_id,
                   COUNT(*) AS rel_count,
                   SUM(CASE WHEN relationship_type IN ('blocked_by', 'resolved', 'caused') THEN 1 ELSE 0 END) AS causal_count
            FROM (
                SELECT r.from_entry_id AS entry_id, r.relationship_type
                ${seedRelFrom}
                CROSS JOIN memory_journal peer ON peer.id = r.to_entry_id AND peer.deleted_at IS NULL AND r.from_entry_id != r.to_entry_id${peerWsClause}
                UNION ALL
                SELECT r.to_entry_id AS entry_id, r.relationship_type
                ${seedRelTo}
                CROSS JOIN memory_journal peer ON peer.id = r.from_entry_id AND peer.deleted_at IS NULL AND r.from_entry_id != r.to_entry_id${peerWsClause}
            )
            GROUP BY entry_id
        ),
        anchor_stats AS (
            SELECT ea.entry_id,
                   MIN(
                       CASE ea.status
                           WHEN 'invalidated' THEN 1
                           WHEN 'stale' THEN 2
                           ELSE 3
                       END
                   ) as worst_status_rank
            ${anchorFrom}
            GROUP BY ea.entry_id
        )`
}

/**
 * Build a Common Table Expression (CTE) which aggregates a relationship
 * count (rel_count) and a causal_count for entries present in relationships/entry_anchors.
 * When `scopedToWorkspace` is true, prepends a positional `?` filter (`ws_entries`)
 * to avoid full-table scans across all workspaces (callers must bind workspaceId first).
 * Used with buildImportanceSqlExpression.
 */
export function buildImportanceCte(
    scopedToWorkspace = false,
    options?: { projectNumber?: boolean; includeArchived?: boolean; extraConds?: readonly string[] }
): string {
    const hasProject = options?.projectNumber === true
    const excludeArchived = options?.includeArchived === false
    const extraConds = options?.extraConds ?? []
    if (scopedToWorkspace || hasProject || excludeArchived || extraConds.length > 0) {
        const conds = ['deleted_at IS NULL']
        if (excludeArchived) conds.push('is_archived = 0')
        if (scopedToWorkspace) conds.push('workspace_id = ?')
        if (hasProject) conds.push('project_number = ?')
        for (const c of extraConds) conds.push(c)
        return `
        ws_entries AS MATERIALIZED (
            SELECT id, workspace_id FROM memory_journal WHERE ${conds.join(' AND ')}
        ),${buildStatsCteBody({ name: 'ws_entries', col: 'id' }, scopedToWorkspace)}
    `
    }
    return buildStatsCteBody()
}

/**
 * Build a materialized FTS-scoped importance CTE so `${ftsTable} MATCH ?` (or unescaped
 * `fts.content LIKE ?` for `fts_trigram` `detail=none`) runs once and `rel_stats`/`anchor_stats`
 * only probe workspace/project-scoped matching entries.
 */
export function buildScopedFtsImportanceCte(
    scopedWorkspace = false,
    options?: {
        ftsTable?: 'fts_content' | 'fts_trigram'
        includeArchived?: boolean
        projectNumber?: boolean
        maxHits?: number
        extraConds?: readonly string[]
    }
): string {
    const ftsTable = options?.ftsTable ?? 'fts_content'
    const ftsPred = ftsTable === 'fts_trigram' ? 'fts.content LIKE ?' : `${ftsTable} MATCH ?`
    const conds = [ftsPred, 'mj.deleted_at IS NULL']
    if (options?.includeArchived !== true) conds.push('mj.is_archived = 0')
    if (scopedWorkspace) conds.push('mj.workspace_id = ?')
    if (options?.projectNumber === true) conds.push('mj.project_number = ?')
    if (options?.extraConds !== undefined) {
        for (const c of options.extraConds) conds.push(c)
    }
    const limitClause = options?.maxHits !== undefined ? '\n            ORDER BY fts.rank LIMIT ?' : ''
    return `
        fts_hits AS MATERIALIZED (
            SELECT fts.rowid AS entry_id, fts.rank AS fts_rank, mj.workspace_id AS workspace_id,
                   mj.impact_score, mj.significance_type, mj.timestamp, mj.trust_score, mj.validation_status
            FROM ${ftsTable} fts
            CROSS JOIN memory_journal mj ON mj.id = fts.rowid
            WHERE ${conds.join(' AND ')}${limitClause}
        ),${buildStatsCteBody({ name: 'fts_hits', col: 'entry_id' }, scopedWorkspace)}
    `
}

/**
 * Build an inline SQL expression that computes importance score per row.
 * Expects the entry table aliased as `e`, a LEFT JOIN on `rel_stats` aliased as `rs`,
 * a LEFT JOIN on `anchor_stats` aliased as `ans`, and a LEFT JOIN on `entry_feedback` aliased as `ef`.
 */
export function buildImportanceSqlExpression(): string {
    const w = IMPORTANCE_WEIGHTS
    // [INVARIANT] Round to 2 decimals in SQL with `(anchor * trust * feedback)` grouped identically to JS so
    // `ORDER BY importanceScore DESC, e.timestamp DESC, e.id DESC` never duplicates/skips rows across OFFSET pages.
    return `ROUND((
    (
        MAX(COALESCE(e.impact_score, 0.0), CASE WHEN e.significance_type IS NOT NULL THEN ${String(SIGNIFICANCE_TYPE_BASELINE)} ELSE 0.0 END) * ${String(w.significance)}
        + MIN(COALESCE(rs.rel_count, 0) * 1.0 / ${String(MAX_RELATIONSHIP_SCORE_AT)}, 1.0) * ${String(w.relationships)}
        + MIN(COALESCE(rs.causal_count, 0) * 1.0 / ${String(MAX_CAUSAL_SCORE_AT)}, 1.0) * ${String(w.causal)}
        + MIN(1.0, MAX(0.0, 1.0 - (julianday('now') - julianday(e.timestamp)) / ${String(RECENCY_WINDOW_DAYS)}.0)) * ${String(w.recency)}
    )
    * (
        CASE COALESCE(ans.worst_status_rank, 3) WHEN 1 THEN 0.1 WHEN 2 THEN 0.8 ELSE 1.0 END
        * MAX(0.1, 0.65 + 1.15 * COALESCE(e.trust_score, ${String(DEFAULT_TRUST_BASELINE)}) + CASE e.validation_status WHEN 'failed' THEN -0.55 ELSE 0.0 END)
        * ${buildFeedbackMultiplierSql('ef')}
    )
  ), 2)`
}

function computeImportanceBreakdownAndScore(params: {
    impactScore: number | null
    significanceType: string | null
    trustScore: number | null
    validationStatus: string | null
    timestamp: string
    relCount: number
    causalCount: number
    worstStatusRank: number
    usefulCount: number
    notUsefulCount: number
    nowMs: number
}): ImportanceResult {
    const round2 = (n: number): number => Math.round(n * 100) / 100
    const significanceRaw = Math.max(
        params.impactScore ?? 0.0,
        params.significanceType ? SIGNIFICANCE_TYPE_BASELINE : 0.0
    )
    const relationshipsRaw = Math.min(params.relCount / MAX_RELATIONSHIP_SCORE_AT, 1.0)
    const causalRaw = Math.min(params.causalCount / MAX_CAUSAL_SCORE_AT, 1.0)

    const entryMs = Date.parse(normalizeSqliteUtcTimestamp(params.timestamp))
    const daysSince = Number.isFinite(entryMs)
        ? Math.max(0, (params.nowMs - entryMs) / 86_400_000)
        : RECENCY_WINDOW_DAYS
    const recencyRaw = Math.min(1, Math.max(0, 1 - daysSince / RECENCY_WINDOW_DAYS))

    const anchorMultiplier =
        params.worstStatusRank === 1 ? 0.1 : params.worstStatusRank === 2 ? 0.8 : 1.0
    const validationStatus = params.validationStatus ?? 'none'
    const validationPenalty = validationStatus === 'failed' ? -0.55 : 0.0
    const trustMultiplier = Math.max(
        0.1,
        0.65 + 1.15 * (params.trustScore ?? DEFAULT_TRUST_BASELINE) + validationPenalty
    )
    const trustAnchorModifier = anchorMultiplier * trustMultiplier
    const feedbackMultiplier = computeFeedbackMultiplier(params.usefulCount, params.notUsefulCount)
    const totalModifier = trustAnchorModifier * feedbackMultiplier

    const w = IMPORTANCE_WEIGHTS
    const breakdown: ImportanceBreakdown = {
        significance: round2(significanceRaw * w.significance),
        relationships: round2(relationshipsRaw * w.relationships),
        causal: round2(causalRaw * w.causal),
        recency: round2(recencyRaw * w.recency),
        trustModifier: round2(trustAnchorModifier),
        feedbackModifier: round2(feedbackMultiplier),
    }

    const baseScore =
        significanceRaw * w.significance +
        relationshipsRaw * w.relationships +
        causalRaw * w.causal +
        recencyRaw * w.recency

    return { score: round2(baseScore * totalModifier), breakdown }
}

export function calculateImportance(
    context: EntriesSharedContext,
    entryId: number,
    workspaceId?: string
): ImportanceResult | null {
    const { db } = context
    const scopeId = effectiveWorkspace(workspaceId)
    const scoped = scopeId !== '*'
    const peerWsClause = scoped ? ' AND p.workspace_id = ?' : ''

    const stmt = db.prepare(`SELECT
        m.significance_type as significanceType,
        m.impact_score as impactScore,
        m.trust_score as trustScore,
        m.validation_status as validationStatus,
        m.timestamp,
        COALESCE(rel.rel_count, 0) AS rel_count,
        COALESCE(rel.causal_count, 0) AS causal_count,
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
    LEFT JOIN (
        SELECT
            COUNT(*) AS rel_count,
            SUM(CASE WHEN relationship_type IN ('blocked_by', 'resolved', 'caused') THEN 1 ELSE 0 END) AS causal_count
        FROM (
            SELECT r.relationship_type
            FROM relationships r
            CROSS JOIN memory_journal p ON p.id = r.to_entry_id AND p.deleted_at IS NULL AND r.from_entry_id != r.to_entry_id${peerWsClause}
            WHERE r.from_entry_id = ?
            UNION ALL
            SELECT r.relationship_type
            FROM relationships r
            CROSS JOIN memory_journal p ON p.id = r.from_entry_id AND p.deleted_at IS NULL${peerWsClause}
            WHERE r.to_entry_id = ? AND r.from_entry_id != ?
        )
    ) rel ON 1 = 1
    LEFT JOIN entry_feedback ef ON ef.entry_id = m.id
    WHERE m.id = ? AND m.deleted_at IS NULL${scoped ? ' AND m.workspace_id = ?' : ''}`)

    const params = scoped
        ? [entryId, scopeId, entryId, scopeId, entryId, entryId, entryId, scopeId]
        : [entryId, entryId, entryId, entryId, entryId]
    const row = rowToObject(stmt.get(...params))

    if (!row) return null

    const computed = computeImportanceBreakdownAndScore({
        impactScore: typeof row['impactScore'] === 'number' ? row['impactScore'] : 0.0,
        significanceType:
            typeof row['significanceType'] === 'string' ? row['significanceType'] : null,
        trustScore:
            typeof row['trustScore'] === 'number' ? row['trustScore'] : DEFAULT_TRUST_BASELINE,
        validationStatus:
            typeof row['validationStatus'] === 'string' ? row['validationStatus'] : 'none',
        timestamp: typeof row['timestamp'] === 'string' ? row['timestamp'] : '',
        relCount: typeof row['rel_count'] === 'number' ? row['rel_count'] : 0,
        causalCount: typeof row['causal_count'] === 'number' ? row['causal_count'] : 0,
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
    const defaultStats: ImportanceStats = { relCount: 0, causalCount: 0, worstStatusRank: 3, usefulCount: 0, notUsefulCount: 0 }

    for (const entry of entries) {
        const stats = relData.get(entry.id) ?? defaultStats
        entry.importanceScore = computeBreakdownScore(
            entry,
            stats,
            nowMs,
            computeImportanceBreakdownAndScore
        ).score
    }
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
    if (entryIds.length === 0) return result

    const { db } = context
    const scopeId = effectiveWorkspace(workspaceId)
    const wsClause = scopeId !== '*' ? ' AND workspace_id = ?' : ''
    const wsParams = scopeId !== '*' ? [scopeId] : []
    const scalarRows: {
        id: number
        significanceType: string | null
        impactScore: number | null
        trustScore: number | null
        validationStatus: string | null
        timestamp: string
    }[] = []

    for (const { placeholders, params } of bucketInParams(entryIds, SCOPED_IN_PARAM_BUCKETS)) {
        const rows = db
            .prepare<
                unknown[],
                {
                    id: number
                    significanceType: string | null
                    impactScore: number | null
                    trustScore: number | null
                    validationStatus: string | null
                    timestamp: string
                }
            >(
                `SELECT id, significance_type as significanceType, impact_score as impactScore, trust_score as trustScore, validation_status as validationStatus, timestamp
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
    const defaultStats: ImportanceStats = { relCount: 0, causalCount: 0, worstStatusRank: 3, usefulCount: 0, notUsefulCount: 0 }
    for (const row of scalarRows) {
        result.set(
            row.id,
            computeBreakdownScore(
                row,
                relData.get(row.id) ?? defaultStats,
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
    const defaultStats: ImportanceStats = { relCount: 0, causalCount: 0, worstStatusRank: 3, usefulCount: 0, notUsefulCount: 0 }

    for (const [id, entry] of entriesMap.entries()) {
        const stats = relData.get(id) ?? defaultStats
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
