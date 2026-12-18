/**
 * `unlink_entries` handler and tool definition for the `relationships` tool group.
 */

import type { ToolDefinition, ToolContext } from '../../types/index.js'
import { formatHandlerError } from '../../utils/error-helpers.js'
import { ResourceNotFoundError, ValidationError } from '../../types/errors.js'
import { sameWorkspaceScope } from '../../utils/workspace-registry-match.js'
import { activeProjectRegistry, pairStoredScope } from '../../utils/write-scope.js'
import { resolveWriteWorkspaceId } from './write-workspace.js'
import { normalizeUnlinkEntriesInput } from './relationship-normalizers.js'
import { DESTRUCTIVE_IDEMPOTENT } from '../../utils/annotations.js'
import {
    UnlinkEntriesSchema,
    UnlinkEntriesSchemaMcp,
    UnlinkEntriesOutputSchema,
} from './relationship-schemas.js'

type UnlinkEntriesInput = ReturnType<typeof UnlinkEntriesSchema.parse>

export function resolveTargetWriteScope(
    input: { target_workspace_id?: string | undefined; target_project_number?: number | undefined },
    config: ToolContext['config']
): string | undefined {
    if (input.target_project_number !== undefined && input.target_workspace_id === undefined) {
        throw new ValidationError(
            'target_project_number requires an explicit target_workspace_id.'
        )
    }
    if (input.target_workspace_id === undefined) return undefined
    if (input.target_workspace_id.trim() === '*') {
        throw new ValidationError(
            "target_workspace_id '*' is a read-only wildcard and cannot be used for write operations. Specify a concrete target_workspace_id."
        )
    }
    const targetWsId = resolveWriteWorkspaceId(
        input.target_workspace_id,
        input.target_project_number,
        config
    )
    if (input.target_project_number !== undefined) {
        pairStoredScope(
            targetWsId,
            input.target_project_number,
            activeProjectRegistry(config?.projectRegistry, config)
        )
    }
    return targetWsId
}

/**
 * [INVARIANT] Real `SqliteAdapter` (and `DatabaseAdapterProxy`) instances perform atomic
 * dual-endpoint verification inside `runImmediateWriteTx` (`verifyScopedEndpoints`), so pre-tx
 * full-row + tag hydration (`getEntriesByIds` / `getEntryById`) is skipped unless running
 * against a lightweight unit-test mock adapter.
 */
export function hasNativeEndpointVerification(db: ToolContext['db']): boolean {
    return (
        typeof db.executeInTransaction === 'function' &&
        typeof db.isTeamRbacActive === 'function'
    )
}

function validateUnlinkTargets(
    db: ToolContext['db'],
    input: UnlinkEntriesInput,
    wsId: string,
    targetWsId: string | undefined,
    expectedTargetProject: number | undefined
): Record<string, unknown> | undefined {
    if (input.from_entry_id === input.to_entry_id) {
        return {
            ...formatHandlerError(new ValidationError('Cannot unlink an entry from itself')),
            success: false,
        }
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
    if (targetWsId === undefined && fromEntry.workspaceId !== toEntry.workspaceId) {
        return {
            ...formatHandlerError(
                new ValidationError('Cannot unlink entries that belong to different workspaces')
            ),
            success: false,
        }
    }
    if (input.project_number !== undefined && fromEntry.projectNumber !== input.project_number) {
        return {
            ...formatHandlerError(new ResourceNotFoundError('Entry', String(input.from_entry_id))),
            success: false,
        }
    }
    if (expectedTargetProject !== undefined && toEntry.projectNumber !== expectedTargetProject) {
        return {
            ...formatHandlerError(new ResourceNotFoundError('Entry', String(input.to_entry_id))),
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
        const targetError = validateUnlinkTargets(
            db,
            input,
            wsId,
            targetWsId,
            expectedTargetProject
        )
        if (targetError !== undefined) return targetError

        if (typeof db.unlinkEntries !== 'function') {
            return {
                ...formatHandlerError(
                    new ValidationError('unlinkEntries is not supported by this database adapter')
                ),
                success: false,
            }
        }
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
        const { deletedCount } = db.unlinkEntries(
            input.from_entry_id,
            input.to_entry_id,
            input.relationship_type,
            wsId,
            endpointScope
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
        annotations: DESTRUCTIVE_IDEMPOTENT,
        handler: (params: unknown) => executeUnlinkEntries(params, context),
    }
}
