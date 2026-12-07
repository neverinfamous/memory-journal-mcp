/**
 * Extracted `team_unlink_entries` handler and tool definition for Team Relationship Tools.
 */

import type { z } from 'zod'
import type { JournalEntry, ToolDefinition, ToolContext } from '../../../types/index.js'
import type { IDatabaseAdapter } from '../../../database/core/interfaces.js'
import { formatHandlerError } from '../../../utils/error-helpers.js'
import { ValidationError } from '../../../types/errors.js'
import { resolveWriteWorkspaceId } from '../write-workspace.js'
import {
    TEAM_DB_ERROR_RESPONSE,
    triggerTeamNotifications,
    missingTeamProjectNumberError,
} from './helpers.js'
import {
    canRealignOrphanedRegisteredProject,
    resolveTeamMutationProjectNumber,
} from './admin-tools/team-pk-scope-helpers.js'
import { checkSingleTeamOwnership } from './admin-tools/ownership-helper.js'
import {
    TeamUnlinkEntriesSchema,
    TeamUnlinkEntriesSchemaMcp,
    TeamUnlinkEntriesOutputSchema,
} from './schemas.js'

type TeamUnlinkInput = z.infer<typeof TeamUnlinkEntriesSchema>

function teamUnlinkError(
    error: string,
    code: 'RESOURCE_NOT_FOUND' | 'VALIDATION_ERROR',
    category: 'resource' | 'validation',
    suggestion: string
): Record<string, unknown> {
    return { success: false, error, code, category, suggestion, recoverable: true }
}

function validateTeamUnlinkMembership(
    context: ToolContext,
    wsId: string,
    entryId: number,
    entry: JournalEntry | null | undefined,
    projectNumber: number
): Record<string, unknown> | undefined {
    if (!entry) {
        return teamUnlinkError(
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
        return teamUnlinkError(
            `Team entry ${String(entryId)} does not belong to project ${String(projectNumber)}`,
            'RESOURCE_NOT_FOUND',
            'resource',
            'Verify the team entry ID and project number, and try again'
        )
    }
    return undefined
}

function resolveValidatedTeamUnlinkTargets(
    context: ToolContext,
    teamDb: IDatabaseAdapter,
    input: TeamUnlinkInput
): { resolvedWsId: string } | { errorResponse: Record<string, unknown> } {
    const { from_entry_id, to_entry_id, project_number, workspace_id } = input
    if (workspace_id?.trim() === '*') {
        throw new ValidationError(
            "Wildcard workspace_id '*' is not supported for team_unlink_entries. Specify a concrete workspace_id."
        )
    }
    const wsId = resolveWriteWorkspaceId(workspace_id, project_number, context.config)
    if (from_entry_id === to_entry_id) {
        return {
            errorResponse: teamUnlinkError(
                'Cannot unlink an entry from itself',
                'VALIDATION_ERROR',
                'validation',
                'Choose distinct source and target entries'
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
    const resolvedWsId = resolveWriteWorkspaceId(
        workspace_id ?? wsId,
        projectNumber,
        context.config
    )

    const fromErr = validateTeamUnlinkMembership(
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
    const toErr = validateTeamUnlinkMembership(
        context,
        resolvedWsId,
        to_entry_id,
        toEntry,
        projectNumber
    )
    if (toErr !== undefined) return { errorResponse: toErr }

    if (fromEntry?.workspaceId !== toEntry?.workspaceId) {
        return {
            errorResponse: teamUnlinkError(
                'Cannot unlink team entries that belong to different workspaces',
                'VALIDATION_ERROR',
                'validation',
                'Both team entries must belong to the same workspace'
            ),
        }
    }
    return { resolvedWsId }
}

export function executeTeamUnlinkEntries(
    context: ToolContext,
    teamDb: IDatabaseAdapter,
    params: unknown
): Record<string, unknown> {
    const input = TeamUnlinkEntriesSchema.parse(params ?? {})
    const resolved = resolveValidatedTeamUnlinkTargets(context, teamDb, input)
    if ('errorResponse' in resolved) return resolved.errorResponse
    const { resolvedWsId } = resolved
    const { from_entry_id, to_entry_id, relationship_type } = input

    const denied = checkSingleTeamOwnership(
        teamDb,
        context,
        from_entry_id,
        'modify',
        resolvedWsId
    )
    if (denied !== null) return denied

    if (typeof teamDb.unlinkEntries !== 'function') {
        throw new ValidationError('unlinkEntries is not supported by this database adapter')
    }
    const { deletedCount } = teamDb.unlinkEntries(
        from_entry_id,
        to_entry_id,
        relationship_type,
        resolvedWsId
    )
    const deleted = deletedCount > 0
    if (deleted) {
        triggerTeamNotifications(context)
    }
    const typeSuffix = relationship_type !== undefined ? ` (${relationship_type})` : ''
    return {
        success: true,
        deleted,
        deleted_count: deletedCount,
        message: deleted
            ? `Unlinked ${String(deletedCount)} relationship(s) ${String(from_entry_id)} → ${String(to_entry_id)}${typeSuffix}`
            : 'No matching relationship found',
    }
}

export function createTeamUnlinkEntriesToolDefinition(context: ToolContext): ToolDefinition {
    const { teamDb } = context
    return {
        name: 'team_unlink_entries',
        title: 'Unlink Team Entries',
        description:
            'Remove a directed relationship (or all directed relationships when relationship_type is omitted) between two team entries. Requires TEAM_DB_PATH.',
        group: 'team',
        inputSchema: TeamUnlinkEntriesSchemaMcp,
        outputSchema: TeamUnlinkEntriesOutputSchema,
        annotations: {
            readOnlyHint: false,
            destructiveHint: true,
            idempotentHint: true,
            openWorldHint: false,
        },
        handler: (params: unknown) => {
            try {
                if (!teamDb) return { ...TEAM_DB_ERROR_RESPONSE }
                return executeTeamUnlinkEntries(context, teamDb, params)
            } catch (err) {
                return formatHandlerError(err)
            }
        },
    }
}
