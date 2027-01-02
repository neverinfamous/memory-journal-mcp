import { logger } from '../../utils/logger.js'
import type { IDatabaseAdapter } from '../../database/core/interfaces.js'
import type { JournalEntry } from '../../types/index.js'
import type { ProgressContext } from '../../utils/progress-utils.js'

import {
    DEFAULT_MODEL, MAX_VECTOR_SEARCH_LIMIT, type BackgroundRebuildStartResult, type SemanticSearchResult,
    type VectorRebuildOptions, type VectorRebuildProgress,
} from './types.js'
import { rebuildIndex, verifyVecTableSchema } from './rebuild.js'
import {
    attachRebuildProgressCallback, collectVectorStatsSnapshot, countActiveEntriesSafely,
    launchBackgroundVectorRebuild, runVectorManagerInitialize, type VectorStatsSnapshot,
} from './rebuild-state.js'
import { effectiveWorkspace } from '../../database/workspace-scope.js'
import type { TransformersPipelineModule } from './model-cache.js'
import {
    resolveCandidates, runEntryIdVectorLookup, runVectorCandidateQuery, type VectorCandidate,
} from './candidate-search.js'
import {
    DISPOSED_MANAGER_ERROR, disposePipelineHandle, drainVectorPendingState,
    filterLiveVectorsForUpsert, flushPendingVectorRemovals,
    generateValidatedBatchEmbeddingsSettled, generateValidatedSingleEmbedding,
    isEmbeddingFormatVersionStale, isEntryLiveForVectorUpsert, loadDefaultEmbeddingSession,
    runAddBatchVectorEntries, runAddSingleVectorEntry, trackVectorRead, withModelLoadLock,
} from './lifecycle-helpers.js'

function isMissingDbAdapter(instance: object): boolean {
    const val: unknown = Reflect.get(instance, 'dbAdapter')
    return val === undefined || val === null
}

export class VectorSearchManager {
    private dbAdapter: IDatabaseAdapter
    private modelName: string
    private dimensions: number | null = null
    private pipeline: unknown = null
    private transformers: TransformersPipelineModule | null = null
    private initializationPromise: Promise<void> | null = null
    private writeTail: Promise<void> = Promise.resolve()
    private pendingMutationCount = 0
    private rebuildActiveCount = 0
    private rebuildProgress: VectorRebuildProgress | null = null
    private activeBackgroundRebuild: Promise<unknown> | null = null
    private readonly disposeWakeups = new Set<() => void>()
    private readonly pendingRemovedIds = new Set<number>()
    private activeReads: Set<Promise<unknown>> | undefined = new Set()
    private disposed = false
    private ready = false

    constructor(dbAdapter: IDatabaseAdapter, options?: { modelName?: string | undefined }) {
        this.dbAdapter = dbAdapter
        const requestedModel = options?.modelName
        this.modelName =
            requestedModel !== undefined && requestedModel !== '' ? requestedModel : DEFAULT_MODEL
    }

    public getModelName(): string { return this.modelName }
    public getDimensions(): number | null { return this.dimensions }
    public isInitialized(): boolean { return this.ready && !this.disposed }
    public isDisposed(): boolean { return this.disposed }
    public getRebuildProgress(): VectorRebuildProgress | null {
        return this.rebuildProgress !== null ? { ...this.rebuildProgress } : null
    }
    public isRebuildInProgress(): boolean {
        return this.rebuildActiveCount > 0 || this.activeBackgroundRebuild !== null
    }
    public getActiveEntryCount(workspaceId = '*', projectNumber?: number): number {
        return countActiveEntriesSafely(this.dbAdapter, workspaceId, projectNumber)
    }
    public registerDisposeWakeup(fn: () => void): () => void {
        if (this.disposed) { fn(); return () => undefined }
        this.disposeWakeups.add(fn)
        return () => { this.disposeWakeups.delete(fn) }
    }

    /** Record concurrent entry deletions so in-flight writes do not resurrect stale vectors. */
    public markRemoved(entryIds: number | readonly number[]): void {
        // [INVARIANT] Idle no-op bounds `pendingRemovedIds`; relies on enqueueMutation/rebuildIndex incrementing counters synchronously before any `await`.
        if (this.disposed || (this.pendingMutationCount === 0 && this.rebuildActiveCount === 0)) {
            return
        }
        if (typeof entryIds === 'number') {
            this.pendingRemovedIds.add(entryIds)
            return
        }
        for (const id of entryIds) {
            this.pendingRemovedIds.add(id)
        }
    }

    /** Filter out tombstoned or SQLite-deleted entries immediately prior to batch vector upsert. */
    public filterLiveVectors(
        items: readonly { entryId: number; embedding: Float32Array }[]
    ): { entryId: number; embedding: Float32Array }[] {
        if (this.disposed) return []
        return filterLiveVectorsForUpsert(this.dbAdapter, items, this.pendingRemovedIds)
    }

    /** Initialize the vector search manager (loads embedding model and ensures vec0 table). */
    public async initialize(): Promise<void> {
        if (this.disposed) throw new Error(DISPOSED_MANAGER_ERROR)
        if (isMissingDbAdapter(this)) throw new Error('Vector database not available')
        if (this.initializationPromise) return this.initializationPromise
        this.initializationPromise = this._initialize().catch((error: unknown) => {
            this.initializationPromise = null
            throw error
        })
        return this.initializationPromise
    }

    private async loadDefaultEmbeddingModel(): Promise<void> {
        return withModelLoadLock(async () => {
            this.dimensions = await loadDefaultEmbeddingSession(
                this.dbAdapter,
                this.modelName,
                this.transformers,
                (mod) => { this.transformers = mod },
                (pipeline) => { this.pipeline = pipeline }
            )
        })
    }

    private async _initialize(): Promise<void> {
        await runVectorManagerInitialize({
            modelName: this.modelName,
            hasCustomEmbeddingFn: this.generateEmbedding !== VectorSearchManager.prototype.generateEmbedding,
            generateProbe: () => this.generateEmbedding('test'),
            loadDefaultModel: () => this.loadDefaultEmbeddingModel(),
            // [INVARIANT] Setting pipeline=true marks custom init complete (!== null) while keeping typeof !== 'function' for hasCustomEmbeddingGenerator().
            setCustomProbeResult: (dims) => { this.dimensions = dims; this.pipeline = true },
            isDisposed: () => this.disposed,
            verifyAndCreateVecTable: () => { this.verifyAndCreateVecTable() },
            markReady: () => { this.ready = true },
            resetOnFailure: () => {
                const failedPipeline = this.pipeline
                this.ready = false; this.pipeline = null; this.dimensions = null
                return failedPipeline
            },
        })
    }

    public async dispose(timeoutMs = 5_000): Promise<void> {
        this.disposed = true
        for (const wake of [...this.disposeWakeups]) wake()
        this.disposeWakeups.clear()
        await drainVectorPendingState(
            () => ({
                init: this.initializationPromise,
                tail: this.writeTail,
                reads: [
                    ...(this.activeReads !== undefined ? [...this.activeReads] : []),
                    ...(this.activeBackgroundRebuild !== null ? [this.activeBackgroundRebuild] : []),
                ],
                isUnchanged: (init, tail) =>
                    this.initializationPromise === init &&
                    this.writeTail === tail &&
                    this.activeBackgroundRebuild === null &&
                    (this.activeReads === undefined || this.activeReads.size === 0),
            }),
            timeoutMs
        )
        const pipelineToDispose = this.pipeline
        this.pipeline = null
        this.ready = false
        this.dimensions = null
        this.initializationPromise = null
        this.pendingRemovedIds.clear()
        this.rebuildProgress = null
        this.activeBackgroundRebuild = null
        await disposePipelineHandle(pipelineToDispose)
    }

    private verifyAndCreateVecTable(): void {
        if (this.dimensions === null) {
            throw new Error('Dimensions not detected. Cannot create vector table.')
        }
        verifyVecTableSchema(this.dbAdapter, this.modelName, this.dimensions)
    }

    /** True when subclass/instance overrides `generateEmbedding` or lacks a pipeline function. */
    public hasCustomEmbeddingGenerator(): boolean {
        return (
            this.generateEmbedding !== VectorSearchManager.prototype.generateEmbedding ||
            typeof this.pipeline !== 'function'
        )
    }

    public generateEmbedding(
        text: string,
        options?: { bypassQueryCache?: boolean }
    ): Promise<Float32Array> {
        return this.trackRead(() =>
            generateValidatedSingleEmbedding({
                text,
                modelName: this.modelName,
                bypassQueryCache: options?.bypassQueryCache === true,
                hasCustomGenerator: () => this.hasCustomEmbeddingGenerator(),
                hasTransformers: () => this.transformers !== null,
                initialize: () => this.initialize(),
                getDimensions: () => this.getDimensions(),
                getPipeline: () => this.pipeline,
                isDisposed: () => this.disposed,
            })
        )
    }

    /** Generate settled per-item embeddings for a batch of texts, using tensor batching on the HF pipeline. */
    public generateEmbeddingsSettled(
        texts: readonly string[],
        options?: { preSplit?: boolean }
    ): Promise<PromiseSettledResult<Float32Array>[]> {
        if (texts.length === 0) return Promise.resolve([])
        return this.trackRead(() =>
            generateValidatedBatchEmbeddingsSettled({
                texts,
                hasCustomGenerator: () => this.hasCustomEmbeddingGenerator(),
                initialize: () => this.initialize(),
                getDimensions: () => this.getDimensions(),
                getPipeline: () => this.pipeline,
                isDisposed: () => this.disposed,
                generateSingle: (text) => this.generateEmbedding(text, { bypassQueryCache: true }),
                preSplit: options?.preSplit,
            })
        )
    }

    /** Generate embeddings for a batch of texts, using tensor batching on the HF pipeline. */
    public async generateEmbeddings(
        texts: readonly string[],
        options?: { preSplit?: boolean }
    ): Promise<Float32Array[]> {
        const settled = await this.generateEmbeddingsSettled(texts, options)
        return settled.map((item) => {
            if (item.status === 'rejected') throw item.reason
            return item.value
        })
    }

    public addEntry(entry: JournalEntry): Promise<void> {
        if (this.disposed) return Promise.reject(new Error(DISPOSED_MANAGER_ERROR))
        this.pendingRemovedIds.delete(entry.id)
        const hasOverriddenFn = this.generateEmbedding !== VectorSearchManager.prototype.generateEmbedding
        return this.enqueueMutation(() =>
            runAddSingleVectorEntry({
                entry,
                dbAdapter: this.dbAdapter,
                pendingRemovedIds: this.pendingRemovedIds,
                isDisposed: () => this.disposed,
                initialize: () => this.initialize(),
                generateEmbedding: (text) => this.generateEmbedding(text, { bypassQueryCache: true }),
                ...(!hasOverriddenFn
                    ? { embedBatch: (chunks: readonly string[]) => this.generateEmbeddings(chunks, { preSplit: true }) }
                    : {}),
            })
        )
    }

    /** Batch-embed and upsert entries in bounded chunks to avoid single-tensor OOM spikes. */
    public addEntries(entries: readonly JournalEntry[]): Promise<void> {
        if (entries.length === 0) return Promise.resolve()
        if (this.disposed) return Promise.reject(new Error(DISPOSED_MANAGER_ERROR))
        if (entries.length === 1 && entries[0] !== undefined) {
            return this.addEntry(entries[0])
        }
        for (const entry of entries) {
            this.pendingRemovedIds.delete(entry.id)
        }
        return this.enqueueMutation(() =>
            runAddBatchVectorEntries({
                entries,
                dbAdapter: this.dbAdapter,
                pendingRemovedIds: this.pendingRemovedIds,
                isDisposed: () => this.disposed,
                initialize: () => this.initialize(),
                generateEmbeddingsSettled: (texts) => this.generateEmbeddingsSettled(texts),
            })
        )
    }

    /** Remove an entry from the vector index (tracks tombstone in `pendingRemovedIds` during active mutations/rebuilds). */
    public removeEntry(entryId: number): boolean {
        if (this.disposed || isMissingDbAdapter(this)) return false
        if (this.pendingMutationCount > 0 || this.rebuildActiveCount > 0) {
            this.pendingRemovedIds.add(entryId)
        }

        try {
            return this.dbAdapter.deleteVector(entryId)
        } catch (error) {
            logger.warning(`Failed to remove entry ${String(entryId)} from vector index`, { error })
            return false
        }
    }

    private queryVectorCandidates(
        query: string, limit: number, threshold: number,
        targetWs: string, projectNumber: number | undefined, logLabel: string
    ): Promise<VectorCandidate[] | undefined> {
        return runVectorCandidateQuery({
            dbAdapter: this.dbAdapter, query, limit, threshold, targetWs, projectNumber, logLabel,
            initialize: () => this.initialize(),
            generateEmbedding: (text) => this.generateEmbedding(text),
            isDisposed: () => this.disposed, isInitialized: () => this.isInitialized(),
            disposedErrorMessage: DISPOSED_MANAGER_ERROR,
        })
    }

    /** Return raw vector candidates above `threshold` without hydrating full entries from SQLite. */
    public searchCandidates(
        query: string, limit = 10, threshold = 0.0, workspaceId?: string, projectNumber?: number
    ): Promise<VectorCandidate[]> {
        return this.trackRead(async () => {
            const candidates = await this.queryVectorCandidates(
                query, limit, threshold, effectiveWorkspace(workspaceId), projectNumber, 'Semantic candidate search failed'
            )
            return candidates ?? []
        })
    }

    public search(
        query: string, limit = 10, threshold = 0.0, workspaceId?: string, projectNumber?: number
    ): Promise<SemanticSearchResult[]> {
        return this.trackRead(async () => {
            const targetWs = effectiveWorkspace(workspaceId)
            const candidates = await this.queryVectorCandidates(
                query, limit, threshold, targetWs, projectNumber, 'Semantic search failed'
            )
            if (candidates === undefined) return []
            return resolveCandidates(this.dbAdapter, candidates, Math.min(limit, MAX_VECTOR_SEARCH_LIMIT), targetWs, projectNumber)
        })
    }

    /** Search for similar entries using an existing entry as the query */
    public searchByEntryId(
        entryId: number, limit = 10, threshold = 0.0,
        workspaceId?: string, projectNumber?: number, prefetchedEntry?: JournalEntry
    ): Promise<SemanticSearchResult[]> {
        return this.trackRead(() =>
            runEntryIdVectorLookup({
                dbAdapter: this.dbAdapter, entryId, limit, threshold,
                targetWs: effectiveWorkspace(workspaceId), projectNumber, prefetchedEntry,
                expectedDimensions: () => this.dimensions ?? undefined,
                initialize: () => this.initialize(),
                generateEmbedding: (text) => this.generateEmbedding(text, { bypassQueryCache: true }),
                embedBatch: (chunks) => this.generateEmbeddings(chunks, { preSplit: true }),
                isDisposed: () => this.disposed,
                disposedErrorMessage: DISPOSED_MANAGER_ERROR,
                persistVector: async (id, embedding) => {
                    await this.enqueueMutation(() => {
                        if (!this.disposed && isEntryLiveForVectorUpsert(this.dbAdapter, id, this.pendingRemovedIds)) {
                            this.dbAdapter.upsertVector(id, embedding)
                        }
                        return Promise.resolve()
                    })
                },
            })
        )
    }

    /** Fast format-version staleness check using `hasVectors()` first, skipping `COUNT(*)`. */
    public isFormatVersionStale(): boolean {
        if (this.disposed || this.isRebuildInProgress()) return false
        return isEmbeddingFormatVersionStale(this.dbAdapter)
    }

    public getStats(): VectorStatsSnapshot {
        return collectVectorStatsSnapshot(
            this.dbAdapter,
            this.dimensions,
            this.modelName,
            this.ready,
            this.isRebuildInProgress(),
            this.getRebuildProgress()
        )
    }

    /** Start a single-flight background rebuild that returns immediately without waiting for completion. */
    public startBackgroundRebuild(
        options?: VectorRebuildOptions,
        wrapJob?: (fn: () => Promise<void>) => Promise<void>
    ): BackgroundRebuildStartResult {
        return launchBackgroundVectorRebuild(
            {
                dbAdapter: this.dbAdapter,
                isDisposed: () => this.disposed,
                isRunning: () => this.isRebuildInProgress(),
                getProgress: () => this.getRebuildProgress(),
                setProgress: (next) => { this.rebuildProgress = next },
                setActivePromise: (promise) => { this.activeBackgroundRebuild = promise },
                runRebuild: (opts) => this.rebuildIndex(undefined, opts),
                disposedError: DISPOSED_MANAGER_ERROR,
            },
            options,
            wrapJob
        )
    }

    private trackRead<T>(fn: () => Promise<T>): Promise<T> {
        this.activeReads ??= new Set()
        return trackVectorRead(this.activeReads, () => this.disposed, fn)
    }

    private enqueueMutation<T>(fn: () => Promise<T>): Promise<T> {
        if (this.disposed) return Promise.reject(new Error(DISPOSED_MANAGER_ERROR))
        // [INVARIANT] Increment synchronously before any await (relied on by markRemoved); pendingRemovedIds flushes only when both counters hit 0.
        this.pendingMutationCount++
        const run = async (): Promise<T> => {
            try {
                if (this.disposed) throw new Error(DISPOSED_MANAGER_ERROR)
                return await fn()
            } finally {
                this.pendingMutationCount--
                if (this.pendingMutationCount === 0 && this.rebuildActiveCount === 0 && !this.disposed) {
                    flushPendingVectorRemovals(this.dbAdapter, this.pendingRemovedIds)
                }
            }
        }
        const next = this.writeTail.then(run, run)
        this.writeTail = next.then(() => undefined, () => undefined)
        return next
    }

    public async rebuildIndex(
        progress?: ProgressContext, options?: VectorRebuildOptions
    ): Promise<{ success: boolean; indexed: number; failed: number; firstError: string | null; warning?: string }> {
        return this.enqueueMutation(async () => {
            this.rebuildActiveCount++
            const mergedOptions = attachRebuildProgressCallback(
                options, () => this.rebuildProgress, (next) => { this.rebuildProgress = next }
            )
            try {
                const wasReady = this.ready
                await this.initialize()
                if (this.disposed) throw new Error(DISPOSED_MANAGER_ERROR)
                if (wasReady && this.dimensions !== null &&
                    typeof this.dbAdapter.getVectorMetadata === 'function' &&
                    typeof this.dbAdapter.createVecTable === 'function') {
                    this.verifyAndCreateVecTable()
                }
                return await rebuildIndex(this, this.dbAdapter, progress, mergedOptions)
            } finally {
                this.rebuildActiveCount--
                if (this.rebuildActiveCount === 0) this.rebuildProgress = null
            }
        })
    }
}
