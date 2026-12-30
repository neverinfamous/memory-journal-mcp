import type { IDatabaseAdapter } from '../../database/core/interfaces.js'
import type { JournalEntry } from '../../types/index.js'
import { type ProgressContext, sendProgress } from '../../utils/progress-utils.js'
import { getRequestContext } from '../../utils/request-context.js'
import { logger } from '../../utils/logger.js'
import type { VectorSearchManager } from './manager.js'
import { formatEntryForEmbedding } from './candidate-search.js'
import {
    cleanupStaleVectorsSafely,
    parseRebuildOptions,
    sleepCancelableDelay,
    type VectorRebuildOptions,
} from './rebuild-state.js'
import {
    DISPOSED_MANAGER_ERROR,
    isEmbeddingFormatVersionStale,
    prefetchAnchorPathsMap,
    verifyVecTableSchema,
} from './lifecycle-helpers.js'
import {
    EMBEDDING_FORMAT_VERSION,
    embedFormattedEntryWithChunkPooling,
} from './chunk-pooling.js'

export { verifyVecTableSchema }

const setTimeoutFn = globalThis.setTimeout

function isManagerDisposed(manager: VectorSearchManager): boolean {
    return typeof manager.isDisposed === 'function' && manager.isDisposed()
}

interface RebuildStats {
    indexed: number
    skipped: number
    errorsCount: number
    firstError: string | null
}

/** Returns true when the entry should be skipped (filtered out or already indexed). */
function shouldSkipEntry(
    dbAdapter: IDatabaseAdapter,
    entry: JournalEntry,
    force: boolean,
    skipExistenceCheck: boolean,
    projectNumber: number | undefined,
    existingVectorIds?: ReadonlySet<number>
): boolean {
    if (projectNumber !== undefined && entry.projectNumber !== projectNumber) {
        return true
    }
    if (force || skipExistenceCheck) return false
    if (existingVectorIds !== undefined) {
        return existingVectorIds.has(entry.id)
    }

    // Fallback single-entry lookup when batch getExistingVectorIds is unavailable.
    try {
        return Boolean(dbAdapter.getVector(entry.id))
    } catch (err) {
        logger.debug('Vector existence check failed; indexing entry anyway', {
            entryId: entry.id,
            error: err instanceof Error ? err.message : String(err),
        })
        return false
    }
}

function recordEmbedError(entryId: number, err: unknown, stats: RebuildStats): void {
    stats.errorsCount++
    const errorMessage = err instanceof Error ? err.message : String(err)
    stats.firstError ??= errorMessage
    logger.error(`Failed to generate embedding for entry ${String(entryId)}`, {
        error: errorMessage,
    })
}

/** Embed one entry (with anchor enrichment & chunk-pooling); returns null on failure. */
async function embedEntry(
    manager: VectorSearchManager,
    entry: JournalEntry,
    stats: RebuildStats,
    anchorPaths?: readonly string[]
): Promise<{ entryId: number; embedding: Float32Array } | null> {
    if (isManagerDisposed(manager)) return null
    try {
        const formatted = formatEntryForEmbedding(entry, anchorPaths)
        const useBatchChunks =
            typeof manager.hasCustomEmbeddingGenerator !== 'function' ||
            !manager.hasCustomEmbeddingGenerator()
        const embedding = await embedFormattedEntryWithChunkPooling(
            formatted,
            (chunk) => manager.generateEmbedding(chunk, { bypassQueryCache: true }),
            ...(useBatchChunks
                ? [(chunks: readonly string[]) => manager.generateEmbeddings(chunks, { preSplit: true })]
                : [])
        )
        return { entryId: entry.id, embedding }
    } catch (err) {
        if (isManagerDisposed(manager)) return null
        recordEmbedError(entry.id, err, stats)
        return null
    }
}

function lookupExistingBatchVectorIds(
    dbAdapter: IDatabaseAdapter,
    batch: JournalEntry[],
    force: boolean,
    skipExistenceCheck: boolean,
    projectNumber: number | undefined
): ReadonlySet<number> | undefined {
    if (force || skipExistenceCheck) return undefined
    const adapterWithBatch = dbAdapter
    if (typeof adapterWithBatch.getExistingVectorIds !== 'function') return undefined

    const candidateIds: number[] = []
    for (const entry of batch) {
        if (projectNumber === undefined || entry.projectNumber === projectNumber) {
            candidateIds.push(entry.id)
        }
    }
    if (candidateIds.length === 0) return undefined
    try {
        return adapterWithBatch.getExistingVectorIds(candidateIds)
    } catch (err) {
        logger.debug('Batch vector existence check failed; falling back to per-entry lookup', {
            error: err instanceof Error ? err.message : String(err),
        })
        return undefined
    }
}

async function generateBatchVectors(
    manager: VectorSearchManager,
    toEmbed: JournalEntry[],
    stats: RebuildStats,
    anchorsByEntryId?: ReadonlyMap<number, readonly string[]>
): Promise<{ entryId: number; embedding: Float32Array }[] | null> {
    const canBatchPipeline =
        toEmbed.length > 1 &&
        typeof manager.generateEmbeddingsSettled === 'function' &&
        typeof manager.hasCustomEmbeddingGenerator === 'function' &&
        !manager.hasCustomEmbeddingGenerator()

    if (!canBatchPipeline) {
        return await toEmbed.reduce<Promise<{ entryId: number; embedding: Float32Array }[]>>(
            async (accPromise, entry) => {
                const acc = await accPromise
                if (isManagerDisposed(manager)) return acc
                const vector = await embedEntry(manager, entry, stats, anchorsByEntryId?.get(entry.id))
                if (vector !== null) acc.push(vector)
                return acc
            },
            Promise.resolve([])
        )
    }

    let settled: PromiseSettledResult<Float32Array>[]
    try {
        settled = await manager.generateEmbeddingsSettled(
            toEmbed.map((e) => formatEntryForEmbedding(e, anchorsByEntryId?.get(e.id)))
        )
    } catch (err) {
        if (isManagerDisposed(manager)) return null
        throw err
    }
    if (isManagerDisposed(manager)) return null
    const vectorsToUpsert: { entryId: number; embedding: Float32Array }[] = []
    for (let idx = 0; idx < toEmbed.length; idx++) {
        const entry = toEmbed[idx]
        const outcome = settled[idx]
        if (!entry || !outcome) continue
        if (outcome.status === 'fulfilled') {
            vectorsToUpsert.push({ entryId: entry.id, embedding: outcome.value })
        } else if (!isManagerDisposed(manager)) {
            recordEmbedError(entry.id, outcome.reason, stats)
        }
    }
    return vectorsToUpsert
}

/** Embed and upsert one pre-filtered batch of entries, updating `stats`. Returns true when embedding work ran. */
async function processBatch(
    manager: VectorSearchManager,
    dbAdapter: IDatabaseAdapter,
    toEmbed: JournalEntry[],
    stats: RebuildStats,
    anchorsByEntryId?: ReadonlyMap<number, readonly string[]>
): Promise<boolean> {
    if (isManagerDisposed(manager) || toEmbed.length === 0) return false

    const vectorsToUpsert = await generateBatchVectors(manager, toEmbed, stats, anchorsByEntryId)
    if (vectorsToUpsert === null || isManagerDisposed(manager)) return false

    const liveVectors = manager.filterLiveVectors(vectorsToUpsert)
    if (liveVectors.length === 0) return true
    try {
        dbAdapter.upsertVectors(liveVectors)
        stats.indexed += liveVectors.length
    } catch (err) {
        stats.errorsCount += liveVectors.length
        const errorMessage = err instanceof Error ? err.message : String(err)
        stats.firstError ??= errorMessage
        logger.error('Failed to upsert vector batch', {
            error: errorMessage,
            batchSize: liveVectors.length,
        })
    }
    return true
}

function filterPageEntriesToEmbed(
    entries: JournalEntry[],
    dbAdapter: IDatabaseAdapter,
    force: boolean,
    skipExistenceCheck: boolean,
    projectNumber: number | undefined,
    pageExistingVectorIds: ReadonlySet<number> | undefined,
    stats: RebuildStats
): JournalEntry[] {
    const toEmbed: JournalEntry[] = []
    for (const entry of entries) {
        if (shouldSkipEntry(dbAdapter, entry, force, skipExistenceCheck, projectNumber, pageExistingVectorIds)) {
            stats.skipped++
            continue
        }
        toEmbed.push(entry)
    }
    return toEmbed
}

interface RebuildLoopContext {
    manager: VectorSearchManager
    dbAdapter: IDatabaseAdapter
    totalEntries: number
    pageSize: number
    batchSize: number
    batchDelayMs: number
    force: boolean
    skipExistenceCheck: boolean
    wsScope: string
    projectNumber: number | undefined
    progress: ProgressContext | undefined
    onProgress: VectorRebuildOptions['onProgress']
    stats: RebuildStats
    useKeyset: boolean
    lastYieldMs: number
    lastReportedProgress: number
}

async function processPageBatchesSequentially(
    ctx: RebuildLoopContext,
    toEmbed: JournalEntry[],
    pageEntryCount: number,
    offset: number,
    pageAnchorPaths: ReadonlyMap<number, readonly string[]>
): Promise<boolean> {
    let anyEmbedded = false
    for (let batchOffset = 0; batchOffset < toEmbed.length; batchOffset += ctx.batchSize) {
        if (isManagerDisposed(ctx.manager)) break
        const batch = toEmbed.slice(batchOffset, batchOffset + ctx.batchSize)
        // eslint-disable-next-line no-await-in-loop -- sequential batches bound peak heap and honor mid-loop disposal
        const didEmbed = await processBatch(ctx.manager, ctx.dbAdapter, batch, ctx.stats, pageAnchorPaths)
        if (didEmbed) anyEmbedded = true
        if (isManagerDisposed(ctx.manager)) break
        const hasMoreBatches = batchOffset + ctx.batchSize < toEmbed.length
        const yieldMs = hasMoreBatches ? ctx.batchDelayMs : 0
        if (didEmbed && yieldMs > 0) {
            const registerWakeup =
                typeof ctx.manager.registerDisposeWakeup === 'function'
                    ? (fn: () => void): (() => void) => ctx.manager.registerDisposeWakeup(fn)
                    : undefined
            // eslint-disable-next-line no-await-in-loop -- inter-batch pacing delay yields event loop between sequential batches
            await sleepCancelableDelay(yieldMs, registerWakeup, setTimeoutFn)
        }
        if (isManagerDisposed(ctx.manager)) break
        const processedInPage = Math.min(pageEntryCount, Math.round(((batchOffset + batch.length) / toEmbed.length) * pageEntryCount))
        const processedTotal = Math.min(ctx.totalEntries, offset + processedInPage)
        ctx.onProgress?.({
            processed: processedTotal,
            total: ctx.totalEntries,
            indexed: ctx.stats.indexed,
            failed: ctx.stats.errorsCount,
        })
        if (ctx.progress !== undefined || getRequestContext()?.progress !== undefined) {
            ctx.lastReportedProgress = processedTotal
            // eslint-disable-next-line no-await-in-loop -- emit ordered progress notifications after each completed batch
            await sendProgress(
                ctx.progress,
                processedTotal,
                ctx.totalEntries,
                `Indexing... (${String(ctx.stats.indexed)} indexed, ${String(ctx.stats.skipped)} skipped)`
            )
        }
    }
    return anyEmbedded
}

async function runRebuildPagesSequentially(
    ctx: RebuildLoopContext,
    initialOffset: number,
    initialCursor: { timestamp: string; id: number } | undefined
): Promise<void> {
    let offset = initialOffset
    let cursor = initialCursor
    while (offset < ctx.totalEntries && !isManagerDisposed(ctx.manager)) {
        const entries = ctx.useKeyset
            ? ctx.dbAdapter.getEntriesAfter?.(ctx.pageSize, ctx.wsScope, ctx.projectNumber, cursor) ?? []
            : ctx.dbAdapter.getEntriesPage(offset, ctx.pageSize, ctx.wsScope, ctx.projectNumber).entries
        if (entries.length === 0) break

        const pageExistingVectorIds = lookupExistingBatchVectorIds(ctx.dbAdapter, entries, ctx.force, ctx.skipExistenceCheck, ctx.projectNumber)
        const toEmbed = filterPageEntriesToEmbed(entries, ctx.dbAdapter, ctx.force, ctx.skipExistenceCheck, ctx.projectNumber, pageExistingVectorIds, ctx.stats)
        let pageEmbedded = false
        if (toEmbed.length === 0) {
            const processedTotal = Math.min(ctx.totalEntries, offset + entries.length)
            ctx.onProgress?.({
                processed: processedTotal,
                total: ctx.totalEntries,
                indexed: ctx.stats.indexed,
                failed: ctx.stats.errorsCount,
            })
            if (ctx.progress !== undefined || getRequestContext()?.progress !== undefined) {
                ctx.lastReportedProgress = processedTotal
                // eslint-disable-next-line no-await-in-loop -- emit ordered progress notification for fully-skipped page
                await sendProgress(ctx.progress, processedTotal, ctx.totalEntries, `Indexing... (${String(ctx.stats.indexed)} indexed, ${String(ctx.stats.skipped)} skipped)`)
            }
        } else {
            // Batch-prefetch anchors once per page (zero N+1)
            const pageAnchorPaths = prefetchAnchorPathsMap(
                ctx.dbAdapter,
                toEmbed.map((e) => e.id),
                ctx.wsScope
            )
            // eslint-disable-next-line no-await-in-loop -- process pages sequentially to preserve keyset cursor order and bound RSS
            pageEmbedded = await processPageBatchesSequentially(ctx, toEmbed, entries.length, offset, pageAnchorPaths)
        }
        if (isManagerDisposed(ctx.manager)) break
        if (pageEmbedded) {
            ctx.lastYieldMs = performance.now()
        } else if (performance.now() - ctx.lastYieldMs >= 16) {
            // eslint-disable-next-line no-await-in-loop -- cooperative event-loop yield when skipped pages exceed 16ms budget
            await new Promise((resolve) => setTimeoutFn(resolve, 0))
            ctx.lastYieldMs = performance.now()
        }

        if (ctx.useKeyset) {
            if (entries.length < ctx.pageSize) break
            const last = entries[entries.length - 1]
            if (last === undefined) break
            cursor = { timestamp: last.timestamp, id: last.id }
        }
        offset += ctx.pageSize
    }
}

async function runRebuildLoop(
    manager: VectorSearchManager, dbAdapter: IDatabaseAdapter, totalEntries: number,
    pageSize: number, batchSize: number, batchDelayMs: number, force: boolean,
    skipExistenceCheck: boolean, wsScope: string, projectNumber: number | undefined,
    progress: ProgressContext | undefined, onProgress: VectorRebuildOptions['onProgress'],
    stats: RebuildStats
): Promise<number> {
    const loopCtx: RebuildLoopContext = {
        manager, dbAdapter, totalEntries, pageSize, batchSize, batchDelayMs, force,
        skipExistenceCheck, wsScope, projectNumber, progress, onProgress, stats,
        useKeyset: typeof dbAdapter.getEntriesAfter === 'function',
        lastYieldMs: performance.now(),
        lastReportedProgress: 0,
    }
    await runRebuildPagesSequentially(loopCtx, 0, undefined)
    return loopCtx.lastReportedProgress
}

/** Rebuild vector index incrementally without blocking the event loop or database. */
export async function rebuildIndex(
    manager: VectorSearchManager,
    dbAdapter: IDatabaseAdapter,
    progress?: ProgressContext,
    options?: VectorRebuildOptions
): Promise<{ success: boolean; indexed: number; failed: number; firstError: string | null; warning?: string }> {
    if (isManagerDisposed(manager)) {
        return { success: false, indexed: 0, failed: 0, firstError: DISPOSED_MANAGER_ERROR }
    }
    const { force, allowFormatUpgrade, batchSize, pageSize, batchDelayMs, wsScope, projectNumber } =
        parseRebuildOptions(options)
    const stats: RebuildStats = { indexed: 0, skipped: 0, errorsCount: 0, firstError: null }

    let totalEntries: number
    try {
        totalEntries = dbAdapter.getActiveEntryCount(wsScope, projectNumber)
    } catch (err) {
        const errorMessage = err instanceof Error ? err.message : String(err)
        logger.error('Failed to count entries for vector indexing', { error: err })
        return { success: false, indexed: 0, failed: 1, firstError: errorMessage }
    }

    if (totalEntries === 0) {
        if (isManagerDisposed(manager)) {
            return { success: false, indexed: 0, failed: 0, firstError: DISPOSED_MANAGER_ERROR }
        }
        const cleanupError = cleanupStaleVectorsSafely(dbAdapter)
        return {
            success: cleanupError === undefined,
            indexed: 0,
            failed: cleanupError === undefined ? 0 : 1,
            firstError: cleanupError ?? null,
            ...(cleanupError !== undefined ? { warning: cleanupError } : {}),
        }
    }

    const isUnscoped = wsScope === '*' && projectNumber === undefined
    const hasExistingVectors =
        typeof dbAdapter.hasVectors === 'function' ? dbAdapter.hasVectors() : undefined
    const formatStale =
        hasExistingVectors === false
            ? false
            : isEmbeddingFormatVersionStale(dbAdapter, hasExistingVectors === true ? 1 : undefined)
    const effectiveForce = force || (allowFormatUpgrade && isUnscoped && formatStale)
    const skipExistenceCheck = !effectiveForce && hasExistingVectors === false

    options?.onProgress?.({ processed: 0, total: totalEntries, indexed: 0, failed: 0 })
    await sendProgress(progress, 0, totalEntries, 'Starting vector index rebuild')
    const lastReportedProgress = await runRebuildLoop(
        manager, dbAdapter, totalEntries, pageSize, batchSize, batchDelayMs,
        effectiveForce, skipExistenceCheck, wsScope, projectNumber, progress, options?.onProgress, stats
    )

    if (isManagerDisposed(manager)) {
        return {
            success: false,
            indexed: stats.indexed,
            failed: stats.errorsCount,
            firstError: stats.firstError ?? DISPOSED_MANAGER_ERROR,
        }
    }
    if (lastReportedProgress < totalEntries) {
        await sendProgress(progress, totalEntries, totalEntries, 'Vector index rebuild complete')
    }

    const cleanupError = cleanupStaleVectorsSafely(dbAdapter)
    const cleanSuccess = stats.errorsCount === 0 && cleanupError === undefined
    // [INVARIANT] Stamp embedding_format_version only on unscoped clean rebuilds so partial/failed runs cannot mask stale vectors.
    const canStampFormatVersion = !formatStale || effectiveForce || skipExistenceCheck
    if (isUnscoped && cleanSuccess && canStampFormatVersion && typeof dbAdapter.setVectorMetadata === 'function') {
        dbAdapter.setVectorMetadata('embedding_format_version', EMBEDDING_FORMAT_VERSION)
    }

    return {
        success: cleanSuccess,
        indexed: stats.indexed,
        failed: stats.errorsCount + (cleanupError !== undefined ? 1 : 0),
        firstError: stats.firstError ?? cleanupError ?? null,
        ...(cleanupError !== undefined ? { warning: cleanupError } : {}),
    }
}
