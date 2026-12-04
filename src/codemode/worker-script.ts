/**
 * memory-journal-mcp - Worker Script (Worker Thread Entry Point)
 *
 * Runs inside `node:worker_threads`. Receives serialized API bindings,
 * builds an async Proxy API object (`mj.*`), and executes user code
 * within a secondary `vm.createContext` boundary.
 */

import { parentPort } from 'node:worker_threads'
import type * as vm from 'node:vm'

// Capture host macrotask scheduler before prototype/global hardening runs.
const hostSetImmediate = setImmediate
import type { ProjectRegistryEntry } from '../types/index.js'
import type { SandboxResult, ExecutionMetrics } from './types.js'
import { transformAutoReturn } from './auto-return.js'
import { validateSandboxCode } from './security.js'
import { DEFAULT_SECURITY_CONFIG } from './types.js'
import { readProjectRegistryPayload, setActiveProjectRegistry } from './normalizers/generic-field-aliases.js'
import { buildApiProxy } from './worker-api-proxy.js'
import { hardenOuterFunctionPrototypes } from './worker/prototype-hardening.js'
import { schedulePrewarmContext, takePrewarmedContext } from './worker/prewarmed-context.js'
import { createExecutionRpcBridge, type ExecutionRpcBridge } from './worker/execution-rpc-bridge.js'
import { createSafeFsShim } from './worker/node-shims.js'
import { createUpdateMemoryFn, createContextProxy } from './worker/namespace-shims.js'
import { deepFreezeContextClone } from './worker/result-proxy-aliases.js'
import { createShimMjProxy } from './worker/mj-shim-proxy.js'
import { buildSandboxGlobals, type ExecutionLifecycleState } from './worker/sandbox-globals.js'
import { serializeAndEnforceEgress } from './worker/result-compactor.js'
import {
    createIsolatedNestedRunner,
    createScopedRpcCall,
    type VmExecutionContextOptions,
} from './worker/nested-exec-runner.js'
import { createSandboxExecutor } from './worker/nested-exec-scope.js'
import {
    formatVmErrorResult,
    isExecuteMessage,
    resolveCompiledSandboxEntry,
    resolveWorkerMetadata,
    safeFormatSandboxError,
    type ExecuteWorkerMessage,
} from './worker/script-and-metadata-cache.js'
import { hasUnbalancedClosingDelimiter, stripCommentsAndStrings } from './security-stripper.js'

// [L4] Hardening failures are fatal: refuse to execute any user code in a half-hardened realm.
const hardeningFailures = hardenOuterFunctionPrototypes()
const hardeningError =
    hardeningFailures.length > 0
        ? `Code Mode worker prototype hardening failed: ${hardeningFailures.join(', ')}`
        : null

let activeExecutionId: number | null = null
let resultSent = false
let activeAbortCleanup: ((reason: string) => void) | null = null

function postExecutionFailure(reason: unknown): void {
    if (activeExecutionId === null || resultSent) return
    const id = activeExecutionId
    resultSent = true
    activeAbortCleanup?.('Sandbox execution aborted due to unhandled async error')
    const formatted = safeFormatSandboxError(reason)
    const result: SandboxResult = {
        success: false,
        error: formatted.message,
        metrics: { wallTimeMs: 0, cpuTimeMs: 0, memoryUsedMb: 0 },
        ...(formatted.stack !== undefined ? { stack: formatted.stack } : {}),
    }
    // [H1] Mark async-error failures fatal so WorkerSandbox evicts any still-running background timers/microtasks.
    try {
        parentPort?.postMessage({ type: 'RESULT', id, result, fatal: true })
    } catch {
        // Worker is already shutting down or port is closed
    }
}

process.on('unhandledRejection', (reason: unknown) => {
    postExecutionFailure(reason)
})
process.on('uncaughtException', (err: unknown) => {
    postExecutionFailure(err)
})

function createVmExecutionContext(options: VmExecutionContextOptions): vm.Context {
    const {
        rpcFn, sendRpcRequest, methodList, schemaList, timeoutMs, maxResultSize, contextObj,
        readonlyMode, dryRunMode, useTestDbMode, healingEnabled, pinnedWorkspaceRaw, pinnedProjectRaw,
        projectRegistryRaw, activeTimers, executionLifecycle,
    } = options
    const frozenContextObj =
        contextObj !== undefined ? deepFreezeContextClone(contextObj) : undefined
    const mjApi = buildApiProxy(rpcFn, methodList, schemaList, readonlyMode, frozenContextObj, true, healingEnabled)
    Object.freeze(mjApi)

    const safeFsShim = createSafeFsShim(frozenContextObj)
    const executeCodeFnRef: { current?: (...args: unknown[]) => Promise<unknown> } = {}
    const updateMemoryFnHolder: { current?: (...args: unknown[]) => unknown } = {}

    const shimMj = createShimMjProxy({
        mjApi,
        safeFsShim,
        executeCodeFnRef,
        getUpdateMemoryFn: () => updateMemoryFnHolder.current ?? (() => undefined),
        ...(healingEnabled !== undefined ? { healingEnabled } : {}),
    })

    const updateMemoryFn = createUpdateMemoryFn(shimMj)
    updateMemoryFnHolder.current = updateMemoryFn

    const frozenContext = createContextProxy(frozenContextObj, true, healingEnabled)
    const vmContextRef: { current?: vm.Context } = {}
    const runIsolatedNestedCode = createIsolatedNestedRunner(
        options,
        sendRpcRequest,
        createVmExecutionContext
    )

    const executeCodeFn = createSandboxExecutor({
        shimMj, vmContextRef, timeoutMs, maxResultSize, readonlyMode, dryRunMode, useTestDbMode,
        pinnedWorkspaceRaw, pinnedProjectRaw, projectRegistryRaw, runIsolatedNestedCode, activeTimers,
        ...(executionLifecycle !== undefined ? { executionLifecycle } : {}),
        ...(healingEnabled !== undefined ? { healingEnabled } : {}),
        ...(options.nestedDepth !== undefined ? { nestedDepth: options.nestedDepth } : {}),
    })
    executeCodeFnRef.current = executeCodeFn

    const { sandbox, context } = takePrewarmedContext()
    buildSandboxGlobals(
        {
            mjApi,
            shimMj,
            safeFsShim,
            frozenContext,
            executeCodeFn,
            updateMemoryFn,
            activeTimers,
            ...(healingEnabled !== undefined ? { healingEnabled } : {}),
            ...(executionLifecycle !== undefined ? { executionLifecycle } : {}),
            ...(options.bareGlobalCode !== undefined ? { bareGlobalCode: options.bareGlobalCode } : {}),
        },
        sandbox
    )
    vmContextRef.current = context
    return context
}

interface WorkerScopeContext {
    projectRegistry?: Record<string, ProjectRegistryEntry> | undefined
    pinnedWorkspace?: unknown
    pinnedProject?: unknown
    healingEnabled?: boolean | undefined
}

function extractScopeContext(
    contextObj?: Record<string, unknown>,
    msg?: WorkerScopeContext
): {
    parsedRegistry: Record<string, ProjectRegistryEntry> | undefined
    pinnedWorkspaceRaw: unknown
    pinnedProjectRaw: unknown
} {
    let parsedRegistry = msg?.projectRegistry
    let pinnedWorkspaceRaw: unknown = msg?.pinnedWorkspace
    let pinnedProjectRaw: unknown = msg?.pinnedProject
    if (contextObj !== undefined) {
        if (Object.hasOwn(contextObj, '__mj_project_registry')) {
            parsedRegistry = readProjectRegistryPayload(contextObj['__mj_project_registry'])
        }
        if (Object.hasOwn(contextObj, '__mj_workspace_id')) {
            pinnedWorkspaceRaw = contextObj['__mj_workspace_id']
        }
        if (Object.hasOwn(contextObj, '__mj_project_number')) {
            pinnedProjectRaw = contextObj['__mj_project_number']
        }
    }
    return { parsedRegistry, pinnedWorkspaceRaw, pinnedProjectRaw }
}

function makeZeroMetricError(error: string): SandboxResult {
    return {
        success: false,
        error,
        metrics: { wallTimeMs: 0, cpuTimeMs: 0, memoryUsedMb: 0 },
    }
}

function prepareTransformedSandboxCode(code: string): { transformed: string } | { error: string } {
    const transformed = transformAutoReturn(code)
    let strippedForBalance: string | undefined
    if (transformed !== code) {
        const postValidation = validateSandboxCode(transformed, {
            ...DEFAULT_SECURITY_CONFIG,
            maxCodeLength: DEFAULT_SECURITY_CONFIG.maxCodeLength + 32,
        })
        if (!postValidation.valid) {
            return { error: postValidation.errors.join('; ') }
        }
        strippedForBalance = postValidation.strippedCode
    }
    if (hasUnbalancedClosingDelimiter(strippedForBalance ?? stripCommentsAndStrings(transformed))) {
        return { error: 'Syntax error in Code Mode execution: unbalanced closing delimiter' }
    }
    return { transformed }
}

function teardownSandboxExecution(
    executionLifecycle: ExecutionLifecycleState | undefined,
    activeTimers: Set<NodeJS.Timeout>
): void {
    runChildCleanups(executionLifecycle)
    if (executionLifecycle !== undefined) {
        executionLifecycle.ended = true
    }
    for (const handle of activeTimers) clearTimeout(handle)
    activeTimers.clear()
}

async function executeCode(
    code: string,
    bridge: ExecutionRpcBridge,
    methodList: Record<string, string[]>,
    schemaList: Record<string, Record<string, string>> | undefined,
    timeoutMs: number,
    contextObj?: Record<string, unknown>,
    readonlyMode?: boolean,
    maxResultSize?: number,
    dryRunMode?: boolean,
    useTestDbMode?: boolean,
    activeTimers = new Set<NodeJS.Timeout>(),
    executionLifecycle?: ExecutionLifecycleState,
    msgScope?: WorkerScopeContext
): Promise<SandboxResult> {
    const startCpu = process.cpuUsage()
    const startTime = performance.now()
    if (hardeningError !== null) {
        return makeZeroMetricError(hardeningError)
    }
    const { parsedRegistry, pinnedWorkspaceRaw, pinnedProjectRaw } = extractScopeContext(
        contextObj,
        msgScope
    )
    setActiveProjectRegistry(parsedRegistry)

    const vmTimeoutMs = Math.max(1, Math.ceil(timeoutMs))
    try {
        const rawCached = resolveCompiledSandboxEntry(code, prepareTransformedSandboxCode)
        if (!rawCached.ok) {
            return makeZeroMetricError(rawCached.error)
        }
        const topLevelRpcFn =
            readonlyMode === true || dryRunMode === true || useTestDbMode === true
                ? createScopedRpcCall(bridge.sendRpcRequest, {
                      ...(readonlyMode === true ? { readonly: true } : {}),
                      ...(dryRunMode === true ? { dryRun: true } : {}),
                      ...(useTestDbMode === true ? { useTestDb: true } : {}),
                  })
                : bridge.rpcCall
        const context = createVmExecutionContext({
            rpcFn: topLevelRpcFn,
            sendRpcRequest: bridge.sendRpcRequest,
            methodList,
            schemaList,
            timeoutMs: vmTimeoutMs,
            ...(maxResultSize !== undefined ? { maxResultSize } : {}),
            contextObj,
            ...(readonlyMode !== undefined ? { readonlyMode } : {}),
            ...(dryRunMode !== undefined ? { dryRunMode } : {}),
            ...(useTestDbMode !== undefined ? { useTestDbMode } : {}),
            ...(msgScope?.healingEnabled !== undefined ? { healingEnabled: msgScope.healingEnabled } : {}),
            pinnedWorkspaceRaw,
            pinnedProjectRaw,
            projectRegistryRaw: parsedRegistry,
            activeTimers,
            ...(executionLifecycle !== undefined ? { executionLifecycle } : {}),
            bareGlobalCode: code,
        })
        const rawExecution: unknown = rawCached.script.runInContext(context, { timeout: vmTimeoutMs })
        const result: unknown = await Promise.resolve(rawExecution)
        const endTime = performance.now()
        const endCpu = process.cpuUsage(startCpu)
        const metrics: ExecutionMetrics = {
            wallTimeMs: Math.round(endTime - startTime),
            cpuTimeMs: Math.round((endCpu.user + endCpu.system) / 1000),
            memoryUsedMb: 0,
        }
        return { success: true, result, metrics }
    } catch (err) {
        // [L2] Close lifecycle, timers, and RPC bridge BEFORE formatVmErrorResult invokes
        // untrusted [Symbol.toPrimitive]/toString() hooks on thrown sandbox values.
        teardownSandboxExecution(executionLifecycle, activeTimers)
        bridge.closeBridge('Sandbox execution failed')
        return formatVmErrorResult(err, startTime, startCpu)
    } finally {
        teardownSandboxExecution(executionLifecycle, activeTimers)
        setActiveProjectRegistry(undefined)
    }
}

function runChildCleanups(lifecycle: ExecutionLifecycleState | undefined): void {
    const cleanups = lifecycle?.childCleanups
    if (cleanups === undefined || cleanups.size === 0) return
    for (const fn of cleanups) {
        try {
            fn()
        } catch {
            // Best-effort cleanup of nested isolated child executions
        }
    }
    cleanups.clear()
}

function teardownExecutionLifecycle(
    executionLifecycle: ExecutionLifecycleState,
    activeTimers: Set<NodeJS.Timeout>,
    bridge: ExecutionRpcBridge,
    reason: string
): void {
    executionLifecycle.ended = true
    runChildCleanups(executionLifecycle)
    for (const handle of activeTimers) clearTimeout(handle)
    activeTimers.clear()
    bridge.closeBridge(reason)
}

async function emitExecutionResult(
    id: number,
    result: SandboxResult,
    executionLifecycle: ExecutionLifecycleState
): Promise<void> {
    if (!resultSent && activeExecutionId === id) {
        await new Promise<void>((resolve) => {
            hostSetImmediate(resolve)
        })
    }
    if (!resultSent && activeExecutionId === id) {
        parentPort?.postMessage({
            type: 'RESULT',
            id,
            result,
            ...(executionLifecycle.postCloseActivity ? { fatal: true } : {}),
        })
        resultSent = true
        if (!executionLifecycle.postCloseActivity) {
            schedulePrewarmContext(hostSetImmediate, () => hardeningError === null)
        }
    }
}

async function handleExecuteMessage(msg: ExecuteWorkerMessage): Promise<void> {
    const {
        id,
        code,
        timeoutMs,
        maxResultSize,
        rpcPort: newRpcPort,
        contextObj,
        readonlyMode,
        dryRunMode,
        useTestDbMode,
    } = msg
    const { methodList, schemaList, projectRegistry } = resolveWorkerMetadata(msg)
    const activeTimers = new Set<NodeJS.Timeout>()
    const executionLifecycle: ExecutionLifecycleState = {
        ended: false,
        postCloseActivity: false,
        childCleanups: new Set<() => void>(),
    }
    const bridge = createExecutionRpcBridge(newRpcPort, executionLifecycle)
    activeExecutionId = id
    resultSent = false
    activeAbortCleanup = (reason: string): void => {
        teardownExecutionLifecycle(executionLifecycle, activeTimers, bridge, reason)
    }

    try {
        const result = await executeCode(
            code,
            bridge,
            methodList,
            schemaList,
            timeoutMs ?? 30000,
            contextObj,
            readonlyMode,
            maxResultSize,
            dryRunMode,
            useTestDbMode,
            activeTimers,
            executionLifecycle,
            {
                projectRegistry,
                pinnedWorkspace: msg.pinnedWorkspace,
                pinnedProject: msg.pinnedProject,
                healingEnabled: msg.healingEnabled,
            }
        )
        // [M11] Close the RPC bridge strictly BEFORE serializeAndEnforceEgress invokes
        // untrusted toJSON()/getters so egress hooks cannot dispatch live Host RPCs.
        teardownExecutionLifecycle(executionLifecycle, activeTimers, bridge, 'Sandbox execution ended')
        // Serialize and run toJSON()/getters BEFORE draining V8 microtasks via hostSetImmediate
        // so post-execution callbacks cannot queue unawaited microtask spins or timers past the watchdog.
        serializeAndEnforceEgress(result, maxResultSize)
        await emitExecutionResult(id, result, executionLifecycle)
    } catch (err: unknown) {
        postExecutionFailure(err)
    } finally {
        teardownExecutionLifecycle(
            executionLifecycle,
            activeTimers,
            bridge,
            'Sandbox execution ended before the call completed'
        )
        if (activeExecutionId === id) {
            activeExecutionId = null
            activeAbortCleanup = null
        }
    }
}

schedulePrewarmContext(hostSetImmediate, () => hardeningError === null)

parentPort?.on('message', (msg: unknown) => {
    if (!isExecuteMessage(msg)) return
    void handleExecuteMessage(msg)
})
