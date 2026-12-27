/**
 * Pure helper utilities for `WorkerSandbox` dispatch and timeout/size clamping.
 */

import type { MessagePort } from 'node:worker_threads'
import type { SandboxResult } from './types.js'
import { parseByteSizeValue } from './shared-context-parsers.js'
import { sanitizeErrorForLogging } from '../utils/security-utils.js'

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
    return Number.isFinite(rawTimeout) && rawTimeout > 0
        ? Math.min(Math.max(1, Math.ceil(rawTimeout)), 30000)
        : Math.min(Math.max(1, Math.ceil(defaultMs)), 30000)
}

export function sanitizeFailedSandboxResult(result: SandboxResult): void {
    if (result.success) return
    if (typeof result.error === 'string') result.error = sanitizeErrorForLogging(result.error)
    if (typeof result.stack === 'string') result.stack = sanitizeErrorForLogging(result.stack)
}
