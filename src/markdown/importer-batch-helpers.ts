import type { IDatabaseAdapter } from '../database/core/interfaces.js'
import type { JournalEntry } from '../types/index.js'
import type { PendingRelationshipLink } from './import-relationships.js'
import { type FrontmatterAnchor } from './frontmatter.js'
import {
    validateImportedFileEntry,
    type ImportBatchAuthorCache,
    type ImportedVectorItem,
    type prefetchImportedEntriesById,
} from './importer-scope.js'
import type { ImportOptions, ImportResult, ParsedFile } from './importer.js'

type BatchUpdatePayload = Parameters<IDatabaseAdapter['updateEntries']>[0][number]

export interface PendingImportBatchUpdate {
    file: ParsedFile
    payload: BatchUpdatePayload
    fallbackProj: number | undefined
    validated: ReturnType<typeof validateImportedFileEntry>
}

export function mapImportedAnchors(
    anchors: FrontmatterAnchor[] | undefined
): { anchorPath: string; anchorType: string; status?: string }[] | undefined {
    return anchors?.map((anchor) => {
        if (typeof anchor === 'string') {
            return {
                anchorPath: anchor,
                anchorType: anchor.includes('#') ? 'symbol' : 'file',
            }
        }
        return {
            anchorPath: anchor.anchor_path,
            anchorType: anchor.anchor_type ?? (anchor.anchor_path.includes('#') ? 'symbol' : 'file'),
            ...(anchor.status !== undefined ? { status: anchor.status } : {}),
        }
    })
}

export type TryQueueBatchImportUpdateResult =
    | { queued: true }
    | { queued: false; validated?: ReturnType<typeof validateImportedFileEntry> }

export function tryQueueBatchImportUpdate(
    file: ParsedFile,
    db: IDatabaseAdapter,
    options: ImportOptions,
    prefetchedById: ReturnType<typeof prefetchImportedEntriesById>,
    batchAuthorCache: ImportBatchAuthorCache,
    queue: PendingImportBatchUpdate[]
): TryQueueBatchImportUpdateResult {
    const { metadata } = file
    if (metadata.mj_id === undefined) return { queued: false }
    const validated = validateImportedFileEntry(
        file,
        db,
        options,
        prefetchedById,
        batchAuthorCache
    )
    if (!validated.existing) return { queued: false, validated }

    const mappedAnchors = mapImportedAnchors(metadata.anchors)
    queue.push({
        file,
        validated,
        fallbackProj: validated.effectiveProjNum ?? validated.existing.projectNumber ?? undefined,
        payload: {
            id: metadata.mj_id,
            content: file.body,
            entryType: validated.rawEntryType,
            tags: metadata.tags,
            ...(validated.significanceType !== undefined && {
                significanceType: validated.significanceType,
            }),
            ...(validated.effectiveProjNum !== undefined && {
                projectNumber: validated.effectiveProjNum,
            }),
            ...(mappedAnchors !== undefined ? { anchors: mappedAnchors } : {}),
            workspaceId: validated.effectiveWsId,
        },
    })
    return { queued: true }
}

export function applyBatchImportUpdates(
    db: IDatabaseAdapter,
    pendingBatchUpdates: readonly PendingImportBatchUpdate[],
    result: ImportResult,
    idRemap: Map<number, number>,
    pendingLinks: PendingRelationshipLink[],
    vectorQueue: ImportedVectorItem[],
    upsertSingle: (
        file: ParsedFile,
        preValidated?: ReturnType<typeof validateImportedFileEntry>
    ) => {
        entry: JournalEntry
        entryId: number
        workspaceId: string | undefined
        projectNumber: number | undefined
    }
): void {
    // [INVARIANT] Delegate single-entry updates to upsertSingle; multi-entry batch errors rethrow the first error to roll back the enclosing transaction.
    if (pendingBatchUpdates.length === 1 && pendingBatchUpdates[0] !== undefined) {
        const single = pendingBatchUpdates[0]
        const outcome = upsertSingle(single.file, single.validated)
        if (single.file.metadata.mj_id !== undefined) {
            idRemap.set(single.file.metadata.mj_id, outcome.entryId)
        }
        pendingLinks.push({
            entryId: outcome.entryId,
            filename: single.file.filename,
            relationships: single.file.metadata.relationships,
            workspaceId: outcome.workspaceId,
            projectNumber: outcome.projectNumber,
        })
        vectorQueue.push({
            entryId: outcome.entryId,
            filename: single.file.filename,
            workspaceId: outcome.workspaceId,
            entry: outcome.entry,
        })
        return
    }
    if (pendingBatchUpdates.length <= 1) return

    const batchRes = db.updateEntries(pendingBatchUpdates.map((item) => item.payload))
    if (batchRes.errors.length > 0 && batchRes.errors[0] !== undefined) {
        throw batchRes.errors[0].error
    }
    const updatedById = new Map(batchRes.updated.map((entry) => [entry.id, entry]))
    for (const item of pendingBatchUpdates) {
        const entryId = item.payload.id
        const updated = updatedById.get(entryId)
        if (updated === undefined) {
            throw new Error(`Entry ${String(entryId)} could not be updated during import`)
        }
        result.updated++
        idRemap.set(entryId, entryId)
        const entryWsId = updated.workspaceId ?? item.payload.workspaceId
        const entryProjNum = updated.projectNumber ?? item.fallbackProj
        pendingLinks.push({
            entryId,
            filename: item.file.filename,
            relationships: item.file.metadata.relationships,
            workspaceId: entryWsId,
            projectNumber: entryProjNum,
        })
        vectorQueue.push({
            entryId,
            filename: item.file.filename,
            workspaceId: entryWsId,
            entry: updated,
        })
    }
}
