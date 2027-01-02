/**
 * Pure helper utilities for `WorkerSandbox` dispatch and timeout/size clamping.
 */

import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { MessagePort } from 'node:worker_threads'
import type { SandboxResult } from './types.js'
import { parseByteSizeValue } from './shared-context-parsers.js'
import { sanitizeErrorForLogging } from '../utils/security-utils.js'

export function isSourceCodemodeDir(currentDir: string): boolean {
    const parts = currentDir.split(/[/\\]/).filter((part) => part.length > 0)
    const parent = parts[parts.length - 2]
    const base = parts[parts.length - 1]
    return parent === 'src' && base === 'codemode'
}

/**
 * Resolve the worker script path relative to the given module URL.
 * The worker-script.ts compiles to worker-script.js in the dist/ directory.
 */
export function getWorkerScriptPath(moduleUrl: string): string {
    const currentDir = path.dirname(fileURLToPath(moduleUrl))
    // If we're executing directly from src/ (e.g. during vitest runs), point to the built dist/ version
    if (isSourceCodemodeDir(currentDir)) {
        return path.resolve(currentDir, '..', '..', 'dist', 'worker-script.js')
    }
    return path.join(currentDir, 'worker-script.js')
}

export interface WorkerDispatchParams {
    code: string
    methodList: Record<string, string[]>
    methodListKey: string
    schemas: Record<string, Record<string, string>> | undefined
    effectiveTimeout: number
    maxResultSize: number
    workerPort: MessagePort
    hostPort: MessagePort
    timeoutHandle: NodeJS.Timeout
    contextObj: Record<string, unknown> | undefined
    readonlyMode: boolean | undefined
    dryRunMode: boolean | undefined
    useTestDbMode: boolean | undefined
    projectRegistry?: Record<string, unknown> | undefined
    pinnedWorkspace?: string | undefined
    pinnedProject?: number | undefined
    healingEnabled?: boolean | undefined
    startTime: number
    resolve: (result: SandboxResult) => void
}

export function resolveEffectiveMaxResultSize(override?: number): number {
    let maxResultSize = override
    if (maxResultSize === undefined || Number.isNaN(maxResultSize) || maxResultSize <= 0) {
        const envVal = process.env['CODE_MODE_MAX_RESULT_SIZE']
        maxResultSize = envVal ? (parseByteSizeValue(envVal, 'b') ?? 100 * 1024) : 100 * 1024
    }
    if (Number.isNaN(maxResultSize) || maxResultSize <= 0) return 100 * 1024
    const floored = Math.floor(maxResultSize)
    if (!Number.isFinite(floored) || floored < 1) return 100 * 1024
    return floored > 50 * 1024 * 1024 ? 50 * 1024 * 1024 : floored
}

export function resolveEffectiveSandboxTimeout(timeoutMs: number | undefined, defaultMs: number): number {
    const rawTimeout = timeoutMs ?? defaultMs
    if (Number.isFinite(rawTimeout) && rawTimeout > 0) {
        return Math.min(Math.max(1, Math.ceil(rawTimeout)), 30000)
    }
    return Number.isFinite(defaultMs) && defaultMs > 0
        ? Math.min(Math.max(1, Math.ceil(defaultMs)), 30000)
        : 30000
}

export interface InFlightRpcEntry {
    label: string
    startedAt: number
}

export interface RpcLifecycleHooks {
    onStart: (id: number, label: string) => void
    onEnd: (id: number) => void
}

const MAX_REPORTED_IN_FLIGHT_RPCS = 3

/**
 * Format a Code Mode timeout error with the oldest active allowlisted RPC calls (if any).
 * Falls back to `30_000` ms when `timeoutMs` is omitted, non-finite, or `<= 0`.
 * [BOUNDARY] Labels come strictly from allowlisted, callable `group.method` RPC dispatches.
 */
export function formatTimedOutExecutionError(
    inFlightRpcs: ReadonlyMap<number, InFlightRpcEntry> | undefined,
    nowMs: number,
    timeoutMs = 30_000
): string {
    let activeClause = 'No active RPC was in flight (script CPU/wait timeout).'
    if (inFlightRpcs !== undefined && inFlightRpcs.size > 0) {
        const sorted = [...inFlightRpcs.values()].sort((a, b) => a.startedAt - b.startedAt)
        const shown = sorted.slice(0, MAX_REPORTED_IN_FLIGHT_RPCS).map((entry) => {
            const elapsed = (nowMs - entry.startedAt) / 1000
            const sec = Number.isFinite(elapsed) && elapsed >= 0 ? elapsed.toFixed(1) : '0.0'
            return `${entry.label} (${sec}s)`
        })
        const overflow = sorted.length - shown.length
        const suffix = overflow > 0 ? ` (+${String(overflow)} more)` : ''
        activeClause = `Active RPC: ${shown.join(', ')}${suffix}.`
    }
    const safeTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 30_000
    const timeoutLabel =
        safeTimeoutMs < 1000
            ? `${String(Math.round(safeTimeoutMs))}ms`
            : `${(safeTimeoutMs / 1000).toFixed(1).replace(/\.0$/, '')}s`
    return sanitizeErrorForLogging(
        `Code execution timed out (${timeoutLabel} cap). ${activeClause} Single high-latency calls (e.g. cold-cache mj.git.getAuditTrust or git ancestry scans) or large multi-repo loops can exceed ${timeoutLabel} — split independent calls across separate mj_execute_code invocations, or batch multi-repo loops with Promise.all in chunks of <= 16.`
    )
}

export function sanitizeFailedSandboxResult(result: SandboxResult): void {
    if (result.success) return
    if (typeof result.error === 'string') result.error = sanitizeErrorForLogging(result.error)
    if (typeof result.stack === 'string') result.stack = sanitizeErrorForLogging(result.stack)
}
