import type { IDatabaseAdapter } from '../../database/core/interfaces.js'
import type { JournalEntry } from '../../types/index.js'
import { MAX_VECTOR_SEARCH_LIMIT, type SemanticSearchResult } from './types.js'
import { logger } from '../../utils/logger.js'
import { isRecord } from '../../utils/type-guards.js'
import { asNumberArrayLike, isCallable } from './model-cache.js'
import {
    MAX_ONNX_CHUNK_BATCH,
    embedEntriesWithChunkPooling,
    embedFormattedEntryWithChunkPooling,
} from './chunk-pooling.js'
import { resolveEntryAnchorPathsSafely } from './live-entry-helpers.js'

export interface VectorCandidate {
    entryId: number
    distance: number
    similarityScore: number
}

/** Build the pure, DB-free embedding text representation for a journal entry (type + tags + anchors + content). */
export function formatEntryForEmbedding(
    entry: JournalEntry,
    anchorPaths?: readonly string[]
): string {
    const tagsText =
        entry.tags !== undefined && entry.tags !== null && entry.tags.length > 0
            ? ` [Tags: ${entry.tags.join(', ')}]`
            : ''
    const anchorsText =
        anchorPaths !== undefined && anchorPaths.length > 0
            ? ` [Anchors: ${anchorPaths.slice(0, 16).join(', ')}]`
            : ''
    return `[${entry.entryType}]${tagsText}${anchorsText} ${entry.content}`
}

function sliceBatchTensor(
    batchOut: { data?: ArrayLike<number>; dims?: number[] },
    count: number,
    dimensions: number
): Float32Array[] | undefined {
    const { data, dims } = batchOut
    if (
        data === undefined ||
        dims?.length !== 2 ||
        dims[0] !== count ||
        dims[1] !== dimensions ||
        data.length !== count * dimensions
    ) {
        return undefined
    }
    const vectors: Float32Array[] = []
    const isFloat32 = data instanceof Float32Array
    for (let i = 0; i < count; i++) {
        const start = i * dimensions
        const end = start + dimensions
        for (let j = start; j < end; j++) {
            if (!Number.isFinite(data[j])) return undefined
        }
        if (isFloat32) {
            vectors.push(data.slice(start, end))
            continue
        }
        const slice = new Float32Array(dimensions)
        for (let j = 0; j < dimensions; j++) {
            slice[j] = data[start + j] ?? 0
        }
        vectors.push(slice)
    }
    return vectors
}

async function embedSingleSettled(
    text: string,
    fallbackSingle: (text: string) => Promise<Float32Array>
): Promise<PromiseSettledResult<Float32Array>> {
    try {
        return { status: 'fulfilled', value: await fallbackSingle(text) }
    } catch (reason) {
        return { status: 'rejected', reason }
    }
}

export async function embedTextsSequentiallySettled(
    texts: readonly string[],
    startIndex: number,
    fallbackSingle: (text: string) => Promise<Float32Array>,
    results: PromiseSettledResult<Float32Array>[] = []
): Promise<PromiseSettledResult<Float32Array>[]> {
    for (let i = startIndex; i < texts.length; i++) {
        const text = texts[i]
        if (text !== undefined) {
            // eslint-disable-next-line no-await-in-loop -- sequential single-text fallback bounds peak memory and preserves order
            results.push(await embedSingleSettled(text, fallbackSingle))
        }
    }
    return results
}

function extractBatchTensorOutput(rawOut: unknown): {
    data?: ArrayLike<number>
    dims?: number[]
} {
    if (!isRecord(rawOut)) return {}
    const data = asNumberArrayLike(rawOut['data'])
    const rawDims = rawOut['dims']
    const dims =
        Array.isArray(rawDims) && rawDims.every((d): d is number => typeof d === 'number')
            ? rawDims
            : undefined
    return {
        ...(data !== undefined ? { data } : {}),
        ...(dims !== undefined ? { dims } : {}),
    }
}

async function runRawPipelineSubBatchSettled(
    pipeline: unknown,
    texts: readonly string[],
    dimensions: number,
    fallbackSingle: (text: string) => Promise<Float32Array>
): Promise<PromiseSettledResult<Float32Array>[]> {
    if (texts.length === 0) return []
    if (texts.length > 1 && isCallable(pipeline)) {
        const results: PromiseSettledResult<Float32Array>[] = []
        let startIndex = 0
        try {
            const rawOut: unknown = await Promise.resolve(
                pipeline([...texts], { pooling: 'mean', normalize: true })
            )
            const batchOut = extractBatchTensorOutput(rawOut)
            const vectors = sliceBatchTensor(batchOut, texts.length, dimensions)
            if (vectors !== undefined) {
                return vectors.map((value) => ({ status: 'fulfilled', value }))
            }
            if (batchOut.data?.length === dimensions) {
                const slice = new Float32Array(batchOut.data)
                if (slice.every((v) => Number.isFinite(v))) {
                    results.push({ status: 'fulfilled', value: slice })
                    startIndex = 1
                }
            }
        } catch (reason) {
            logger.warning('Batch embedding failed; embedding each text separately', {
                module: 'VectorSearchManager',
                error: reason instanceof Error ? reason.message : String(reason),
            })
        }
        return embedTextsSequentiallySettled(texts, startIndex, fallbackSingle, results)
    }
    return embedTextsSequentiallySettled(texts, 0, fallbackSingle)
}

/** Batch-extract per-entry settled embeddings with chunk-pooling and bounded ONNX sub-batching. */
export async function runPipelineBatchEmbeddingsSettled(
    pipeline: unknown,
    texts: readonly string[],
    dimensions: number,
    fallbackSingle: (text: string) => Promise<Float32Array>,
    preSplit = false
): Promise<PromiseSettledResult<Float32Array>[]> {
    if (texts.length === 0) return []
    if (preSplit) {
        const results: PromiseSettledResult<Float32Array>[] = []
        for (let offset = 0; offset < texts.length; offset += MAX_ONNX_CHUNK_BATCH) {
            const slice = texts.slice(offset, offset + MAX_ONNX_CHUNK_BATCH)
            // eslint-disable-next-line no-await-in-loop -- bounded ONNX sub-batches cap peak tensor RSS (~180 MB)
            const settled = await runRawPipelineSubBatchSettled(pipeline, slice, dimensions, fallbackSingle)
            results.push(...settled)
        }
        return results
    }
    return embedEntriesWithChunkPooling(texts, dimensions, (subBatch) =>
        runRawPipelineSubBatchSettled(pipeline, subBatch, dimensions, fallbackSingle)
    )
}

/**
 * Convert raw sqlite-vec hits into scored candidates above `threshold`,
 * optionally skipping `excludeId` (the query entry itself).
 */
export function collectCandidates(
    results: { entry_id: number; distance: number }[],
    threshold: number,
    excludeId?: number
): VectorCandidate[] {
    const candidates: VectorCandidate[] = []
    for (const result of results) {
        if (excludeId !== undefined && result.entry_id === excludeId) continue
        // sqlite-vec MATCH computes L2 distance by default.
        // For normalized unit vectors: L2_distance^2 = 2 - 2 * cosine_similarity
        // Therefore: cosine_similarity = 1 - (L2_distance^2 / 2)
        const similarityScore = Math.max(-1, 1 - (result.distance * result.distance) / 2)
        if (similarityScore >= threshold) {
            candidates.push({
                entryId: result.entry_id,
                distance: result.distance,
                similarityScore,
            })
        }
    }
    return candidates
}

/**
 * Hydrate vector-search candidates into entries (workspace- and project-filtered), capped at `limit`.
 */
export function resolveCandidates(
    dbAdapter: IDatabaseAdapter,
    candidates: VectorCandidate[],
    limit: number,
    targetWs: string,
    projectNumber?: number
): SemanticSearchResult[] {
    if (candidates.length === 0 || limit <= 0) {
        return []
    }

    const entriesMap =
        typeof dbAdapter.getEntriesByIds === 'function'
            ? dbAdapter.getEntriesByIds(
                  candidates.map((c) => c.entryId),
                  targetWs
              )
            : null

    const searchResults: SemanticSearchResult[] = []
    for (const candidate of candidates) {
        const entry = entriesMap
            ? (entriesMap.get(candidate.entryId) ?? null)
            : dbAdapter.getEntryById(candidate.entryId, targetWs)
        if (
            entry &&
            (targetWs === '*' || (entry.workspaceId ?? 'default') === targetWs) &&
            (projectNumber === undefined || entry.projectNumber === projectNumber)
        ) {
            searchResults.push({
                entryId: candidate.entryId,
                entry,
                distance: candidate.distance,
                score: candidate.similarityScore,
                similarityScore: candidate.similarityScore,
            })
        }
        if (searchResults.length >= limit) break
    }

    return searchResults
}

/**
 * Execute similarity lookup for an existing entry ID, backfilling its vector if absent.
 */
export async function searchSimilarEntriesById(
    dbAdapter: IDatabaseAdapter,
    generateEmbedding: (text: string) => Promise<Float32Array>,
    entryId: number,
    limit: number,
    threshold: number,
    targetWs: string,
    projectNumber?: number,
    prefetchedEntry?: JournalEntry,
    expectedDimensions?: number,
    persistVector?: (entryId: number, embedding: Float32Array) => Promise<void>,
    embedBatch?: (chunks: readonly string[]) => Promise<Float32Array[]>
): Promise<SemanticSearchResult[]> {
    if (!Number.isSafeInteger(entryId) || entryId <= 0) throw new Error(`Entry ${String(entryId)} not found`)
    if (!Number.isSafeInteger(limit) || limit <= 0 || !Number.isFinite(threshold)) return []
    const safeLimit = Math.min(limit, MAX_VECTOR_SEARCH_LIMIT)
    const sourceEntry =
        prefetchedEntry?.id === entryId ? prefetchedEntry : dbAdapter.getEntryById(entryId, targetWs)
    if (!sourceEntry) throw new Error(`Entry ${String(entryId)} not found`)
    if (targetWs !== '*' && (sourceEntry.workspaceId ?? 'default') !== targetWs) {
        throw new Error(`Entry ${String(entryId)} not found`)
    }
    if (projectNumber !== undefined && sourceEntry.projectNumber !== projectNumber) {
        throw new Error(`Entry ${String(entryId)} not found`)
    }

    let queryEmbedding = dbAdapter.getVector(entryId)
    const hasDimensionMismatch =
        expectedDimensions !== undefined &&
        expectedDimensions > 0 &&
        queryEmbedding !== null &&
        queryEmbedding.length !== expectedDimensions
    if (!queryEmbedding || hasDimensionMismatch) {
        const anchorPaths = resolveEntryAnchorPathsSafely(dbAdapter, entryId, sourceEntry.workspaceId)
        queryEmbedding = await embedFormattedEntryWithChunkPooling(
            formatEntryForEmbedding(sourceEntry, anchorPaths), generateEmbedding, embedBatch
        )
        if (expectedDimensions !== undefined && expectedDimensions > 0 && queryEmbedding.length !== expectedDimensions) {
            throw new Error(
                `Embedding dimension mismatch: expected ${String(expectedDimensions)}, got ${String(queryEmbedding.length)}`
            )
        }
        if (persistVector !== undefined) await persistVector(entryId, queryEmbedding)
        else dbAdapter.upsertVector(entryId, queryEmbedding)
    }

    const results = dbAdapter.searchVectors(queryEmbedding, safeLimit + 1, targetWs, projectNumber)
    const candidates = collectCandidates(results, threshold, entryId)
    return resolveCandidates(dbAdapter, candidates, safeLimit, targetWs, projectNumber)
}

/**
 * Batch-embed and upsert entries in bounded chunks without discarding successful chunks on partial failure.
 * [SIDE-EFFECT] Upserts all successful chunk embeddings before rethrowing the first rejection on partial failure (`searchSimilarEntriesById` also backfills missing/mismatched vectors into SQLite).
 */
export async function upsertEntryChunksSequentially(
    entries: readonly JournalEntry[],
    batchSize: number,
    embedSettled: (texts: readonly string[]) => Promise<PromiseSettledResult<Float32Array>[]>,
    upsertBatch: ((items: { entryId: number; embedding: Float32Array }[]) => void) | undefined,
    upsertSingle: (entryId: number, embedding: Float32Array) => void,
    shouldAbort?: () => boolean,
    anchorsByEntryId?: ReadonlyMap<number, readonly string[]>
): Promise<void> {
    let firstRejection: unknown = undefined
    let hasRejection = false

    for (let offset = 0; offset < entries.length; offset += batchSize) {
        if (shouldAbort?.() === true) {
            throw new Error('VectorSearchManager has been disposed')
        }
        const chunk = entries.slice(offset, offset + batchSize)
        // eslint-disable-next-line no-await-in-loop -- sequential chunk embedding bounds peak retained heap to O(batchSize)
        const settled = await embedSettled(
            chunk.map((e) => formatEntryForEmbedding(e, anchorsByEntryId?.get(e.id)))
        )
        if (shouldAbort?.() === true) {
            throw new Error('VectorSearchManager has been disposed')
        }
        const items: { entryId: number; embedding: Float32Array }[] = []
        for (let i = 0; i < chunk.length; i++) {
            const entry = chunk[i]
            const outcome = settled[i]
            if (entry === undefined || outcome === undefined) continue
            if (outcome.status === 'fulfilled') {
                items.push({ entryId: entry.id, embedding: outcome.value })
            } else if (!hasRejection) {
                hasRejection = true
                firstRejection = outcome.reason
            }
        }
        if (items.length > 0) {
            if (upsertBatch !== undefined) {
                upsertBatch(items)
            } else {
                for (const item of items) upsertSingle(item.entryId, item.embedding)
            }
        }
    }
    if (hasRejection) throw firstRejection
}

/** Execute a validated text vector search and return threshold-filtered candidates. */
export async function runVectorCandidateQuery(opts: {
    dbAdapter: IDatabaseAdapter
    query: string
    limit: number
    threshold: number
    targetWs: string
    projectNumber: number | undefined
    logLabel: string
    initialize: () => Promise<void>
    generateEmbedding: (text: string) => Promise<Float32Array>
    isDisposed: () => boolean
    isInitialized?: () => boolean
    disposedErrorMessage: string
}): Promise<VectorCandidate[] | undefined> {
    if (
        !Number.isSafeInteger(opts.limit) ||
        opts.limit <= 0 ||
        !Number.isFinite(opts.threshold) ||
        opts.query.trim() === ''
    ) {
        return undefined
    }
    const safeLimit = Math.min(opts.limit, MAX_VECTOR_SEARCH_LIMIT)
    if (opts.isDisposed()) throw new Error(opts.disposedErrorMessage)
    if (typeof opts.dbAdapter?.hasVectors === 'function' && !opts.dbAdapter.hasVectors()) {
        return undefined
    }
    const wasInitialized = opts.isInitialized?.() === true
    await opts.initialize()
    if (opts.isDisposed()) throw new Error(opts.disposedErrorMessage)
    if (!wasInitialized && typeof opts.dbAdapter?.hasVectors === 'function' && !opts.dbAdapter.hasVectors()) {
        return undefined
    }
    try {
        const queryEmbedding = await opts.generateEmbedding(opts.query)
        if (opts.isDisposed()) throw new Error(opts.disposedErrorMessage)
        const results = opts.dbAdapter.searchVectors(
            queryEmbedding,
            safeLimit,
            opts.targetWs,
            opts.projectNumber
        )
        return collectCandidates(results, opts.threshold)
    } catch (error) {
        logger.error(opts.logLabel, {
            error: error instanceof Error ? error.message : String(error),
            queryLength: opts.query.length,
        })
        throw error
    }
}

/** Execute similarity lookup by entry ID with validation, init/disposal checks, and error logging. */
export async function runEntryIdVectorLookup(opts: {
    dbAdapter: IDatabaseAdapter | null | undefined
    entryId: number
    limit: number
    threshold: number
    targetWs: string
    projectNumber: number | undefined
    prefetchedEntry: JournalEntry | undefined
    expectedDimensions: number | (() => number | undefined) | undefined
    initialize: () => Promise<void>
    generateEmbedding: (text: string) => Promise<Float32Array>
    embedBatch?: (chunks: readonly string[]) => Promise<Float32Array[]>
    isDisposed: () => boolean
    disposedErrorMessage: string
    persistVector: (entryId: number, embedding: Float32Array) => Promise<void>
}): Promise<SemanticSearchResult[]> {
    if (!Number.isSafeInteger(opts.entryId) || opts.entryId <= 0) {
        throw new Error(`Entry ${String(opts.entryId)} not found`)
    }
    if (!Number.isSafeInteger(opts.limit) || opts.limit <= 0 || !Number.isFinite(opts.threshold)) {
        return []
    }
    const safeLimit = Math.min(opts.limit, MAX_VECTOR_SEARCH_LIMIT)
    if (opts.isDisposed()) throw new Error(opts.disposedErrorMessage)
    const dbAdapter = opts.dbAdapter
    if (dbAdapter === undefined || dbAdapter === null) {
        throw new Error('Vector database not available')
    }
    const sourceEntry =
        opts.prefetchedEntry?.id === opts.entryId
            ? opts.prefetchedEntry
            : dbAdapter.getEntryById(opts.entryId, opts.targetWs)
    if (
        !sourceEntry ||
        (opts.targetWs !== '*' && (sourceEntry.workspaceId ?? 'default') !== opts.targetWs) ||
        (opts.projectNumber !== undefined && sourceEntry.projectNumber !== opts.projectNumber)
    ) {
        throw new Error(`Entry ${String(opts.entryId)} not found`)
    }
    await opts.initialize()
    if (opts.isDisposed()) throw new Error(opts.disposedErrorMessage)
    const expectedDims =
        typeof opts.expectedDimensions === 'function'
            ? opts.expectedDimensions()
            : opts.expectedDimensions

    try {
        return await searchSimilarEntriesById(
            dbAdapter,
            opts.generateEmbedding,
            opts.entryId,
            safeLimit,
            opts.threshold,
            opts.targetWs,
            opts.projectNumber,
            sourceEntry,
            expectedDims,
            opts.persistVector,
            opts.embedBatch
        )
    } catch (error) {
        logger.error(`Semantic search by entry ID ${String(opts.entryId)} failed`, {
            error: error instanceof Error ? error.message : String(error),
        })
        throw error
    }
}
