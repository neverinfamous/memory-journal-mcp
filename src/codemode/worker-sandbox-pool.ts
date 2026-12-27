/**
 * Worker Sandbox Pool — maintains pre-warmed worker-thread sandboxes
 * with lifecycle management (age recycling, idle eviction, re-warming).
 */

import * as crypto from 'node:crypto'
import {
    DEFAULT_POOL_OPTIONS,
    type SandboxOptions,
    type PoolOptions,
    type SandboxResult,
} from './types.js'
import { WorkerSandbox } from './worker-sandbox.js'

const LIFECYCLE_INTERVAL_MS = 15_000
const MAX_WAIT_TIMEOUT_MS = 10_000

interface PoolWaiter {
    resolve: (sandbox: WorkerSandbox | null) => void
    timer: ReturnType<typeof setTimeout>
}

export interface PoolModeFlags {
    dryRunMode?: boolean | undefined
    useTestDbMode?: boolean | undefined
    maxToolInputElements?: number | undefined
    projectRegistry?: Record<string, unknown> | undefined
    pinnedWorkspace?: string | undefined
    pinnedProject?: number | undefined
    healingEnabled?: boolean | undefined
}

/**
 * Pool of persistent worker-thread sandboxes with pre-warming
 * and lifecycle management (age recycling, idle eviction, re-warming).
 */
export class WorkerSandboxPool {
    private readonly options: Required<PoolOptions>
    private readonly sandboxOptions: SandboxOptions
    private pool: WorkerSandbox[] = []
    private nextWorkerCursor = 0
    private waitQueue: PoolWaiter[] = []
    private readonly reservedSandboxes = new WeakSet<WorkerSandbox>()
    private disposed = false
    private lifecycleTimer: ReturnType<typeof setInterval> | null = null

    constructor(sandboxOptions?: SandboxOptions, poolOptions?: PoolOptions) {
        this.sandboxOptions = sandboxOptions ?? {}
        this.options = { ...DEFAULT_POOL_OPTIONS, ...poolOptions }
        if (this.options.minInstances > this.options.maxInstances) {
            this.options.minInstances = this.options.maxInstances
        }
        this.warmPool()
        this.lifecycleTimer = setInterval(() => {
            this.lifecycleSweep()
        }, LIFECYCLE_INTERVAL_MS)
        this.lifecycleTimer.unref()
    }

    /**
     * Eagerly create workers up to `minInstances`.
     */
    private warmPool(): void {
        while (this.pool.length < this.options.minInstances) {
            this.pool.push(new WorkerSandbox(this.sandboxOptions))
        }
    }

    /**
     * Periodic lifecycle sweep:
     * 1. Remove already-disposed workers
     * 2. Recycle workers that exceed maxWorkerAgeMs
     * 3. Evict idle workers (oldest first) above minInstances
     * 4. Re-warm pool to minInstances
     */
    private lifecycleSweep(): void {
        const now = Date.now()

        this.pool = this.pool.filter((w) => !w.isDisposed)

        for (let i = this.pool.length - 1; i >= 0; i--) {
            const worker = this.pool[i]
            if (
                worker &&
                !worker.isBusy &&
                !this.reservedSandboxes.has(worker) &&
                now - worker.createdAt > this.options.maxWorkerAgeMs
            ) {
                worker.dispose()
                this.pool.splice(i, 1)
            }
        }

        const idleCandidates = this.pool
            .map((w, idx) => ({ worker: w, idx }))
            .filter(
                ({ worker }) =>
                    !worker.isBusy &&
                    !this.reservedSandboxes.has(worker) &&
                    now - worker.lastUsedAt > this.options.idleTimeoutMs
            )
            .sort((a, b) => a.worker.lastUsedAt - b.worker.lastUsedAt)

        for (const { worker } of idleCandidates) {
            if (this.pool.length <= this.options.minInstances) break
            worker.dispose()
            const poolIdx = this.pool.indexOf(worker)
            if (poolIdx !== -1) this.pool.splice(poolIdx, 1)
        }

        this.warmPool()
    }

    private pickAvailableSandbox(): WorkerSandbox | null {
        if (this.disposed) return null
        const len = this.pool.length
        if (len > 0) {
            const start = this.nextWorkerCursor % len
            for (let offset = 0; offset < len; offset++) {
                const idx = (start + offset) % len
                const candidate = this.pool[idx]
                if (candidate && !candidate.isBusy && !candidate.isDisposed && !this.reservedSandboxes.has(candidate)) {
                    this.nextWorkerCursor = (idx + 1) % len
                    return candidate
                }
            }
            // [INVARIANT] Fall back to an idle unreserved disposed slot (`worker === null`) so
            // `WorkerSandbox.execute()` can lazily respawn it (`initWorker()` resets `createdAt`)
            // instead of starving `maxInstances` capacity until the periodic `lifecycleSweep`.
            for (const candidate of this.pool) {
                if (!candidate.isBusy && !this.reservedSandboxes.has(candidate)) {
                    return candidate
                }
            }
        }
        if (this.pool.length < this.options.maxInstances) {
            const created = new WorkerSandbox(this.sandboxOptions)
            this.pool.push(created)
            return created
        }
        return null
    }

    private waitForAvailableSandbox(timeoutMs: number | undefined): Promise<WorkerSandbox | null> {
        const maxQueue = Math.max(1, this.options.maxInstances * 2)
        if (this.disposed || this.waitQueue.length >= maxQueue) {
            return Promise.resolve(null)
        }
        const effectiveWait = Math.min(
            timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0
                ? Math.ceil(timeoutMs)
                : MAX_WAIT_TIMEOUT_MS,
            MAX_WAIT_TIMEOUT_MS
        )
        return new Promise<WorkerSandbox | null>((resolve) => {
            const waiter: PoolWaiter = {
                resolve,
                timer: setTimeout(() => {
                    const idx = this.waitQueue.indexOf(waiter)
                    if (idx !== -1) this.waitQueue.splice(idx, 1)
                    resolve(null)
                }, effectiveWait),
            }
            waiter.timer.unref()
            this.waitQueue.push(waiter)
        })
    }

    private releaseSandboxToNextWaiter(sandbox: WorkerSandbox): void {
        if (this.disposed || this.waitQueue.length === 0) return
        if (sandbox.isBusy || this.reservedSandboxes.has(sandbox)) return
        const nextWaiter = this.waitQueue.shift()
        if (nextWaiter === undefined) return
        clearTimeout(nextWaiter.timer)
        // [INVARIANT] Reserve sandbox before resolving waiter so concurrent execute() calls cannot steal it before microtask resume.
        this.reservedSandboxes.add(sandbox)
        nextWaiter.resolve(sandbox)
    }

    async execute(
        code: string,
        apiBindings: Record<string, unknown>,
        schemas?: Record<string, Record<string, string>>,
        timeoutMs?: number,
        contextObj?: Record<string, unknown>,
        readonlyMode?: boolean,
        maxResultSizeOverride?: number,
        modeFlags?: PoolModeFlags
    ): Promise<SandboxResult> {
        if (this.disposed) {
            return {
                success: false,
                error: 'Sandbox pool is disposed',
                metrics: { wallTimeMs: 0, cpuTimeMs: 0, memoryUsedMb: 0 },
            }
        }
        let availableSandbox =
            this.waitQueue.length === 0 ? this.pickAvailableSandbox() : null
        let reservedForUs = false

        if (!availableSandbox) {
            availableSandbox = await this.waitForAvailableSandbox(timeoutMs)
            if (this.disposed) {
                if (availableSandbox !== null) {
                    this.reservedSandboxes.delete(availableSandbox)
                }
                return {
                    success: false,
                    error: 'Sandbox pool is disposed',
                    metrics: { wallTimeMs: 0, cpuTimeMs: 0, memoryUsedMb: 0 },
                }
            }
            if (availableSandbox === null) {
                return {
                    success: false,
                    error: `Sandbox pool exhausted (max ${String(this.options.maxInstances)} concurrent executions)`,
                    metrics: { wallTimeMs: 0, cpuTimeMs: 0, memoryUsedMb: 0 },
                }
            }
            reservedForUs = true
        }

        try {
            if (reservedForUs) {
                this.reservedSandboxes.delete(availableSandbox)
            }
            return await availableSandbox.execute(
                code,
                apiBindings,
                schemas,
                timeoutMs,
                contextObj,
                readonlyMode,
                maxResultSizeOverride,
                modeFlags
            )
        } finally {
            if (reservedForUs) {
                this.reservedSandboxes.delete(availableSandbox)
            }
            this.releaseSandboxToNextWaiter(availableSandbox)
        }
    }

    get isDisposed(): boolean {
        return this.disposed
    }

    getActiveCount(): number {
        return this.pool.filter((s) => s.isBusy).length
    }

    dispose(): void {
        this.disposed = true
        if (this.lifecycleTimer !== null) {
            clearInterval(this.lifecycleTimer)
            this.lifecycleTimer = null
        }
        while (this.waitQueue.length > 0) {
            const waiter = this.waitQueue.shift()
            if (waiter !== undefined) {
                clearTimeout(waiter.timer)
                waiter.resolve(null)
            }
        }
        for (const worker of this.pool) {
            worker.dispose()
        }
        this.pool = []
    }

    readonly poolId = crypto.randomUUID()
}
