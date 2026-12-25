import type { NativeConnectionManager } from '../native-connection.js'
import {
    bucketInParams,
    chunkedInPredicate,
    DUAL_IN_PARAM_BUCKETS,
    SCOPED_IN_PARAM_BUCKETS,
} from '../row-helpers.js'
import { effectiveWorkspace } from '../../workspace-scope.js'
import { expandTagFilterValues } from '../tags.js'
import {
    queryConnectedGraphEntries,
    type GraphEntryRow,
    type GraphScopeFilters,
} from './connected-graph-bfs.js'

interface GraphQueryOptions {
    entryId?: number
    tags?: string[]
    relationshipType?: string
    depth: number
    limit: number
    projectNumber?: number
    crossWorkspaceOnly?: boolean
}

function buildGraphScopeFilters(
    options: GraphQueryOptions,
    scopeId: string
): GraphScopeFilters {
    const wsFilter = scopeId !== '*' ? ' AND mj.workspace_id = ?' : ''
    const wsParam = scopeId !== '*' ? [scopeId] : []
    // [INTENT] Traversal never hops through soft-deleted entries, and enforces workspace/project isolation
    // whenever scoped (scopeId !== '*' or projectNumber !== undefined); wildcard '*' intentionally permits
    // cross-workspace hops (including crossWorkspaceOnly bridge discovery).
    const nxWsFilter = scopeId !== '*' ? ' AND nx.workspace_id = ?' : ''
    const projSql = options.projectNumber !== undefined ? ' AND mj.project_number = ?' : ''
    const nxProjFilter = options.projectNumber !== undefined ? ' AND nx.project_number = ?' : ''
    const projParam = options.projectNumber !== undefined ? [options.projectNumber] : []
    const relType = options.relationshipType
    const hasRelType = relType !== undefined && relType.length > 0
    const relTypeSql = hasRelType ? ' AND r.relationship_type = ?' : ''
    const relTypeParam = hasRelType ? [relType] : []

    const expandedTags =
        options.tags !== undefined && options.tags.length > 0
            ? expandTagFilterValues(options.tags)
            : []
    const tagMembership = chunkedInPredicate(
        expandedTags,
        (placeholders) => `LOWER(t.name) IN (${placeholders})`,
        'OR'
    )
    const hasTags = tagMembership.sql.length > 0
    const tagParams = tagMembership.params
    const tagSubquery = hasTags
        ? ` AND mj.id IN (
                  SELECT et.entry_id FROM entry_tags et
                  JOIN tags t ON et.tag_id = t.id
                  WHERE ${tagMembership.sql}
              )`
        : ''
    const crossWorkspaceOnly = options.crossWorkspaceOnly === true && scopeId === '*'
    const crossToClause = crossWorkspaceOnly ? ' AND mj_to.workspace_id != mj.workspace_id' : ''
    const crossFromClause = crossWorkspaceOnly ? ' AND mj_from.workspace_id != mj.workspace_id' : ''
    const toPeerScope = `${scopeId !== '*' ? ' AND mj_to.workspace_id = ?' : ''}${options.projectNumber !== undefined ? ' AND mj_to.project_number = ?' : ''}${crossToClause}`
    const fromPeerScope = `${scopeId !== '*' ? ' AND mj_from.workspace_id = ?' : ''}${options.projectNumber !== undefined ? ' AND mj_from.project_number = ?' : ''}${crossFromClause}`

    return {
        wsFilter,
        wsParam,
        nxWsFilter,
        projSql,
        nxProjFilter,
        projParam,
        hasRelType,
        relTypeSql,
        relTypeParam,
        hasTags,
        tagSubquery,
        tagWhereSql: tagMembership.sql,
        tagParams,
        toPeerScope,
        fromPeerScope,
        crossWorkspaceOnly,
    }
}

function buildRelExistsClause(f: GraphScopeFilters): string {
    return `(
        EXISTS (
            SELECT 1 FROM relationships r
            CROSS JOIN memory_journal mj_to ON r.to_entry_id = mj_to.id
            WHERE r.from_entry_id = mj.id AND r.from_entry_id != r.to_entry_id AND mj_to.deleted_at IS NULL${f.toPeerScope}${f.relTypeSql}
        )
        OR EXISTS (
            SELECT 1 FROM relationships r
            CROSS JOIN memory_journal mj_from ON r.from_entry_id = mj_from.id
            WHERE r.to_entry_id = mj.id AND r.from_entry_id != r.to_entry_id AND mj_from.deleted_at IS NULL${f.fromPeerScope}${f.relTypeSql}
        )
    )`
}

// [INVARIANT] Select cross-workspace bridge endpoint pairs together so `LIMIT` never truncates
// away every older foreign partner when the newest entries all belong to one workspace.
function queryCrossWorkspaceBridgePairEntries(
    connection: NativeConnectionManager,
    limit: number,
    f: GraphScopeFilters
): GraphEntryRow[] {
    if (limit < 2) return []
    const db = connection.getNativeDb()
    const tagCte = f.hasTags
        ? `WITH matched_tag_ids AS MATERIALIZED (SELECT t.id AS tag_id FROM tags t WHERE ${f.tagWhereSql}) `
        : ''
    const aTagClause = f.hasTags
        ? ' AND EXISTS (SELECT 1 FROM entry_tags et CROSS JOIN matched_tag_ids mt ON mt.tag_id = et.tag_id WHERE et.entry_id = a.id)'
        : ''
    const bTagClause = f.hasTags
        ? ' AND EXISTS (SELECT 1 FROM entry_tags et CROSS JOIN matched_tag_ids mt ON mt.tag_id = et.tag_id WHERE et.entry_id = b.id)'
        : ''
    const pairScanCap = Math.min(Math.max(limit * 4, 50), 2500)
    const pairs = db
        .prepare<unknown[], { from_entry_id: number; to_entry_id: number }>(
            `${tagCte}SELECT r.from_entry_id, r.to_entry_id
             FROM relationships r
             CROSS JOIN memory_journal a ON a.id = r.from_entry_id
             CROSS JOIN memory_journal b ON b.id = r.to_entry_id
             WHERE r.from_entry_id != r.to_entry_id
               AND a.deleted_at IS NULL
               AND b.deleted_at IS NULL
               AND a.workspace_id != b.workspace_id${f.relTypeSql}${aTagClause}${bTagClause}
             ORDER BY r.created_at DESC, r.id DESC
             LIMIT ?`
        )
        .all(...(f.hasTags ? f.tagParams : []), ...f.relTypeParam, pairScanCap)
    if (pairs.length === 0) return []

    const selectedSet = new Set<number>()
    for (const pair of pairs) {
        const needA = selectedSet.has(pair.from_entry_id) ? 0 : 1
        const needB = selectedSet.has(pair.to_entry_id) ? 0 : 1
        if (selectedSet.size + needA + needB <= limit) {
            selectedSet.add(pair.from_entry_id)
            selectedSet.add(pair.to_entry_id)
        }
        if (selectedSet.size >= limit) break
    }
    if (selectedSet.size === 0) return []

    const hydrated: GraphEntryRow[] = []
    for (const { placeholders, params } of bucketInParams(Array.from(selectedSet), SCOPED_IN_PARAM_BUCKETS)) {
        const rows = db
            .prepare<unknown[], GraphEntryRow>(
                `SELECT mj.id, mj.entry_type, mj.content, mj.is_personal, mj.workspace_id, mj.project_number
                 FROM memory_journal mj
                 WHERE mj.id IN (${placeholders})
                   AND mj.deleted_at IS NULL`
            )
            .all(...params)
        hydrated.push(...rows)
    }
    hydrated.sort((x, y) => y.id - x.id)
    return hydrated
}

function queryTaggedGraphEntries(
    connection: NativeConnectionManager,
    limit: number,
    f: GraphScopeFilters
): GraphEntryRow[] {
    if (f.crossWorkspaceOnly) {
        return queryCrossWorkspaceBridgePairEntries(connection, limit, f)
    }
    const needRelExists = f.hasRelType
    const relPeerFilter = needRelExists ? ` AND ${buildRelExistsClause(f)}` : ''
    const relPeerParams = needRelExists
        ? [...f.wsParam, ...f.projParam, ...f.relTypeParam, ...f.wsParam, ...f.projParam, ...f.relTypeParam]
        : []
    return connection
        .getNativeDb()
        .prepare<unknown[], GraphEntryRow>(
            `
        WITH top_ids AS MATERIALIZED (
            SELECT mj.id, mj.timestamp
            FROM memory_journal mj
            WHERE mj.deleted_at IS NULL${f.wsFilter}${f.projSql}${f.tagSubquery}${relPeerFilter}
            ORDER BY mj.timestamp DESC, mj.id DESC
            LIMIT ?
        )
        SELECT mj.id, mj.entry_type, mj.content, mj.is_personal, mj.workspace_id, mj.project_number
        FROM top_ids top
        CROSS JOIN memory_journal mj ON mj.id = top.id
        ORDER BY top.timestamp DESC, top.id DESC
    `
        )
        .all(...f.wsParam, ...f.projParam, ...f.tagParams, ...relPeerParams, limit)
}

function queryAllLinkedGraphEntries(
    connection: NativeConnectionManager,
    limit: number,
    f: GraphScopeFilters
): GraphEntryRow[] {
    if (f.crossWorkspaceOnly) {
        return queryCrossWorkspaceBridgePairEntries(connection, limit, f)
    }
    return connection
        .getNativeDb()
        .prepare<unknown[], GraphEntryRow>(
            `
        WITH top_ids AS MATERIALIZED (
            SELECT mj.id, mj.timestamp
            FROM memory_journal mj
            WHERE mj.deleted_at IS NULL${f.wsFilter}${f.projSql}
              AND ${buildRelExistsClause(f)}
            ORDER BY mj.timestamp DESC, mj.id DESC
            LIMIT ?
        )
        SELECT mj.id, mj.entry_type, mj.content, mj.is_personal, mj.workspace_id, mj.project_number
        FROM top_ids top
        CROSS JOIN memory_journal mj ON mj.id = top.id
        ORDER BY top.timestamp DESC, top.id DESC
    `
        )
        .all(
            ...f.wsParam,
            ...f.projParam,
            ...f.wsParam,
            ...f.projParam,
            ...f.relTypeParam,
            ...f.wsParam,
            ...f.projParam,
            ...f.relTypeParam,
            limit
        )
}

/** Select the entries to render in the relationship graph (by connected entry, tags, or all linked). */
function queryGraphEntries(
    connection: NativeConnectionManager,
    options: GraphQueryOptions,
    scopeId: string
): GraphEntryRow[] {
    if (
        options.tags !== undefined &&
        options.tags.length > 0 &&
        expandTagFilterValues(options.tags).length === 0
    ) {
        return []
    }
    const f = buildGraphScopeFilters(options, scopeId)
    if (options.entryId !== undefined) {
        return queryConnectedGraphEntries(connection, options.entryId, options.depth, options.limit, f)
    }
    if (f.hasTags) {
        return queryTaggedGraphEntries(connection, options.limit, f)
    }
    return queryAllLinkedGraphEntries(connection, options.limit, f)
}

function isValidOptionalPositiveInt(val: number | undefined): boolean {
    return val === undefined || (Number.isSafeInteger(val) && val > 0)
}

function mapGraphEntryRowToNode(row: GraphEntryRow): {
    id: number
    label: string
    group: string
    metadata: {
        is_personal: boolean
        content: string
        workspace_id: string
        project_number?: number
    }
} {
    return {
        id: row.id,
        group: row.entry_type,
        label: `Node ${String(row.id)}`,
        metadata: {
            content: row.content,
            is_personal: Boolean(row.is_personal),
            workspace_id: row.workspace_id,
            ...(row.project_number !== null ? { project_number: row.project_number } : {}),
        },
    }
}

export function visualizeRelationships(
    connection: NativeConnectionManager,
    options: {
        entryId?: number
        tags?: string[]
        relationshipType?: string
        depth: number
        limit: number
        workspaceId?: string
        projectNumber?: number
        crossWorkspaceOnly?: boolean
    }
): {
    nodes: {
        id: string | number
        label: string
        group: string
        metadata?: Record<string, unknown>
    }[]
    edges: { from: string | number; to: string | number; label: string; type: string }[]
} {
    if (
        !Number.isSafeInteger(options.limit) ||
        options.limit <= 0 ||
        (options.depth !== undefined &&
            (!Number.isSafeInteger(options.depth) || options.depth < 0 || options.depth > 10)) ||
        !isValidOptionalPositiveInt(options.projectNumber) ||
        !isValidOptionalPositiveInt(options.entryId)
    ) {
        return { nodes: [], edges: [] }
    }
    const scopeId = effectiveWorkspace(options.workspaceId)
    if (options.crossWorkspaceOnly === true && (scopeId !== '*' || options.projectNumber !== undefined)) {
        return { nodes: [], edges: [] }
    }
    const entryRows = queryGraphEntries(connection, options, scopeId)
    const rawNodes = entryRows.map(mapGraphEntryRowToNode)
    const rawEdges =
        rawNodes.length > 0 ? queryGraphEdges(connection, rawNodes, options.relationshipType) : []
    if (options.crossWorkspaceOnly !== true) {
        return { nodes: rawNodes, edges: rawEdges }
    }

    const nodeWsById = new Map<number, string>(entryRows.map((r) => [r.id, r.workspace_id]))
    const edges = rawEdges.filter((e) => nodeWsById.get(Number(e.from)) !== nodeWsById.get(Number(e.to)))
    const connectedIds = new Set<number>()
    for (const e of edges) {
        connectedIds.add(Number(e.from))
        connectedIds.add(Number(e.to))
    }
    return { nodes: rawNodes.filter((n) => connectedIds.has(n.id)), edges }
}

/** Fetch relationship edges among the given nodes, optionally filtered by type. */
function queryGraphEdges(
    connection: NativeConnectionManager,
    nodes: { id: number }[],
    relationshipType: string | undefined
): { from: string | number; to: string | number; label: string; type: string }[] {
    const db = connection.getNativeDb()
    const entryIds = nodes.map((n) => n.id)
    const hasRelType = relationshipType !== undefined && relationshipType.length > 0
    const relTypeSql = hasRelType ? ' AND relationship_type = ?' : ''
    const relTypeParams = hasRelType ? [relationshipType] : []

    if (entryIds.length <= 240) {
        const chunk = bucketInParams(entryIds, DUAL_IN_PARAM_BUCKETS)[0]
        if (!chunk) return []
        const rows = db
            .prepare<
                unknown[],
                { from_entry_id: number; to_entry_id: number; relationship_type: string }
            >(
                `SELECT from_entry_id, to_entry_id, relationship_type
                 FROM relationships
                 WHERE from_entry_id IN (${chunk.placeholders})
                   AND to_entry_id IN (${chunk.placeholders})
                   AND from_entry_id != to_entry_id${relTypeSql}
                 ORDER BY from_entry_id ASC, to_entry_id ASC, relationship_type ASC`
            )
            .all(...chunk.params, ...chunk.params, ...relTypeParams)
        return rows.map((row) => ({
            from: row.from_entry_id,
            to: row.to_entry_id,
            label: row.relationship_type,
            type: row.relationship_type,
        }))
    }

    const idSet = new Set(entryIds)
    const edges: { from: string | number; to: string | number; label: string; type: string }[] = []
    for (const { placeholders, params } of bucketInParams(entryIds, SCOPED_IN_PARAM_BUCKETS)) {
        const rows = db
            .prepare<
                unknown[],
                { from_entry_id: number; to_entry_id: number; relationship_type: string }
            >(
                `SELECT from_entry_id, to_entry_id, relationship_type
                 FROM relationships
                 WHERE from_entry_id IN (${placeholders})
                   AND from_entry_id != to_entry_id${relTypeSql}`
            )
            .all(...params, ...relTypeParams)
        for (const row of rows) {
            if (idSet.has(row.to_entry_id)) {
                edges.push({
                    from: row.from_entry_id,
                    to: row.to_entry_id,
                    label: row.relationship_type,
                    type: row.relationship_type,
                })
            }
        }
    }
    edges.sort(
        (a, b) =>
            Number(a.from) - Number(b.from) ||
            Number(a.to) - Number(b.to) ||
            (a.type < b.type ? -1 : a.type > b.type ? 1 : 0)
    )
    return edges
}

export function getRecentGraphRelationships(
    connection: NativeConnectionManager,
    limit: number,
    workspaceId?: string
): {
    from_entry_id: number
    to_entry_id: number
    relationship_type: string
    from_content: string
    to_content: string
}[] {
    if (!Number.isSafeInteger(limit) || limit <= 0) return []
    const db = connection.getNativeDb()
    const scopeId = effectiveWorkspace(workspaceId)
    if (scopeId !== '*') {
        const hasRow = db
            .prepare('SELECT 1 FROM memory_journal WHERE deleted_at IS NULL AND workspace_id = ? LIMIT 1')
            .get(scopeId)
        if (hasRow === undefined) return []
    }
    const wsFilter = scopeId !== '*' ? ' AND e1.workspace_id = ? AND e2.workspace_id = ?' : ''
    const params: unknown[] = scopeId !== '*' ? [scopeId, scopeId, limit] : [limit]
    return db
        .prepare<
            unknown[],
            {
                from_entry_id: number
                to_entry_id: number
                relationship_type: string
                from_content: string
                to_content: string
            }
        >(
            `
        WITH top_rels AS MATERIALIZED (
            SELECT r.id, r.from_entry_id, r.to_entry_id, r.relationship_type, r.created_at
            FROM relationships r
            CROSS JOIN memory_journal e1 ON r.from_entry_id = e1.id
            CROSS JOIN memory_journal e2 ON r.to_entry_id = e2.id
            WHERE e1.deleted_at IS NULL AND e2.deleted_at IS NULL AND r.from_entry_id != r.to_entry_id${wsFilter}
            ORDER BY r.created_at DESC, r.id DESC
            LIMIT ?
        )
        SELECT
            top.from_entry_id, top.to_entry_id, top.relationship_type,
            e1.content as from_content,
            e2.content as to_content
        FROM top_rels top
        CROSS JOIN memory_journal e1 ON top.from_entry_id = e1.id
        CROSS JOIN memory_journal e2 ON top.to_entry_id = e2.id
        ORDER BY top.created_at DESC, top.id DESC
    `
        )
        .all(...params)
}
