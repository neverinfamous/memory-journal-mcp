/**
 * Team Restore Entry Handler
 * [INTENT] Team admin restore handler for soft-deleted team entries.
 */

import type { ToolContext } from '../../../../types/index.js'
import { sanitizeErrorMessageForResponse } from '../../../../utils/error-helpers.js'
import { resolveWriteWorkspaceId } from '../../write-workspace.js'
import { triggerTeamNotifications } from '../helpers.js'
import {
    checkSingleTeamOwnership,
    missingProjectNumberResponse,
} from './batch-delete-helpers.js'
import {
    canRealignOrphanedRegisteredProject,
    resolveTeamMutationProjectNumber,
} from './team-pk-scope-helpers.js'
import { TeamRestoreEntrySchema } from '../schemas.js'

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

export async function executeTeamRestoreEntry(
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
                warning = sanitizeErrorMessageForResponse(
                    `Team vector re-indexing failed: ${vecErr instanceof Error ? vecErr.message : String(vecErr)}`
                )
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
