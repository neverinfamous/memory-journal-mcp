import type { VectorSearchManager } from '../../vector/vector-search-manager/index.js'
import { logger } from '../../utils/logger.js'
import { MemoryJournalMcpError } from '../../types/errors.js'
import type { MaintenanceManager } from '../../utils/maintenance-lock.js'

export const SMALL_CORPUS_AUTO_UPGRADE_MAX_ENTRIES = 1_000
export const POST_BOOT_FORMAT_UPGRADE_DELAY_MS = 15_000
export const AUTO_UPGRADE_BATCH_DELAY_MS = 50

export interface PostBootFormatUpgradeOptions {
    primaryVectorManager: VectorSearchManager
    primaryTeamVectorManager?: VectorSearchManager | undefined
    maintenanceManager?: MaintenanceManager | undefined
    autoUpgradeVectors: boolean
    isCancelled: () => boolean
    delayMs?: number | undefined
    smallCorpusMaxEntries?: number | undefined
}

function buildMaintenanceJobWrapper(
    maintenanceManager: MaintenanceManager | undefined,
    label: string
): ((fn: () => Promise<void>) => Promise<void>) | undefined {
    if (maintenanceManager === undefined) return undefined
    return async (fn: () => Promise<void>): Promise<void> => {
        try {
            await maintenanceManager.withActiveJob(fn)
        } catch (err: unknown) {
            if (err instanceof MemoryJournalMcpError && err.code === 'MAINTENANCE_MODE') {
                logger.info('Deferred post-boot vector format upgrade during maintenance', {
                    module: 'McpServer',
                    target: label,
                })
                return
            }
            throw err
        }
    }
}

export function evaluateManagerFormatUpgrade(
    manager: VectorSearchManager,
    label: 'personal' | 'team',
    opts: {
        autoUpgradeVectors: boolean
        smallCorpusMaxEntries: number
        maintenanceManager?: MaintenanceManager | undefined
        isCancelled: () => boolean
    }
): 'started' | 'advised' | 'skipped' {
    const isDisposed =
        typeof manager.isDisposed === 'function' && manager.isDisposed()
    if (
        opts.isCancelled() ||
        isDisposed ||
        typeof manager.getStats !== 'function' ||
        typeof manager.getActiveEntryCount !== 'function' ||
        typeof manager.startBackgroundRebuild !== 'function'
    ) {
        return 'skipped'
    }
    const stats = manager.getStats()
    if (!stats.formatVersionStale || stats.rebuildInProgress) return 'skipped'

    const activeEntries = manager.getActiveEntryCount('*')
    if (activeEntries <= 0) return 'skipped'

    const isSmallCorpus = activeEntries <= opts.smallCorpusMaxEntries
    if (!isSmallCorpus && !opts.autoUpgradeVectors) {
        logger.info('Vector embeddings use legacy format (v1); manual upgrade recommended', {
            module: 'McpServer',
            target: label,
            activeEntries,
            threshold: opts.smallCorpusMaxEntries,
            hint:
                label === 'team'
                    ? 'Run team_rebuild_vector_index({ workspace_id: "*", background: true }) or `memory-journal-mcp admin rebuild-index --team --all-workspaces`.'
                    : 'Run rebuild_vector_index({ workspace_id: "*", background: true }) or `memory-journal-mcp admin rebuild-index --all-workspaces` (or enable --auto-upgrade-vectors).',
        })
        return 'advised'
    }

    const batchDelayMs = isSmallCorpus ? 0 : AUTO_UPGRADE_BATCH_DELAY_MS
    const wrapJob = buildMaintenanceJobWrapper(opts.maintenanceManager, label)
    const started = manager.startBackgroundRebuild(
        {
            workspaceId: '*',
            allowFormatUpgrade: true,
            batchDelayMs,
        },
        wrapJob
    )
    if (started.started) {
        logger.info('Started post-boot background v1->v2 vector format upgrade', {
            module: 'McpServer',
            target: label,
            activeEntries,
            throttled: batchDelayMs > 0,
        })
        return 'started'
    }
    return 'skipped'
}

/**
 * Schedule a one-shot post-boot check (after startup readiness settles) to upgrade stale v1
 * embeddings to v2 automatically on small corpora (<=1,000 entries) or when `--auto-upgrade-vectors`
 * is explicitly enabled. Returns a cleanup callback that cancels the timer on shutdown.
 */
export function schedulePostBootFormatUpgrade(
    afterInit: Promise<unknown>,
    options: PostBootFormatUpgradeOptions
): () => void {
    const delayMs = options.delayMs ?? POST_BOOT_FORMAT_UPGRADE_DELAY_MS
    const smallCorpusMaxEntries =
        options.smallCorpusMaxEntries ?? SMALL_CORPUS_AUTO_UPGRADE_MAX_ENTRIES
    let timer: NodeJS.Timeout | null = null
    let localCancelled = false

    const cancel = (): void => {
        localCancelled = true
        if (timer !== null) {
            clearTimeout(timer)
            timer = null
        }
    }

    const onSettled = (): void => {
        if (localCancelled || options.isCancelled()) return
        timer = setTimeout(() => {
            timer = null
            if (localCancelled || options.isCancelled()) return
            const evalOpts = {
                autoUpgradeVectors: options.autoUpgradeVectors,
                smallCorpusMaxEntries,
                maintenanceManager: options.maintenanceManager,
                isCancelled: () => localCancelled || options.isCancelled(),
            }
            try {
                evaluateManagerFormatUpgrade(options.primaryVectorManager, 'personal', evalOpts)
                if (options.primaryTeamVectorManager !== undefined) {
                    evaluateManagerFormatUpgrade(options.primaryTeamVectorManager, 'team', evalOpts)
                }
            } catch (err: unknown) {
                logger.debug('Skipped post-boot vector format upgrade check due to error', {
                    module: 'McpServer',
                    error: err instanceof Error ? err.message : String(err),
                })
            }
        }, delayMs)
        timer.unref()
    }

    // [INVARIANT] Use two-arg `.then(onSettled, onSettled)` instead of `.finally(...)` so a
    // rejecting `afterInit` promise never surfaces as an unhandled rejection.
    void afterInit.then(onSettled, onSettled)

    return cancel
}
