/**
 * Briefing Graph Pivot Signal Queries
 *
 * Zero-extra-git-I/O indexed SQLite queries surfaced conditionally in the session
 * briefing (0 tokens when empty):
 * - unresolved `blocked_by` causal edges
 * - persisted `entry_anchors` staleness summary
 * - dirty working-tree files overlapping anchored decisions/high-impact notes
 */

import type { Database } from 'better-sqlite3'
import { effectiveWorkspace } from '../workspace-scope.js'

export interface OpenBlockerEdge {
    blockedId: number
    blockerId: number
}

export interface StaleAnchorSummary {
    totalStaleEntries: number
    entryIds: number[]
}

const MAX_DIRTY_PATH_LOOKUP = 20

/** Recency window (days) applied to `MAX(m.timestamp, COALESCE(ea.reviewed_at, ''))` in `Stale anchors:`. */
export const STALE_ANCHOR_WINDOW_DAYS = 14

export const CN_TAG_CTE_SQL = `cn_tag AS MATERIALIZED (
    SELECT id AS tag_id FROM tags WHERE LOWER(name) = 'commit-narrative'
)`

export const SS_TAG_CTE_SQL = `ss_tag AS MATERIALIZED (
    SELECT id AS tag_id FROM tags WHERE LOWER(name) = 'session-summary'
)`

export const BRIEFING_NOISE_TAGS_CTE_SQL = `noise_tags AS MATERIALIZED (
    SELECT id AS tag_id FROM tags WHERE LOWER(name) IN ('commit-narrative', 'session-summary')
)`

/**
 * [INVARIANT] Two covering `idx_relationships_to_from_type` `NOT EXISTS` probes (no `OR`) so closed
 * `blocked_by`/`caused` edges demote from Tier 0 to Tier 1 without scanning `relationships`.
 */
export const OPEN_CAUSAL_NEIGHBORHOOD_EDGE_SQL = `r.relationship_type IN ('blocked_by', 'caused')
    AND NOT EXISTS (
        SELECT 1 FROM relationships res
        CROSS JOIN memory_journal rm ON rm.id = res.from_entry_id AND rm.deleted_at IS NULL AND rm.workspace_id = mf.workspace_id
        WHERE res.to_entry_id = r.from_entry_id
          AND res.relationship_type = 'resolved'
          AND res.from_entry_id != res.to_entry_id
    )
    AND NOT EXISTS (
        SELECT 1 FROM relationships res
        CROSS JOIN memory_journal rm ON rm.id = res.from_entry_id AND rm.deleted_at IS NULL AND rm.workspace_id = mf.workspace_id
        WHERE res.to_entry_id = r.to_entry_id
          AND res.relationship_type = 'resolved'
          AND res.from_entry_id != res.to_entry_id
    )`

export function notInTagCteSql(alias: string, cteName: string): string {
    return `NOT EXISTS (
                    SELECT 1 FROM ${cteName} ct
                    CROSS JOIN entry_tags et ON et.entry_id = ${alias}.id AND et.tag_id = ct.tag_id
                )`
}

/**
 * [INVARIANT] Shared case-insensitive tag exclusion predicate (`tagName` must be a compile-time lowercase literal).
 */
function notTaggedSql(alias: string, tagName: string): string {
    return `NOT EXISTS (
                    SELECT 1 FROM entry_tags et
                    CROSS JOIN tags t ON t.id = et.tag_id
                    WHERE et.entry_id = ${alias}.id AND LOWER(t.name) = '${tagName}'
                )`
}

/**
 * [INVARIANT] Shared `session-summary` exclusion predicate used by the stale-anchor summary and
 * active-threads hub filter so older session recaps (already represented by the `Summary:` row)
 * never crowd out decision/implementation hubs while still counting as peers.
 */
export function notSessionSummarySql(alias: string): string {
    return notTaggedSql(alias, 'session-summary')
}

/**
 * [INVARIANT] Single shared high-signal predicate over alias `m` (`memory_journal`) used by both the
 * stale-anchor summary and the dirty-path pivot so the two briefing signals cannot drift apart.
 * Automated `commit-narrative` entries, routine `maintenance` logs, and `session-summary` recaps
 * (auto-anchored via `auto_context.commits` and already surfaced in `Summary:`) are excluded as noise.
 */
const HIGH_SIGNAL_ENTRY_SQL = `(m.entry_type = 'project_decision' OR m.significance_type IS NOT NULL OR COALESCE(m.impact_score, 0) >= 0.7)`
const HIGH_SIGNAL_BRIEFING_ENTRY_SQL = `m.entry_type != 'maintenance'
                   AND ${HIGH_SIGNAL_ENTRY_SQL}
                   AND ${notInTagCteSql('m', 'noise_tags')}`

function scopeOf(workspaceId: string | undefined): { scoped: boolean; id: string } {
    const id = effectiveWorkspace(workspaceId)
    return { scoped: id !== '*', id }
}

/**
 * Unresolved `blocked_by` edges in scope (neither endpoint targeted by a live non-self `resolved` edge).
 * Uses `idx_relationships_blocked_by` covering partial index and deduplicates `(blockedId, blockerId)`.
 */
export function queryOpenBlockers(
    db: Database,
    limit: number,
    workspaceId?: string
): OpenBlockerEdge[] {
    if (!Number.isSafeInteger(limit) || limit <= 0) return []
    const { scoped, id: ws } = scopeOf(workspaceId)
    const fromWs = scoped ? ' AND f.workspace_id = ?' : ''
    const toWs = scoped ? ' AND t.workspace_id = ?' : ' AND t.workspace_id = f.workspace_id'
    const resWs = scoped ? ' AND rm.workspace_id = ?' : ' AND rm.workspace_id = f.workspace_id'
    const fetchCap = Math.min(limit * 4, 50)
    const params: unknown[] = [...(scoped ? [ws, ws, ws, ws] : []), fetchCap]
    const rows = db
        .prepare<unknown[], { blocked_id: number; blocker_id: number }>(
            `SELECT r.from_entry_id AS blocked_id, r.to_entry_id AS blocker_id
             FROM relationships r
             CROSS JOIN memory_journal f ON f.id = r.from_entry_id AND f.deleted_at IS NULL AND f.is_archived = 0${fromWs}
             CROSS JOIN memory_journal t ON t.id = r.to_entry_id AND t.deleted_at IS NULL AND t.is_archived = 0${toWs}
             WHERE r.relationship_type = 'blocked_by'
               AND r.from_entry_id != r.to_entry_id
               AND NOT EXISTS (
                   SELECT 1 FROM relationships res
                   CROSS JOIN memory_journal rm ON rm.id = res.from_entry_id AND rm.deleted_at IS NULL${resWs}
                   WHERE res.to_entry_id = r.from_entry_id
                     AND res.relationship_type = 'resolved'
                     AND res.from_entry_id != res.to_entry_id
               )
               AND NOT EXISTS (
                   SELECT 1 FROM relationships res
                   CROSS JOIN memory_journal rm ON rm.id = res.from_entry_id AND rm.deleted_at IS NULL${resWs}
                   WHERE res.to_entry_id = r.to_entry_id
                     AND res.relationship_type = 'resolved'
                     AND res.from_entry_id != res.to_entry_id
               )
             ORDER BY r.created_at DESC, r.id DESC
             LIMIT ?`
        )
        .all(...params)
    const seen = new Set<string>()
    const deduped: OpenBlockerEdge[] = []
    for (const r of rows) {
        const key = `${String(r.blocked_id)}:${String(r.blocker_id)}`
        if (seen.has(key)) continue
        seen.add(key)
        deduped.push({ blockedId: r.blocked_id, blockerId: r.blocker_id })
        if (deduped.length >= limit) break
    }
    return deduped
}

/**
 * [INVARIANT] Exclude decisions/entries already superseded (`evolves_from` / `resolved`) by a live
 * same-workspace entry so `Stale anchors:` and `Dirty · touches` focus on active authoritative entries.
 */
const NOT_SUPERSEDED_BY_LIVE_PEER_SQL = `NOT EXISTS (
    SELECT 1 FROM relationships rs
    CROSS JOIN memory_journal ms ON ms.id = rs.from_entry_id
      AND ms.deleted_at IS NULL
      AND ms.is_archived = 0
      AND ms.workspace_id = m.workspace_id
      AND (ms.entry_type != 'maintenance' OR m.entry_type = 'maintenance')
    WHERE rs.to_entry_id = m.id
      AND rs.relationship_type IN ('evolves_from', 'resolved')
      AND rs.from_entry_id != rs.to_entry_id
      AND ${notInTagCteSql('ms', 'noise_tags')}
)`

/**
 * SQL for {@link queryStaleAnchorSummary}; exported so the query-plan test exercises the exact
 * production statement (index usage must not regress to a table scan).
 */
export function buildStaleAnchorSummarySql(scoped: boolean): string {
    const wsClause = scoped ? ' AND m.workspace_id = ?' : ''
    return `WITH ${BRIEFING_NOISE_TAGS_CTE_SQL}
             SELECT sub.entry_id AS entry_id, COUNT(*) OVER() AS total_cnt
             FROM (
                 SELECT DISTINCT ea.entry_id AS entry_id,
                        CASE WHEN m.entry_type = 'project_decision' THEN 0 ELSE 1 END AS prio
                 FROM entry_anchors ea
                 CROSS JOIN memory_journal m ON m.id = ea.entry_id AND m.deleted_at IS NULL AND m.is_archived = 0${wsClause}
                 WHERE ea.status = 'stale'
                   AND MAX(m.timestamp, COALESCE(ea.reviewed_at, '')) >= ?
                   AND MAX(julianday(m.timestamp), COALESCE(julianday(ea.reviewed_at), -1.0)) >= julianday(?)
                   AND ${HIGH_SIGNAL_BRIEFING_ENTRY_SQL}
                   AND ${NOT_SUPERSEDED_BY_LIVE_PEER_SQL}
             ) sub
             ORDER BY sub.prio ASC, sub.entry_id DESC
             LIMIT ?`
}

/**
 * Count distinct live in-scope high-signal entries (non-`commit-narrative`) created or reviewed
 * (`MAX(m.timestamp, COALESCE(ea.reviewed_at, ''))`) within the last {@link STALE_ANCHOR_WINDOW_DAYS}
 * days that carry persisted `status = 'stale'` anchors via partial index `idx_entry_anchors_stale`.
 * `project_decision` rows sort first, with a deterministic `id DESC` tie-breaker. [INTENT] Windowing
 * keeps the signal actionable: anchors on older entries stay stale in storage (and in `memory://repo-map`)
 * but no longer ratchet the briefing count upward forever.
 */
export function queryStaleAnchorSummary(
    db: Database,
    limit: number,
    workspaceId?: string,
    nowMs: number = Date.now()
): StaleAnchorSummary {
    if (!Number.isSafeInteger(limit) || limit <= 0) return { totalStaleEntries: 0, entryIds: [] }
    const { scoped, id: ws } = scopeOf(workspaceId)
    const sinceIso = new Date(nowMs - STALE_ANCHOR_WINDOW_DAYS * 86_400_000).toISOString()
    const params: unknown[] = [...(scoped ? [ws] : []), sinceIso.slice(0, 10), sinceIso, limit]
    const rows = db
        .prepare<unknown[], { entry_id: number; total_cnt: number }>(buildStaleAnchorSummarySql(scoped))
        .all(...params)
    if (rows.length === 0) return { totalStaleEntries: 0, entryIds: [] }
    return {
        totalStaleEntries: rows[0]?.total_cnt ?? rows.length,
        entryIds: rows.map((r) => r.entry_id),
    }
}

function normalizeDirtyPath(raw: string): string {
    return raw.trim().replace(/\\/g, '/').replace(/^\.\//, '')
}

/**
 * SQL for {@link queryAnchoredEntriesForPaths}; exported so query-plan tests verify index probes.
 */
export function buildAnchoredEntriesForPathsSql(scoped: boolean): string {
    const wsClause = scoped ? ' AND m.workspace_id = ?' : ''
    return `WITH ${BRIEFING_NOISE_TAGS_CTE_SQL},
             paths(p) AS MATERIALIZED (SELECT CAST(value AS TEXT) FROM json_each(?)),
             matched_entries(entry_id, anchor_path) AS (
                 SELECT ea.entry_id, ea.anchor_path
                 FROM paths
                 CROSS JOIN entry_anchors ea ON ea.anchor_path = paths.p
                 UNION
                 SELECT ea.entry_id, ea.anchor_path
                 FROM paths
                 CROSS JOIN entry_anchors ea
                   ON ea.anchor_path >= paths.p || '#' AND ea.anchor_path < paths.p || '$'
                 UNION
                 SELECT ea.entry_id, ea.anchor_path
                 FROM paths
                 CROSS JOIN entry_anchors ea
                   ON ea.anchor_path >= paths.p || ':' AND ea.anchor_path < paths.p || ';'
             )
             SELECT DISTINCT m.id AS entry_id,
                    CASE WHEN m.entry_type = 'project_decision' THEN 0 ELSE 1 END AS prio
             FROM matched_entries me
             CROSS JOIN memory_journal m ON m.id = me.entry_id AND m.deleted_at IS NULL AND m.is_archived = 0${wsClause}
             WHERE ${HIGH_SIGNAL_BRIEFING_ENTRY_SQL}
               AND EXISTS (
                   SELECT 1 FROM entry_anchors eas
                   WHERE eas.entry_id = m.id
                     AND eas.anchor_path = me.anchor_path
                     AND COALESCE(eas.status, 'pending') NOT IN ('invalidated', 'unresolvable')
               )
               AND ${NOT_SUPERSEDED_BY_LIVE_PEER_SQL}
             ORDER BY prio ASC, m.id DESC
             LIMIT ?`
}

/**
 * Indexed lookup of high-signal entries (`project_decision`, significant, or high-impact;
 * excluding `maintenance`, `session-summary`, and `commit-narrative`) anchored to any of
 * `dirtyPaths` (matching exact file `path`, `#symbol`, and `:line` anchors).
 */
export function queryAnchoredEntriesForPaths(
    db: Database,
    dirtyPaths: readonly string[],
    limit: number,
    workspaceId?: string
): number[] {
    if (!Number.isSafeInteger(limit) || limit <= 0 || dirtyPaths.length === 0) return []
    const normalized = [...new Set(dirtyPaths.map(normalizeDirtyPath).filter(Boolean))].slice(
        0,
        MAX_DIRTY_PATH_LOOKUP
    )
    if (normalized.length === 0) return []

    const { scoped, id: ws } = scopeOf(workspaceId)
    const params: unknown[] = [JSON.stringify(normalized), ...(scoped ? [ws] : []), limit]
    const rows = db
        .prepare<unknown[], { entry_id: number }>(buildAnchoredEntriesForPathsSql(scoped))
        .all(...params)
    return rows.map((r) => r.entry_id)
}
