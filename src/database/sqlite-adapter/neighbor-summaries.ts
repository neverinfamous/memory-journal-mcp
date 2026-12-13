import type { Database } from 'better-sqlite3'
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

interface RawNeighborRow {
    anchor_id: number
    peer_id: number
    direction: 'outgoing' | 'incoming'
    relationship_type: string
    entry_type: string
    preview: string
    timestamp: string
    author?: string | null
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

function buildNeighborSummarySql(
    placeholders: string,
    flags: {
        isTeamStore: boolean
        scopedWs: boolean
        scopedProject: boolean
        excludeArchived: boolean
    },
    includeTagCte = true
): string {
    const anchorWsClause = flags.scopedWs ? ' AND workspace_id = ?' : ''
    const anchorProjClause = flags.scopedProject ? ' AND project_number = ?' : ''
    const peerProjClauseOut = flags.scopedProject ? ' AND mt.project_number = ?' : ''
    const peerProjClauseIn = flags.scopedProject ? ' AND mf.project_number = ?' : ''
    const authorCol = flags.isTeamStore ? ', p.author AS author' : ''
    const outArch = flags.excludeArchived ? ' AND mt.is_archived = 0' : ''
    const inArch = flags.excludeArchived ? ' AND mf.is_archived = 0' : ''
    const cnCte = includeTagCte
        ? `cn_tag AS MATERIALIZED (
            SELECT id AS tag_id FROM tags WHERE LOWER(name) = 'commit-narrative'
        ),`
        : ''
    const narrativeOrder = includeTagCte
        ? `EXISTS (
                        SELECT 1 FROM cn_tag ct
                        CROSS JOIN entry_tags et ON et.entry_id = peer_id AND et.tag_id = ct.tag_id
                    ) ASC,`
        : ''

    // [INVARIANT] Defer entry_type, 512-byte content preview, timestamp, and author hydration
    // until after ROW_NUMBER() + WHERE rn <= ? caps hub edges to avoid copying wide strings into 3 temp B-trees.
    return `
        WITH ${cnCte}
        valid_anchors AS MATERIALIZED (
            SELECT id, workspace_id
            FROM memory_journal
            WHERE id IN (${placeholders})
              AND deleted_at IS NULL${anchorWsClause}${anchorProjClause}
        ),
        ranked AS (
            SELECT
                anchor_id, peer_id, direction, relationship_type,
                ROW_NUMBER() OVER (
                    PARTITION BY anchor_id
                    ORDER BY CASE relationship_type
                        WHEN 'blocked_by' THEN 0
                        WHEN 'caused' THEN 1
                        WHEN 'resolved' THEN 2
                        WHEN 'implements' THEN 3
                        WHEN 'evolves_from' THEN 4
                        ELSE 5
                    END ASC,
                    ${narrativeOrder}
                    rel_id DESC
                ) AS rn
            FROM (${buildNeighborUnionSql(peerProjClauseOut, peerProjClauseIn, outArch, inArch)}
            )
        ),
        top_neighbors AS MATERIALIZED (
            SELECT anchor_id, peer_id, direction, relationship_type, rn
            FROM ranked
            WHERE rn <= ?
        )
        SELECT top.anchor_id, top.peer_id, top.direction, top.relationship_type,
               p.entry_type, substr(p.content, 1, 512) AS preview, p.timestamp${authorCol}
        FROM top_neighbors top
        CROSS JOIN memory_journal p ON p.id = top.peer_id
        ORDER BY top.anchor_id ASC, top.rn ASC
    `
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

    for (const { placeholders, params } of bucketInParams(uniqueIds, SCOPED_IN_PARAM_BUCKETS)) {
        const flags = {
            isTeamStore,
            scopedWs,
            scopedProject,
            excludeArchived,
        }
        const queryArgs = [...params, ...anchorScopeParams, ...branchProjParams, maxPerEntry]
        let rows: RawNeighborRow[]
        try {
            rows = db
                .prepare<unknown[], RawNeighborRow>(buildNeighborSummarySql(placeholders, flags, true))
                .all(...queryArgs)
        } catch (error) {
            if (!isMissingTableError(error)) throw error
            rows = db
                .prepare<unknown[], RawNeighborRow>(buildNeighborSummarySql(placeholders, flags, false))
                .all(...queryArgs)
        }

        for (const row of rows) {
            const list = result.get(row.anchor_id) ?? []
            list.push({
                id: row.peer_id,
                direction: row.direction,
                relationshipType: row.relationship_type,
                entryType: row.entry_type,
                preview: row.preview,
                timestamp: row.timestamp,
                ...(isTeamStore && row.author !== undefined ? { author: row.author } : {}),
            })
            result.set(row.anchor_id, list)
        }
    }

    return result
}
