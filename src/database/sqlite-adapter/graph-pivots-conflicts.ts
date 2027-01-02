/**
 * Briefing Decision-Conflict & Anchor Downstream-Impact Queries
 *
 * Zero-extra-git-I/O indexed SQLite queries:
 * - `queryDecisionConflicts`: detects un-superseded active `project_decision` pairs sharing a
 *   `valid`/`pending` `anchor_path` within `DECISION_CONFLICT_WINDOW_DAYS` (14d) with no
 *   canonical `evolves_from` or `resolved` link in either direction.
 * - `queryEntryIdsByAnchorIds` & `queryDownstreamImpact`: batched 1-hop active dependent lookup
 *   for `mark_anchors_stale` (`status === 'invalidated'`) and `check_entry_staleness`.
 *
 * [INVARIANT] Both endpoints of every relationship/conflict pair enforce `deleted_at IS NULL`
 * and workspace isolation (concrete `effectiveWorkspace(workspaceId)` equality when scoped, and
 * same-workspace joins on wildcard `'*'`).
 */

import type { Database } from 'better-sqlite3'
import { effectiveWorkspace } from '../workspace-scope.js'
import { bucketInParams, SCOPED_IN_PARAM_BUCKETS } from './row-helpers.js'
import { BRIEFING_NOISE_TAGS_CTE_SQL, notInTagCteSql } from './graph-pivots-signals.js'

/** Recency horizon (days) for unresolved `project_decision` conflict detection in session briefings. */
export const DECISION_CONFLICT_WINDOW_DAYS = 14

/**
 * [INVARIANT] Exclude `convergence`-tagged audit milestones from 14d Decision conflicts (alongside
 * `commit-narrative` and `session-summary`) so multi-domain audit checkpoints touching shared files
 * do not generate recurring false-positive conflicts, while `Stale anchors:` and `Dirty · touches`
 * continue tracking them via `BRIEFING_NOISE_TAGS_CTE_SQL`.
 */
const CONFLICT_EXCLUDED_TAGS_CTE_SQL = `conflict_excluded_tags AS MATERIALIZED (
    SELECT id AS tag_id FROM tags WHERE LOWER(name) IN ('commit-narrative', 'session-summary', 'convergence')
)`

/** Bucket sizes keeping 2x-referenced `IN (...)` binds safely `<= 304` parameters (`< 500`, third exclusion uses `json_each(?)`). */
const IMPACT_IN_PARAM_BUCKETS = [1, 2, 4, 8, 16, 32, 64, 150] as const

export interface DecisionConflictPair {
    newerEntryId: number
    olderEntryId: number
    anchorPath: string
    sharedAnchorCount: number
}

export interface DownstreamImpactEntry {
    entry_id: number
    relationship_type: string
    source_entry_id: number
}

function scopeOf(workspaceId: string | undefined): { scoped: boolean; id: string } {
    const id = effectiveWorkspace(workspaceId)
    return { scoped: id !== '*', id }
}

/**
 * SQL for {@link queryDecisionConflicts}; exported so `EXPLAIN QUERY PLAN` tests verify
 * pre- and post-`ANALYZE` index probes across `memory_journal`, `entry_anchors`, and `relationships`.
 */
export function buildDecisionConflictsSql(scoped: boolean): string {
    const ws1 = scoped ? ' AND m1.workspace_id = ?' : ''
    const ms1Ws = scoped ? ' AND ms1.workspace_id = ?' : ' AND ms1.workspace_id = m1.workspace_id'
    const ws2 = scoped ? ' AND m2.workspace_id = ?' : ' AND m2.workspace_id = m1.workspace_id'
    const ms2Ws = scoped ? ' AND ms2.workspace_id = ?' : ' AND ms2.workspace_id = m2.workspace_id'
    return `WITH ${BRIEFING_NOISE_TAGS_CTE_SQL},
             ${CONFLICT_EXCLUDED_TAGS_CTE_SQL}
             SELECT ea2.entry_id AS newer_id,
                    ea1.entry_id AS older_id,
                    MIN(ea1.anchor_path) AS anchor_path,
                    COUNT(DISTINCT ea1.anchor_path) AS shared_count
             FROM memory_journal m1
             CROSS JOIN entry_anchors ea1
               ON ea1.entry_id = m1.id
              AND ea1.status IN ('valid', 'pending')
             CROSS JOIN entry_anchors ea2
               ON ea2.anchor_path = ea1.anchor_path
              AND ea2.entry_id > ea1.entry_id
              AND ea2.status IN ('valid', 'pending')
             CROSS JOIN memory_journal m2
               ON m2.id = ea2.entry_id
             WHERE m1.deleted_at IS NULL
               AND m1.is_archived = 0${ws1}
               AND m1.entry_type = 'project_decision'
               -- [INVARIANT] YYYY-MM-DD floor enables SARGable index scans across ' '/'T' separators; julianday() enforces the exact 14-day cutoff.
               AND m1.timestamp >= ?
               AND julianday(m1.timestamp) >= julianday(?)
               AND ${notInTagCteSql('m1', 'conflict_excluded_tags')}
               AND NOT EXISTS (
                   SELECT 1 FROM relationships rs1
                   CROSS JOIN memory_journal ms1 ON ms1.id = rs1.from_entry_id AND ms1.deleted_at IS NULL AND ms1.is_archived = 0 AND ms1.entry_type != 'maintenance'${ms1Ws}
                   WHERE rs1.to_entry_id = m1.id
                     AND rs1.relationship_type IN ('evolves_from', 'resolved')
                     AND rs1.from_entry_id != rs1.to_entry_id
                     AND ${notInTagCteSql('ms1', 'noise_tags')}
               )
               AND m2.deleted_at IS NULL
               AND m2.is_archived = 0${ws2}
               AND m2.entry_type = 'project_decision'
               -- [INVARIANT] YYYY-MM-DD floor enables SARGable index scans across ' '/'T' separators; julianday() enforces the exact 14-day cutoff.
               AND m2.timestamp >= ?
               AND julianday(m2.timestamp) >= julianday(?)
               AND ${notInTagCteSql('m2', 'conflict_excluded_tags')}
               AND NOT EXISTS (
                   SELECT 1 FROM relationships rs2
                   CROSS JOIN memory_journal ms2 ON ms2.id = rs2.from_entry_id AND ms2.deleted_at IS NULL AND ms2.is_archived = 0 AND ms2.entry_type != 'maintenance'${ms2Ws}
                   WHERE rs2.to_entry_id = m2.id
                     AND rs2.relationship_type IN ('evolves_from', 'resolved')
                     AND rs2.from_entry_id != rs2.to_entry_id
                     AND ${notInTagCteSql('ms2', 'noise_tags')}
               )
               -- [INVARIANT] rs1/rs2 already exclude any live same-workspace 'evolves_from'/'resolved'
               -- edge targeting m1 or m2, which strictly implies mutual non-existence of m1<->m2 edges.
             GROUP BY ea1.entry_id, ea2.entry_id
             ORDER BY ea2.entry_id DESC, ea1.entry_id DESC
             LIMIT ?`
}

/**
 * Detect active, non-archived, un-superseded `project_decision` pairs created within
 * {@link DECISION_CONFLICT_WINDOW_DAYS} days that share at least one `valid`/`pending`
 * `anchor_path` without a canonical `evolves_from` or `resolved` edge in either direction.
 */
export function queryDecisionConflicts(
    db: Database,
    limit = 3,
    workspaceId?: string,
    nowMs: number = Date.now()
): DecisionConflictPair[] {
    if (!Number.isSafeInteger(limit) || limit <= 0) return []
    const { scoped, id: ws } = scopeOf(workspaceId)
    const sinceIso = new Date(nowMs - DECISION_CONFLICT_WINDOW_DAYS * 86_400_000).toISOString()
    const sinceFloor = sinceIso.slice(0, 10)
    const params: unknown[] = scoped
        ? [ws, sinceFloor, sinceIso, ws, ws, sinceFloor, sinceIso, ws, limit]
        : [sinceFloor, sinceIso, sinceFloor, sinceIso, limit]
    const rows = db
        .prepare<
            unknown[],
            { newer_id: number; older_id: number; anchor_path: string; shared_count: number }
        >(buildDecisionConflictsSql(scoped))
        .all(...params)
    return rows.map((r) => ({
        newerEntryId: r.newer_id,
        olderEntryId: r.older_id,
        anchorPath: r.anchor_path,
        sharedAnchorCount: r.shared_count,
    }))
}

/** Resolve distinct live in-scope `entry_id`s owning any of `anchorIds` (bucketed `<= 500`). */
export function queryEntryIdsByAnchorIds(
    db: Database,
    anchorIds: readonly number[],
    workspaceId?: string
): number[] {
    const cleanIds = [...new Set(anchorIds.filter((id) => Number.isSafeInteger(id) && id > 0))]
    if (cleanIds.length === 0) return []
    const { scoped, id: ws } = scopeOf(workspaceId)
    const wsClause = scoped ? ' AND m.workspace_id = ?' : ''
    const out = new Set<number>()
    for (const { placeholders, params } of bucketInParams(cleanIds, SCOPED_IN_PARAM_BUCKETS)) {
        const bindParams = scoped ? [...params, ws] : params
        const rows = db
            .prepare<unknown[], { entry_id: number }>(
                `SELECT DISTINCT ea.entry_id AS entry_id
                 FROM entry_anchors ea
                 CROSS JOIN memory_journal m ON m.id = ea.entry_id
                 WHERE ea.id IN (${placeholders})
                   AND m.deleted_at IS NULL${wsClause}
                 ORDER BY ea.entry_id DESC`
            )
            .all(...bindParams)
        for (const row of rows) out.add(row.entry_id)
    }
    return [...out].sort((a, b) => b - a)
}

/**
 * SQL for {@link queryDownstreamImpact}; exported so `EXPLAIN QUERY PLAN` tests verify
 * covering index usage on `idx_relationships_to_from_type` and `idx_relationships_from_to_type`.
 */
export function buildDownstreamImpactSql(placeholders: string, scoped: boolean): string {
    const depWs = scoped ? ' AND m.workspace_id = ?' : ''
    const srcWs = scoped ? ' AND ms.workspace_id = ?' : ' AND ms.workspace_id = m.workspace_id'
    return `WITH impacted(entry_id, relationship_type, source_entry_id) AS (
                SELECT r.from_entry_id AS entry_id,
                       r.relationship_type AS relationship_type,
                       r.to_entry_id AS source_entry_id
                FROM relationships r
                WHERE r.to_entry_id IN (${placeholders})
                  AND r.relationship_type IN ('references', 'evolves_from', 'implements', 'blocked_by', 'caused')
                  AND r.from_entry_id != r.to_entry_id
                UNION
                SELECT r.to_entry_id AS entry_id,
                       r.relationship_type AS relationship_type,
                       r.from_entry_id AS source_entry_id
                FROM relationships r
                WHERE r.from_entry_id IN (${placeholders})
                  AND r.relationship_type = 'caused'
                  AND r.from_entry_id != r.to_entry_id
            )
            SELECT imp.entry_id AS entry_id,
                   imp.relationship_type AS relationship_type,
                   imp.source_entry_id AS source_entry_id
            FROM impacted imp
            CROSS JOIN memory_journal m
              ON m.id = imp.entry_id
             AND m.deleted_at IS NULL
             AND m.is_archived = 0${depWs}
            CROSS JOIN memory_journal ms
              ON ms.id = imp.source_entry_id
             AND ms.deleted_at IS NULL${srcWs}
            WHERE imp.entry_id NOT IN (SELECT CAST(value AS INTEGER) FROM json_each(?))
            ORDER BY imp.entry_id DESC, imp.source_entry_id DESC, imp.relationship_type ASC
            LIMIT ?`
}

/**
 * Discover 1-hop active, non-archived dependent entries referencing or causally dependent on
 * `sourceEntryIds` within workspace scope, excluding entries already in `sourceEntryIds`.
 */
export function queryDownstreamImpact(
    db: Database,
    sourceEntryIds: readonly number[],
    workspaceId?: string,
    limit = 10
): DownstreamImpactEntry[] {
    if (!Number.isSafeInteger(limit) || limit <= 0) return []
    const cleanIds = [...new Set(sourceEntryIds.filter((id) => Number.isSafeInteger(id) && id > 0))]
    if (cleanIds.length === 0) return []
    const cleanIdsJson = JSON.stringify(cleanIds)
    const { scoped, id: ws } = scopeOf(workspaceId)
    const seen = new Set<string>()
    const collected: DownstreamImpactEntry[] = []

    for (const { placeholders, params } of bucketInParams(cleanIds, IMPACT_IN_PARAM_BUCKETS)) {
        const wsParams = scoped ? [ws, ws] : []
        const rows = db
            .prepare<unknown[], DownstreamImpactEntry>(buildDownstreamImpactSql(placeholders, scoped))
            .all(...params, ...params, ...wsParams, cleanIdsJson, limit)
        for (const row of rows) {
            const key = `${String(row.entry_id)}:${row.relationship_type}:${String(row.source_entry_id)}`
            if (seen.has(key)) continue
            seen.add(key)
            collected.push({
                entry_id: row.entry_id,
                relationship_type: row.relationship_type,
                source_entry_id: row.source_entry_id,
            })
        }
    }

    collected.sort(
        (a, b) =>
            b.entry_id - a.entry_id ||
            b.source_entry_id - a.source_entry_id ||
            (a.relationship_type < b.relationship_type ? -1 : a.relationship_type > b.relationship_type ? 1 : 0)
    )
    return collected.slice(0, limit)
}
