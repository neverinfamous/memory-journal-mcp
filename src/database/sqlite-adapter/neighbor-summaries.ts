import type { Database, Statement } from 'better-sqlite3'
import { effectiveWorkspace } from '../workspace-scope.js'
import { bucketInParams, SCOPED_IN_PARAM_BUCKETS } from './row-helpers.js'
import { isMissingTableError } from './schema-errors.js'

export interface NeighborSummary {
    id: number
    direction: 'outgoing' | 'incoming'
    relationshipType: string
    entryType: string
    preview: string
    timestamp: string
    author?: string | null | undefined
}

export interface NeighborSummaryOptions {
    workspaceId?: string | undefined
    projectNumber?: number | undefined
    includeArchived?: boolean | undefined
    maxPerEntry?: number | undefined
    isTeamStore?: boolean | undefined
}

interface RawNeighborEdgeRow {
    rel_id: number
    anchor_id: number
    peer_id: number
    direction: 'outgoing' | 'incoming'
    relationship_type: string
}

interface HydratedPeerRow {
    id: number
    entry_type: string
    preview: string
    timestamp: string
    author?: string | null
}

const REL_PRIORITY: ReadonlyMap<string, number> = new Map([
    ['blocked_by', 0],
    ['caused', 1],
    ['resolved', 2],
    ['implements', 3],
    ['evolves_from', 4],
])

interface NeighborStmtCache {
    cnTagId?: Statement<[], { id: number }>
    entryTagsByLen: Map<number, Statement<unknown[], { entry_id: number }>>
    hydrateByKey: Map<string, Statement<unknown[], HydratedPeerRow>>
    edgesByKey: Map<string, Statement<unknown[], RawNeighborEdgeRow>>
}

const neighborStmtCacheMap = new WeakMap<Database, NeighborStmtCache>()

function getNeighborStmtCache(db: Database): NeighborStmtCache {
    let cache = neighborStmtCacheMap.get(db)
    if (cache === undefined) {
        cache = {
            entryTagsByLen: new Map(),
            hydrateByKey: new Map(),
            edgesByKey: new Map(),
        }
        neighborStmtCacheMap.set(db, cache)
    }
    return cache
}

function buildNeighborUnionSql(
    peerProjClauseOut: string,
    peerProjClauseIn: string,
    outArch: string,
    inArch: string
): string {
    return `
                SELECT
                    r.id AS rel_id, a.id AS anchor_id, mt.id AS peer_id,
                    'outgoing' AS direction, r.relationship_type
                FROM valid_anchors a
                CROSS JOIN relationships r ON r.from_entry_id = a.id
                CROSS JOIN memory_journal mt ON mt.id = r.to_entry_id
                WHERE r.from_entry_id != r.to_entry_id
                  AND mt.deleted_at IS NULL
                  AND mt.workspace_id = a.workspace_id${peerProjClauseOut}${outArch}
                UNION ALL
                SELECT
                    r.id AS rel_id, a.id AS anchor_id, mf.id AS peer_id,
                    'incoming' AS direction, r.relationship_type
                FROM valid_anchors a
                CROSS JOIN relationships r ON r.to_entry_id = a.id
                CROSS JOIN memory_journal mf ON mf.id = r.from_entry_id
                WHERE r.from_entry_id != r.to_entry_id
                  AND mf.deleted_at IS NULL
                  AND mf.workspace_id = a.workspace_id${peerProjClauseIn}${inArch}`
}

function buildNeighborEdgesSql(
    placeholders: string,
    flags: {
        scopedWs: boolean
        scopedProject: boolean
        excludeArchived: boolean
    }
): string {
    const anchorWsClause = flags.scopedWs ? ' AND workspace_id = ?' : ''
    const anchorProjClause = flags.scopedProject ? ' AND project_number = ?' : ''
    const peerProjClauseOut = flags.scopedProject ? ' AND mt.project_number = ?' : ''
    const peerProjClauseIn = flags.scopedProject ? ' AND mf.project_number = ?' : ''
    const outArch = flags.excludeArchived ? ' AND mt.is_archived = 0' : ''
    const inArch = flags.excludeArchived ? ' AND mf.is_archived = 0' : ''

    return `
        WITH valid_anchors AS MATERIALIZED (
            SELECT id, workspace_id
            FROM memory_journal
            WHERE id IN (${placeholders})
              AND deleted_at IS NULL${anchorWsClause}${anchorProjClause}
        )
        ${buildNeighborUnionSql(peerProjClauseOut, peerProjClauseIn, outArch, inArch)}
    `
}

function loadCommitNarrativePeerIds(db: Database, peerIds: readonly number[]): Set<number> {
    const cnPeers = new Set<number>()
    if (peerIds.length === 0) return cnPeers
    const cache = getNeighborStmtCache(db)
    let cnTagId: number | undefined
    try {
        cache.cnTagId ??= db.prepare<[], { id: number }>(
            "SELECT id FROM tags WHERE LOWER(name) = 'commit-narrative' LIMIT 1"
        )
        const row = cache.cnTagId.get()
        cnTagId = row?.id
    } catch (error) {
        if (!isMissingTableError(error)) throw error
        return cnPeers
    }
    if (cnTagId === undefined) return cnPeers
    try {
        for (const { placeholders, params } of bucketInParams(peerIds, SCOPED_IN_PARAM_BUCKETS)) {
            let stmt = cache.entryTagsByLen.get(params.length)
            if (stmt === undefined) {
                stmt = db.prepare<unknown[], { entry_id: number }>(
                    `SELECT entry_id FROM entry_tags WHERE tag_id = ? AND entry_id IN (${placeholders})`
                )
                cache.entryTagsByLen.set(params.length, stmt)
            }
            const tagRows = stmt.all(cnTagId, ...params)
            for (const r of tagRows) cnPeers.add(r.entry_id)
        }
    } catch (error) {
        if (!isMissingTableError(error)) throw error
    }
    return cnPeers
}

function compareNeighborEdges(
    a: RawNeighborEdgeRow,
    b: RawNeighborEdgeRow,
    cnPeers: ReadonlySet<number>
): number {
    const prioDiff = (REL_PRIORITY.get(a.relationship_type) ?? 5) - (REL_PRIORITY.get(b.relationship_type) ?? 5)
    if (prioDiff !== 0) return prioDiff
    const cnDiff = (cnPeers.has(a.peer_id) ? 1 : 0) - (cnPeers.has(b.peer_id) ? 1 : 0)
    if (cnDiff !== 0) return cnDiff
    return b.rel_id - a.rel_id
}

function hydrateNeighborPeers(
    db: Database,
    peerIds: readonly number[],
    isTeamStore: boolean
): Map<number, HydratedPeerRow> {
    const peerMap = new Map<number, HydratedPeerRow>()
    if (peerIds.length === 0) return peerMap
    const authorCol = isTeamStore ? ', author' : ''
    const cache = getNeighborStmtCache(db)
    const mode = isTeamStore ? 't' : 'p'
    for (const { placeholders, params } of bucketInParams(peerIds, SCOPED_IN_PARAM_BUCKETS)) {
        const key = `${mode}:${String(params.length)}`
        let stmt = cache.hydrateByKey.get(key)
        if (stmt === undefined) {
            stmt = db.prepare<unknown[], HydratedPeerRow>(
                `SELECT id, entry_type, substr(content, 1, 512) AS preview, timestamp${authorCol} FROM memory_journal WHERE id IN (${placeholders})`
            )
            cache.hydrateByKey.set(key, stmt)
        }
        const rows = stmt.all(...params)
        for (const r of rows) {
            peerMap.set(r.id, r)
        }
    }
    return peerMap
}

function loadNeighborEdges(
    db: Database,
    uniqueIds: readonly number[],
    flags: { scopedWs: boolean; scopedProject: boolean; excludeArchived: boolean },
    anchorScopeParams: readonly unknown[],
    branchProjParams: readonly unknown[]
): { edgesByAnchor: Map<number, RawNeighborEdgeRow[]>; allPeerIds: Set<number> } {
    const edgesByAnchor = new Map<number, RawNeighborEdgeRow[]>()
    const allPeerIds = new Set<number>()
    const cache = getNeighborStmtCache(db)
    const flagsKey = `${flags.scopedWs ? '1' : '0'}${flags.scopedProject ? '1' : '0'}${flags.excludeArchived ? '1' : '0'}`
    for (const { placeholders, params } of bucketInParams(uniqueIds, SCOPED_IN_PARAM_BUCKETS)) {
        const key = `${flagsKey}:${String(params.length)}`
        let stmt = cache.edgesByKey.get(key)
        if (stmt === undefined) {
            stmt = db.prepare<unknown[], RawNeighborEdgeRow>(
                buildNeighborEdgesSql(placeholders, flags)
            )
            cache.edgesByKey.set(key, stmt)
        }
        const edgeRows = stmt.all(...params, ...anchorScopeParams, ...branchProjParams)
        for (const row of edgeRows) {
            allPeerIds.add(row.peer_id)
            const list = edgesByAnchor.get(row.anchor_id)
            if (list !== undefined) list.push(row)
            else edgesByAnchor.set(row.anchor_id, [row])
        }
    }
    return { edgesByAnchor, allPeerIds }
}

/**
 * Batched 1-hop causal neighbor summaries for paged search results.
 * Enforces `mf.workspace_id = mt.workspace_id`, optional workspace/project scoping
 * (mandatory `projectNumber` on Team DB), `is_archived`, self-loop exclusion, and per-entry caps.
 */
export function queryNeighborSummariesForEntries(
    db: Database,
    entryIds: number[],
    opts?: NeighborSummaryOptions
): Map<number, NeighborSummary[]> {
    const result = new Map<number, NeighborSummary[]>()
    const uniqueIds = Array.from(new Set(entryIds.filter((id) => Number.isSafeInteger(id) && id > 0)))
    if (uniqueIds.length === 0) return result

    const isTeamStore = opts?.isTeamStore === true
    if (isTeamStore && opts?.projectNumber === undefined) {
        // [INVARIANT] Team DB neighbor queries must be strictly project-scoped.
        return result
    }
    if (
        opts?.projectNumber !== undefined &&
        (!Number.isSafeInteger(opts.projectNumber) || opts.projectNumber <= 0)
    ) {
        return result
    }
    const rawMax = opts?.maxPerEntry ?? 5
    if (!Number.isSafeInteger(rawMax) || rawMax <= 0) {
        return result
    }

    const scopeId = effectiveWorkspace(opts?.workspaceId)
    const scopedWs = scopeId !== '*'
    const scopedProject = opts?.projectNumber !== undefined
    const excludeArchived = opts?.includeArchived !== true
    const maxPerEntry = Math.min(rawMax, 10)

    const anchorScopeParams: unknown[] = []
    if (scopedWs) anchorScopeParams.push(scopeId)
    if (scopedProject) anchorScopeParams.push(opts.projectNumber)
    const branchProjParams: unknown[] = scopedProject
        ? [opts.projectNumber, opts.projectNumber]
        : []

    // [INVARIANT] Fetch lightweight edge rows first, rank/cap top-K per anchor in JS,
    // and hydrate wide peer columns (entry_type, 512-char preview, timestamp, author) only for survivors.
    const { edgesByAnchor, allPeerIds } = loadNeighborEdges(
        db,
        uniqueIds,
        { scopedWs, scopedProject, excludeArchived },
        anchorScopeParams,
        branchProjParams
    )
    if (edgesByAnchor.size === 0) return result

    const cnPeers = loadCommitNarrativePeerIds(db, Array.from(allPeerIds))
    const survivingPeerIds = new Set<number>()
    const topByAnchor = new Map<number, RawNeighborEdgeRow[]>()
    for (const [anchorId, edges] of edgesByAnchor) {
        if (edges.length > 1) {
            edges.sort((a, b) => compareNeighborEdges(a, b, cnPeers))
        }
        const capped = edges.length > maxPerEntry ? edges.slice(0, maxPerEntry) : edges
        topByAnchor.set(anchorId, capped)
        for (const edge of capped) survivingPeerIds.add(edge.peer_id)
    }

    const peerMap = hydrateNeighborPeers(db, Array.from(survivingPeerIds), isTeamStore)
    for (const [anchorId, capped] of topByAnchor) {
        const summaries: NeighborSummary[] = []
        for (const edge of capped) {
            const peer = peerMap.get(edge.peer_id)
            if (peer === undefined) continue
            summaries.push({
                id: edge.peer_id,
                direction: edge.direction,
                relationshipType: edge.relationship_type,
                entryType: peer.entry_type,
                preview: peer.preview,
                timestamp: peer.timestamp,
                ...(isTeamStore && peer.author !== undefined ? { author: peer.author } : {}),
            })
        }
        if (summaries.length > 0) result.set(anchorId, summaries)
    }

    return result
}
