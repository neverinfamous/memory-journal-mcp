import type { z } from 'zod'
import type { JournalEntry, ToolContext } from '../../../types/index.js'
import { sendProgress } from '../../../utils/progress-utils.js'
import { sanitizeErrorMessageForResponse } from '../../../utils/error-helpers.js'
import { activeProjectRegistry, pairStoredScope } from '../../../utils/write-scope.js'
import { resolveWriteWorkspaceId } from '../write-workspace.js'
import type { BatchDeleteEntriesSchema } from './schemas.js'
import { canonicalTargetWorkspace, sameMoveWorkspace } from './update-scope-helpers.js'

type BatchDeleteInput = z.infer<typeof BatchDeleteEntriesSchema>

/** [INTENT] Vector cleanup is non-critical after a committed delete; surface failures as warnings. */
export function safeDeleteVectors(
    db: ToolContext['db'],
    ids: number[],
    vectorManager?: ToolContext['vectorManager']
): string[] {
    if (ids.length === 0) return []
    const warnings: string[] = []
    if (typeof db.deleteVectors === 'function') {
        if (typeof vectorManager?.markRemoved === 'function') {
            vectorManager.markRemoved(ids)
        }
        try {
            db.deleteVectors(ids)
            return warnings
        } catch (err) {
            warnings.push(
                sanitizeErrorMessageForResponse(
                    `Vector cleanup failed for ${String(ids.length)} entries: ${err instanceof Error ? err.message : String(err)}`
                )
            )
            return warnings
        }
    }
    for (const id of ids) {
        try {
            if (typeof vectorManager?.removeEntry === 'function') {
                vectorManager.removeEntry(id)
            } else if (typeof db.deleteVector === 'function') {
                db.deleteVector(id)
            }
        } catch (err) {
            warnings.push(
                sanitizeErrorMessageForResponse(
                    `Vector cleanup failed for entry ${String(id)}: ${err instanceof Error ? err.message : String(err)}`
                )
            )
        }
    }
    return warnings
}

export function vectorWarningField(warnings: string[]): { warning?: string } {
    return warnings.length > 0 ? { warning: warnings.join('; ') } : {}
}

interface MoveTargetMismatchInput {
    entry_id: number
    workspace_id?: string | undefined
    project_number?: number | null | undefined
    target_workspace_id: string
}

function isMoveTargetProjectMismatch(
    u: MoveTargetMismatchInput,
    rootWorkspaceId: string | undefined,
    rootProjectNumber: number | undefined,
    config: ToolContext['config'],
    registry: ReturnType<typeof activeProjectRegistry>,
    resolveEntry: (entryId: number) => JournalEntry | null | undefined
): boolean {
    const sourceWs = u.workspace_id ?? rootWorkspaceId
    const entry = resolveEntry(u.entry_id)
    const isWildcardSource = sourceWs?.trim() === '*'
    const isDefaultSource =
        sourceWs?.toLowerCase() === 'default' ||
        (sourceWs === undefined && entry?.workspaceId?.toLowerCase() === 'default')
    if (rootProjectNumber !== undefined) return entry?.projectNumber !== rootProjectNumber
    if (typeof u.project_number !== 'number') return false
    if (isWildcardSource) return entry?.projectNumber !== u.project_number

    const targetCanonical = canonicalTargetWorkspace(u.target_workspace_id, config)
    if (isDefaultSource) {
        const targetRegProj =
            targetCanonical !== undefined && registry !== undefined
                ? registry[targetCanonical]?.project_number
                : undefined
        if (targetRegProj === undefined || u.project_number !== targetRegProj) {
            return entry?.projectNumber !== u.project_number
        }
        return (
            entry?.projectNumber !== null &&
            entry?.projectNumber !== undefined &&
            entry.projectNumber > 0 &&
            entry.projectNumber !== u.project_number
        )
    }
    return (
        targetCanonical !== undefined &&
        sameMoveWorkspace(targetCanonical, entry?.workspaceId, registry) &&
        entry?.projectNumber !== null &&
        entry?.projectNumber !== undefined &&
        entry.projectNumber > 0 &&
        entry.projectNumber !== u.project_number &&
        (entry.workspaceId ?? '').toLowerCase() !== 'default'
    )
}

/**
 * Inherit root `project_number` for a batch create/update item only when the item omits
 * `workspace_id` or names the same workspace (including `'*'`, excluding `'default'`).
 */
export function inheritBatchProjectNumber(
    itemWorkspaceId: string | undefined,
    itemProjectNumber: number | null | undefined,
    rootWorkspaceId: string | undefined,
    rootProjectNumber: number | undefined
): number | null | undefined {
    if (itemProjectNumber !== undefined) return itemProjectNumber
    if (rootProjectNumber === undefined) return undefined
    if (itemWorkspaceId === undefined) return rootProjectNumber
    const normItem = itemWorkspaceId.trim().toLowerCase()
    if (normItem === 'default' || rootWorkspaceId === undefined) return undefined
    return normItem === rootWorkspaceId.trim().toLowerCase() ? rootProjectNumber : undefined
}

/**
 * [INVARIANT] `workspace_id: '*'` updates scoped by project_number may only touch
 * entries owned by that project; concrete-workspace updates reject conflicting existing projects
 * and validate unnumbered entries against the project registry.
 */
function isBatchUpdateItemMismatched(
    u: {
        entry_id: number
        workspace_id?: string | undefined
        project_number?: number | null | undefined
        target_workspace_id?: string | undefined
    },
    normRootWs: string | undefined,
    rootWorkspaceId: string | undefined,
    rootProjectNumber: number | undefined,
    config: ToolContext['config'],
    registry: ReturnType<typeof activeProjectRegistry>,
    resolveEntry: (entryId: number) => JournalEntry | null | undefined
): boolean {
    if (u.target_workspace_id !== undefined) {
        return isMoveTargetProjectMismatch(
            { ...u, target_workspace_id: u.target_workspace_id },
            rootWorkspaceId,
            rootProjectNumber,
            config,
            registry,
            resolveEntry
        )
    }
    if (normRootWs === '*' && rootProjectNumber !== undefined) {
        if (u.project_number !== undefined && u.project_number !== rootProjectNumber) return true
        return resolveEntry(u.entry_id)?.projectNumber !== rootProjectNumber
    }
    const rawWs = u.workspace_id ?? rootWorkspaceId
    const ws = rawWs?.trim() === '*' ? '*' : rawWs
    const pn = inheritBatchProjectNumber(
        u.workspace_id,
        u.project_number,
        normRootWs === '*' ? '*' : rootWorkspaceId,
        rootProjectNumber
    )
    if (pn === undefined || pn === null) return false
    const entry = resolveEntry(u.entry_id)
    if (entry === null || entry === undefined) return ws === '*'
    const existingWs = entry.workspaceId ?? ws
    if (entry.projectNumber !== undefined && entry.projectNumber !== null) {
        if (ws === '*' || existingWs?.toLowerCase() !== 'default') {
            return entry.projectNumber !== pn
        }
        pairStoredScope('default', pn, registry)
        return false
    }
    if (ws === '*') return true
    pairStoredScope(existingWs, pn, registry)
    return false
}

export function findWildcardProjectMismatches(
    db: ToolContext['db'],
    updates: readonly {
        entry_id: number
        workspace_id?: string | undefined
        project_number?: number | null | undefined
        target_workspace_id?: string | undefined
    }[],
    rootWorkspaceId: string | undefined,
    rootProjectNumber: number | undefined,
    config?: ToolContext['config'],
    prefetchedById?: ReadonlyMap<number, JournalEntry>
): number[] {
    const registry = activeProjectRegistry(config?.projectRegistry, config)
    const entriesById =
        prefetchedById ??
        (typeof db.getEntriesByIds === 'function'
            ? db.getEntriesByIds(
                  updates.map((u) => u.entry_id),
                  '*'
              )
            : undefined)
    const resolveEntry = (entryId: number): JournalEntry | null | undefined =>
        entriesById !== undefined ? entriesById.get(entryId) : db.getEntryById(entryId, '*')

    const mismatchedIds: number[] = []
    const normRootWs = rootWorkspaceId?.trim()
    for (const u of updates) {
        if (
            isBatchUpdateItemMismatched(
                u,
                normRootWs,
                rootWorkspaceId,
                rootProjectNumber,
                config,
                registry,
                resolveEntry
            )
        ) {
            mismatchedIds.push(u.entry_id)
        }
    }
    return mismatchedIds
}

function buildBatchDeleteNotFoundAbort(
    missing: number[],
    permanent: boolean
): Record<string, unknown> {
    return {
        success: false,
        error: `Batch delete aborted because entries were not found: ${missing.join(', ')}. No rows were deleted.`,
        code: 'RESOURCE_NOT_FOUND',
        category: 'resource',
        recoverable: false,
        suggestion: 'Verify the entry identifiers and try again',
        notFound: missing,
        permanent,
    }
}

function buildBatchDeletePartialFailure(
    deleted: number[],
    notFound: number[],
    errors: { id: number; error: Error }[],
    permanent: boolean,
    vectorWarnings: string[] = []
): Record<string, unknown> {
    return {
        success: false,
        error: `Batch delete partially failed: ${String(notFound.length + errors.length)} failed`,
        code: 'AGGREGATE_ERROR',
        category: 'internal',
        suggestion: 'Inspect aggregated_errors and retry only the failed or missing entry IDs.',
        recoverable: false,
        count: deleted.length,
        deleted,
        notFound,
        permanent,
        ...vectorWarningField(vectorWarnings),
        aggregated_errors: [
            ...notFound.map((id) => ({ message: `Entry ${String(id)} not found` })),
            ...errors.map((entry) => ({
                message: sanitizeErrorMessageForResponse(
                    `Entry ${String(entry.id)} failed to delete: ${entry.error.message}`
                ),
            })),
        ],
    }
}

function groupUnscopedBatchDeleteIds(
    db: ToolContext['db'],
    entryIds: number[]
): { missing: number[]; groups: Map<string, number[]> } {
    const missing: number[] = []
    const groups = new Map<string, number[]>()
    const prefetched =
        typeof db.getEntriesByIdsIncludeDeleted === 'function'
            ? db.getEntriesByIdsIncludeDeleted(entryIds, '*')
            : undefined
    for (const id of entryIds) {
        const existing =
            prefetched !== undefined ? prefetched.get(id) : db.getEntryByIdIncludeDeleted(id, '*')
        const entryWorkspace = existing?.workspaceId
        if (
            existing === null ||
            existing === undefined ||
            entryWorkspace === undefined ||
            entryWorkspace.length === 0
        ) {
            missing.push(id)
            continue
        }
        const bucket = groups.get(entryWorkspace)
        if (bucket === undefined) groups.set(entryWorkspace, [id])
        else bucket.push(id)
    }
    return { missing, groups }
}

// [INVARIANT] Unscoped deletes run sequentially per workspace group (not one cross-workspace tx); later failures leave earlier groups committed.
async function runUnscopedBatchDelete(
    context: ToolContext,
    input: BatchDeleteInput
): Promise<Record<string, unknown>> {
    const { db, vectorManager, progress } = context
    const { missing, groups } = groupUnscopedBatchDeleteIds(db, input.entry_ids)
    if (missing.length > 0) {
        return buildBatchDeleteNotFoundAbort(missing, input.permanent)
    }

    await sendProgress(progress, 0, 2, 'Deleting entries...')
    const deleted: number[] = []
    const notFound: number[] = []
    const errors: { id: number; error: Error }[] = []
    const vectorWarnings: string[] = []

    for (const [groupWorkspace, ids] of groups) {
        let groupResult: { deleted: number[]; notFound: number[]; errors: { id: number; error: Error }[] }
        try {
            groupResult = db.deleteEntries(ids, input.permanent, groupWorkspace)
        } catch (err) {
            const message = sanitizeErrorMessageForResponse(
                err instanceof Error ? err.message : String(err)
            )
            return {
                success: false,
                error: `Batch delete stopped after a committed delete: ${message}`,
                code: 'INTERNAL_ERROR',
                category: 'internal',
                suggestion: 'Inspect remaining entry IDs and retry the batch delete.',
                recoverable: false,
                count: deleted.length,
                deleted,
                notFound,
                permanent: input.permanent,
                ...vectorWarningField(vectorWarnings),
            }
        }
        deleted.push(...groupResult.deleted)
        notFound.push(...groupResult.notFound)
        errors.push(...groupResult.errors)
        vectorWarnings.push(...safeDeleteVectors(db, groupResult.deleted, vectorManager))
    }

    await sendProgress(progress, 2, 2, 'Batch delete complete')
    if (errors.length > 0 || notFound.length > 0) {
        return buildBatchDeletePartialFailure(
            deleted,
            notFound,
            errors,
            input.permanent,
            vectorWarnings
        )
    }
    return {
        success: true,
        count: deleted.length,
        deleted,
        notFound,
        permanent: input.permanent,
        ...vectorWarningField(vectorWarnings),
    }
}

async function runScopedBatchDelete(
    context: ToolContext,
    input: BatchDeleteInput
): Promise<Record<string, unknown>> {
    const { db, vectorManager, progress } = context
    const wsId =
        input.workspace_id?.trim() === '*'
            ? '*'
            : resolveWriteWorkspaceId(input.workspace_id, input.project_number, context.config)
    const prefetched =
        typeof db.getEntriesByIdsIncludeDeleted === 'function'
            ? db.getEntriesByIdsIncludeDeleted(input.entry_ids, wsId)
            : undefined
    const missingBeforeDelete: number[] = []
    for (const id of input.entry_ids) {
        const existing =
            prefetched !== undefined ? prefetched.get(id) : db.getEntryByIdIncludeDeleted(id, wsId)
        if (
            existing === null ||
            existing === undefined ||
            (input.project_number !== undefined && existing.projectNumber !== input.project_number)
        ) {
            missingBeforeDelete.push(id)
        }
    }
    if (missingBeforeDelete.length > 0) {
        return buildBatchDeleteNotFoundAbort(missingBeforeDelete, input.permanent)
    }

    await sendProgress(progress, 0, 2, 'Deleting entries...')
    const { deleted, notFound, errors } = db.deleteEntries(input.entry_ids, input.permanent, wsId)
    await sendProgress(progress, 1, 2, `Deleted ${String(deleted.length)} entries...`)

    const vectorWarnings = deleted.length > 0 ? safeDeleteVectors(db, deleted, vectorManager) : []
    await sendProgress(progress, 2, 2, 'Batch delete complete')

    if (errors.length > 0 || notFound.length > 0) {
        return buildBatchDeletePartialFailure(
            deleted,
            notFound,
            errors,
            input.permanent,
            vectorWarnings
        )
    }
    return {
        success: true,
        count: deleted.length,
        deleted,
        notFound,
        permanent: input.permanent,
        ...vectorWarningField(vectorWarnings),
    }
}

/** Validate target existence/scope and execute `batch_delete_entries`. */
export async function executeBatchDeleteEntries(
    context: ToolContext,
    input: BatchDeleteInput
): Promise<Record<string, unknown>> {
    if (input.workspace_id === undefined && input.project_number === undefined) {
        return await runUnscopedBatchDelete(context, input)
    }
    return await runScopedBatchDelete(context, input)
}
