/**
 * Team relationship visualization helpers (BFS neighborhood collection,
 * graph node/edge assembly, and Mermaid diagram rendering).
 */

import type { IDatabaseAdapter } from '../../../database/core/interfaces.js'
import type { ToolContext } from '../../../types/index.js'
import { resolveWorkspaceId } from '../../../utils/workspace-resolver.js'
import { extractPreview } from '../../resources/core/briefing/preview-helpers.js'
import { DATE_MIN_SENTINEL, DATE_MAX_SENTINEL } from '../schemas.js'
import {
    canRealignOrphanedRegisteredProject,
} from './admin-tools/team-pk-scope-helpers.js'
import {
    missingTeamProjectNumberError,
    resolveTeamProjectNumber,
} from './helpers.js'
import { TeamVisualizeRelationshipsSchema } from './schemas.js'

const TEAM_MERMAID_REL_SYMBOLS: Record<string, string> = {
    references: '-->',
    implements: '==>',
    clarifies: '-.->',
    evolves_from: '-->',
    response_to: '<-->',
    blocked_by: '--x',
    resolved: '==>',
    caused: '-.->',
}

export interface TeamVisualizeExtraOptions {
    tags?: string[]
    limit?: number
}

function isInScopedGraphPartition(
    entry: { workspaceId?: string; projectNumber?: number | null } | null | undefined,
    wsId: string,
    projectNumber?: number,
    context?: ToolContext
): boolean {
    if (!entry) return false
    const wsMatches = wsId === '*' || entry.workspaceId === undefined || entry.workspaceId === wsId
    const projMatches =
        projectNumber === undefined ||
        entry.projectNumber === projectNumber ||
        (context !== undefined &&
            canRealignOrphanedRegisteredProject(context, wsId, projectNumber, entry))
    return wsMatches && projMatches
}

/** Breadth-first walk of relationships from `startId`, returning the start id plus neighbors up to `depth`. */
function collectNeighborhood(
    teamDb: IDatabaseAdapter,
    startId: number,
    depth: number,
    workspaceId: string,
    projectNumber?: number,
    context?: ToolContext,
    relationshipType?: string,
    limit?: number
): number[] {
    const entryIds: number[] = [startId]
    const visited = new Set<number>(entryIds)
    let frontier = [startId]

    for (let d = 0; d < depth && frontier.length > 0; d++) {
        const relMap =
            typeof teamDb.getRelationshipsForEntries === 'function'
                ? teamDb.getRelationshipsForEntries(frontier, workspaceId)
                : null
        const candidateIds: number[] = []
        for (const fid of frontier) {
            const rels = relMap ? (relMap.get(fid) ?? []) : teamDb.getRelationships(fid, workspaceId)
            for (const r of rels) {
                if (relationshipType !== undefined && r.relationshipType !== relationshipType) {
                    continue
                }
                const otherId = r.fromEntryId === fid ? r.toEntryId : r.fromEntryId
                if (!visited.has(otherId)) {
                    visited.add(otherId)
                    candidateIds.push(otherId)
                }
            }
        }
        candidateIds.sort((a, b) => b - a)
        let nextFrontier = candidateIds
        if (typeof projectNumber === 'number' && candidateIds.length > 0) {
            const batchEntries =
                typeof teamDb.getEntriesByIds === 'function'
                    ? teamDb.getEntriesByIds(candidateIds, workspaceId)
                    : null
            nextFrontier = candidateIds.filter((cid) => {
                const target = batchEntries
                    ? (batchEntries.get(cid) ?? null)
                    : teamDb.getEntryById(cid, workspaceId)
                return isInScopedGraphPartition(target, workspaceId, projectNumber, context)
            })
        }
        frontier = nextFrontier
        entryIds.push(...nextFrontier)
        if (limit !== undefined && entryIds.length >= limit) break
    }
    return entryIds
}

/** Build graph nodes and edges for `entryIds` using batch lookups when available. */
export function buildRelationshipGraph(
    teamDb: IDatabaseAdapter,
    entryIds: number[],
    wsId: string,
    projectNumber?: number,
    context?: ToolContext,
    relationshipType?: string
): { nodes: Map<number, string>; edges: { from: number; to: number; type: string }[] } {
    const nodes = new Map<number, string>()
    const edges: { from: number; to: number; type: string }[] = []
    const seenEdges = new Set<string>()
    const entryIdSet = new Set<number>(entryIds)
    const batchEntries =
        typeof teamDb.getEntriesByIds === 'function' ? teamDb.getEntriesByIds(entryIds, wsId) : null
    const batchRels =
        typeof teamDb.getRelationshipsForEntries === 'function'
            ? teamDb.getRelationshipsForEntries(entryIds, wsId)
            : null

    for (const eid of entryIds) {
        const rawEntry = batchEntries ? (batchEntries.get(eid) ?? null) : teamDb.getEntryById(eid, wsId)
        const entry =
            rawEntry && isInScopedGraphPartition(rawEntry, wsId, projectNumber, context)
                ? rawEntry
                : null
        if (entry) {
            const label = extractPreview(entry.content, 40, { firstLineOnly: true })
                .replace(/[\r\n`]+/g, ' ')
                .replace(/"/g, "'")
                .replace(/\[/g, '(')
                .replace(/\]/g, ')')
            nodes.set(eid, label)
        }

        const rels = batchRels ? (batchRels.get(eid) ?? []) : teamDb.getRelationships(eid, wsId)
        for (const r of rels) {
            if (relationshipType !== undefined && r.relationshipType !== relationshipType) {
                continue
            }
            const edgeKey = `${String(r.fromEntryId)}-${String(r.toEntryId)}-${r.relationshipType}`
            if (
                r.fromEntryId !== r.toEntryId &&
                !seenEdges.has(edgeKey) &&
                entryIdSet.has(r.fromEntryId) &&
                entryIdSet.has(r.toEntryId)
            ) {
                seenEdges.add(edgeKey)
                edges.push({ from: r.fromEntryId, to: r.toEntryId, type: r.relationshipType })
            }
        }
    }
    // Only keep edges whose endpoints both resolved to nodes in this workspace/project;
    // links that cross into another project or workspace must not leak through.
    return { nodes, edges: edges.filter((e) => nodes.has(e.from) && nodes.has(e.to)) }
}

function collectTeamVisualizeEntryIds(
    context: ToolContext,
    teamDb: IDatabaseAdapter,
    initialWsId: string,
    projectNumber: number,
    entryId: number | undefined,
    tags: string[] | undefined,
    relationshipType: string | undefined,
    depth: number,
    limit?: number
): { wsId: string; entryIds: number[] } | { errorResponse: Record<string, unknown> } {
    let wsId = initialWsId
    if (entryId !== undefined) {
        const fromEntry = teamDb.getEntryById(entryId, wsId)
        if (fromEntry?.workspaceId !== undefined && wsId === '*') {
            wsId = fromEntry.workspaceId
        }
        if (
            !fromEntry ||
            (fromEntry.projectNumber !== projectNumber &&
                !canRealignOrphanedRegisteredProject(context, wsId, projectNumber, fromEntry))
        ) {
            return {
                errorResponse: {
                    success: false,
                    error: `Team entry ${String(entryId)} not found`,
                    code: 'RESOURCE_NOT_FOUND',
                    category: 'resource',
                    suggestion: 'Verify the team entry ID and try again',
                    recoverable: true,
                },
            }
        }
        const effectiveEntryLimit = limit ?? 20
        const ids = collectNeighborhood(
            teamDb,
            entryId,
            depth,
            wsId,
            projectNumber,
            context,
            relationshipType,
            effectiveEntryLimit
        )
        return { wsId, entryIds: ids.slice(0, effectiveEntryLimit) }
    }
    if (tags !== undefined && tags.length > 0) {
        const { entries: tagEntries } = teamDb.searchByDateRange(DATE_MIN_SENTINEL, DATE_MAX_SENTINEL, {
            tags,
            limit: limit ?? 50,
            workspaceId: wsId,
            projectNumber,
        })
        return { wsId, entryIds: tagEntries.map((e) => e.id) }
    }
    const { entries: recent } = teamDb.getRecentEntries(
        limit ?? 20,
        undefined,
        undefined,
        undefined,
        undefined,
        wsId,
        projectNumber
    )
    return { wsId, entryIds: recent.map((e) => e.id) }
}

function formatTeamMermaidDiagram(
    nodes: Map<number, string>,
    edges: readonly { from: number; to: number; type: string }[],
    omitContent: boolean
): string {
    if (nodes.size === 0) {
        return 'graph LR\n  empty["No entries found"]'
    }
    let diagram = 'graph LR\n'
    for (const [id, label] of nodes) {
        const nodeText = omitContent ? `#${String(id)}` : `#${String(id)}: ${label}`
        diagram += `  e${String(id)}["${nodeText}"]\n`
    }
    for (const edge of edges) {
        const arrow = Object.hasOwn(TEAM_MERMAID_REL_SYMBOLS, edge.type)
            ? (TEAM_MERMAID_REL_SYMBOLS[edge.type] ?? '-->')
            : '-->'
        const safeType = edge.type.replace(/[\r\n`|]+/g, ' ')
        diagram += `  e${String(edge.from)} ${arrow}|${safeType}| e${String(edge.to)}\n`
    }
    return diagram
}

function filterConnectedNodes(
    nodes: Map<number, string>,
    edges: readonly { from: number; to: number; type: string }[]
): Map<number, string> {
    const connectedIds = new Set<number>()
    for (const e of edges) {
        connectedIds.add(e.from)
        connectedIds.add(e.to)
    }
    const filtered = new Map<number, string>()
    for (const [id, label] of nodes) {
        if (connectedIds.has(id)) filtered.set(id, label)
    }
    return filtered
}

export function executeTeamVisualizeRelationships(
    context: ToolContext,
    teamDb: IDatabaseAdapter,
    params: unknown,
    extra?: TeamVisualizeExtraOptions
): Record<string, unknown> {
    const parsed = TeamVisualizeRelationshipsSchema.parse(params ?? {})
    const effectiveTags =
        extra?.tags !== undefined && extra.tags.length > 0
            ? extra.tags
            : parsed.tag !== undefined
              ? [parsed.tag]
              : undefined
    const initialWsId = resolveWorkspaceId(parsed.workspace_id, parsed.project_number, context.config)
    const resolvedProject = resolveTeamProjectNumber(
        context,
        initialWsId,
        parsed.project_number,
        parsed.workspace_id
    )
    const projectNumber = typeof resolvedProject === 'number' ? resolvedProject : undefined
    if (projectNumber === undefined) {
        return missingTeamProjectNumberError()
    }

    const collected = collectTeamVisualizeEntryIds(
        context,
        teamDb,
        initialWsId,
        projectNumber,
        parsed.entry_id,
        effectiveTags,
        parsed.relationship_type,
        parsed.depth,
        extra?.limit ?? parsed.limit
    )
    if ('errorResponse' in collected) return collected.errorResponse
    const { wsId, entryIds } = collected

    if (entryIds.length === 0) {
        return {
            success: true,
            ...(parsed.format !== 'edges' ? { mermaid: 'graph LR\n  empty["No entries found"]' } : {}),
            nodeCount: 0,
            edgeCount: 0,
            ...(parsed.format !== 'mermaid' ? { nodes: [], edges: [] } : {}),
        }
    }

    const built = buildRelationshipGraph(
        teamDb,
        entryIds,
        wsId,
        projectNumber,
        context,
        parsed.relationship_type
    )
    const nodes =
        parsed.relationship_type !== undefined && parsed.entry_id === undefined
            ? filterConnectedNodes(built.nodes, built.edges)
            : built.nodes
    const omitContent = !parsed.include_content
    const mermaid =
        parsed.format !== 'edges'
            ? formatTeamMermaidDiagram(nodes, built.edges, omitContent)
            : undefined
    const nodeList = Array.from(nodes.entries()).map(([id, label]) => ({
        id,
        label: omitContent ? `#${String(id)}` : label,
    }))
    return {
        success: true,
        ...(mermaid !== undefined ? { mermaid } : {}),
        nodeCount: nodes.size,
        edgeCount: built.edges.length,
        ...(parsed.format !== 'mermaid' ? { nodes: nodeList, edges: built.edges } : {}),
    }
}
