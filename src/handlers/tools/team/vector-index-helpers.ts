/**
 * Team Vector Index Management Helpers.
 */

import { z } from 'zod'
import type { ToolContext } from '../../../types/index.js'
import { formatHandlerError, sanitizeErrorMessageForResponse } from '../../../utils/error-helpers.js'
import { logger } from '../../../utils/logger.js'
import { sanitizeErrorForLogging } from '../../../utils/security-utils.js'
import { resolveWorkspaceId } from '../../../utils/workspace-resolver.js'
import {
    activeProjectRegistry,
    alignedProjectFilter,
} from '../../../utils/write-scope.js'
import { resolveWriteWorkspaceId } from '../write-workspace.js'
import { StrictProjectNumberSchema, StrictWorkspaceIdSchema } from '../schemas.js'
import { TEAM_DB_ERROR_RESPONSE } from './helpers.js'
import {
    canRealignOrphanedRegisteredProject,
    resolveTeamMutationProjectNumber,
} from './admin-tools/team-pk-scope-helpers.js'
import { TeamAddToVectorIndexSchema } from './schemas.js'

export const TeamRebuildVectorIndexSchema = z
    .object({
        workspace_id: StrictWorkspaceIdSchema.optional(),
        project_number: StrictProjectNumberSchema.optional(),
        session_id: z.string().max(255).optional(),
        background: z.boolean().optional(),
    })
    .strict()

function startTeamBackgroundRebuildResponse(
    teamVectorManager: NonNullable<ToolContext['teamVectorManager']>,
    context: ToolContext,
    rebuildOpts: { projectNumber?: number; workspaceId?: string },
    sessionId: string | undefined
): Record<string, unknown> {
    // [INVARIANT] Gate background rebuilds behind maintenanceManager checks and track them via withActiveJob for graceful shutdown.
    const maintenanceManager = context.config?.runtime?.maintenanceManager
    if (typeof maintenanceManager?.assertNotInMaintenanceMode === 'function') {
        maintenanceManager.assertNotInMaintenanceMode()
    }
    const wrapJob =
        typeof maintenanceManager?.withActiveJob === 'function'
            ? (fn: () => Promise<void>): Promise<void> => maintenanceManager.withActiveJob(fn)
            : undefined
    const bg = teamVectorManager.startBackgroundRebuild(
        {
            ...rebuildOpts,
            ...(sessionId !== undefined ? { sessionId } : {}),
        },
        wrapJob
    )
    return {
        success: true,
        started: bg.started,
        alreadyRunning: bg.alreadyRunning,
        totalEntries: bg.totalEntries,
        entriesIndexed: bg.progress?.indexed ?? 0,
        rebuildInProgress: true,
        ...(bg.progress !== null ? { rebuildProgress: bg.progress } : {}),
    }
}

export async function executeTeamRebuildVectorIndex(
    context: ToolContext,
    params: unknown
): Promise<Record<string, unknown>> {
    try {
        const { teamDb, teamVectorManager, progress } = context
        if (!teamDb) return { ...TEAM_DB_ERROR_RESPONSE }

        const parsed = TeamRebuildVectorIndexSchema.parse(params ?? {})
        if (!teamVectorManager) {
            return {
                success: false,
                entriesIndexed: 0,
                error: 'Team vector search not available',
                code: 'CONFIGURATION_ERROR',
                category: 'configuration',
                suggestion: 'Enable semantic search with --auto-rebuild-index or set up the vector manager',
                recoverable: true,
            }
        }
        const isWildcard = parsed.workspace_id?.trim() === '*'
        const registry = activeProjectRegistry(context.config?.projectRegistry, context.config)
        const wsId = isWildcard
            ? '*'
            : resolveWorkspaceId(parsed.workspace_id, parsed.project_number, context.config)
        const projectNumber = alignedProjectFilter(wsId, parsed.project_number, registry)
        const rebuildOpts = {
            workspaceId: wsId,
            ...(projectNumber !== undefined ? { projectNumber } : {}),
        }
        if (parsed.background === true) {
            return startTeamBackgroundRebuildResponse(
                teamVectorManager,
                context,
                rebuildOpts,
                parsed.session_id
            )
        }
        const { success, indexed, failed, firstError, warning } =
            await teamVectorManager.rebuildIndex(progress, rebuildOpts)
        if (!success && firstError !== undefined && firstError !== null && firstError !== '') {
            logger.warning(
                `Team vector index rebuild had errors: ${sanitizeErrorForLogging(firstError)}`,
                {
                    ...(parsed.session_id !== undefined ? { sessionId: parsed.session_id } : {}),
                }
            )
        }
        const partial = failed > 0 && indexed > 0

        return {
            success,
            ...(partial ? { partial: true } : {}),
            entriesIndexed: indexed,
            ...(failed > 0 ? { failedEntries: failed } : {}),
            ...(warning !== undefined ? { warning: sanitizeErrorMessageForResponse(warning) } : {}),
            ...(!success
                ? {
                      error:
                          firstError !== undefined && firstError !== null
                              ? sanitizeErrorMessageForResponse(firstError)
                              : 'All entries failed to generate embeddings',
                      code: 'VECTOR_INDEX_ERROR',
                      category: 'internal',
                      suggestion:
                          'Check team vector index configuration and retry rebuilding the index.',
                      recoverable: true,
                  }
                : {}),
        }
    } catch (err) {
        return { ...formatHandlerError(err) }
    }
}

export async function executeTeamAddToVectorIndex(
    context: ToolContext,
    params: unknown
): Promise<Record<string, unknown>> {
    try {
        const { teamDb, teamVectorManager } = context
        if (!teamDb) return { ...TEAM_DB_ERROR_RESPONSE }

        const { entry_id, project_number, workspace_id } = TeamAddToVectorIndexSchema.parse(
            params ?? {}
        )
        if (!teamVectorManager) {
            return {
                success: false,
                entryId: entry_id,
                error: 'Team vector search not available',
                code: 'CONFIGURATION_ERROR',
                category: 'configuration',
                suggestion: 'Enable semantic search with --auto-rebuild-index or set up the vector manager',
                recoverable: true,
            }
        }

        const wsId = resolveWriteWorkspaceId(workspace_id, project_number, context.config)
        const entry = teamDb.getEntryById(entry_id, wsId)
        const projectNumber = resolveTeamMutationProjectNumber(
            context,
            wsId,
            project_number,
            workspace_id,
            entry?.projectNumber
        )
        if (projectNumber === undefined || projectNumber === null) {
            return {
                success: false,
                entryId: entry_id,
                error: 'Missing project_number. You MUST provide a valid project_number (e.g., 1) or configure DEFAULT_PROJECT_NUMBER on the server.',
                code: 'VALIDATION_ERROR',
                category: 'validation',
                suggestion:
                    'Specify the project_number in your tool call, or ensure DEFAULT_PROJECT_NUMBER is configured on the server.',
                recoverable: true,
            }
        }
        if (
            !entry ||
            (entry.projectNumber !== projectNumber &&
                !canRealignOrphanedRegisteredProject(context, wsId, projectNumber, entry))
        ) {
            return {
                success: false,
                entryId: entry_id,
                error: `Team entry ${String(entry_id)} not found or lacks permission for project ${String(projectNumber)}`,
                code: 'RESOURCE_NOT_FOUND',
                category: 'resource',
                suggestion: 'Verify the team entry ID, workspace_id, and project_number, then try again.',
                recoverable: true,
            }
        }

        try {
            await teamVectorManager.addEntry(entry)
            return { success: true, entryId: entry_id }
        } catch (err) {
            return {
                success: false,
                entryId: entry_id,
                error: sanitizeErrorMessageForResponse(
                    err instanceof Error ? err.message : 'Failed to generate or store embedding'
                ),
                code: 'VECTOR_INDEX_ERROR',
                category: 'internal',
                suggestion: 'Check team vector index configuration and retry adding the entry.',
                recoverable: true,
            }
        }
    } catch (err) {
        return { ...formatHandlerError(err) }
    }
}
