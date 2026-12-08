/**
 * Single-visit batched frontier BFS for `queryVisualizationGraph` (`entry_id` mode).
 */

import type { Database } from 'better-sqlite3'
import type { NativeConnectionManager } from '../native-connection.js'
import {
    bucketInParams,
    DUAL_IN_PARAM_BUCKETS,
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
    tagParams: string[]
    toPeerScope: string
    fromPeerScope: string
}

export interface GraphEntryRow {
    id: number
    entry_type: string
    content: string
    is_personal: number
}

function collectBfsVisitedDistances(
    db: Database,
    entryId: number,
    depth: number,
    limit: number,
    f: GraphScopeFilters
): Map<number, number> {
    const visited = new Map<number, number>([[entryId, 0]])
    let frontier: number[] = [entryId]

    for (let d = 0; d < depth && frontier.length > 0; d++) {
        const nextDist = d + 1
        const nextFrontier: number[] = []
        for (const { placeholders, params } of bucketInParams(frontier, DUAL_IN_PARAM_BUCKETS)) {
            const hopRows = db
                .prepare<unknown[], { peer_id: number }>(
                    `SELECT r.to_entry_id AS peer_id
                     FROM relationships r
                     CROSS JOIN memory_journal nx ON nx.id = r.to_entry_id
                     WHERE r.from_entry_id IN (${placeholders})
                       AND r.from_entry_id != r.to_entry_id
                       AND nx.deleted_at IS NULL${f.nxWsFilter}${f.nxProjFilter}${f.relTypeSql}
                     UNION
                     SELECT r.from_entry_id AS peer_id
                     FROM relationships r
                     CROSS JOIN memory_journal nx ON nx.id = r.from_entry_id
                     WHERE r.to_entry_id IN (${placeholders})
                       AND r.from_entry_id != r.to_entry_id
                       AND nx.deleted_at IS NULL${f.nxWsFilter}${f.nxProjFilter}${f.relTypeSql}`
                )
                .all(
                    ...params,
                    ...f.wsParam,
                    ...f.projParam,
                    ...f.relTypeParam,
                    ...params,
                    ...f.wsParam,
                    ...f.projParam,
                    ...f.relTypeParam
                )
            for (const row of hopRows) {
                if (!visited.has(row.peer_id)) {
                    visited.set(row.peer_id, nextDist)
                    nextFrontier.push(row.peer_id)
                }
            }
        }
        frontier = nextFrontier
        if (!f.hasTags && visited.size >= limit) break
    }
    return visited
}

function selectGraphCandidateIds(
    db: Database,
    orderedCandidates: readonly (readonly [number, number])[],
    limit: number,
    f: GraphScopeFilters
): number[] {
    if (!f.hasTags) {
        return orderedCandidates.slice(0, limit).map(([id]) => id)
    }
    const taggedSet = new Set<number>()
    const allVisitedIds = orderedCandidates.map(([id]) => id)
    for (const { placeholders, params } of bucketInParams(allVisitedIds, SCOPED_IN_PARAM_BUCKETS)) {
        const tagRows = db
            .prepare<unknown[], { id: number }>(
                `SELECT mj.id FROM memory_journal mj
                 WHERE mj.id IN (${placeholders})
                   AND mj.deleted_at IS NULL${f.wsFilter}${f.projSql}${f.tagSubquery}`
            )
            .all(...params, ...f.wsParam, ...f.projParam, ...f.tagParams)
        for (const row of tagRows) taggedSet.add(row.id)
    }
    const selectedIds: number[] = []
    for (const [id] of orderedCandidates) {
        if (taggedSet.has(id)) {
            selectedIds.push(id)
            if (selectedIds.length >= limit) break
        }
    }
    return selectedIds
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
        .prepare<unknown[], { id: number }>(
            `SELECT mj.id FROM memory_journal mj WHERE mj.id = ? AND mj.deleted_at IS NULL${f.wsFilter}${f.projSql}`
        )
        .get(entryId, ...f.wsParam, ...f.projParam)
    if (seedRow === undefined) return []

    const visited = collectBfsVisitedDistances(db, entryId, depth, limit, f)
    const orderedCandidates = Array.from(visited.entries()).sort(
        (a, b) => a[1] - b[1] || b[0] - a[0]
    )
    const selectedIds = selectGraphCandidateIds(db, orderedCandidates, limit, f)
    if (selectedIds.length === 0) return []

    const rowById = new Map<number, GraphEntryRow>()
    for (const { placeholders, params } of bucketInParams(selectedIds, SCOPED_IN_PARAM_BUCKETS)) {
        const rows = db
            .prepare<unknown[], GraphEntryRow>(
                `SELECT mj.id, mj.entry_type, mj.content, mj.is_personal
                 FROM memory_journal mj
                 WHERE mj.id IN (${placeholders})`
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
