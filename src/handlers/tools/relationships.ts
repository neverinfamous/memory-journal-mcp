/**
 * Relationships Tool Group - 3 tools
 *
 * Tools: link_entries, unlink_entries, visualize_relationships
 */

import type { ToolDefinition, ToolContext } from '../../types/index.js'
import { formatHandlerError } from '../../utils/error-helpers.js'
import { ResourceNotFoundError, ValidationError } from '../../types/errors.js'
import { resolveWorkspaceId } from '../../utils/workspace-resolver.js'
import { sameWorkspaceScope } from '../../utils/workspace-registry-match.js'
import { activeProjectRegistry, alignedProjectFilter, pairStoredScope } from '../../utils/write-scope.js'
import { resolveWriteWorkspaceId } from './write-workspace.js'
import { probeMatchingTeamEntry } from './search/helpers.js'
import { enforceAccessBoundary } from '../../auth/validation.js'
import { TEAM_DB_ERROR_RESPONSE, assertCanonicalFallbackToolAllowed } from './team/helpers.js'
import { enforceTeamRbac, getCallerIdentity } from './team/rbac.js'
import { executeTeamVisualizeRelationships } from './team/relationship-tools.js'
import { extractPreview } from '../resources/core/briefing/preview-helpers.js'
import { isRecord } from '../../utils/type-guards.js'
import {
    createUnlinkEntriesToolDefinition,
    hasNativeEndpointVerification,
    resolveTargetWriteScope,
} from './relationship-unlink.js'
import { buildRelationshipMermaid } from './relationship-mermaid.js'
import { IDEMPOTENT, READ_ONLY } from '../../utils/annotations.js'
import {
    normalizeLinkEntriesInput,
    normalizeVisualizeRelationshipsInput,
} from './relationship-normalizers.js'
import {
    LinkEntriesSchema,
    LinkEntriesSchemaMcp,
    LinkEntriesOutputSchema,
    VisualizeInputSchema,
    VisualizeInputSchemaMcp,
    VisualizationOutputSchema,
} from './relationship-schemas.js'

type LinkEntriesInput = ReturnType<typeof LinkEntriesSchema.parse>

function validateLinkTargets(
    db: ToolContext['db'],
    input: LinkEntriesInput,
    wsId: string,
    targetWsId: string | undefined,
    expectedTargetProject: number | undefined
): Record<string, unknown> | undefined {
    if (input.from_entry_id === input.to_entry_id) {
        return { ...formatHandlerError(new ValidationError('Cannot link an entry to itself')), success: false }
    }
    if (hasNativeEndpointVerification(db)) {
        return undefined
    }
    const effectiveTargetWsId = targetWsId ?? wsId
    let fromEntry: ReturnType<ToolContext['db']['getEntryById']>
    let toEntry: ReturnType<ToolContext['db']['getEntryById']>
    if (effectiveTargetWsId === wsId && typeof db.getEntriesByIds === 'function') {
        const fetched = db.getEntriesByIds([input.from_entry_id, input.to_entry_id], wsId)
        fromEntry = fetched.get(input.from_entry_id) ?? null
        toEntry = fetched.get(input.to_entry_id) ?? null
    } else {
        fromEntry = db.getEntryById(input.from_entry_id, wsId)
        toEntry = db.getEntryById(input.to_entry_id, effectiveTargetWsId)
    }
    if (!fromEntry || fromEntry.deletedAt) {
        return { ...formatHandlerError(new ResourceNotFoundError('Entry', String(input.from_entry_id))), success: false }
    }
    if (!toEntry || toEntry.deletedAt) {
        return { ...formatHandlerError(new ResourceNotFoundError('Entry', String(input.to_entry_id))), success: false }
    }
    if (targetWsId === undefined && fromEntry.workspaceId !== toEntry.workspaceId) {
        return {
            ...formatHandlerError(new ValidationError('Cannot link entries that belong to different workspaces')),
            success: false,
        }
    }
    if (input.project_number !== undefined && fromEntry.projectNumber !== input.project_number) {
        return { ...formatHandlerError(new ResourceNotFoundError('Entry', String(input.from_entry_id))), success: false }
    }
    if (expectedTargetProject !== undefined && toEntry.projectNumber !== expectedTargetProject) {
        return { ...formatHandlerError(new ResourceNotFoundError('Entry', String(input.to_entry_id))), success: false }
    }
    return undefined
}

function executeLinkEntries(params: unknown, context: ToolContext): Record<string, unknown> {
    const { db } = context
    let input: LinkEntriesInput | undefined
    try {
        input = LinkEntriesSchema.parse(normalizeLinkEntriesInput(params ?? {}))
        // [INVARIANT] '*' is a read-only wildcard; links are writes and must be scoped.
        const wsId = resolveWriteWorkspaceId(input.workspace_id, input.project_number, context.config)
        const reg = activeProjectRegistry(context.config?.projectRegistry, context.config)
        if (input.project_number !== undefined) {
            pairStoredScope(wsId, input.project_number, reg)
        }
        const targetWsId = resolveTargetWriteScope(input, context.config)
        const isCrossWorkspace =
            targetWsId !== undefined && !sameWorkspaceScope(targetWsId, wsId, reg)
        const expectedTargetProject = !isCrossWorkspace
            ? (input.target_project_number ?? input.project_number)
            : input.target_project_number
        const targetError = validateLinkTargets(
            db,
            input,
            wsId,
            targetWsId,
            expectedTargetProject
        )
        if (targetError !== undefined) return targetError

        const endpointScope =
            targetWsId !== undefined ||
            input.project_number !== undefined ||
            expectedTargetProject !== undefined
                ? {
                      ...(targetWsId !== undefined ? { targetWorkspaceId: targetWsId } : {}),
                      ...(input.project_number !== undefined
                          ? { sourceProjectNumber: input.project_number }
                          : {}),
                      ...(expectedTargetProject !== undefined
                          ? { targetProjectNumber: expectedTargetProject }
                          : {}),
                  }
                : undefined

        // Reverse direction (B->A when A->B exists) is intentionally allowed.
        const rawRelationship = db.linkEntries(
            input.from_entry_id,
            input.to_entry_id,
            input.relationship_type,
            input.description,
            wsId,
            endpointScope
        )
        if (rawRelationship.duplicate === true) {
            return {
                success: true,
                relationship: {
                    id: rawRelationship.id,
                    fromEntryId: rawRelationship.fromEntryId,
                    toEntryId: rawRelationship.toEntryId,
                    relationshipType: rawRelationship.relationshipType,
                    description: rawRelationship.description,
                    createdAt: rawRelationship.createdAt,
                },
                duplicate: true,
                message: 'Relationship already exists',
            }
        }
        return { success: true, relationship: rawRelationship }
    } catch (error) {
        if (input !== undefined) {
            const errMsg = error instanceof Error ? error.message : 'Unknown error'
            if (errMsg.includes('FOREIGN KEY constraint failed')) {
                return {
                    ...formatHandlerError(
                        new ResourceNotFoundError(
                            'Entry',
                            `from: ${String(input.from_entry_id)}, to: ${String(input.to_entry_id)}`
                        )
                    ),
                    success: false,
                }
            }
        }
        return { ...formatHandlerError(error) }
    }
}

type VisualizeInput = ReturnType<typeof VisualizeInputSchema.parse>

interface TeamVisualizeNode {
    id: number
    label: string
}

interface TeamVisualizeEdge {
    from: number
    to: number
    type: string
}

function parseTeamVisualizeNodes(raw: unknown): TeamVisualizeNode[] {
    if (!Array.isArray(raw)) return []
    const out: TeamVisualizeNode[] = []
    for (const item of raw) {
        if (isRecord(item) && typeof item['id'] === 'number' && typeof item['label'] === 'string') {
            out.push({ id: item['id'], label: item['label'] })
        }
    }
    return out
}

function parseTeamVisualizeEdges(raw: unknown): TeamVisualizeEdge[] {
    if (!Array.isArray(raw)) return []
    const out: TeamVisualizeEdge[] = []
    for (const item of raw) {
        if (
            isRecord(item) &&
            typeof item['from'] === 'number' &&
            typeof item['to'] === 'number' &&
            typeof item['type'] === 'string'
        ) {
            out.push({ from: item['from'], to: item['to'], type: item['type'] })
        }
    }
    return out
}

function formatTeamVisualizePayload(
    input: VisualizeInput,
    teamRes: Record<string, unknown>
): Record<string, unknown> {
    const nodes = parseTeamVisualizeNodes(teamRes['nodes'])
    const edges = parseTeamVisualizeEdges(teamRes['edges'])
    const entryCount =
        typeof teamRes['nodeCount'] === 'number' ? teamRes['nodeCount'] : nodes.length
    const relationshipCount =
        typeof teamRes['edgeCount'] === 'number' ? teamRes['edgeCount'] : edges.length
    const format = input.format
    const mermaid =
        format !== 'edges' && typeof teamRes['mermaid'] === 'string'
            ? teamRes['mermaid']
            : undefined
    return {
        success: true,
        entry_count: entryCount,
        relationship_count: relationshipCount,
        root_entry: input.entry_id ?? null,
        depth: input.depth,
        ...(mermaid !== undefined ? { mermaid } : {}),
        ...(format !== 'mermaid' ? { nodes, edges } : {}),
    }
}

function delegateTeamVisualizeRelationships(
    input: VisualizeInput,
    wsId: string,
    context: ToolContext
): Record<string, unknown> {
    assertCanonicalFallbackToolAllowed('team_visualize_relationships', 'team', context, true)
    enforceAccessBoundary(
        'team_visualize_relationships',
        'tool',
        { requiresTeamScope: true },
        context.config?.runtime?.auditLogger
    )
    if (!context.teamDb) {
        return { ...TEAM_DB_ERROR_RESPONSE }
    }
    enforceTeamRbac(context, getCallerIdentity(), 'viewer', wsId)
    const teamRes = executeTeamVisualizeRelationships(
        context,
        context.teamDb,
        {
            ...(input.entry_id !== undefined ? { entry_id: input.entry_id } : {}),
            ...(input.tags?.[0] !== undefined ? { tag: input.tags[0] } : {}),
            ...(input.relationship_type !== undefined
                ? { relationship_type: input.relationship_type }
                : {}),
            depth: input.depth,
            include_content: input.include_content,
            format: input.format,
            ...(input.project_number !== undefined ? { project_number: input.project_number } : {}),
            ...(input.workspace_id !== undefined ? { workspace_id: input.workspace_id } : {}),
        },
        {
            ...(input.tags !== undefined && input.tags.length > 0 ? { tags: input.tags } : {}),
            limit: input.limit,
        }
    )
    if (teamRes['success'] === false) {
        return teamRes
    }
    return formatTeamVisualizePayload(input, teamRes)
}

function assertPersonalVisualizeSeedExists(
    input: VisualizeInput,
    wsId: string,
    context: ToolContext
): Record<string, unknown> | undefined {
    if (input.entry_id === undefined) return undefined
    const entry = context.db.getEntryById(input.entry_id, wsId)
    const foreignProject =
        input.project_number !== undefined && entry?.projectNumber !== input.project_number
    if (entry && !entry.deletedAt && !foreignProject) return undefined

    const baseErr = {
        ...formatHandlerError(new ResourceNotFoundError('Entry', String(input.entry_id))),
        success: false,
    }
    if (
        !entry &&
        input.cross_workspace_only !== true &&
        (wsId !== '*' || input.project_number !== undefined) &&
        probeMatchingTeamEntry(
            context,
            input.entry_id,
            wsId,
            input.project_number,
            'team_visualize_relationships'
        )
    ) {
        return {
            ...baseErr,
            suggestion: `No personal entry #${String(input.entry_id)} was found in workspace '${wsId}', but team entry #${String(input.entry_id)} exists in the team database. Call team_visualize_relationships (or mj.team.teamVisualizeRelationships) instead.`,
        }
    }
    return baseErr
}

function executeVisualizeRelationships(params: unknown, context: ToolContext): Record<string, unknown> {
    const { db } = context
    const input = VisualizeInputSchema.parse(normalizeVisualizeRelationshipsInput(params ?? {}))
    const wsId = resolveWorkspaceId(input.workspace_id, input.project_number, context.config)
    if (input.cross_workspace_only === true) {
        if (input.source === 'team') {
            throw new ValidationError(
                "cross_workspace_only is only supported on the Personal database with workspace_id: '*' (not source: 'team')."
            )
        }
        if (wsId !== '*' || input.project_number !== undefined) {
            throw new ValidationError(
                "cross_workspace_only: true requires workspace_id: '*' without a project_number filter."
            )
        }
    }
    if (input.source === 'team') {
        return delegateTeamVisualizeRelationships(input, wsId, context)
    }
    const projectNumber = alignedProjectFilter(
        wsId,
        input.project_number,
        activeProjectRegistry(context.config?.projectRegistry, context.config)
    )
    const seedError = assertPersonalVisualizeSeedExists(input, wsId, context)
    if (seedError !== undefined) return seedError

    const results = db.visualizeRelationships({
        entryId: input.entry_id,
        tags: input.tags,
        relationshipType: input.relationship_type,
        depth: input.depth,
        limit: input.limit,
        workspaceId: wsId,
        ...(projectNumber !== undefined ? { projectNumber } : {}),
        ...(input.cross_workspace_only === true ? { crossWorkspaceOnly: true } : {}),
    })
    const format = input.format
    if (results.nodes.length === 0) {
        return {
            entry_count: 0,
            relationship_count: 0,
            root_entry: input.entry_id ?? null,
            depth: input.depth,
            ...(format !== 'edges'
                ? {
                      mermaid:
                          '```mermaid\ngraph TD\n  NoData["No entries found with relationships matching your criteria"]\n```',
                  }
                : {}),
            message: 'No entries found with relationships matching your criteria',
            ...(format !== 'mermaid' ? { nodes: [], edges: [] } : {}),
        }
    }
    const nodes =
        format === 'mermaid'
            ? []
            : input.include_content
              ? results.nodes
              : compactNodeContent(results.nodes)
    return {
        entry_count: results.nodes.length,
        relationship_count: results.edges.length,
        root_entry: input.entry_id ?? null,
        depth: input.depth,
        // [INTENT] `compactNodeContent` is non-mutating, so `buildRelationshipMermaid` reads uncompacted `results`.
        ...(format !== 'edges' ? { mermaid: buildRelationshipMermaid(results) } : {}),
        ...(format !== 'mermaid' ? { nodes, edges: results.edges } : {}),
    }
}

/** Preview length for node metadata content when `include_content` is false. */
const NODE_CONTENT_PREVIEW_LENGTH = 120

function compactNodeContent(
    nodes: ReturnType<ToolContext['db']['visualizeRelationships']>['nodes']
): ReturnType<ToolContext['db']['visualizeRelationships']>['nodes'] {
    return nodes.map((node) => {
        const raw = node.metadata?.['content']
        if (typeof raw !== 'string') return node
        const compacted = extractPreview(raw, NODE_CONTENT_PREVIEW_LENGTH)
        if (compacted === raw) return node
        return {
            ...node,
            metadata: { ...node.metadata, content: compacted },
        }
    })
}

export function getRelationshipTools(context: ToolContext): ToolDefinition[] {
    return [
        {
            name: 'link_entries',
            title: 'Link Entries',
            description: 'Create a relationship between two journal entries',
            group: 'relationships',
            inputSchema: LinkEntriesSchemaMcp,
            outputSchema: LinkEntriesOutputSchema,
            annotations: IDEMPOTENT,
            handler: (params: unknown) => executeLinkEntries(params, context),
        },
        createUnlinkEntriesToolDefinition(context),
        {
            name: 'visualize_relationships',
            title: 'Visualize Relationships',
            description: 'Generate a Mermaid diagram visualization of entry relationships',
            group: 'relationships',
            inputSchema: VisualizeInputSchemaMcp,
            outputSchema: VisualizationOutputSchema,
            annotations: READ_ONLY,
            handler: (params: unknown) => {
                try {
                    return executeVisualizeRelationships(params, context)
                } catch (err) {
                    return formatHandlerError(err)
                }
            },
        },
    ]
}
