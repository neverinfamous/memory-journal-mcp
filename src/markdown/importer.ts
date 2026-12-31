/**
 * memory-journal-mcp — Markdown Importer
 *
 * Reads frontmattered `.md` files from a directory and upserts them
 * into the journal database. Supports create, update, tag reconciliation,
 * relationship linking, and dry-run mode.
 */

import * as fsPromises from 'node:fs/promises'
import type { IDatabaseAdapter } from '../database/core/interfaces.js'
import type { VectorSearchManager } from '../vector/vector-search-manager/index.js'
import type { JournalEntry, ToolHandlerConfig } from '../types/index.js'
import { ValidationError } from '../types/errors.js'
import {
    applyImportedRelationshipBatch,
    validateDryRunRelationships,
    type PendingRelationshipLink,
} from './import-relationships.js'
import { type FrontmatterAnchor } from './frontmatter.js'
import { logger } from '../utils/logger.js'
import { readAndParseMarkdownFile } from './import-file-reader.js'
import {
    assertSafeDirectoryPathAsync,
    sanitizeAuthor,
} from '../utils/security-utils.js'
import {
    applyBatchImportUpdates,
    mapImportedAnchors,
    tryQueueBatchImportUpdate,
    type PendingImportBatchUpdate,
} from './importer-batch-helpers.js'
import {
    createImportBatchAuthorCache,
    indexImportedEntries,
    prefetchImportedEntriesById,
    readMarkdownFilesParallel,
    resolveCanonicalImportAuthorCached,
    validateImportedFileEntry,
    type ImportBatchAuthorCache,
    type ImportedVectorItem,
} from './importer-scope.js'

const MAX_IMPORT_DIR_ENTRIES = 10_000

/** Options for the import operation */
export interface ImportOptions {
    /** Parse and validate without writing to database */
    dry_run?: boolean
    /** Maximum files to process */
    limit?: number
    /** Author name for new entries and ownership checks on updates (team journal) */
    author?: string
    /** Whether newly created entries are marked personal (pass false for team imports) */
    isPersonal?: boolean
    /** Associate imported entries with a specific GitHub project number */
    project_number?: number
    /** Workspace isolation identifier */
    workspaceId?: string
    /** Handler config (registry/session defaults) threaded into project resolution */
    config?: ToolHandlerConfig
    /** Enforce strict team ownership rules (e.g., block non-admins from overwriting NULL-authored rows) */
    enforceStrictTeamOwnership?: boolean
    /** Allow authenticated team admins to override entry author ownership during import */
    allowAdminAuthorOverride?: boolean
}

/** Result of an import operation */
export interface ImportResult {
    success: boolean
    created: number
    updated: number
    skipped: number
    relationshipsLinked: number
    vectorsIndexed: number
    errors: { file: string; error: string }[]
    dry_run: boolean
}

export interface ParsedFile {
    filename: string
    body: string
    metadata: {
        mj_id?: number | undefined
        entry_type?: string | undefined
        author?: string | undefined
        tags?: string[] | undefined
        timestamp?: string | undefined
        significance?: string | undefined
        workspace_id?: string | undefined
        project_number?: number | undefined
        relationships?: { type: string; target_id: number }[] | undefined
        anchors?: FrontmatterAnchor[] | undefined
    }
}
const NUMERIC_FILENAME_COLLATOR = new Intl.Collator(undefined, { numeric: true })

export async function importMarkdownEntries(
    sourceDir: string,
    db: IDatabaseAdapter,
    options: ImportOptions = {},
    vectorManager: VectorSearchManager | undefined,
    allowedRoots: string[]
): Promise<ImportResult> {
    const { dry_run = false, limit = 100 } = options
    if (!Number.isSafeInteger(limit) || limit < 0) {
        throw new ValidationError(`Invalid import limit: ${String(limit)}. Must be a non-negative safe integer.`)
    }

    await assertSafeDirectoryPathAsync(sourceDir, allowedRoots)
    const pinnedSourceDir = await fsPromises.realpath(sourceDir)
    await assertSafeDirectoryPathAsync(pinnedSourceDir, allowedRoots)

    const allMdFiles: string[] = []
    let scannedEntries = 0
    const dir = await fsPromises.opendir(pinnedSourceDir)
    try {
        for await (const dirent of dir) {
            if (++scannedEntries > MAX_IMPORT_DIR_ENTRIES) break
            if (dirent.isFile() && /\.md$/i.test(dirent.name)) {
                allMdFiles.push(dirent.name)
                if (allMdFiles.length >= MAX_IMPORT_DIR_ENTRIES) break
            }
        }
    } finally {
        if (typeof dir.close === 'function') {
            await dir.close().catch((err: unknown) => {
                logger.debug('Failed to close import directory handle', {
                    module: 'MarkdownImport',
                    error: err instanceof Error ? err.message : String(err),
                })
            })
        }
    }
    const safeLimit = Math.min(limit, MAX_IMPORT_DIR_ENTRIES)
    allMdFiles.sort((a, b) => NUMERIC_FILENAME_COLLATOR.compare(a, b))
    const mdFiles = allMdFiles.slice(0, safeLimit)

    const result: ImportResult = {
        success: true,
        created: 0,
        updated: 0,
        skipped: 0,
        relationshipsLinked: 0,
        vectorsIndexed: 0,
        errors: [],
        dry_run,
    }

    const verifyPinnedSourceDir = async (): Promise<void> => {
        if ((await fsPromises.realpath(pinnedSourceDir)) !== pinnedSourceDir) {
            throw new Error(`Import directory symlink changed during batch: ${pinnedSourceDir}`)
        }
    }

    const {
        parsedFiles,
        skipped: readSkipped,
        errors: readErrors,
    } = await readMarkdownFilesParallel(
        mdFiles,
        (filename) => readAndParseMarkdownFile(pinnedSourceDir, filename),
        verifyPinnedSourceDir,
        verifyPinnedSourceDir
    )
    result.skipped += readSkipped
    if (readErrors.length > 0) {
        result.errors.push(...readErrors)
        result.success = false
    }

    const batchResult = await processImportBatch(parsedFiles, db, options, vectorManager)
    result.success = result.success && batchResult.success
    result.created += batchResult.created
    result.updated += batchResult.updated
    result.skipped += batchResult.skipped
    result.relationshipsLinked += batchResult.relationshipsLinked
    result.vectorsIndexed += batchResult.vectorsIndexed
    result.errors.push(...batchResult.errors)

    return result
}

function runDryRunImportValidation(
    files: ParsedFile[],
    db: IDatabaseAdapter,
    options: ImportOptions,
    prefetchedById: ReturnType<typeof prefetchImportedEntriesById>,
    batchAuthorCache: ImportBatchAuthorCache,
    result: ImportResult
): void {
    const inBatchScopes = new Map<number, { workspaceId: string; projectNumber?: number | null }>()
    const pendingLinks: PendingRelationshipLink[] = []
    for (let idx = 0; idx < files.length; idx++) {
        const file = files[idx]
        if (file === undefined) continue
        const { effectiveWsId, effectiveProjNum, existing } = validateImportedFileEntry(
            file,
            db,
            options,
            prefetchedById,
            batchAuthorCache
        )
        if (existing) {
            result.updated++
        } else {
            result.created++
        }
        const storedProj = effectiveProjNum ?? existing?.projectNumber ?? undefined
        if (file.metadata.mj_id !== undefined) {
            const ws = effectiveWsId ?? 'default'
            const prevScope = inBatchScopes.get(file.metadata.mj_id)
            if (
                prevScope !== undefined &&
                (prevScope.workspaceId !== ws || prevScope.projectNumber !== storedProj)
            ) {
                throw new ValidationError(
                    `Duplicate mj_id ${String(file.metadata.mj_id)} in dry-run batch with conflicting scope`
                )
            }
            inBatchScopes.set(file.metadata.mj_id, {
                workspaceId: ws,
                ...(storedProj !== undefined ? { projectNumber: storedProj } : {}),
            })
        }
        if (file.metadata.relationships !== undefined && file.metadata.relationships.length > 0) {
            pendingLinks.push({
                entryId: file.metadata.mj_id ?? -(idx + 1),
                filename: file.filename,
                relationships: file.metadata.relationships,
                workspaceId: effectiveWsId,
                projectNumber: storedProj,
            })
        }
    }
    validateDryRunRelationships(db, pendingLinks, inBatchScopes, result)
}

function upsertParsedFile(
    file: ParsedFile,
    db: IDatabaseAdapter,
    options: ImportOptions,
    result: ImportResult,
    prefetchedById?: ReturnType<typeof prefetchImportedEntriesById>,
    batchAuthorCache?: ImportBatchAuthorCache,
    preValidated?: ReturnType<typeof validateImportedFileEntry>
): { entry: JournalEntry; entryId: number; workspaceId: string | undefined; projectNumber: number | undefined } {
    const { body, metadata } = file
    const { author } = options
    const { effectiveWsId, effectiveProjNum, rawEntryType, significanceType, existing } =
        preValidated ?? validateImportedFileEntry(file, db, options, prefetchedById, batchAuthorCache)
    const mappedAnchors = mapImportedAnchors(metadata.anchors)

    if (existing && metadata.mj_id !== undefined) {
        const updated = db.updateEntry(metadata.mj_id, {
            content: body,
            entryType: rawEntryType,
            tags: metadata.tags,
            ...(significanceType !== undefined && { significanceType }),
            ...(effectiveProjNum !== undefined && { projectNumber: effectiveProjNum }),
            ...(mappedAnchors !== undefined ? { anchors: mappedAnchors } : {}),
            workspaceId: effectiveWsId,
        })
        if (updated === null) {
            throw new Error(`Entry ${String(metadata.mj_id)} could not be updated during import`)
        }
        result.updated++
        // [INTENT] Use the stored (canonical) workspace for relationship linking and vector indexing.
        return {
            entry: updated,
            entryId: metadata.mj_id,
            workspaceId: updated.workspaceId ?? effectiveWsId,
            projectNumber: updated.projectNumber ?? effectiveProjNum ?? existing.projectNumber ?? undefined,
        }
    }

    const canonicalOptionAuthor = resolveCanonicalImportAuthorCached(
        db,
        author,
        effectiveWsId,
        batchAuthorCache
    )
    const sanitizedMetadataAuthor =
        metadata.author !== undefined ? sanitizeAuthor(metadata.author).trim() : undefined
    const resolvedAuthor =
        canonicalOptionAuthor ??
        (sanitizedMetadataAuthor !== undefined && sanitizedMetadataAuthor.length > 0
            ? sanitizedMetadataAuthor
            : undefined)
    const newEntry = db.createEntry({
        content: body,
        entryType: rawEntryType ?? 'personal_reflection',
        tags: metadata.tags,
        ...(options.isPersonal !== undefined ? { isPersonal: options.isPersonal } : {}),
        ...(metadata.timestamp !== undefined && { timestamp: metadata.timestamp }),
        ...(significanceType !== undefined && { significanceType }),
        ...(resolvedAuthor !== undefined && { author: resolvedAuthor }),
        ...(effectiveProjNum !== undefined && { projectNumber: effectiveProjNum }),
        ...(mappedAnchors !== undefined ? { anchors: mappedAnchors } : {}),
        workspaceId: effectiveWsId,
    })
    result.created++
    return {
        entry: newEntry,
        entryId: newEntry.id,
        workspaceId: newEntry.workspaceId ?? effectiveWsId,
        projectNumber: newEntry.projectNumber ?? effectiveProjNum,
    }
}

// [INVARIANT] Three-phase write order: creates/unbatched updates populate idRemap first, applyBatchImportUpdates flushes queued updates next, and applyImportedRelationshipBatch runs last so cross-file and forward mj_id links resolve against the full idRemap.
function runImportWriteTransaction(
    files: ParsedFile[],
    db: IDatabaseAdapter,
    options: ImportOptions,
    prefetchedById: ReturnType<typeof prefetchImportedEntriesById>,
    batchAuthorCache: ImportBatchAuthorCache,
    vectorQueue: ImportedVectorItem[],
    result: ImportResult
): void {
    const idRemap = new Map<number, number>()
    const pendingLinks: PendingRelationshipLink[] = []
    const pendingBatchUpdates: PendingImportBatchUpdate[] = []
    const canBatchUpdates = typeof db.updateEntries === 'function'

    for (const file of files) {
        const { filename, metadata } = file
        let preValidated: ReturnType<typeof validateImportedFileEntry> | undefined
        if (canBatchUpdates) {
            const queueResult = tryQueueBatchImportUpdate(
                file,
                db,
                options,
                prefetchedById,
                batchAuthorCache,
                pendingBatchUpdates
            )
            if (queueResult.queued) continue
            preValidated = queueResult.validated
        }
        const outcome = upsertParsedFile(
            file,
            db,
            options,
            result,
            prefetchedById,
            batchAuthorCache,
            preValidated
        )
        if (metadata.mj_id !== undefined) {
            idRemap.set(metadata.mj_id, outcome.entryId)
        }
        pendingLinks.push({
            entryId: outcome.entryId,
            filename,
            relationships: metadata.relationships,
            workspaceId: outcome.workspaceId,
            projectNumber: outcome.projectNumber,
        })
        vectorQueue.push({
            entryId: outcome.entryId,
            filename,
            workspaceId: outcome.workspaceId,
            entry: outcome.entry,
        })
    }

    applyBatchImportUpdates(
        db,
        pendingBatchUpdates,
        result,
        idRemap,
        pendingLinks,
        vectorQueue,
        (file, preValidated) =>
            upsertParsedFile(file, db, options, result, prefetchedById, batchAuthorCache, preValidated)
    )
    applyImportedRelationshipBatch(db, pendingLinks, idRemap, result)
}

/**
 * Process a batch of parsed markdown files and upsert them into the database.
 */
export async function processImportBatch(
    parsedFiles: ParsedFile[],
    db: IDatabaseAdapter,
    options: ImportOptions = {},
    vectorManager: VectorSearchManager | undefined
): Promise<ImportResult> {
    const { dry_run = false, limit } = options
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 0)) {
        throw new ValidationError(`Invalid import limit: ${String(limit)}. Must be a non-negative safe integer.`)
    }
    const effectiveLimit =
        limit === undefined ? MAX_IMPORT_DIR_ENTRIES : Math.min(limit, MAX_IMPORT_DIR_ENTRIES)
    // [BOUNDARY] Direct callers (e.g. team import) bypass the directory scan, so enforce limit here too.
    const files = parsedFiles.slice(0, effectiveLimit)

    const result: ImportResult = {
        success: true,
        created: 0,
        updated: 0,
        skipped: 0,
        relationshipsLinked: 0,
        vectorsIndexed: 0,
        errors: [],
        dry_run,
    }

    const vectorQueue: ImportedVectorItem[] = []

    // [BOUNDARY] DB writes and relationship links run atomically inside executeInTransaction; indexImportedEntries runs post-commit so async vector errors record in result.errors without reverting persisted SQLite rows.
    db.executeInTransaction(() => {
        const prefetchedById = prefetchImportedEntriesById(db, files)
        const batchAuthorCache = createImportBatchAuthorCache(db, files, options)
        if (dry_run) {
            runDryRunImportValidation(files, db, options, prefetchedById, batchAuthorCache, result)
            return
        }
        runImportWriteTransaction(
            files,
            db,
            options,
            prefetchedById,
            batchAuthorCache,
            vectorQueue,
            result
        )
    })

    if (!dry_run && vectorManager) {
        await indexImportedEntries(db, vectorManager, vectorQueue, result)
    }

    return result
}
