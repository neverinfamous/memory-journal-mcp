/**
 * Graph Pivot Queries
 *
 * Recency-scoped, token-cheap relationship-graph queries used by the briefing
 * (`↔N` degree suffixes, active threads, 14-day unlinked rate, commit→entry refs)
 * and the `memory://graph/{+repo}` neighborhood resource.
 *
 * [INVARIANT] Every query excludes soft-deleted endpoints and, when a concrete
 * workspace is supplied (not '*'), requires BOTH endpoints to live in it.
 */

import type { Database } from 'better-sqlite3'
import { effectiveWorkspace } from '../workspace-scope.js'
import { bucketInParams, SCOPED_IN_PARAM_BUCKETS } from './row-helpers.js'
import {
    BRIEFING_NOISE_TAGS_CTE_SQL,
    CN_TAG_CTE_SQL,
    notInTagCteSql,
    OPEN_CAUSAL_NEIGHBORHOOD_EDGE_SQL,
    SS_TAG_CTE_SQL,
} from './graph-pivots-signals.js'
export {
    queryAnchoredEntriesForPaths,
    queryOpenBlockers,
    queryStaleAnchorSummary,
    type OpenBlockerEdge,
    type StaleAnchorSummary,
} from './graph-pivots-signals.js'
export {
    buildDecisionConflictsSql,
    buildDownstreamImpactSql,
    DECISION_CONFLICT_WINDOW_DAYS,
    queryDecisionConflicts,
    queryDownstreamImpact,
    queryEntryIdsByAnchorIds,
    type DecisionConflictPair,
    type DownstreamImpactEntry,
} from './graph-pivots-conflicts.js'
export {
    isoDaysAgo,
    queryEntriesSharingAnchors,
    queryEntriesSharingAnchorsBatch,
    type SharedAnchorPeer,
} from './graph-pivots-anchors.js'
export { queryEntryIdsByCommitShas } from './graph-pivots-commits.js'

export interface ActiveThreadRow {
    entryId: number
    entryType: string
    content: string
    recentLinks: number
    /** True when at least one live, non-archived, same-workspace non-narrative/summary/unmatched-maintenance entry links via `evolves_from` or `resolved`. */
    superseded?: boolean
}

export interface RecentLinkageStats {
    recentEntries: number
    unlinkedEntries: number
}

export interface NeighborhoodNode {
    id: number
    entryType: string
    content: string
    timestamp: string
}

export interface NeighborhoodEdge {
    from: number
    to: number
    type: string
}

export interface RecentNeighborhood {
    nodes: NeighborhoodNode[]
    edges: NeighborhoodEdge[]
    unlinkedIds: number[]
    recentEntries: number
}

interface ScopeInfo {
    scoped: boolean
    id: string
}

function scopeOf(workspaceId: string | undefined): ScopeInfo {
    const id = effectiveWorkspace(workspaceId)
    return { scoped: id !== '*', id }
}

/** SQL predicate: entry alias `alias` has at least one live (in-scope) peer. */
function linkedPredicate(alias: string, scoped: boolean, excludeArchived = false): string {
    const peerWs = scoped ? ' AND p.workspace_id = ?' : ` AND p.workspace_id = ${alias}.workspace_id`
    const archived = excludeArchived ? ' AND p.is_archived = 0' : ''
    return `(EXISTS (SELECT 1 FROM relationships r CROSS JOIN memory_journal p ON p.id = r.to_entry_id
                     WHERE r.from_entry_id = ${alias}.id AND r.to_entry_id != r.from_entry_id
                       AND p.deleted_at IS NULL${archived}${peerWs})
          OR EXISTS (SELECT 1 FROM relationships r CROSS JOIN memory_journal p ON p.id = r.from_entry_id
                     WHERE r.to_entry_id = ${alias}.id AND r.from_entry_id != r.to_entry_id
                       AND p.deleted_at IS NULL${archived}${peerWs}))`
}

/**
 * Count live, in-scope relationship endpoints for each requested entry id.
 * Entries with no links map to 0 so callers can render an orphan marker.
 */
export function queryRelationshipDegrees(
    db: Database,
    entryIds: readonly number[],
    workspaceId?: string
): Map<number, number> {
    const result = new Map<number, number>()
    const ids = [...new Set(entryIds.filter((id) => Number.isSafeInteger(id) && id > 0))]
    if (ids.length === 0) return result
    const { scoped, id: ws } = scopeOf(workspaceId)
    const peerWs = scoped ? ' AND p.workspace_id = ?' : ' AND p.workspace_id = m.workspace_id'
    const srcWs = scoped ? ' AND m.workspace_id = ?' : ''
    const rows = db
        .prepare<unknown[], { entry_id: number; degree: number }>(
            `WITH ids(id) AS (SELECT CAST(value AS INTEGER) FROM json_each(?))
             SELECT ids.id AS entry_id,
                    (SELECT COUNT(*) FROM relationships r CROSS JOIN memory_journal p ON p.id = r.to_entry_id
                      WHERE r.from_entry_id = ids.id AND r.to_entry_id != r.from_entry_id
                        AND p.deleted_at IS NULL${peerWs})
                  + (SELECT COUNT(*) FROM relationships r CROSS JOIN memory_journal p ON p.id = r.from_entry_id
                      WHERE r.to_entry_id = ids.id AND r.from_entry_id != r.to_entry_id
                        AND p.deleted_at IS NULL${peerWs}) AS degree
             FROM ids
             CROSS JOIN memory_journal m ON m.id = ids.id AND m.deleted_at IS NULL${srcWs}`
        )
        .all(...(scoped ? [JSON.stringify(ids), ws, ws, ws] : [JSON.stringify(ids)]))
    for (const row of rows) result.set(row.entry_id, row.degree)
    return result
}

function utcDateFloor(iso: string): string {
    const ms = Date.parse(iso)
    return Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 10) : iso.slice(0, 10)
}

/** [INTENT] Activity-score tuning: quadratic decay scale (days), inbound/outbound weight caps, hub-type weights, and damped commit-narrative inbound weight. */
const ACTIVE_THREAD_DECAY_DAYS = '3.0'
const ACTIVE_THREAD_INBOUND_CAP = '3.0'
const ACTIVE_THREAD_OUTBOUND_CAP = '1.5'
const ACTIVE_THREAD_NARRATIVE_INBOUND_WEIGHT = '0.35'
const ACTIVE_THREAD_SUPERSEDED_INBOUND_WEIGHT = '0.35'
const ACTIVE_THREAD_PRIORITY_MULT = '1.25'
const ACTIVE_THREAD_MAINTENANCE_MULT = '0.25'
const ACTIVE_THREAD_MIN_PEER_WEIGHT = '0.2'

const ACTIVE_THREAD_SUPERSEDED_SQL = `EXISTS (
    SELECT 1 FROM relationships rs
    CROSS JOIN memory_journal ms ON ms.id = rs.from_entry_id
      AND ms.deleted_at IS NULL AND ms.is_archived = 0
      AND ms.workspace_id = m.workspace_id
      AND (ms.entry_type != 'maintenance' OR m.entry_type = 'maintenance')
    WHERE rs.to_entry_id = top.entry_id
      AND rs.relationship_type IN ('evolves_from', 'resolved')
      AND rs.from_entry_id != rs.to_entry_id
      AND ${notInTagCteSql('ms', 'cn_tag')}
      AND ${notInTagCteSql('ms', 'ss_tag')}
)`

function buildActiveThreadsSql(fromWs: string, toWs: string): string {
    return `WITH ${CN_TAG_CTE_SQL},
             ${SS_TAG_CTE_SQL},
             recent_edges AS MATERIALIZED (
                 SELECT r.from_entry_id, r.to_entry_id, r.created_at, r.relationship_type
                 FROM relationships r
                 WHERE r.created_at >= ? AND julianday(r.created_at) >= julianday(?)
                   AND r.from_entry_id != r.to_entry_id
             ),
             scoped_edges AS MATERIALIZED (
                 SELECT re.from_entry_id, re.to_entry_id, re.created_at, re.relationship_type, mt.timestamp AS to_ts,
                        ${notInTagCteSql('mf', 'cn_tag')} AS from_non_narrative,
                        MAX(0.0, julianday(?) - julianday(re.created_at)) / ${ACTIVE_THREAD_DECAY_DAYS} AS age_scaled
                 FROM recent_edges re
                 CROSS JOIN memory_journal mf ON mf.id = re.from_entry_id
                   AND mf.deleted_at IS NULL AND mf.is_archived = 0${fromWs}
                 CROSS JOIN memory_journal mt ON mt.id = re.to_entry_id
                   AND mt.deleted_at IS NULL AND mt.is_archived = 0${toWs}
                   AND ${notInTagCteSql('mt', 'cn_tag')}
             ),
             hub_peers AS (
                 SELECT to_entry_id AS hub, from_entry_id AS peer,
                        MAX(
                            (CASE
                                WHEN from_non_narrative = 0 THEN ${ACTIVE_THREAD_NARRATIVE_INBOUND_WEIGHT}
                                WHEN relationship_type IN ('evolves_from', 'resolved') THEN ${ACTIVE_THREAD_SUPERSEDED_INBOUND_WEIGHT}
                                ELSE 1.0
                            END) / (1.0 + age_scaled * age_scaled)
                        ) AS weight,
                        1 AS is_inbound,
                        MAX(from_non_narrative) AS has_non_narrative
                 FROM scoped_edges
                 GROUP BY to_entry_id, from_entry_id
                 UNION ALL
                 SELECT from_entry_id AS hub, to_entry_id AS peer,
                        MAX(0.5 / (1.0 + age_scaled * age_scaled)) AS weight,
                        0 AS is_inbound,
                        1 AS has_non_narrative
                 FROM scoped_edges
                 WHERE from_non_narrative = 1 AND to_ts >= ? AND julianday(to_ts) >= julianday(?)
                 GROUP BY from_entry_id, to_entry_id
             ),
             dedup_peers AS (
                 SELECT hub, peer, MAX(weight) AS peer_weight, MAX(is_inbound) AS has_inbound,
                        MAX(has_non_narrative) AS is_non_narrative
                 FROM hub_peers
                 GROUP BY hub, peer
             ),
             hub_scores AS (
                 SELECT dp.hub AS entry_id,
                        COUNT(*) AS recent_links,
                        MIN(${ACTIVE_THREAD_INBOUND_CAP}, SUM(CASE WHEN dp.has_inbound = 1 THEN dp.peer_weight ELSE 0.0 END))
                          + MIN(${ACTIVE_THREAD_OUTBOUND_CAP}, SUM(CASE WHEN dp.has_inbound = 0 THEN dp.peer_weight ELSE 0.0 END)) AS base_score
                 FROM dedup_peers dp
                 GROUP BY dp.hub
                 HAVING SUM(CASE WHEN dp.peer_weight >= ${ACTIVE_THREAD_MIN_PEER_WEIGHT} THEN 1 ELSE 0 END) >= 2
                    AND SUM(CASE WHEN dp.is_non_narrative = 1 AND dp.peer_weight >= ${ACTIVE_THREAD_MIN_PEER_WEIGHT} THEN 1 ELSE 0 END) >= 1
             ),
             top_ids AS MATERIALIZED (
                 SELECT hs.entry_id,
                        hs.recent_links,
                        hs.base_score
                          * CASE
                              WHEN mh.entry_type IN ('project_decision', 'bug_fix', 'feature_implementation', 'planning') THEN ${ACTIVE_THREAD_PRIORITY_MULT}
                              WHEN mh.entry_type = 'maintenance' THEN ${ACTIVE_THREAD_MAINTENANCE_MULT}
                              ELSE 1.0
                            END AS activity_score
                 FROM hub_scores hs
                 CROSS JOIN memory_journal mh ON mh.id = hs.entry_id
                 WHERE ${notInTagCteSql('mh', 'ss_tag')}
                 ORDER BY activity_score DESC, hs.recent_links DESC, hs.entry_id DESC
                 LIMIT ?
             )
             SELECT top.entry_id, m.entry_type AS entry_type, m.content AS content,
                    top.recent_links,
                    ${ACTIVE_THREAD_SUPERSEDED_SQL} AS is_superseded
             FROM top_ids top
             CROSS JOIN memory_journal m ON m.id = top.entry_id
             ORDER BY top.activity_score DESC, top.recent_links DESC, top.entry_id DESC`
}

/**
 * Find live in-scope target entry IDs superseded (`evolves_from` or `resolved`) by any of `sourceIds`,
 * probing covering `idx_relationships_from_to_type` so briefing `Active threads` can deprioritize
 * older ancestors of decisions/fixes already shown in `Latest:` or `Summary:`.
 */
export function querySupersededTargets(
    db: Database,
    sourceIds: readonly number[],
    workspaceId?: string
): Set<number> {
    const out = new Set<number>()
    const cleanIds = [...new Set(sourceIds.filter((id) => Number.isSafeInteger(id) && id > 0))]
    if (cleanIds.length === 0) return out
    const { scoped, id: ws } = scopeOf(workspaceId)
    const wsClause = scoped
        ? ' AND mf.workspace_id = ? AND mt.workspace_id = ?'
        : ' AND mt.workspace_id = mf.workspace_id'
    const wsParams = scoped ? [ws, ws] : []
    for (const { placeholders, params } of bucketInParams(cleanIds, SCOPED_IN_PARAM_BUCKETS)) {
        const rows = db
            .prepare<unknown[], { target_id: number }>(
                `WITH ${BRIEFING_NOISE_TAGS_CTE_SQL}
                 SELECT DISTINCT r.to_entry_id AS target_id
                 FROM relationships r
                 CROSS JOIN memory_journal mf ON mf.id = r.from_entry_id AND mf.deleted_at IS NULL AND mf.is_archived = 0
                 CROSS JOIN memory_journal mt ON mt.id = r.to_entry_id AND mt.deleted_at IS NULL AND mt.is_archived = 0
                 WHERE r.from_entry_id IN (${placeholders})
                   AND r.relationship_type IN ('evolves_from', 'resolved')
                   AND r.from_entry_id != r.to_entry_id
                   AND (mf.entry_type != 'maintenance' OR mt.entry_type = 'maintenance')
                   AND ${notInTagCteSql('mf', 'noise_tags')}${wsClause}`
            )
            .all(...params, ...wsParams)
        for (const row of rows) out.add(row.target_id)
    }
    return out
}

/**
 * Recency-weighted hubs of active work: scores non-`commit-narrative`, non-`session-summary` hubs
 * by deduplicated `(hub, peer)` links created on/after `sinceIso` (scanning covering
 * `idx_relationships_created_at`) with quadratic 3-day decay `1 / (1 + (d/3)^2)`. Inbound links
 * are capped at `3.0` and outbound links only count when the peer itself is recent (capped at
 * `1.5`), preventing older hubs, session recaps (already shown in `Summary:`), and automated
 * consolidation/commit-narrative chains from drowning out active threads.
 */
export function queryActiveThreads(
    db: Database,
    sinceIso: string,
    limit: number,
    workspaceId?: string,
    nowIso: string = new Date().toISOString()
): ActiveThreadRow[] {
    if (!Number.isSafeInteger(limit) || limit <= 0) return []
    const { scoped, id: ws } = scopeOf(workspaceId)
    const fromWs = scoped ? ' AND mf.workspace_id = ?' : ''
    const toWs = scoped ? ' AND mt.workspace_id = ?' : ' AND mt.workspace_id = mf.workspace_id'
    const sinceFloor = utcDateFloor(sinceIso)
    const params: unknown[] = scoped
        ? [sinceFloor, sinceIso, nowIso, ws, ws, sinceFloor, sinceIso, limit]
        : [sinceFloor, sinceIso, nowIso, sinceFloor, sinceIso, limit]
    const rows = db
        .prepare<
            unknown[],
            {
                entry_id: number
                entry_type: string
                content: string
                recent_links: number
                is_superseded: number
            }
        >(buildActiveThreadsSql(fromWs, toWs))
        .all(...params)
    return rows.map((r) => ({
        entryId: r.entry_id,
        entryType: r.entry_type,
        content: r.content,
        recentLinks: r.recent_links,
        ...(r.is_superseded === 1 ? { superseded: true } : {}),
    }))
}

/** Count entries created on/after `sinceIso` and how many of them have zero live links. */
export function queryRecentLinkageStats(
    db: Database,
    sinceIso: string,
    workspaceId?: string
): RecentLinkageStats {
    const { scoped, id: ws } = scopeOf(workspaceId)
    const entryWs = scoped ? ' AND e.workspace_id = ?' : ''
    const sinceFloor = utcDateFloor(sinceIso)
    // Bind order: linkedPredicate peer workspace (x2), outer workspace, coarse floor, window start.
    const params: unknown[] = scoped ? [ws, ws, ws, sinceFloor, sinceIso] : [sinceFloor, sinceIso]
    const row = db
        .prepare<unknown[], { recent: number; unlinked: number }>(
            `SELECT COUNT(*) AS recent,
                    COALESCE(SUM(CASE WHEN ${linkedPredicate('e', scoped)} THEN 0 ELSE 1 END), 0) AS unlinked
             FROM memory_journal e
             WHERE e.deleted_at IS NULL AND e.is_archived = 0${entryWs}
               AND e.timestamp >= ? AND julianday(e.timestamp) >= julianday(?)`
        )
        .get(...params)
    return { recentEntries: row?.recent ?? 0, unlinkedEntries: row?.unlinked ?? 0 }
}

function fetchEdgeEndpointNodes(
    db: Database,
    edges: readonly { from: number; to: number }[]
): RecentNeighborhood['nodes'] {
    const nodeIds = [...new Set(edges.flatMap((e) => [e.from, e.to]))]
    if (nodeIds.length === 0) return []
    const rows = db
        .prepare<
            unknown[],
            { id: number; entry_type: string; content: string; timestamp: string }
        >(
            `SELECT id, entry_type, content, timestamp FROM memory_journal
             WHERE id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))
             ORDER BY id DESC`
        )
        .all(JSON.stringify(nodeIds))
    return rows.map((r) => ({
        id: r.id,
        entryType: r.entry_type,
        content: r.content,
        timestamp: r.timestamp,
    }))
}

function buildRecentNeighborhoodEdgesSql(endpointWs: string): string {
    return `WITH ${CN_TAG_CTE_SQL},
             recent AS MATERIALIZED (
                 SELECT CAST(value AS INTEGER) AS id FROM json_each(?)
             ),
             recent_rels AS (
                 SELECT r.id, r.from_entry_id, r.to_entry_id, r.relationship_type
                 FROM recent rec
                 CROSS JOIN relationships r ON r.from_entry_id = rec.id
                 WHERE r.from_entry_id != r.to_entry_id
                 UNION
                 SELECT r.id, r.from_entry_id, r.to_entry_id, r.relationship_type
                 FROM recent rec
                 CROSS JOIN relationships r ON r.to_entry_id = rec.id
                 WHERE r.from_entry_id != r.to_entry_id
             )
             SELECT r.from_entry_id AS from_id, r.to_entry_id AS to_id, r.relationship_type AS type
             FROM recent_rels r
             CROSS JOIN memory_journal mf ON mf.id = r.from_entry_id AND mf.deleted_at IS NULL AND mf.is_archived = 0
             CROSS JOIN memory_journal mt ON mt.id = r.to_entry_id AND mt.deleted_at IS NULL AND mt.is_archived = 0${endpointWs}
             ORDER BY
                 CASE
                     WHEN EXISTS (
                         SELECT 1 FROM cn_tag ct
                         CROSS JOIN entry_tags et ON et.entry_id = r.from_entry_id AND et.tag_id = ct.tag_id
                     ) AND EXISTS (
                         SELECT 1 FROM cn_tag ct
                         CROSS JOIN entry_tags et ON et.entry_id = r.to_entry_id AND et.tag_id = ct.tag_id
                     ) THEN 2
                     WHEN ${OPEN_CAUSAL_NEIGHBORHOOD_EDGE_SQL} THEN 0
                     ELSE 1
                 END ASC,
                 r.id DESC
             LIMIT ?`
}

/**
 * Compact recent neighborhood: edges touching an entry created on/after `sinceIso`
 * (prioritizing unresolved causal edges first, commit-narrative-only edges last, then newest by id DESC, capped at `edgeLimit`), their endpoint nodes, and
 * recent entries with zero live links.
 */
export function queryRecentNeighborhood(
    db: Database,
    sinceIso: string,
    edgeLimit: number,
    workspaceId?: string
): RecentNeighborhood {
    if (!Number.isSafeInteger(edgeLimit) || edgeLimit <= 0) {
        return { nodes: [], edges: [], unlinkedIds: [], recentEntries: 0 }
    }
    const { scoped, id: ws } = scopeOf(workspaceId)
    const endpointWs = scoped
        ? ' WHERE mf.workspace_id = ? AND mt.workspace_id = ?'
        : ' WHERE mt.workspace_id = mf.workspace_id'
    const sinceFloor = utcDateFloor(sinceIso)
    const entryWs = scoped ? ' AND e.workspace_id = ?' : ''
    const windowRows = db
        .prepare<unknown[], { id: number; is_linked: number }>(
            `SELECT e.id AS id, ${linkedPredicate('e', scoped, true)} AS is_linked
             FROM memory_journal e
             WHERE e.deleted_at IS NULL AND e.is_archived = 0${entryWs}
               AND e.timestamp >= ? AND julianday(e.timestamp) >= julianday(?)`
        )
        .all(...(scoped ? [ws, ws, ws, sinceFloor, sinceIso] : [sinceFloor, sinceIso]))

    if (windowRows.length === 0) {
        return { nodes: [], edges: [], unlinkedIds: [], recentEntries: 0 }
    }

    const linkedIds: number[] = []
    const unlinkedIds: number[] = []
    for (const r of windowRows) {
        if (r.is_linked === 0) unlinkedIds.push(r.id)
        else linkedIds.push(r.id)
    }
    unlinkedIds.sort((a, b) => b - a)

    if (linkedIds.length === 0) {
        return { nodes: [], edges: [], unlinkedIds, recentEntries: windowRows.length }
    }

    const edgeRows = db
        .prepare<unknown[], { from_id: number; to_id: number; type: string }>(
            buildRecentNeighborhoodEdgesSql(endpointWs)
        )
        .all(...(scoped ? [JSON.stringify(linkedIds), ws, ws, edgeLimit] : [JSON.stringify(linkedIds), edgeLimit]))
    const edges = edgeRows.map((r) => ({ from: r.from_id, to: r.to_id, type: r.type }))
    const nodes = fetchEdgeEndpointNodes(db, edges)
    return { nodes, edges, unlinkedIds, recentEntries: windowRows.length }
}
