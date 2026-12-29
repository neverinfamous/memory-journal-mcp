/**
 * memory-journal-mcp - Worker Sandbox (worker_threads)
 *
 * Production-grade sandboxed execution using `node:worker_threads`.
 * Provides true V8 isolate boundary with resource limits,
 * hard timeouts, and MessagePort RPC bridge.
 */

import { Worker, MessageChannel, type ResourceLimits } from 'node:worker_threads'
import { fileURLToPath } from 'node:url'
import * as path from 'node:path'
import {
    DEFAULT_SANDBOX_OPTIONS,
    type SandboxOptions,
    type SandboxResult,
} from './types.js'
import {
    createHostRpcMessageHandler,
    getAllowedMethodMetadata,
} from './worker-rpc-handler.js'
import { sanitizeErrorForLogging } from '../utils/security-utils.js'
import {
    formatTimedOutExecutionError,
    resolveEffectiveMaxResultSize,
    resolveEffectiveSandboxTimeout,
    sanitizeFailedSandboxResult,
    type InFlightRpcEntry,
    type WorkerDispatchParams,
} from './worker-sandbox-helpers.js'

export function isSourceCodemodeDir(currentDir: string): boolean {
    const parts = currentDir.split(/[/\\]/).filter((part) => part.length > 0)
    const parent = parts[parts.length - 2]
    const base = parts[parts.length - 1]
    return parent === 'src' && base === 'codemode'
}

/**
 * Resolve the worker script path relative to this module.
 * The worker-script.ts compiles to worker-script.js in the dist/ directory.
 */
function getWorkerScriptPath(): string {
    const currentDir = path.dirname(fileURLToPath(import.meta.url))
    // If we're executing directly from src/ (e.g. during vitest runs), point to the built dist/ version
    if (isSourceCodemodeDir(currentDir)) {
        return path.resolve(process.cwd(), 'dist/worker-script.js')
    }
    return path.join(currentDir, 'worker-script.js')
}

export class WorkerSandbox {
    private readonly options: Required<SandboxOptions>
    private worker: Worker | null = null
    public isBusy = false
    public createdAt: number = Date.now()
    public lastUsedAt: number = Date.now()
    private currentExecution: {
        resolve: (result: SandboxResult) => void
        timeoutHandle: NodeJS.Timeout
        hostPort: MessagePort
        startTime: number
        startRss: number
        rpcCalls: number
        inFlightRpcs: Map<number, InFlightRpcEntry>
    } | null = null
    private executionId = 0
    private lastSentMethodListKey: string | null = null
    private lastSentSchemas: Record<string, Record<string, string>> | undefined
    private hasSentSchemas = false
    private lastSentProjectRegistry: Record<string, unknown> | undefined
    private hasSentProjectRegistry = false

    private resetSentMetadata(): void {
        this.lastSentMethodListKey = null
        this.lastSentSchemas = undefined
        this.hasSentSchemas = false
        this.lastSentProjectRegistry = undefined
        this.hasSentProjectRegistry = false
    }

    public get isDisposed(): boolean {
        return this.worker === null && !this.isBusy
    }

    constructor(options?: SandboxOptions) {
        const merged = { ...DEFAULT_SANDBOX_OPTIONS, ...options }
        const rawMem = merged.memoryLimitMb
        merged.memoryLimitMb =
            typeof rawMem === 'number' && Number.isSafeInteger(rawMem) && rawMem > 0
                ? rawMem
                : DEFAULT_SANDBOX_OPTIONS.memoryLimitMb
        this.options = merged
        this.initWorker()
    }

    private initWorker(): void {
        this.resetSentMetadata()
        this.createdAt = Date.now()
        const resourceLimits: ResourceLimits = {
            maxOldGenerationSizeMb: this.options.memoryLimitMb,
            maxYoungGenerationSizeMb: Math.max(8, Math.floor(this.options.memoryLimitMb / 8)),
        }

        const spawnedWorker = new Worker(getWorkerScriptPath(), {
            workerData: {},
            env: {},
            resourceLimits,
        })
        this.worker = spawnedWorker
        spawnedWorker.unref()

        spawnedWorker.on(
            'message',
            (msg: { type: string; id: number; result: SandboxResult; fatal?: boolean }) => {
                if (this.worker !== spawnedWorker) return
                // [INVARIANT] Ignore stale RESULT messages from a previous (timed-out) execution.
                if (msg.type === 'RESULT' && this.currentExecution && msg.id === this.executionId) {
                    clearTimeout(this.currentExecution.timeoutHandle)
                    this.currentExecution.hostPort.close()

                    const endTime = performance.now()
                    const endRss = process.memoryUsage.rss()
                    const result = msg.result
                    sanitizeFailedSandboxResult(result)

                    const rawCpu = result.metrics.cpuTimeMs
                    const safeCpu = typeof rawCpu === 'number' && Number.isFinite(rawCpu) && rawCpu >= 0 ? rawCpu : 0
                    result.metrics = {
                        wallTimeMs: Math.max(0, Math.round(endTime - this.currentExecution.startTime)),
                        cpuTimeMs: safeCpu,
                        memoryUsedMb: Math.max(
                            0,
                            Math.round((endRss - this.currentExecution.startRss) / 1024 / 1024)
                        ),
                        rpcCalls: this.currentExecution.rpcCalls,
                        timedOut: false,
                        workerRestarted: msg.fatal === true,
                    }

                    const resolve = this.currentExecution.resolve
                    this.currentExecution = null
                    this.isBusy = false
                    this.lastUsedAt = Date.now()
                    if (msg.fatal === true) {
                        // [INVARIANT] Evict and terminate tainted worker when unhandled async rejection/exception fired.
                        this.worker = null
                        this.resetSentMetadata()
                        spawnedWorker.terminate().catch((err: unknown) => {
                            const detail = sanitizeErrorForLogging(
                                err instanceof Error ? err.message : String(err)
                            )
                            process.stderr.write(`Code mode worker terminate failed: ${detail}\n`)
                        })
                    } else {
                        this.worker.unref()
                    }
                    resolve(result)
                }
            }
        )

        spawnedWorker.on('error', (err: Error) => {
            if (this.worker !== spawnedWorker) return
            this.handleWorkerDeath(
                sanitizeErrorForLogging(err.message),
                err.stack !== undefined ? sanitizeErrorForLogging(err.stack) : undefined
            )
        })

        spawnedWorker.on('exit', (exitCode) => {
            if (this.worker !== spawnedWorker) return
            if (exitCode !== 0 || this.currentExecution !== null) {
                this.handleWorkerDeath(
                    `🛠️ AUTONOMOUS HEALING: Worker execution timed out or ran out of memory. Avoid executing hundreds of sequential RPC calls (e.g. inside a loop calling getEntryById) or unbounded loops without keyset/offset pagination. For project counts and aggregates, use 'mj.analytics.getStatistics({ projectBreakdown: true })' or 'mj.admin.listProjects()' instead of iterating entries. Reduce batch/sample size or filter results server-side. (Worker exit code ${String(exitCode)})`
                )
            } else {
                this.worker = null
            }
        })
    }

    private handleWorkerDeath(errorMsg: string, stack?: string, isTimeout = false): void {
        if (this.currentExecution) {
            clearTimeout(this.currentExecution.timeoutHandle)
            this.currentExecution.hostPort.close()

            const endTime = performance.now()
            const endRss = process.memoryUsage.rss()

            const resolve = this.currentExecution.resolve
            const startTime = this.currentExecution.startTime
            const startRss = this.currentExecution.startRss
            const rpcCalls = this.currentExecution.rpcCalls
            this.currentExecution = null
            this.isBusy = false

            resolve({
                success: false,
                error: sanitizeErrorForLogging(errorMsg),
                ...(stack !== undefined ? { stack: sanitizeErrorForLogging(stack) } : {}),
                metrics: {
                    wallTimeMs: Math.max(0, Math.round(endTime - startTime)),
                    cpuTimeMs: 0,
                    memoryUsedMb: Math.max(0, Math.round((endRss - startRss) / 1024 / 1024)),
                    rpcCalls,
                    timedOut: isTimeout,
                    workerRestarted: true,
                },
            })
        }
        this.worker = null
        this.resetSentMetadata()
    }

    dispose(): void {
        this.isBusy = false
        this.resetSentMetadata()
        if (this.currentExecution) {
            const exec = this.currentExecution
            this.currentExecution = null
            clearTimeout(exec.timeoutHandle)
            exec.hostPort.close()
            exec.resolve({
                success: false,
                error: 'Worker sandbox disposed',
                metrics: { wallTimeMs: 0, cpuTimeMs: 0, memoryUsedMb: 0 },
            })
        }
        if (this.worker) {
            const worker = this.worker
            this.worker = null
            worker.terminate().catch((err: unknown) => {
                const detail = sanitizeErrorForLogging(err instanceof Error ? err.message : String(err))
                process.stderr.write(`Code mode worker terminate failed: ${detail}\n`)
            })
        }
    }

    private terminateTimedOutExecution(timedOutId: number, effectiveTimeoutMs: number): void {
        const worker = this.worker
        // [INVARIANT] Detach the dying worker immediately so a queued RESULT/exit from the timed-out
        // execution cannot clear isBusy and expose a terminating worker to the next pooled execute().
        this.worker = null
        this.resetSentMetadata()
        if (this.currentExecution !== null && this.executionId === timedOutId) {
            this.handleWorkerDeath(
                formatTimedOutExecutionError(
                    this.currentExecution.inFlightRpcs,
                    performance.now(),
                    effectiveTimeoutMs
                ),
                undefined,
                true
            )
        }
        if (worker === null) return
        worker.terminate().catch((err: unknown) => {
            const detail = sanitizeErrorForLogging(err instanceof Error ? err.message : String(err))
            process.stderr.write(`Code mode worker terminate failed: ${detail}\n`)
        })
    }

    private dispatchWorkerMessage(params: WorkerDispatchParams): void {
        // [INVARIANT] A DataCloneError (non-cloneable context/metadata) must release ports, timer and isBusy.
        try {
            if (this.worker === null) throw new Error('Code mode worker is not available')
            const sendMethodList = params.methodListKey !== this.lastSentMethodListKey
            const sendSchemas = !this.hasSentSchemas || params.schemas !== this.lastSentSchemas
            const sendProjectRegistry =
                (!this.hasSentProjectRegistry && params.projectRegistry !== undefined) ||
                (this.hasSentProjectRegistry && params.projectRegistry !== this.lastSentProjectRegistry)
            const payload: {
                type: 'EXECUTE'
                id: number
                code: string
                timeoutMs: number
                maxResultSize: number
                rpcPort: MessagePort
                contextObj: Record<string, unknown> | undefined
                readonlyMode: boolean | undefined
                dryRunMode?: boolean | undefined
                useTestDbMode?: boolean | undefined
                methodList?: Record<string, string[]> | undefined
                schemaList?: Record<string, Record<string, string>> | undefined
                projectRegistry?: Record<string, unknown> | undefined
                pinnedWorkspace?: string | undefined
                pinnedProject?: number | undefined
                healingEnabled?: boolean | undefined
            } = {
                type: 'EXECUTE',
                id: this.executionId,
                code: params.code,
                timeoutMs: params.effectiveTimeout,
                maxResultSize: params.maxResultSize,
                rpcPort: params.workerPort,
                contextObj: params.contextObj,
                readonlyMode: params.readonlyMode,
                ...(params.dryRunMode !== undefined ? { dryRunMode: params.dryRunMode } : {}),
                ...(params.useTestDbMode !== undefined ? { useTestDbMode: params.useTestDbMode } : {}),
                ...(params.healingEnabled !== undefined ? { healingEnabled: params.healingEnabled } : {}),
                ...(params.pinnedWorkspace !== undefined
                    ? { pinnedWorkspace: params.pinnedWorkspace }
                    : {}),
                ...(params.pinnedProject !== undefined ? { pinnedProject: params.pinnedProject } : {}),
                ...(sendMethodList ? { methodList: params.methodList } : {}),
                ...(sendSchemas && params.schemas !== undefined
                    ? { schemaList: params.schemas }
                    : {}),
                ...(sendProjectRegistry ? { projectRegistry: params.projectRegistry } : {}),
            }
            // [INVARIANT] Explicit `undefined` property (vs omitted key) signals `resolveWorkerMetadata` to clear warm-worker cached schemas.
            if (sendSchemas && params.schemas === undefined && this.lastSentSchemas !== undefined) {
                payload.schemaList = undefined
            }
            this.worker.postMessage(payload, [params.workerPort])
            if (sendMethodList) this.lastSentMethodListKey = params.methodListKey
            if (sendSchemas) {
                this.lastSentSchemas = params.schemas
                this.hasSentSchemas = true
            }
            if (sendProjectRegistry) {
                this.lastSentProjectRegistry = params.projectRegistry
                this.hasSentProjectRegistry = true
            }
        } catch (err: unknown) {
            clearTimeout(params.timeoutHandle)
            params.hostPort.close()
            params.workerPort.close()
            this.worker?.unref()
            this.currentExecution = null
            this.isBusy = false
            const detail = sanitizeErrorForLogging(err instanceof Error ? err.message : String(err))
            params.resolve({
                success: false,
                error: `Code Mode could not dispatch the execution (${detail}). Ensure \`context\` contains only JSON-serializable values.`,
                metrics: {
                    wallTimeMs: Math.round(performance.now() - params.startTime),
                    cpuTimeMs: 0,
                    memoryUsedMb: 0,
                },
            })
        }
    }

    private attachHostRpcHandler(
        hostPort: MessageChannel['port1'],
        apiBindings: Record<string, unknown>,
        methodSets: ReturnType<typeof getAllowedMethodMetadata>['methodSets'],
        maxToolInputElements?: number,
        readonlyMode?: boolean,
        dryRunMode?: boolean,
        useTestDbMode?: boolean,
        healingEnabled?: boolean
    ): void {
        const interceptArgs = healingEnabled !== false
        const hostBaselineFlags = {
            ...(readonlyMode === true ? { readonly: true } : {}),
            ...(dryRunMode === true ? { dryRun: true } : {}),
            ...(useTestDbMode === true ? { useTestDb: true } : {}),
            ...(interceptArgs ? { interceptArgs: true } : {}),
        }
        const inFlightRpcs = this.currentExecution?.inFlightRpcs
        const innerHandler = createHostRpcMessageHandler(
            apiBindings,
            hostPort,
            methodSets,
            maxToolInputElements,
            hostBaselineFlags,
            inFlightRpcs !== undefined
                ? {
                      onStart: (id, label) => {
                          inFlightRpcs.set(id, { label, startedAt: performance.now() })
                      },
                      onEnd: (id) => {
                          inFlightRpcs.delete(id)
                      },
                  }
                : undefined
        )
        hostPort.on('message', (msg: Parameters<typeof innerHandler>[0]) => {
            if (this.currentExecution !== null) {
                this.currentExecution.rpcCalls++
            }
            innerHandler(msg)
        })
    }

    private ensureWorkerInitialized(): SandboxResult | null {
        if (this.worker) return null
        try {
            this.initWorker()
            return null
        } catch (err: unknown) {
            return {
                success: false,
                error: sanitizeErrorForLogging(err instanceof Error ? err.message : String(err)),
                metrics: { wallTimeMs: 0, cpuTimeMs: 0, memoryUsedMb: 0 },
            }
        }
    }

    /**
     * [INVARIANT] Never rejects on busy/timeout/OOM/`DataCloneError`; returns `{ success: false }` `SandboxResult`.
     */
    async execute(
        code: string,
        apiBindings: Record<string, unknown>,
        schemas?: Record<string, Record<string, string>>,
        timeoutMs?: number,
        contextObj?: Record<string, unknown>,
        readonlyMode?: boolean,
        maxResultSizeOverride?: number,
        modeFlags?: {
            dryRunMode?: boolean | undefined
            useTestDbMode?: boolean | undefined
            maxToolInputElements?: number | undefined
            projectRegistry?: Record<string, unknown> | undefined
            pinnedWorkspace?: string | undefined
            pinnedProject?: number | undefined
            healingEnabled?: boolean | undefined
        }
    ): Promise<SandboxResult> {
        if (this.isBusy || this.currentExecution !== null) {
            return {
                success: false,
                error: 'WorkerSandbox is already executing a task',
                metrics: { wallTimeMs: 0, cpuTimeMs: 0, memoryUsedMb: 0 },
            }
        }

        const effectiveTimeout = resolveEffectiveSandboxTimeout(timeoutMs, this.options.timeoutMs)
        const initFailure = this.ensureWorkerInitialized()
        if (initFailure !== null) return initFailure
        this.isBusy = true
        this.executionId++
        const startTime = performance.now()
        const startRss = process.memoryUsage.rss()

        return await new Promise<SandboxResult>((resolve) => {
            let timeoutHandle: NodeJS.Timeout | undefined
            let hostPort: MessageChannel['port1'] | undefined
            let workerPort: MessageChannel['port2'] | undefined
            try {
                const { methodList, methodListKey, methodSets } =
                    getAllowedMethodMetadata(apiBindings)
                const ch = new MessageChannel()
                hostPort = ch.port1
                workerPort = ch.port2
                const timedOutId = this.executionId
                timeoutHandle = setTimeout(() => {
                    this.terminateTimedOutExecution(timedOutId, effectiveTimeout)
                }, effectiveTimeout)
                timeoutHandle.unref()

                this.currentExecution = { resolve, hostPort, startTime, startRss, timeoutHandle, rpcCalls: 0, inFlightRpcs: new Map() }
                this.attachHostRpcHandler(hostPort, apiBindings, methodSets, modeFlags?.maxToolInputElements, readonlyMode, modeFlags?.dryRunMode, modeFlags?.useTestDbMode, modeFlags?.healingEnabled)
                this.worker?.ref()

                this.dispatchWorkerMessage({
                    code, methodList, methodListKey, schemas, effectiveTimeout,
                    maxResultSize: resolveEffectiveMaxResultSize(maxResultSizeOverride),
                    workerPort, hostPort, timeoutHandle, contextObj, readonlyMode,
                    dryRunMode: modeFlags?.dryRunMode, useTestDbMode: modeFlags?.useTestDbMode,
                    healingEnabled: modeFlags?.healingEnabled, projectRegistry: modeFlags?.projectRegistry,
                    pinnedWorkspace: modeFlags?.pinnedWorkspace, pinnedProject: modeFlags?.pinnedProject,
                    startTime, resolve,
                })
            } catch (setupError) {
                if (timeoutHandle !== undefined) clearTimeout(timeoutHandle)
                hostPort?.close()
                workerPort?.close()
                this.worker?.unref()
                this.isBusy = false
                this.currentExecution = null
                resolve({
                    success: false,
                    error: sanitizeErrorForLogging(
                        setupError instanceof Error ? setupError.message : String(setupError)
                    ),
                    metrics: { wallTimeMs: 0, cpuTimeMs: 0, memoryUsedMb: 0 },
                })
            }
        })
    }
}

export { WorkerSandboxPool } from './worker-sandbox-pool.js'
