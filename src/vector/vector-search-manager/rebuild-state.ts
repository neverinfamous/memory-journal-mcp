/**
 * [INTENT] Single-flight vector rebuild state, cancellation, and lazy initialization helpers.
 */

import type { IDatabaseAdapter } from '../../database/core/interfaces.js'
import { effectiveWorkspace } from '../../database/workspace-scope.js'
import { logger } from '../../utils/logger.js'
import {
    DISPOSED_MANAGER_ERROR,
    disposePipelineHandle,
    isEmbeddingFormatVersionStale,
} from './lifecycle-helpers.js'
import { REBUILD_BATCH_SIZE, REBUILD_PAGE_SIZE } from './types.js'

export const MAX_REBUILD_BATCH_DELAY_MS = 1_000

export interface VectorRebuildProgress {
    inProgress: boolean
    processed: number
    total: number
    indexed: number
    failed: number
    startedAt: string
}

export interface VectorRebuildOptions {
    force?: boolean | undefined
    allowFormatUpgrade?: boolean | undefined
    batchSize?: number | undefined
    pageSize?: number | undefined
    batchDelayMs?: number | undefined
    projectNumber?: number | undefined
    workspaceId?: string | undefined
    sessionId?: string | undefined
    onProgress?:
        | ((snapshot: { processed: number; total: number; indexed: number; failed: number }) => void)
        | undefined
}

export interface BackgroundRebuildStartResult {
    started: boolean
    alreadyRunning: boolean
    totalEntries: number
    progress: VectorRebuildProgress | null
}

export interface ParsedRebuildOptions {
    force: boolean
    allowFormatUpgrade: boolean
    batchSize: number
    pageSize: number
    batchDelayMs: number
    wsScope: string
    projectNumber: number | undefined
}

export function parseRebuildOptions(options?: VectorRebuildOptions): ParsedRebuildOptions {
    const rawBatch = options?.batchSize
    const batchSize =
        typeof rawBatch === 'number' && Number.isFinite(rawBatch) && rawBatch >= 1
            ? Math.min(Math.floor(rawBatch), 1000)
            : REBUILD_BATCH_SIZE
    const rawPage = options?.pageSize
    const pageSize =
        typeof rawPage === 'number' && Number.isFinite(rawPage) && rawPage >= 1
            ? Math.min(Math.floor(rawPage), 5000)
            : REBUILD_PAGE_SIZE
    const rawDelay = options?.batchDelayMs
    const batchDelayMs =
        typeof rawDelay === 'number' && Number.isFinite(rawDelay) && rawDelay > 0
            ? Math.min(Math.floor(rawDelay), MAX_REBUILD_BATCH_DELAY_MS)
            : 0
    const wsScope = options?.workspaceId !== undefined ? effectiveWorkspace(options.workspaceId) : '*'
    return {
        force: options?.force ?? false,
        allowFormatUpgrade: options?.allowFormatUpgrade ?? true,
        batchSize,
        pageSize,
        batchDelayMs,
        wsScope,
        projectNumber: options?.projectNumber,
    }
}

export function countActiveEntriesSafely(
    dbAdapter: IDatabaseAdapter,
    workspaceId = '*',
    projectNumber?: number
): number {
    try {
        return dbAdapter.getActiveEntryCount(workspaceId, projectNumber)
    } catch (error: unknown) {
        logger.warning('Failed to count active entries for vector manager', {
            error: error instanceof Error ? error.message : String(error),
        })
        return 0
    }
}

/** Sleep for `delayMs` with `.unref()` and immediate cancellation when `registerWakeup` fires on dispose. */
export function sleepCancelableDelay(
    delayMs: number,
    registerWakeup: ((fn: () => void) => () => void) | undefined,
    setTimeoutImpl: typeof globalThis.setTimeout
): Promise<void> {
    return new Promise((resolve) => {
        let settled = false
        let unregister: (() => void) | undefined
        const finish = (): void => {
            if (settled) return
            settled = true
            const cleanup = unregister
            unregister = undefined
            cleanup?.()
            clearTimeout(handle)
            resolve()
        }
        const handle = setTimeoutImpl(finish, delayMs)
        if (typeof handle === 'object' && handle !== null && 'unref' in handle && typeof handle.unref === 'function') {
            handle.unref()
        }
        unregister = registerWakeup?.(finish)
    })
}

export function createInitialRebuildProgress(total: number): VectorRebuildProgress {
    return {
        inProgress: true,
        processed: 0,
        total,
        indexed: 0,
        failed: 0,
        startedAt: new Date().toISOString(),
    }
}

export function cleanupStaleVectorsSafely(dbAdapter: IDatabaseAdapter): string | undefined {
    if (typeof dbAdapter.cleanupStaleVectors !== 'function') return undefined
    try {
        dbAdapter.cleanupStaleVectors()
        return undefined
    } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        logger.warning('Failed to cleanup stale vectors after rebuild', { error: err })
        return message
    }
}

export interface BackgroundRebuildHost {
    dbAdapter: IDatabaseAdapter
    isDisposed: () => boolean
    isRunning: () => boolean
    getProgress: () => VectorRebuildProgress | null
    setProgress: (progress: VectorRebuildProgress | null) => void
    setActivePromise: (promise: Promise<unknown> | null) => void
    runRebuild: (options?: VectorRebuildOptions) => Promise<{
        success: boolean
        indexed: number
        failed: number
        firstError: string | null
        warning?: string
    }>
    disposedError: string
}

function createRebuildExecutor(
    host: BackgroundRebuildHost,
    options: VectorRebuildOptions | undefined,
    sessionMeta: { sessionId?: string }
): () => Promise<void> {
    return async (): Promise<void> => {
        try {
            const res = await host.runRebuild(options)
            if (!res.success && !host.isDisposed()) {
                logger.warning('Background vector rebuild completed with errors', {
                    ...sessionMeta,
                    indexed: res.indexed,
                    failed: res.failed,
                    firstError: res.firstError,
                })
            }
        } catch (err: unknown) {
            if (!host.isDisposed()) {
                logger.error('Background vector rebuild failed', {
                    ...sessionMeta,
                    error: err instanceof Error ? err.message : String(err),
                })
            }
        }
    }
}

export function launchBackgroundVectorRebuild(
    host: BackgroundRebuildHost,
    options?: VectorRebuildOptions,
    wrapJob?: (fn: () => Promise<void>) => Promise<void>
): BackgroundRebuildStartResult {
    if (host.isDisposed()) {
        throw new Error(host.disposedError)
    }
    if (host.isRunning()) {
        const current = host.getProgress()
        return {
            started: false,
            alreadyRunning: true,
            totalEntries: current?.total ?? 0,
            progress: current,
        }
    }
    const parsed = parseRebuildOptions(options)
    let totalEntries = 0
    try {
        totalEntries = host.dbAdapter.getActiveEntryCount(parsed.wsScope, parsed.projectNumber)
    } catch (err: unknown) {
        logger.warning('Failed to count entries before background vector rebuild', { error: err })
    }
    host.setProgress(createInitialRebuildProgress(totalEntries))

    const sessionMeta = options?.sessionId !== undefined ? { sessionId: options.sessionId } : {}
    const execute = createRebuildExecutor(host, options, sessionMeta)

    let jobPromise: Promise<void>
    try {
        jobPromise = wrapJob !== undefined ? wrapJob(execute) : execute()
    } catch (err: unknown) {
        host.setProgress(null)
        throw err
    }

    const runner = jobPromise
        .catch((err: unknown) => {
            if (!host.isDisposed()) {
                logger.warning('Background vector rebuild wrapper rejected', {
                    ...sessionMeta,
                    error: err instanceof Error ? err.message : String(err),
                })
            }
        })
        .finally(() => {
            host.setActivePromise(null)
            if (!host.isRunning()) {
                host.setProgress(null)
            }
        })
    host.setActivePromise(runner)

    return {
        started: true,
        alreadyRunning: false,
        totalEntries,
        progress: host.getProgress(),
    }
}

export interface VectorStatsSnapshot {
    itemCount: number | null
    dimensions: number
    modelName: string
    isReady: boolean
    formatVersionStale: boolean
    rebuildInProgress: boolean
    rebuildProgress?: VectorRebuildProgress
}

export function collectVectorStatsSnapshot(
    dbAdapter: IDatabaseAdapter,
    dimensions: number | null,
    modelName: string,
    ready: boolean,
    rebuildInProgress: boolean,
    rebuildProgress: VectorRebuildProgress | null
): VectorStatsSnapshot {
    let itemCount: number | null = null
    let isReady = false
    let formatVersionStale = false
    try {
        itemCount = dbAdapter.getVectorCount()
        isReady = ready
        formatVersionStale = isEmbeddingFormatVersionStale(dbAdapter, itemCount)
    } catch (error) {
        logger.warning('Failed to get vector search stats', { error })
    }
    return {
        itemCount,
        dimensions: dimensions ?? 0,
        modelName,
        isReady,
        formatVersionStale,
        rebuildInProgress,
        ...(rebuildProgress !== null ? { rebuildProgress } : {}),
    }
}

export function attachRebuildProgressCallback(
    options: VectorRebuildOptions | undefined,
    getProgress: () => VectorRebuildProgress | null,
    setProgress: (next: VectorRebuildProgress) => void
): VectorRebuildOptions {
    const startedAt = getProgress()?.startedAt ?? new Date().toISOString()
    return {
        ...options,
        onProgress: (snapshot) => {
            setProgress({
                ...(getProgress() ?? createInitialRebuildProgress(snapshot.total)),
                inProgress: true,
                processed: snapshot.processed,
                total: snapshot.total,
                indexed: snapshot.indexed,
                failed: snapshot.failed,
                startedAt,
            })
            options?.onProgress?.(snapshot)
        },
    }
}

export interface VectorInitHost {
    modelName: string
    hasCustomEmbeddingFn: boolean
    generateProbe: () => Promise<Float32Array>
    loadDefaultModel: () => Promise<void>
    setCustomProbeResult: (dimensions: number) => void
    isDisposed: () => boolean
    verifyAndCreateVecTable: () => void
    markReady: () => void
    resetOnFailure: () => unknown
}

export async function runVectorManagerInitialize(host: VectorInitHost): Promise<void> {
    try {
        logger.info('Initializing vector search...')
        if (host.hasCustomEmbeddingFn) {
            logger.info('Detecting embedding dimensions via custom embedding generator...')
            const testEmbedding = await host.generateProbe()
            if (testEmbedding.length === 0 || !Number.isSafeInteger(testEmbedding.length)) {
                throw new Error(
                    `Invalid embedding dimensions (${String(testEmbedding.length)}) returned for ${host.modelName}`
                )
            }
            host.setCustomProbeResult(testEmbedding.length)
            logger.info(`Detected ${String(testEmbedding.length)} dimensions for ${host.modelName}`)
        } else {
            await host.loadDefaultModel()
        }
        if (host.isDisposed()) throw new Error(DISPOSED_MANAGER_ERROR)
        host.verifyAndCreateVecTable()
        if (host.isDisposed()) throw new Error(DISPOSED_MANAGER_ERROR)
        host.markReady()
        logger.info('Vector search initialized successfully')
    } catch (error) {
        const failedPipeline = host.resetOnFailure()
        await disposePipelineHandle(failedPipeline)
        logger.error('Failed to initialize vector search', {
            error: error instanceof Error ? error.message : String(error),
        })
        throw error
    }
}
