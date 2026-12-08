/**
 * Extracted `unlink_entries` handler and tool definition for the `relationships` tool group.
 */

import type { ToolDefinition, ToolContext } from '../../types/index.js'
import { formatHandlerError } from '../../utils/error-helpers.js'
import { ResourceNotFoundError, ValidationError } from '../../types/errors.js'
import { resolveWriteWorkspaceId } from './write-workspace.js'
import { normalizeUnlinkEntriesInput } from './relationship-normalizers.js'
import {
    UnlinkEntriesSchema,
    UnlinkEntriesSchemaMcp,
    UnlinkEntriesOutputSchema,
} from './relationship-schemas.js'

type UnlinkEntriesInput = ReturnType<typeof UnlinkEntriesSchema.parse>

function validateUnlinkTargets(
    db: ToolContext['db'],
    input: UnlinkEntriesInput,
    wsId: string
): Record<string, unknown> | undefined {
    if (input.from_entry_id === input.to_entry_id) {
        return {
            ...formatHandlerError(new ValidationError('Cannot unlink an entry from itself')),
            success: false,
        }
    }
    let fromEntry: ReturnType<ToolContext['db']['getEntryById']>
    let toEntry: ReturnType<ToolContext['db']['getEntryById']>
    if (typeof db.getEntriesByIds === 'function') {
        const fetched = db.getEntriesByIds([input.from_entry_id, input.to_entry_id], wsId)
        fromEntry = fetched.get(input.from_entry_id) ?? null
        toEntry = fetched.get(input.to_entry_id) ?? null
    } else {
        fromEntry = db.getEntryById(input.from_entry_id, wsId)
        toEntry = db.getEntryById(input.to_entry_id, wsId)
    }
    if (!fromEntry || fromEntry.deletedAt) {
        return {
            ...formatHandlerError(
                new ResourceNotFoundError('Entry', String(input.from_entry_id))
            ),
            success: false,
        }
    }
    if (!toEntry || toEntry.deletedAt) {
        return {
            ...formatHandlerError(new ResourceNotFoundError('Entry', String(input.to_entry_id))),
            success: false,
        }
    }
    if (fromEntry.workspaceId !== toEntry.workspaceId) {
        return {
            ...formatHandlerError(
                new ValidationError('Cannot unlink entries that belong to different workspaces')
            ),
            success: false,
        }
    }
    if (
        input.project_number !== undefined &&
        (fromEntry.projectNumber !== input.project_number ||
            toEntry.projectNumber !== input.project_number)
    ) {
        const foreignId =
            fromEntry.projectNumber !== input.project_number
                ? input.from_entry_id
                : input.to_entry_id
        return {
            ...formatHandlerError(new ResourceNotFoundError('Entry', String(foreignId))),
            success: false,
        }
    }
    return undefined
}

export function executeUnlinkEntries(
    params: unknown,
    context: ToolContext
): Record<string, unknown> {
    const { db } = context
    try {
        const input = UnlinkEntriesSchema.parse(normalizeUnlinkEntriesInput(params ?? {}))
        const wsId = resolveWriteWorkspaceId(
            input.workspace_id,
            input.project_number,
            context.config
        )
        const targetError = validateUnlinkTargets(db, input, wsId)
        if (targetError !== undefined) return targetError

        if (typeof db.unlinkEntries !== 'function') {
            return {
                ...formatHandlerError(
                    new ValidationError('unlinkEntries is not supported by this database adapter')
                ),
                success: false,
            }
        }
        const { deletedCount } = db.unlinkEntries(
            input.from_entry_id,
            input.to_entry_id,
            input.relationship_type,
            wsId
        )
        const deleted = deletedCount > 0
        const typeSuffix =
            input.relationship_type !== undefined ? ` (${input.relationship_type})` : ''
        return {
            success: true,
            deleted,
            deleted_count: deletedCount,
            message: deleted
                ? `Unlinked ${String(deletedCount)} relationship(s) ${String(input.from_entry_id)} → ${String(input.to_entry_id)}${typeSuffix}`
                : 'No matching relationship found',
        }
    } catch (error) {
        return { ...formatHandlerError(error) }
    }
}

export function createUnlinkEntriesToolDefinition(context: ToolContext): ToolDefinition {
    return {
        name: 'unlink_entries',
        title: 'Unlink Entries',
        description:
            'Remove a directed relationship (or all directed relationships when relationship_type is omitted) between two journal entries',
        group: 'relationships',
        inputSchema: UnlinkEntriesSchemaMcp,
        outputSchema: UnlinkEntriesOutputSchema,
        annotations: {
            readOnlyHint: false,
            destructiveHint: true,
            idempotentHint: true,
            openWorldHint: false,
        },
        handler: (params: unknown) => executeUnlinkEntries(params, context),
    }
}
