/**
 * Multi-signal cross-project correlation queries for Personal unscoped `get_cross_project_insights`
 * (`cross_project_bridges`, `cross_session_bridges`, and `shared_tags`).
 *
 * [BOUNDARY] Executed strictly when `includeCrossWorkspaceSignals === true && scopeId === '*' && projectNumber === undefined`.
 */

import type { Database } from 'better-sqlite3'
import type {
    CrossProjectBridgeSampleEdge,
    CrossProjectBridgeSummary,
    CrossSessionBridgeSummary,
    SharedCrossProjectTagSummary,
} from '../../core/vector-and-admin-interfaces.js'
import { createNullProtoRecord } from '../../../utils/type-guards.js'

const DEFAULT_BRIDGE_PAIR_LIMIT = 25
const DEFAULT_SHARED_TAG_LIMIT = 25

export interface CrossWorkspaceSignalBounds {
    startBound?: string | undefined
    endBound?: string | undefined
    limitPairs?: number | undefined
    limitTags?: number | undefined
}

interface UnifiedBridgeRow {
    kind: 'type' | 'sample'
    ws_a: string
    ws_b: string
    edge_count: number
    relationship_type: string
    type_count: number
    from_entry_id: number | null
    from_workspace: string | null
    to_entry_id: number | null
    to_workspace: string | null
    created_at: string | null
    rn: number
}

function buildDateFilter(
    col: string,
    startBound: string | undefined,
    endBound: string | undefined
): { clause: string; params: string[] } {
    const parts: string[] = []
    const params: string[] = []
    if (startBound !== undefined) {
        parts.push(`AND ${col} >= ?`)
        params.push(startBound)
    }
    if (endBound !== undefined) {
        parts.push(`AND ${col} <= ?`)
        params.push(endBound)
    }
    return {
        clause: parts.length > 0 ? ` ${parts.join(' ')}` : '',
        params,
    }
}

// [INVARIANT] Canonicalizes undirected workspace pairs via `ws_a < ws_b` while `sample_edges`
// preserves directed `from_workspace -> to_workspace` provenance.
export function buildCrossWorkspaceBridgesSql(dateClause: string): string {
    return `
        WITH cross_edges AS MATERIALIZED (
            SELECT r.id,
                   r.from_entry_id,
                   a.workspace_id AS from_workspace,
                   r.to_entry_id,
                   b.workspace_id AS to_workspace,
                   r.relationship_type,
                   r.created_at,
                   CASE WHEN a.workspace_id < b.workspace_id THEN a.workspace_id ELSE b.workspace_id END AS ws_a,
                   CASE WHEN a.workspace_id < b.workspace_id THEN b.workspace_id ELSE a.workspace_id END AS ws_b
            FROM relationships r
            CROSS JOIN memory_journal a ON a.id = r.from_entry_id
            CROSS JOIN memory_journal b ON b.id = r.to_entry_id
            WHERE r.from_entry_id != r.to_entry_id
              AND a.deleted_at IS NULL
              AND b.deleted_at IS NULL
              AND a.workspace_id != b.workspace_id${dateClause}
        ),
        pair_totals AS MATERIALIZED (
            SELECT ws_a, ws_b, COUNT(*) AS edge_count
            FROM cross_edges
            GROUP BY ws_a, ws_b
            ORDER BY edge_count DESC, ws_a ASC, ws_b ASC
            LIMIT ?
        ),
        type_counts AS (
            SELECT ce.ws_a, ce.ws_b, ce.relationship_type, COUNT(*) AS type_count
            FROM pair_totals pt
            CROSS JOIN cross_edges ce ON ce.ws_a = pt.ws_a AND ce.ws_b = pt.ws_b
            GROUP BY ce.ws_a, ce.ws_b, ce.relationship_type
        ),
        ranked_samples AS (
            SELECT ce.ws_a, ce.ws_b, ce.from_entry_id, ce.from_workspace,
                   ce.to_entry_id, ce.to_workspace, ce.relationship_type, ce.created_at, ce.id,
                   ROW_NUMBER() OVER (
                       PARTITION BY ce.ws_a, ce.ws_b
                       ORDER BY ce.created_at DESC, ce.id DESC
                   ) AS rn
            FROM pair_totals pt
            CROSS JOIN cross_edges ce ON ce.ws_a = pt.ws_a AND ce.ws_b = pt.ws_b
        )
        SELECT 'type' AS kind,
               pt.ws_a AS ws_a,
               pt.ws_b AS ws_b,
               pt.edge_count AS edge_count,
               tc.relationship_type AS relationship_type,
               tc.type_count AS type_count,
               NULL AS from_entry_id, NULL AS from_workspace,
               NULL AS to_entry_id, NULL AS to_workspace, NULL AS created_at, 0 AS rn
        FROM pair_totals pt
        CROSS JOIN type_counts tc ON tc.ws_a = pt.ws_a AND tc.ws_b = pt.ws_b
        UNION ALL
        SELECT 'sample' AS kind,
               pt.ws_a AS ws_a,
               pt.ws_b AS ws_b,
               pt.edge_count AS edge_count,
               rs.relationship_type AS relationship_type,
               0 AS type_count,
               rs.from_entry_id AS from_entry_id, rs.from_workspace AS from_workspace,
               rs.to_entry_id AS to_entry_id, rs.to_workspace AS to_workspace,
               rs.created_at AS created_at, rs.rn AS rn
        FROM pair_totals pt
        CROSS JOIN ranked_samples rs ON rs.ws_a = pt.ws_a AND rs.ws_b = pt.ws_b
        WHERE rs.rn <= 3
        ORDER BY edge_count DESC, ws_a ASC, ws_b ASC, kind DESC, rn ASC, relationship_type ASC
    `
}

export function queryCrossWorkspaceBridges(
    db: Database,
    bounds?: CrossWorkspaceSignalBounds
): CrossProjectBridgeSummary[] {
    const limitPairs = bounds?.limitPairs ?? DEFAULT_BRIDGE_PAIR_LIMIT
    if (!Number.isSafeInteger(limitPairs) || limitPairs <= 0) return []
    const { clause, params } = buildDateFilter('r.created_at', bounds?.startBound, bounds?.endBound)
    const rows = db
        .prepare<unknown[], UnifiedBridgeRow>(buildCrossWorkspaceBridgesSql(clause))
        .all(...params, limitPairs)
    if (rows.length === 0) return []

    const pairMap = new Map<
        string,
        {
            from_workspace: string
            to_workspace: string
            edge_count: number
            relTypesNullProto: Record<string, unknown>
            sample_edges: CrossProjectBridgeSampleEdge[]
        }
    >()

    for (const row of rows) {
        const pairKey = `${row.ws_a}\0${row.ws_b}`
        let bucket = pairMap.get(pairKey)
        if (bucket === undefined) {
            bucket = {
                from_workspace: row.ws_a,
                to_workspace: row.ws_b,
                edge_count: row.edge_count,
                relTypesNullProto: createNullProtoRecord(),
                sample_edges: [],
            }
            pairMap.set(pairKey, bucket)
        }
        if (row.kind === 'type') {
            if (
                row.relationship_type !== '__proto__' &&
                row.relationship_type !== 'constructor' &&
                row.relationship_type !== 'prototype'
            ) {
                bucket.relTypesNullProto[row.relationship_type] = row.type_count
            }
        } else if (
            row.from_entry_id !== null &&
            row.from_workspace !== null &&
            row.to_entry_id !== null &&
            row.to_workspace !== null &&
            row.created_at !== null &&
            bucket.sample_edges.length < 3
        ) {
            bucket.sample_edges.push({
                from_entry_id: row.from_entry_id,
                from_workspace: row.from_workspace,
                to_entry_id: row.to_entry_id,
                to_workspace: row.to_workspace,
                relationship_type: row.relationship_type,
                created_at: row.created_at,
            })
        }
    }

    const out: CrossProjectBridgeSummary[] = []
    for (const bucket of pairMap.values()) {
        const relationship_types: Record<string, number> = {}
        for (const k of Object.keys(bucket.relTypesNullProto)) {
            const v = bucket.relTypesNullProto[k]
            if (typeof v === 'number') relationship_types[k] = v
        }
        out.push({
            from_workspace: bucket.from_workspace,
            to_workspace: bucket.to_workspace,
            edge_count: bucket.edge_count,
            relationship_types,
            sample_edges: bucket.sample_edges,
        })
    }
    return out
}

// [INVARIANT] Excludes empty/'default'/'session-default' fallback IDs and self-joins on
// `a.workspace_id < b.workspace_id` after pre-grouping `(session_id, workspace_id)` to avoid count multiplication.
export function buildCrossSessionBridgesSql(tsClause: string): string {
    return `
        WITH session_ws AS MATERIALIZED (
            SELECT session_id,
                   workspace_id,
                   COUNT(*) AS entry_count,
                   MAX(timestamp) AS max_ts
            FROM memory_journal
            WHERE deleted_at IS NULL
              AND session_id IS NOT NULL
              AND session_id > ''
              AND LENGTH(TRIM(session_id)) > 0
              AND session_id NOT IN ('default', 'session-default')${tsClause}
            GROUP BY session_id, workspace_id
        )
        SELECT a.workspace_id AS from_workspace,
               b.workspace_id AS to_workspace,
               COUNT(*) AS shared_session_count,
               SUM(a.entry_count + b.entry_count) AS entry_count,
               SUBSTR(MAX(CASE WHEN a.max_ts >= b.max_ts THEN a.max_ts ELSE b.max_ts END), 1, 10) AS last_shared_date
        FROM session_ws a
        CROSS JOIN session_ws b
          ON b.session_id = a.session_id
         AND a.workspace_id < b.workspace_id
        GROUP BY a.workspace_id, b.workspace_id
        ORDER BY shared_session_count DESC, last_shared_date DESC, a.workspace_id ASC, b.workspace_id ASC
        LIMIT ?
    `
}

export function queryCrossSessionBridges(
    db: Database,
    bounds?: CrossWorkspaceSignalBounds
): CrossSessionBridgeSummary[] {
    const limitPairs = bounds?.limitPairs ?? DEFAULT_BRIDGE_PAIR_LIMIT
    if (!Number.isSafeInteger(limitPairs) || limitPairs <= 0) return []
    const { clause, params } = buildDateFilter('timestamp', bounds?.startBound, bounds?.endBound)
    return db
        .prepare<unknown[], CrossSessionBridgeSummary>(buildCrossSessionBridgesSql(clause))
        .all(...params, limitPairs)
}

// [INVARIANT] Pre-aggregates integer `(tag_id, project_number, LOWER(workspace_id))` buckets before
// joining `tags`, excluding `'commit-narrative'` and workspace-self tags so automated/repo tags never pollute `shared_tags`.
export function buildSharedCrossProjectTagsSql(tsClause: string): string {
    return `
        WITH raw_proj_tag_ws AS MATERIALIZED (
            SELECT et.tag_id AS tag_id,
                   mj.project_number AS project_number,
                   LOWER(mj.workspace_id) AS ws_lower,
                   COUNT(*) AS entry_count
            FROM memory_journal mj
            CROSS JOIN entry_tags et ON et.entry_id = mj.id
            WHERE mj.deleted_at IS NULL
              AND mj.project_number IS NOT NULL${tsClause}
            GROUP BY et.tag_id, mj.project_number, LOWER(mj.workspace_id)
        ),
        proj_tags AS MATERIALIZED (
            SELECT t.name AS tag_name,
                   rpt.project_number AS project_number,
                   SUM(rpt.entry_count) AS entry_count
            FROM raw_proj_tag_ws rpt
            CROSS JOIN tags t ON t.id = rpt.tag_id
            WHERE LOWER(t.name) != 'commit-narrative'
              AND LOWER(t.name) != rpt.ws_lower
            GROUP BY t.name, rpt.project_number
        ),
        top_shared AS MATERIALIZED (
            SELECT tag_name,
                   COUNT(*) AS project_count,
                   SUM(entry_count) AS total_entries
            FROM proj_tags
            GROUP BY tag_name
            HAVING project_count >= 2
            ORDER BY project_count DESC, total_entries DESC, tag_name ASC
            LIMIT ?
        )
        SELECT ts.tag_name AS name,
               ts.project_count AS project_count,
               ts.total_entries AS total_entries,
               pt.project_number AS project_number
        FROM top_shared ts
        CROSS JOIN proj_tags pt ON pt.tag_name = ts.tag_name
        ORDER BY ts.project_count DESC, ts.total_entries DESC, ts.tag_name ASC, pt.project_number ASC
    `
}

export function querySharedCrossProjectTags(
    db: Database,
    bounds?: CrossWorkspaceSignalBounds
): SharedCrossProjectTagSummary[] {
    const limitTags = bounds?.limitTags ?? DEFAULT_SHARED_TAG_LIMIT
    if (!Number.isSafeInteger(limitTags) || limitTags <= 0) return []
    const { clause, params } = buildDateFilter('mj.timestamp', bounds?.startBound, bounds?.endBound)
    const rows = db
        .prepare<
            unknown[],
            { name: string; project_count: number; total_entries: number; project_number: number }
        >(buildSharedCrossProjectTagsSql(clause))
        .all(...params, limitTags)
    if (rows.length === 0) return []

    const tagMap = new Map<string, SharedCrossProjectTagSummary>()
    for (const row of rows) {
        let item = tagMap.get(row.name)
        if (item === undefined) {
            item = {
                name: row.name,
                project_count: row.project_count,
                total_entries: row.total_entries,
                projects: [],
            }
            tagMap.set(row.name, item)
        }
        item.projects.push(row.project_number)
    }
    return Array.from(tagMap.values())
}
