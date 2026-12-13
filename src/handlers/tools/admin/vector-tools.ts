import { z } from 'zod'
import type { ErrorResponse } from '../../../types/error-types.js'
import type { ToolDefinition, ToolContext } from '../../../types/index.js'
import { formatHandlerError, sanitizeErrorMessageForResponse } from '../../../utils/error-helpers.js'
import {
    RebuildVectorIndexOutputSchema,
    AddToVectorIndexOutputSchema,
} from './schemas.js'
import {
    coerceIntString,
    relaxedNumber,
    StrictProjectNumberSchema,
    StrictWorkspaceIdSchema,
} from '../schemas.js'
import { logger } from '../../../utils/logger.js'
import { sanitizeErrorForLogging } from '../../../utils/security-utils.js'
import { isRecord } from '../../../utils/type-guards.js'
import { resolveWorkspaceId } from '../../../utils/workspace-resolver.js'
import {
    activeProjectRegistry,
    alignedProjectFilter,
} from '../../../utils/write-scope.js'

const preprocessVectorEntryId = (val: unknown): unknown => {
    if (isRecord(val)) {
        const obj: Record<string, unknown> = { ...val }
        if ('id' in obj && obj['entry_id'] === undefined) {
            obj['entry_id'] = obj['id']
            delete obj['id']
            return obj
        }
    }
    return val
}

export const AddToVectorIndexSchemaMcp = z.preprocess(
    preprocessVectorEntryId,
    z
        .object({
            entry_id: relaxedNumber()
                .optional()
                .describe('ID of the existing journal entry to add to the vector index'),
            project_number: relaxedNumber()
                .optional()
                .describe('Optional numeric project ID to scope the entry lookup'),
            workspace_id: z
                .string()
                .optional()
                .describe(
                    'Optional workspace isolation identifier (e.g. "alpha", or "*" for any workspace). Do not use numeric project IDs or "workspace" as the key.'
                ),
        })
        .strict()
)

export const AddToVectorIndexSchema = z.preprocess(
    preprocessVectorEntryId,
    z
        .object({
            entry_id: z.preprocess(coerceIntString, z.number().int().positive()),
            project_number: z.preprocess(coerceIntString, StrictProjectNumberSchema).optional(),
            workspace_id: StrictWorkspaceIdSchema.optional(),
        })
        .strict()
)

export const RebuildVectorIndexSchemaMcp = z
    .object({
        project_number: relaxedNumber()
            .optional()
            .describe('Optional numeric project ID to scope the vector index rebuild'),
        workspace_id: z
            .string()
            .optional()
            .describe(
                'Optional workspace isolation identifier (e.g. "alpha", or "*" for all workspaces). Do not use numeric project IDs or "workspace" as the key.'
            ),
        session_id: z
            .string()
            .max(255)
            .optional()
            .describe('Optional agent session ID for diagnostic logging'),
        background: z
            .boolean()
            .optional()
            .describe(
                'When true, start the vector rebuild asynchronously in the background and return immediately (recommended for large >1,000 entry corpora inside Code Mode). Monitor progress via get_vector_index_stats or memory://health.'
            ),
    })
    .strict()

export const RebuildVectorIndexStrictSchema = z
    .object({
        project_number: z.preprocess(coerceIntString, StrictProjectNumberSchema).optional(),
        workspace_id: StrictWorkspaceIdSchema.optional(),
        session_id: z.string().max(255).optional(),
        background: z.boolean().optional(),
    })
    .strict()

function startVectorBackgroundRebuildResponse(
    vectorManager: NonNullable<ToolContext['vectorManager']>,
    context: ToolContext,
    rebuildOpts: { projectNumber?: number; workspaceId?: string },
    sessionId: string | undefined
): Record<string, unknown> {
    const maintenanceManager = context.config?.runtime?.maintenanceManager
    // [INVARIANT] Fail closed before launching async work so background: true never
    // reports { success: true, started: true } while maintenance mode rejects the job.
    if (typeof maintenanceManager?.assertNotInMaintenanceMode === 'function') {
        maintenanceManager.assertNotInMaintenanceMode()
    }
    const wrapJob =
        typeof maintenanceManager?.withActiveJob === 'function'
            ? (fn: () => Promise<void>): Promise<void> => maintenanceManager.withActiveJob(fn)
            : undefined
    const bg = vectorManager.startBackgroundRebuild(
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

async function executeRebuildVectorIndex(
    params: unknown,
    context: ToolContext
): Promise<Record<string, unknown> | ErrorResponse> {
    const { vectorManager } = context
    try {
        const parsed = RebuildVectorIndexStrictSchema.parse(params ?? {})
        if (!vectorManager) {
            return {
                success: false,
                entriesIndexed: 0,
                error: 'Vector search not available',
                code: 'CONFIGURATION_ERROR',
                category: 'configuration',
                suggestion:
                    'Enable semantic search with --auto-rebuild-index or set up the vector manager',
                recoverable: false,
            }
        }
        const isWildcard = parsed.workspace_id?.trim() === '*'
        const registry = activeProjectRegistry(context.config?.projectRegistry, context.config)
        const wsId = isWildcard
            ? '*'
            : resolveWorkspaceId(parsed.workspace_id, parsed.project_number, context.config)
        const projectNumber = alignedProjectFilter(wsId, parsed.project_number, registry)
        const rebuildOpts: { projectNumber?: number; workspaceId?: string } = {
            workspaceId: wsId,
            ...(projectNumber !== undefined ? { projectNumber } : {}),
        }
        if (parsed.background === true) {
            return startVectorBackgroundRebuildResponse(
                vectorManager,
                context,
                rebuildOpts,
                parsed.session_id
            )
        }
        const { success, indexed, failed, firstError } = await vectorManager.rebuildIndex(
            context.progress,
            rebuildOpts
        )

        if (!success && firstError) {
            logger.warning(`Vector index rebuild had errors: ${sanitizeErrorForLogging(firstError)}`, {
                ...(parsed.session_id !== undefined ? { sessionId: parsed.session_id } : {}),
            })
        }

        const isPartial = failed > 0 && indexed > 0
        const safeFirstError =
            firstError !== undefined && firstError !== null
                ? sanitizeErrorMessageForResponse(firstError)
                : undefined
        const warningMsg = isPartial
            ? (safeFirstError ?? `${String(failed)} entries failed to generate embeddings`)
            : undefined

        return {
            success,
            entriesIndexed: indexed,
            ...(isPartial ? { partial: true, warning: warningMsg } : {}),
            ...(failed > 0 ? { failedEntries: failed } : {}),
            ...(!success
                ? {
                      error: safeFirstError ?? 'All entries failed to generate embeddings',
                      code: 'VECTOR_INDEX_ERROR',
                      category: 'internal',
                      suggestion:
                          'Check vector index configuration and retry rebuilding the index.',
                      recoverable: true,
                  }
                : {}),
        }
    } catch (err) {
        return formatHandlerError(err)
    }
}

async function executeAddToVectorIndex(
    params: unknown,
    context: ToolContext
): Promise<Record<string, unknown> | ErrorResponse> {
    const { db, vectorManager } = context
    try {
        const { entry_id, project_number, workspace_id } = AddToVectorIndexSchema.parse(
            params ?? {}
        )
        if (!vectorManager) {
            return {
                success: false,
                entryId: entry_id,
                error: 'Vector search not available',
                code: 'CONFIGURATION_ERROR',
                category: 'configuration',
                suggestion:
                    'Enable semantic search with --auto-rebuild-index or set up the vector manager',
                recoverable: false,
            }
        }
        const isWildcard = workspace_id?.trim() === '*'
        const registry = activeProjectRegistry(context.config?.projectRegistry, context.config)
        const wsId = isWildcard
            ? '*'
            : resolveWorkspaceId(workspace_id, project_number, context.config)
        const effectiveProject = alignedProjectFilter(wsId, project_number, registry)
        let entry = db.getEntryById(entry_id, wsId)
        if (!entry && workspace_id === undefined && project_number === undefined) {
            entry = db.getEntryById(entry_id, '*')
        }
        if (!entry || (effectiveProject !== undefined && entry.projectNumber !== effectiveProject)) {
            return {
                success: false,
                entryId: entry_id,
                error: `Entry ${String(entry_id)} not found`,
                code: 'RESOURCE_NOT_FOUND',
                category: 'resource',
                suggestion: 'Verify the entry ID and project number, then try again',
                recoverable: true,
            }
        }
        try {
            await vectorManager.addEntry(entry)
            return {
                success: true,
                entryId: entry_id,
            }
        } catch (err) {
            return {
                success: false,
                entryId: entry_id,
                error: sanitizeErrorMessageForResponse(
                    err instanceof Error ? err.message : 'Failed to generate or store embedding'
                ),
                code: 'VECTOR_INDEX_ERROR',
                category: 'internal',
                suggestion: 'Check vector index configuration and retry adding the entry.',
                recoverable: true,
            }
        }
    } catch (err) {
        return formatHandlerError(err)
    }
}

export function getVectorTools(context: ToolContext): ToolDefinition[] {
    return [
        {
            name: 'rebuild_vector_index',
            title: 'Rebuild Vector Index',
            description: '[REQUIRES ADMIN SCOPE] Rebuild the semantic search vector index from all existing entries',
            group: 'admin',
            inputSchema: RebuildVectorIndexSchemaMcp,
            outputSchema: RebuildVectorIndexOutputSchema,
            annotations: {
                readOnlyHint: false,
                destructiveHint: false,
                idempotentHint: false,
                openWorldHint: false,
            },
            handler: (params: unknown) => executeRebuildVectorIndex(params, context),
        },
        {
            name: 'add_to_vector_index',
            title: 'Add Entry to Vector Index',
            description: 'Add a specific entry to the semantic search vector index',
            group: 'admin',
            inputSchema: AddToVectorIndexSchemaMcp,
            outputSchema: AddToVectorIndexOutputSchema,
            annotations: {
                readOnlyHint: false,
                destructiveHint: false,
                idempotentHint: true,
                openWorldHint: false,
            },
            handler: (params: unknown) => executeAddToVectorIndex(params, context),
        },
    ];
}
