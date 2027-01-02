/**
 * Single-visit batched frontier BFS for `queryGraphEntries` / `visualizeRelationships` (`entry_id` mode).
 * [INVARIANT] Under `crossWorkspaceOnly` or `hasTags`, BFS expands up to `MAX_CROSS_WS_BFS_VISITED` (2500) before
 * `selectGraphCandidateIds` selects tagged entries (or `filterCrossWorkspaceCandidateIds` selects cross-workspace pairs) within `limit`.
 */

import type { Database } from 'better-sqlite3'
import type { NativeConnectionManager } from '../native-connection.js'
import {
    bucketInParams,
    SCOPED_IN_PARAM_BUCKETS,
} from '../row-helpers.js'

export interface GraphScopeFilters {
    wsFilter: string
    wsParam: string[]
    nxWsFilter: string
    projSql: string
    nxProjFilter: string
    projParam: number[]
    hasRelType: boolean
    relTypeSql: string
    relTypeParam: string[]
    hasTags: boolean
    tagSubquery: string
    tagWhereSql: string
    tagParams: string[]
    toPeerScope: string
    fromPeerScope: string
    crossWorkspaceOnly: boolean
}

export interface GraphEntryRow {
    id: number
    entry_type: string
    content: string
    is_personal: number
    workspace_id: string
    project_number: number | null
}

const MAX_CROSS_WS_BFS_VISITED = 2500

interface VisitedNodeState {
    dist: number
    workspaceId: string
}

function collectBfsVisitedDistances(
    db: Database,
    entryId: number,
    seedWorkspaceId: string,
    depth: number,
    limit: number,
    f: GraphScopeFilters
): Map<number, VisitedNodeState> {
    const visited = new Map<number, VisitedNodeState>([
        [entryId, { dist: 0, workspaceId: seedWorkspaceId }],
    ])
    let frontier: number[] = [entryId]
    const stopCap = f.crossWorkspaceOnly || f.hasTags ? MAX_CROSS_WS_BFS_VISITED : Math.min(limit, MAX_CROSS_WS_BFS_VISITED)

    for (let d = 0; d < depth && frontier.length > 0 && visited.size < stopCap; d++) {
        const nextDist = d + 1
        const nextFrontier: number[] = []
        const visitedJson = JSON.stringify(Array.from(visited.keys()))
        const frontierJson = JSON.stringify(frontier)
        const remainingCap = Math.max(1, stopCap - visited.size)
        // [INTENT] Materialize both `visited_ids` and `frontier_ids` once per BFS hop so SQLite
        // does not re-parse either `json_each(?)` array across both `UNION` branches.
        const hopRows = db
            .prepare<unknown[], { peer_id: number; peer_ws: string }>(
                `WITH visited_ids AS MATERIALIZED (
                     SELECT CAST(value AS INTEGER) AS vid FROM json_each(?)
                 ),
                 frontier_ids AS MATERIALIZED (
                     SELECT CAST(value AS INTEGER) AS fid FROM json_each(?)
                 )
                 SELECT r.to_entry_id AS peer_id, nx.workspace_id AS peer_ws
                 FROM frontier_ids fi
                 CROSS JOIN relationships r ON r.from_entry_id = fi.fid
                 CROSS JOIN memory_journal nx ON nx.id = r.to_entry_id
                 WHERE r.from_entry_id != r.to_entry_id
                   AND nx.deleted_at IS NULL${f.nxWsFilter}${f.nxProjFilter}${f.relTypeSql}
                   AND NOT EXISTS (SELECT 1 FROM visited_ids vi WHERE vi.vid = r.to_entry_id)
                 UNION
                 SELECT r.from_entry_id AS peer_id, nx.workspace_id AS peer_ws
                 FROM frontier_ids fi
                 CROSS JOIN relationships r ON r.to_entry_id = fi.fid
                 CROSS JOIN memory_journal nx ON nx.id = r.from_entry_id
                 WHERE r.from_entry_id != r.to_entry_id
                   AND nx.deleted_at IS NULL${f.nxWsFilter}${f.nxProjFilter}${f.relTypeSql}
                   AND NOT EXISTS (SELECT 1 FROM visited_ids vi WHERE vi.vid = r.from_entry_id)
                 ORDER BY peer_id ASC
                 LIMIT ?`
            )
            .all(
                visitedJson,
                frontierJson,
                ...f.wsParam,
                ...f.projParam,
                ...f.relTypeParam,
                ...f.wsParam,
                ...f.projParam,
                ...f.relTypeParam,
                remainingCap
            )
        for (const row of hopRows) {
            if (visited.size >= stopCap) break
            if (!visited.has(row.peer_id)) {
                visited.set(row.peer_id, { dist: nextDist, workspaceId: row.peer_ws })
                nextFrontier.push(row.peer_id)
            }
        }
        frontier = nextFrontier
    }
    return visited
}

function selectPairedBridgeIds(
    candidateIds: readonly number[],
    partnersByNode: ReadonlyMap<number, readonly number[]>,
    limit: number
): number[] {
    const selectedSet = new Set<number>()
    for (const id of candidateIds) {
        if (selectedSet.has(id)) continue
        const partners = partnersByNode.get(id)
        if (!partners || partners.length === 0) continue
        const alreadyIncludedPartner = partners.find((p) => selectedSet.has(p))
        if (alreadyIncludedPartner !== undefined) {
            if (selectedSet.size + 1 <= limit) selectedSet.add(id)
        } else {
            const firstPartner = partners[0]
            if (firstPartner !== undefined && selectedSet.size + 2 <= limit) {
                selectedSet.add(id)
                selectedSet.add(firstPartner)
            }
        }
        if (selectedSet.size >= limit) break
    }
    return candidateIds.filter((id) => selectedSet.has(id))
}

function filterCrossWorkspaceCandidateIds(
    db: Database,
    candidateIds: readonly number[],
    visited: ReadonlyMap<number, VisitedNodeState>,
    limit: number,
    f: GraphScopeFilters
): number[] {
    if (candidateIds.length < 2 || limit < 2) return []
    const candidateRank = new Map<number, number>()
    for (let i = 0; i < candidateIds.length; i++) {
        const cid = candidateIds[i]
        if (cid !== undefined) candidateRank.set(cid, i)
    }
    const partnersMap = new Map<number, Set<number>>()
    const addPartner = (a: number, b: number): void => {
        const existing = partnersMap.get(a)
        if (existing !== undefined) existing.add(b)
        else partnersMap.set(a, new Set([b]))
    }
    for (const { placeholders, params } of bucketInParams(candidateIds, SCOPED_IN_PARAM_BUCKETS)) {
        const edgeRows = db
            .prepare<unknown[], { from_entry_id: number; to_entry_id: number }>(
                `SELECT r.from_entry_id, r.to_entry_id
                 FROM relationships r
                 WHERE r.from_entry_id IN (${placeholders})
                   AND r.from_entry_id != r.to_entry_id${f.relTypeSql}`
            )
            .all(...params, ...f.relTypeParam)
        for (const edge of edgeRows) {
            if (!candidateRank.has(edge.to_entry_id)) continue
            const fromWs = visited.get(edge.from_entry_id)?.workspaceId
            const toWs = visited.get(edge.to_entry_id)?.workspaceId
            if (fromWs !== undefined && toWs !== undefined && fromWs !== toWs) {
                addPartner(edge.from_entry_id, edge.to_entry_id)
                addPartner(edge.to_entry_id, edge.from_entry_id)
            }
        }
    }
    if (partnersMap.size === 0) return []
    const orderedPartners = new Map<number, number[]>()
    for (const [id, pSet] of partnersMap) {
        orderedPartners.set(
            id,
            Array.from(pSet).sort(
                (x, y) => (candidateRank.get(x) ?? 0) - (candidateRank.get(y) ?? 0)
            )
        )
    }
    return selectPairedBridgeIds(candidateIds, orderedPartners, limit)
}

function selectGraphCandidateIds(
    db: Database,
    orderedCandidates: readonly (readonly [number, VisitedNodeState])[],
    visited: ReadonlyMap<number, VisitedNodeState>,
    limit: number,
    f: GraphScopeFilters
): number[] {
    const cappedCandidates =
        orderedCandidates.length > MAX_CROSS_WS_BFS_VISITED
            ? orderedCandidates.slice(0, MAX_CROSS_WS_BFS_VISITED)
            : orderedCandidates
    const effectiveCap = f.crossWorkspaceOnly ? cappedCandidates.length : limit
    if (!f.hasTags) {
        const baseIds = cappedCandidates.slice(0, effectiveCap).map(([id]) => id)
        return f.crossWorkspaceOnly
            ? filterCrossWorkspaceCandidateIds(db, baseIds, visited, limit, f)
            : baseIds
    }
    const matchingTagRows = db
        .prepare<unknown[], { id: number }>(
            `SELECT t.id FROM tags t WHERE ${f.tagWhereSql}`
        )
        .all(...f.tagParams)
    if (matchingTagRows.length === 0) return []
    const matchingTagIdsJson = JSON.stringify(matchingTagRows.map((r) => r.id))
    const taggedSet = new Set<number>()
    const allVisitedIds = cappedCandidates.map(([id]) => id)
    // [INVARIANT] Every ID in `allVisitedIds` already passed deleted_at, workspace, and project
    // filters in `queryConnectedGraphEntries` and `collectBfsVisitedDistances`, and is ordered by
    // final (dist ASC, id DESC) priority. Query `entry_tags` directly with 480-param buckets (SCOPED_IN_PARAM_BUCKETS) and
    // stop early once non-cross-workspace selection hits `effectiveCap`.
    for (const { placeholders, params } of bucketInParams(allVisitedIds, SCOPED_IN_PARAM_BUCKETS)) {
        const tagRows = db
            .prepare<unknown[], { id: number }>(
                `WITH tag_ids AS MATERIALIZED (
                     SELECT CAST(value AS INTEGER) AS tag_id FROM json_each(?)
                 )
                 SELECT DISTINCT et.entry_id AS id
                 FROM entry_tags et
                 WHERE et.entry_id IN (${placeholders})
                   AND EXISTS (SELECT 1 FROM tag_ids ti WHERE ti.tag_id = et.tag_id)`
            )
            .all(matchingTagIdsJson, ...params)
        for (const row of tagRows) taggedSet.add(row.id)
        if (!f.crossWorkspaceOnly && taggedSet.size >= effectiveCap) break
    }
    const selectedIds: number[] = []
    for (const [id] of cappedCandidates) {
        if (taggedSet.has(id)) {
            selectedIds.push(id)
            if (selectedIds.length >= effectiveCap) break
        }
    }
    return f.crossWorkspaceOnly
        ? filterCrossWorkspaceCandidateIds(db, selectedIds, visited, limit, f)
        : selectedIds
}

export function queryConnectedGraphEntries(
    connection: NativeConnectionManager,
    entryId: number,
    depth: number,
    limit: number,
    f: GraphScopeFilters
): GraphEntryRow[] {
    const db = connection.getNativeDb()
    const seedRow = db
        .prepare<unknown[], { id: number; workspace_id: string }>(
            `SELECT mj.id, mj.workspace_id FROM memory_journal mj WHERE mj.id = ? AND mj.deleted_at IS NULL${f.wsFilter}${f.projSql}`
        )
        .get(entryId, ...f.wsParam, ...f.projParam)
    if (seedRow === undefined) return []

    const visited = collectBfsVisitedDistances(
        db,
        entryId,
        seedRow.workspace_id,
        depth,
        limit,
        f
    )
    const orderedCandidates = Array.from(visited.entries()).sort(
        (a, b) => a[1].dist - b[1].dist || b[0] - a[0]
    )
    const selectedIds = selectGraphCandidateIds(db, orderedCandidates, visited, limit, f)
    if (selectedIds.length === 0) return []

    const rowById = new Map<number, GraphEntryRow>()
    for (const { placeholders, params } of bucketInParams(selectedIds, SCOPED_IN_PARAM_BUCKETS)) {
        const rows = db
            .prepare<unknown[], GraphEntryRow>(
                `SELECT mj.id, mj.entry_type, mj.content, mj.is_personal, mj.workspace_id, mj.project_number
                 FROM memory_journal mj
                 WHERE mj.id IN (${placeholders})
                   AND mj.deleted_at IS NULL`
            )
            .all(...params)
        for (const row of rows) rowById.set(row.id, row)
    }
    const hydrated: GraphEntryRow[] = []
    for (const id of selectedIds) {
        const row = rowById.get(id)
        if (row !== undefined) hydrated.push(row)
    }
    return hydrated
}
