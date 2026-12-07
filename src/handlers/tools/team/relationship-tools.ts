/**
 * Team Relationship Tools - 3 tools
 *
 * Tools: team_link_entries, team_unlink_entries, team_visualize_relationships
 */

import type { z } from 'zod'
import type { JournalEntry, ToolDefinition, ToolContext } from '../../../types/index.js'
import type { IDatabaseAdapter } from '../../../database/core/interfaces.js'
import { formatHandlerError } from '../../../utils/error-helpers.js'
import { ValidationError } from '../../../types/errors.js'
import { resolveWriteWorkspaceId } from '../write-workspace.js'
import { TEAM_DB_ERROR_RESPONSE, triggerTeamNotifications, missingTeamProjectNumberError } from './helpers.js'
import {
    canRealignOrphanedRegisteredProject,
    resolveTeamMutationProjectNumber,
} from './admin-tools/team-pk-scope-helpers.js'
import { createTeamUnlinkEntriesToolDefinition } from './relationship-unlink-tools.js'
import {
    buildRelationshipGraph,
    executeTeamVisualizeRelationships,
    type TeamVisualizeExtraOptions,
} from './relationship-visualize-helpers.js'
import {
    TeamLinkEntriesSchema,
    TeamLinkEntriesSchemaMcp,
    TeamVisualizeRelationshipsSchemaMcp,
    TeamLinkEntriesOutputSchema,
    TeamVisualizeOutputSchema,
} from './schemas.js'

export { buildRelationshipGraph, executeTeamVisualizeRelationships, type TeamVisualizeExtraOptions }

type TeamLinkInput = z.infer<typeof TeamLinkEntriesSchema>

function teamRelError(
    error: string,
    code: 'RESOURCE_NOT_FOUND' | 'VALIDATION_ERROR',
    category: 'resource' | 'validation',
    suggestion: string
): Record<string, unknown> {
    return { success: false, error, code, category, suggestion, recoverable: true }
}

function validateTeamEntryProjectMembership(
    context: ToolContext,
    wsId: string,
    entryId: number,
    entry: JournalEntry | null | undefined,
    projectNumber: number
): Record<string, unknown> | undefined {
    if (!entry) {
        return teamRelError(
            `Team entry ${String(entryId)} not found`,
            'RESOURCE_NOT_FOUND',
            'resource',
            'Verify the team entry ID and try again'
        )
    }
    if (
        entry.projectNumber !== projectNumber &&
        !canRealignOrphanedRegisteredProject(context, wsId, projectNumber, entry)
    ) {
        return teamRelError(
            `Team entry ${String(entryId)} does not belong to project ${String(projectNumber)}`,
            'RESOURCE_NOT_FOUND',
            'resource',
            'Verify the team entry ID and project number, and try again'
        )
    }
    return undefined
}

function resolveValidatedTeamLinkTargets(
    context: ToolContext,
    teamDb: IDatabaseAdapter,
    input: TeamLinkInput
): { wsId: string } | { errorResponse: Record<string, unknown> } {
    const { from_entry_id, to_entry_id, project_number, workspace_id } = input
    if (workspace_id?.trim() === '*') {
        throw new ValidationError(
            "Wildcard workspace_id '*' is not supported for team_link_entries. Specify a concrete workspace_id."
        )
    }
    const wsId = resolveWriteWorkspaceId(workspace_id, project_number, context.config)
    if (from_entry_id === to_entry_id) {
        return {
            errorResponse: teamRelError(
                'Cannot link an entry to itself',
                'VALIDATION_ERROR',
                'validation',
                'Choose a different target entry to create a meaningful relationship'
            ),
        }
    }

    const prefetched =
        typeof teamDb.getEntriesByIds === 'function'
            ? teamDb.getEntriesByIds([from_entry_id, to_entry_id], wsId)
            : undefined
    const fromEntry =
        prefetched !== undefined
            ? (prefetched.get(from_entry_id) ?? null)
            : teamDb.getEntryById(from_entry_id, wsId)
    const projectNumber = resolveTeamMutationProjectNumber(
        context,
        wsId,
        project_number,
        workspace_id,
        fromEntry?.projectNumber
    )
    if (projectNumber === undefined) return { errorResponse: missingTeamProjectNumberError() }
    const resolvedWsId = resolveWriteWorkspaceId(workspace_id ?? wsId, projectNumber, context.config)

    const fromErr = validateTeamEntryProjectMembership(
        context,
        resolvedWsId,
        from_entry_id,
        fromEntry,
        projectNumber
    )
    if (fromErr !== undefined) return { errorResponse: fromErr }
    const toEntry =
        prefetched !== undefined && resolvedWsId === wsId
            ? (prefetched.get(to_entry_id) ?? null)
            : teamDb.getEntryById(to_entry_id, resolvedWsId)
    const toErr = validateTeamEntryProjectMembership(
        context,
        resolvedWsId,
        to_entry_id,
        toEntry,
        projectNumber
    )
    if (toErr !== undefined) return { errorResponse: toErr }

    if (fromEntry?.workspaceId !== toEntry?.workspaceId) {
        return {
            errorResponse: teamRelError(
                'Cannot link team entries that belong to different workspaces',
                'VALIDATION_ERROR',
                'validation',
                'Both team entries must belong to the same workspace'
            ),
        }
    }
    return { wsId: resolvedWsId }
}

function executeTeamLinkEntries(
    context: ToolContext,
    teamDb: IDatabaseAdapter,
    params: unknown
): Record<string, unknown> {
    const input = TeamLinkEntriesSchema.parse(params)
    const resolved = resolveValidatedTeamLinkTargets(context, teamDb, input)
    if ('errorResponse' in resolved) return resolved.errorResponse
    const { wsId } = resolved
    const { from_entry_id, to_entry_id, relationship_type, description } = input

    // Reverse direction is allowed to model bidirectional relationships.
    const rawRelationship = teamDb.linkEntries(
        from_entry_id,
        to_entry_id,
        relationship_type,
        description,
        wsId
    )
    if (rawRelationship.duplicate === true) {
        return {
            success: true,
            duplicate: true,
            relationship: {
                id: rawRelationship.id,
                fromEntryId: rawRelationship.fromEntryId,
                toEntryId: rawRelationship.toEntryId,
                relationshipType: rawRelationship.relationshipType,
                description: rawRelationship.description,
                createdAt: rawRelationship.createdAt,
            },
            message: 'Relationship already exists',
        }
    }
    triggerTeamNotifications(context)
    return {
        success: true,
        relationship: rawRelationship,
        message: `Linked entries ${String(from_entry_id)} → ${String(to_entry_id)} (${relationship_type})`,
    }
}

export function getTeamRelationshipTools(context: ToolContext): ToolDefinition[] {
    const { teamDb } = context
    return [
        {
            name: 'team_link_entries',
            title: 'Link Team Entries',
            description: 'Create a relationship between two team entries. Requires TEAM_DB_PATH.',
            group: 'team',
            inputSchema: TeamLinkEntriesSchemaMcp,
            outputSchema: TeamLinkEntriesOutputSchema,
            annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
            handler: (params: unknown) => {
                try {
                    if (!teamDb) return { ...TEAM_DB_ERROR_RESPONSE }
                    return executeTeamLinkEntries(context, teamDb, params)
                } catch (err) {
                    return formatHandlerError(err)
                }
            },
        },
        createTeamUnlinkEntriesToolDefinition(context),
        {
            name: 'team_visualize_relationships',
            title: 'Visualize Team Relationships',
            description:
                'Generate a Mermaid diagram showing relationships between team entries. Filter by entry ID, tag, or traverse to a specified depth. Requires TEAM_DB_PATH.',
            group: 'team',
            inputSchema: TeamVisualizeRelationshipsSchemaMcp,
            outputSchema: TeamVisualizeOutputSchema,
            annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
            handler: (params: unknown) => {
                try {
                    if (!teamDb) return { ...TEAM_DB_ERROR_RESPONSE }
                    return executeTeamVisualizeRelationships(context, teamDb, params)
                } catch (err) {
                    return formatHandlerError(err)
                }
            },
        },
    ]
}
