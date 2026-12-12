/**
 * Team Admin CRUD Tools - 4 tools
 *
 * Tools: team_update_entry, team_delete_entry, team_restore_entry, team_merge_tags
 */

import type { z } from 'zod'
import type { JournalEntry, ToolDefinition, ToolContext } from '../../../../types/index.js'
import { ValidationError } from '../../../../types/errors.js'
import { formatHandlerError, sanitizeErrorMessageForResponse } from '../../../../utils/error-helpers.js'
import { sanitizeErrorForLogging } from '../../../../utils/security-utils.js'
import { logger } from '../../../../utils/logger.js'
import { resolveWriteWorkspaceId } from '../../write-workspace.js'
import { TEAM_DB_ERROR_RESPONSE, triggerTeamNotifications } from '../helpers.js'
import {
    checkSingleTeamOwnership,
    checkSingleTeamOwnershipWithAuthor,
    missingProjectNumberResponse,
    type TeamDbInstance,
} from './batch-delete-helpers.js'
import {
    canRealignOrphanedRegisteredProject,
    resolveTeamMutationProjectNumber,
} from './team-pk-scope-helpers.js'
import { createTeamMergeTagsTool } from './merge-tags-tool.js'
import { healExistingSessionSummaryUpdateContent } from '../../schemas.js'
import {
     hasNonProjectTeamUpdateFields,
    TeamUpdateEntrySchema,
    TeamUpdateEntrySchemaMcp,
    TeamDeleteEntrySchema,
    TeamDeleteEntrySchemaMcp,
    TeamRestoreEntrySchema,
    TeamRestoreEntrySchemaMcp,
    TeamUpdateOutputSchema,
    TeamDeleteOutputSchema,
    TeamRestoreOutputSchema,
} from '../schemas.js'

type TeamUpdateInput = z.infer<typeof TeamUpdateEntrySchema>

function teamUpdateProjectMismatchResponse(
    context: ToolContext,
    wsId: string,
    targetPn: number | undefined,
    existing: JournalEntry
): Record<string, unknown> | undefined {
    if (
        targetPn === undefined ||
        existing.projectNumber === null ||
        existing.projectNumber === undefined ||
        existing.projectNumber === targetPn ||
        canRealignOrphanedRegisteredProject(context, wsId, targetPn, existing)
    ) {
        return undefined
    }
    return {
        success: false,
        error: `Team entry ${String(existing.id)} not found in project ${String(targetPn)}`,
        code: 'RESOURCE_NOT_FOUND',
        category: 'resource',
        suggestion: 'Verify the team entry ID and project number',
        recoverable: true,
    }
}

function resolveTeamUpdateScope(
    teamDb: TeamDbInstance,
    context: ToolContext,
    input: TeamUpdateInput
):
    | { wsId: string; projectNumber: number; existing: JournalEntry; author: string | null }
    | { errorResponse: Record<string, unknown> } {
    let wsId = resolveWriteWorkspaceId(input.workspace_id, input.project_number, context.config)
    const existing = teamDb.getEntryById(input.entry_id, wsId)
    if (!existing) {
        return {
            errorResponse: {
                success: false,
                error: `Team entry ${String(input.entry_id)} not found`,
                code: 'RESOURCE_NOT_FOUND',
                category: 'resource',
                suggestion: 'Verify the team entry ID and try again',
                recoverable: true,
            },
        }
    }
    const explicitMismatch = teamUpdateProjectMismatchResponse(
        context,
        wsId,
        input.project_number,
        existing
    )
    if (explicitMismatch !== undefined) return { errorResponse: explicitMismatch }

    // [INVARIANT] Existing entries keep their stored workspace; never re-infer scope from content/tags or pass '*' to the write resolver.
    wsId = resolveWriteWorkspaceId(
        input.workspace_id ?? existing.workspaceId,
        input.project_number,
        context.config
    )
    const projectNumber = resolveTeamMutationProjectNumber(
        context,
        wsId,
        input.project_number,
        input.workspace_id,
        existing.projectNumber
    )
    if (projectNumber === undefined || projectNumber === null) {
        return { errorResponse: missingProjectNumberResponse() }
    }
    const resolvedMismatch = teamUpdateProjectMismatchResponse(
        context,
        wsId,
        projectNumber,
        existing
    )
    if (resolvedMismatch !== undefined) return { errorResponse: resolvedMismatch }

    if (!hasNonProjectTeamUpdateFields(input) && existing.projectNumber === projectNumber) {
        throw new ValidationError(
            'At least one updatable field must be specified in team_update_entry (empty metadata-only updates are rejected).'
        )
    }
    const { denied, author } = checkSingleTeamOwnershipWithAuthor(
        teamDb,
        context,
        input.entry_id,
        'modify',
        wsId
    )
    if (denied !== null) return { errorResponse: denied }
    return { wsId, projectNumber, existing, author }
}

function mapTeamUpdateAnchors(
    anchors: { anchor_path: string; anchor_type: string; status?: string | undefined }[] | undefined
): { anchors?: { anchorPath: string; anchorType: string; status?: string | undefined }[] } {
    if (anchors === undefined) return {}
    return {
        anchors: anchors.map((a) => ({
            anchorPath: a.anchor_path,
            anchorType: a.anchor_type,
            status: a.status,
        })),
    }
}

async function executeTeamUpdateEntry(
    teamDb: TeamDbInstance,
    context: ToolContext,
    params: unknown
): Promise<Record<string, unknown>> {
    const input = TeamUpdateEntrySchema.parse(params)
    const scope = resolveTeamUpdateScope(teamDb, context, input)
    if ('errorResponse' in scope) return scope.errorResponse
    const { wsId, projectNumber, existing, author } = scope
    const content = healExistingSessionSummaryUpdateContent({
        content: input.content,
        existingTags: existing.tags,
        inputTags: input.tags,
        inputEntryType: input.entry_type,
    })

    const updated = teamDb.updateEntry(input.entry_id, {
        content,
        entryType: input.entry_type,
        tags: input.tags,
        significanceType: input.significance_type,
        projectNumber,
        projectOwner: input.project_owner,
        issueNumber: input.issue_number,
        issueUrl: input.issue_url,
        prNumber: input.pr_number,
        prUrl: input.pr_url,
        prStatus: input.pr_status,
        workflowRunId: input.workflow_run_id,
        workflowName: input.workflow_name,
        workflowStatus: input.workflow_status,
        isArchived: input.is_archived,
        expectedVersion: input.expected_version,
        autoContext: input.auto_context,
        workspaceId: wsId,
        impactScore: input.impact_score,
        trustScore: input.trust_score,
        validationStatus: input.validation_status,
        sessionId: input.session_id,
        ...mapTeamUpdateAnchors(input.anchors),
    })

    if (!updated) {
        return {
            success: false,
            error: `Team entry ${String(input.entry_id)} not found or not updated`,
            code: 'RESOURCE_NOT_FOUND',
            category: 'resource',
            suggestion: 'Verify the team entry ID and workspace_id.',
            recoverable: true,
        }
    }

    let indexError: string | undefined
    const needsVectorReindex =
        input.content !== undefined ||
        input.tags !== undefined ||
        input.entry_type !== undefined ||
        input.anchors !== undefined
    if (input.auto_index !== false && context.teamVectorManager !== undefined && needsVectorReindex) {
        try {
            await context.teamVectorManager.addEntry(updated)
        } catch (indexErr) {
            indexError = sanitizeErrorMessageForResponse(indexErr instanceof Error ? indexErr.message : String(indexErr))
        }
    }

    triggerTeamNotifications(context)
    return {
        success: true,
        entry: { ...updated, author },
        ...(indexError !== undefined
            ? {
                  indexError,
                  vectorIndex: 'failed',
                  warning: `Team vector re-indexing failed: ${indexError}`,
              }
            : {}),
    }
}

function cleanupDeletedTeamVector(
    teamDb: TeamDbInstance,
    entryId: number,
    teamVectorManager?: ToolContext['teamVectorManager']
): string | undefined {
    if (typeof teamVectorManager?.markRemoved === 'function') {
        teamVectorManager.markRemoved(entryId)
    }
    try {
        teamDb.deleteVector(entryId)
        return undefined
    } catch (vecErr) {
        const vecMessage = vecErr instanceof Error ? vecErr.message : String(vecErr)
        logger.warning('Team delete vector cleanup failed', { entryId, error: sanitizeErrorForLogging(vecMessage) })
        return sanitizeErrorMessageForResponse(`Vector index cleanup failed: ${vecMessage}`)
    }
}

function executeTeamDeleteEntry(
    teamDb: TeamDbInstance,
    context: ToolContext,
    params: unknown
): Record<string, unknown> {
    const { entry_id, project_number, expected_version, workspace_id } =
        TeamDeleteEntrySchema.parse(params)

    let wsId = resolveWriteWorkspaceId(workspace_id, project_number, context.config)
    const existing = teamDb.getEntryByIdIncludeDeleted(entry_id, wsId)
    const projectNumber = resolveTeamMutationProjectNumber(
        context,
        wsId,
        project_number,
        workspace_id,
        existing?.projectNumber
    )
    if (projectNumber === undefined || projectNumber === null) {
        return missingProjectNumberResponse()
    }
    wsId = resolveWriteWorkspaceId(
        workspace_id ?? existing?.workspaceId,
        projectNumber,
        context.config
    )

    if (
        !existing ||
        (existing.projectNumber !== projectNumber &&
            !canRealignOrphanedRegisteredProject(context, wsId, projectNumber, existing))
    ) {
        return {
            success: false,
            error: `Team entry ${String(entry_id)} not found or lacks permission for project ${String(projectNumber)}`,
            code: 'RESOURCE_NOT_FOUND',
            category: 'resource',
            suggestion: 'Verify the team entry ID and project number, and try again',
            recoverable: true,
        }
    }
    if (expected_version !== undefined && existing.version !== expected_version) {
        return {
            success: false,
            error: `Concurrency conflict: Expected version ${String(expected_version)} but found ${String(existing.version)}. Please get the latest entry before deleting.`,
            code: 'CONCURRENCY_ERROR',
            category: 'validation',
            suggestion: 'Get the latest entry and use its version',
            recoverable: true,
        }
    }

    const denied = checkSingleTeamOwnership(teamDb, context, entry_id, 'delete', wsId)
    if (denied !== null) return denied

    const deleted = teamDb.deleteEntry(entry_id, false, wsId)
    if (!deleted.success) {
        return {
            success: false,
            error: `Team entry ${String(entry_id)} not found`,
            code: 'RESOURCE_NOT_FOUND',
            category: 'resource',
            suggestion: 'Verify the entry id and workspace_id.',
            recoverable: true,
        }
    }
    const deleteWarning = cleanupDeletedTeamVector(teamDb, entry_id, context.teamVectorManager)
    const warning = [deleted.warning, deleteWarning]
        .filter((item): item is string => item !== undefined)
        .join('; ')
    triggerTeamNotifications(context)

    return {
        success: true,
        message: `Team entry ${String(entry_id)} soft-deleted`,
        ...(warning !== '' ? { warning } : {}),
    }
}

function teamRestoreNotFoundResponse(
    entryId: number,
    error: string,
    suggestion: string
): Record<string, unknown> {
    return {
        success: false,
        entryId,
        error,
        code: 'RESOURCE_NOT_FOUND',
        category: 'resource',
        suggestion,
        recoverable: true,
    }
}

async function executeTeamRestoreEntry(
    teamDb: NonNullable<ToolContext['teamDb']>,
    context: ToolContext,
    params: unknown
): Promise<unknown> {
    const { entry_id, project_number, workspace_id } = TeamRestoreEntrySchema.parse(params)

    let wsId = resolveWriteWorkspaceId(workspace_id, project_number, context.config)
    const existing = teamDb.getEntryByIdIncludeDeleted(entry_id, wsId)
    const projectNumber = resolveTeamMutationProjectNumber(
        context,
        wsId,
        project_number,
        workspace_id,
        existing?.projectNumber
    )
    if (projectNumber === undefined || projectNumber === null) {
        return missingProjectNumberResponse()
    }
    wsId = resolveWriteWorkspaceId(
        workspace_id ?? existing?.workspaceId,
        projectNumber,
        context.config
    )

    if (
        !existing ||
        (existing.projectNumber !== projectNumber &&
            !canRealignOrphanedRegisteredProject(context, wsId, projectNumber, existing))
    ) {
        return teamRestoreNotFoundResponse(
            entry_id,
            `Team entry ${String(entry_id)} not found or lacks permission for project ${String(projectNumber)}`,
            'Verify the team entry ID and project number, and try again'
        )
    }

    const denied = checkSingleTeamOwnership(teamDb, context, entry_id, 'restore', wsId)
    if (denied !== null) return denied

    const success = teamDb.restoreEntry(entry_id, wsId)
    if (!success) {
        return teamRestoreNotFoundResponse(
            entry_id,
            `Team entry ${String(entry_id)} not found or not deleted`,
            'Verify the team entry ID and that it is currently soft-deleted'
        )
    }

    let indexStatus: string | undefined
    let warning: string | undefined
    if (context.teamVectorManager !== undefined) {
        const restored = teamDb.getEntryById(entry_id, wsId)
        if (restored !== null && restored !== undefined) {
            try {
                await context.teamVectorManager.addEntry(restored)
                indexStatus = 'success'
            } catch (vecErr) {
                indexStatus = 'failed'
                warning = sanitizeErrorMessageForResponse(`Team vector re-indexing failed: ${vecErr instanceof Error ? vecErr.message : String(vecErr)}`)
            }
        }
    }

    triggerTeamNotifications(context)

    return {
        success: true,
        entryId: entry_id,
        ...(indexStatus !== undefined ? { indexStatus } : {}),
        ...(warning !== undefined ? { warning } : {}),
    }
}

export function getTeamAdminCrudTools(context: ToolContext): ToolDefinition[] {
    const { teamDb } = context

    return [
        {
            name: 'team_update_entry',
            title: 'Update Team Entry',
            description:
                'Update a team entry. When updating content, preserve the existing markdown ' +
                'structure (## section headers). Do NOT restructure or add new top-level sections ' +
                'unless explicitly requested. Pass expected_version for optimistic locking. ' +
                'Pass null to clear a metadata field. Supports content, type, tags, and ' +
                '11 metadata fields. Requires TEAM_DB_PATH.',
            group: 'team',
            inputSchema: TeamUpdateEntrySchemaMcp,
            outputSchema: TeamUpdateOutputSchema,
            annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
            handler: async (params: unknown) => {
                try {
                    if (!teamDb) return { ...TEAM_DB_ERROR_RESPONSE }
                    return await executeTeamUpdateEntry(teamDb, context, params)
                } catch (err) {
                    return formatHandlerError(err)
                }
            },
        },
        {
            name: 'team_delete_entry',
            title: 'Delete Team Entry',
            description:
                'Soft-delete a team entry (marks as deleted, preservable via team_restore_entry). Returns success: false for nonexistent entries. Requires TEAM_DB_PATH.',
            group: 'team',
            inputSchema: TeamDeleteEntrySchemaMcp,
            outputSchema: TeamDeleteOutputSchema,
            annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
            handler: (params: unknown) => {
                try {
                    if (!teamDb) return { ...TEAM_DB_ERROR_RESPONSE }
                    return executeTeamDeleteEntry(teamDb, context, params)
                } catch (err) {
                    return formatHandlerError(err)
                }
            },
        },
        {
            name: 'team_restore_entry',
            title: 'Restore Team Entry',
            description: 'Restore a soft-deleted team entry. Requires TEAM_DB_PATH.',
            group: 'team',
            inputSchema: TeamRestoreEntrySchemaMcp,
            outputSchema: TeamRestoreOutputSchema,
            annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
            handler: async (params: unknown) => {
                try {
                    if (!teamDb) return { ...TEAM_DB_ERROR_RESPONSE }
                    return await executeTeamRestoreEntry(teamDb, context, params)
                } catch (err) {
                    return formatHandlerError(err)
                }
            },
        },
        createTeamMergeTagsTool(context),
    ]
}
