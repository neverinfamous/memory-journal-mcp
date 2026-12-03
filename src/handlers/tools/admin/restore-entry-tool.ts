import { z } from 'zod'
import type { ErrorResponse } from '../../../types/error-types.js'
import type { ToolDefinition, ToolContext } from '../../../types/index.js'
import { formatHandlerError } from '../../../utils/error-helpers.js'
import { isRecord } from '../../../utils/type-guards.js'
import { getRequestContext } from '../../../utils/request-context.js'
import { autoIndexEntry } from '../../../utils/vector-index-helpers.js'
import { resolveWorkspaceId } from '../../../utils/workspace-resolver.js'
import { ErrorFieldsMixin } from '../error-fields-mixin.js'
import { coerceIntString, relaxedNumber, StrictWorkspaceIdSchema } from '../schemas.js'

/**
 * [INVARIANT] When a caller supplies project_number, the target entry must belong to that
 * project regardless of workspace_id (H4). Missing entries are treated as mismatches.
 */
export function projectOwnershipMismatch(
    projectNumber: number | undefined,
    entryProject: number | null | undefined
): boolean {
    return projectNumber !== undefined && entryProject !== projectNumber
}

function normalizeRestoreEntryParams(val: unknown): unknown {
    if (getRequestContext()?.agentHealing === false) return val
    if (!isRecord(val)) return val
    const obj: Record<string, unknown> = { ...val }
    if ('id' in obj) {
        const canonical = obj['entry_id']
        const alias = obj['id']
        if (canonical === undefined) {
            obj['entry_id'] = alias
            Reflect.deleteProperty(obj, 'id')
        } else if (alias === undefined || coerceIntString(canonical) === coerceIntString(alias)) {
            Reflect.deleteProperty(obj, 'id')
        }
    }
    return obj
}

const RestoreEntryStrictSchema = z.preprocess(
    normalizeRestoreEntryParams,
    z
        .object({
            entry_id: z.preprocess(coerceIntString, z.number().int().positive()),
            project_number: z.preprocess(coerceIntString, z.number().int().positive()).optional(),
            workspace_id: StrictWorkspaceIdSchema.optional(),
        })
        .strict()
)

const RestoreEntryInputSchemaMcp = z.preprocess(
    (val: unknown) => {
        if (getRequestContext()?.agentHealing === false) return val
        if (isRecord(val) && val['id'] !== undefined && val['entry_id'] === undefined) {
            return { ...val, entry_id: val['id'] }
        }
        return val
    },
    z
        .object({
            entry_id: relaxedNumber().optional(),
            project_number: relaxedNumber().optional(),
            workspace_id: z.string().optional(),
        })
        .loose()
)

const RestoreEntryOutputSchema = z
    .object({
        success: z.boolean().optional(),
        entryId: z.number().optional(),
        indexStatus: z.string().optional(),
        warning: z.string().optional(),
        error: z.string().optional(),
    })
    .extend(ErrorFieldsMixin.shape)

async function executeRestoreEntry(
    params: unknown,
    context: ToolContext
): Promise<Record<string, unknown> | ErrorResponse> {
    const { db, vectorManager } = context
    try {
        const { entry_id, project_number, workspace_id } = RestoreEntryStrictSchema.parse(params)
        let wsId = resolveWorkspaceId(workspace_id, project_number, context.config)
        if (workspace_id === undefined && project_number === undefined) {
            const existingByPk = db.getEntryByIdIncludeDeleted(entry_id, '*')
            if (existingByPk?.workspaceId !== undefined) {
                wsId = existingByPk.workspaceId
            }
        }
        if (project_number !== undefined) {
            const scoped = db.getEntryByIdIncludeDeleted(entry_id, '*')
            if (projectOwnershipMismatch(project_number, scoped?.projectNumber)) {
                return {
                    success: false,
                    entryId: entry_id,
                    error: `Entry ${String(entry_id)} not found or not deleted`,
                    code: 'RESOURCE_NOT_FOUND',
                    category: 'resource',
                    suggestion: 'Verify the entry ID and project number',
                    recoverable: true,
                }
            }
        }
        const success = db.restoreEntry(entry_id, wsId)
        if (!success) {
            return {
                success: false,
                entryId: entry_id,
                error: `Entry ${String(entry_id)} not found or not deleted`,
                code: 'RESOURCE_NOT_FOUND',
                category: 'resource',
                suggestion: 'Verify the entry ID',
                recoverable: true,
            }
        }
        // [SIDE-EFFECT] M4: soft-delete removed the vector; re-index on restore.
        let indexStatus = 'skipped'
        if (vectorManager !== undefined) {
            const restored = db.getEntryById(entry_id, wsId)
            indexStatus = await autoIndexEntry(
                vectorManager,
                db,
                restored ?? entry_id,
                restored?.workspaceId ?? wsId
            )
        }
        return {
            success,
            entryId: entry_id,
            indexStatus,
            ...(indexStatus === 'failed'
                ? { warning: 'Entry restored, but vector re-indexing failed.' }
                : {}),
        }
    } catch (err) {
        return formatHandlerError(err)
    }
}

/** Build the `restore_entry` admin tool (extracted from `admin/core-tools.ts`, Appendix A). */
export function createRestoreEntryTool(context: ToolContext): ToolDefinition {
    return {
        name: 'restore_entry',
        title: 'Restore Entry',
        description: 'Restore a soft-deleted journal entry.',
        group: 'admin',
        inputSchema: RestoreEntryInputSchemaMcp,
        outputSchema: RestoreEntryOutputSchema,
        annotations: {
            readOnlyHint: false,
            destructiveHint: false,
            idempotentHint: false,
            openWorldHint: false,
        },
        handler: (params: unknown) => executeRestoreEntry(params, context),
    }
}
