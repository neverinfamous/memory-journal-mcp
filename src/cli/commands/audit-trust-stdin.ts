/**
 * Leaf-isolated stdin request parser for the standalone `audit-trust` CLI probe.
 *
 * [BOUNDARY] Must NOT statically import `audit-trust.ts` so `tsup` never hoists `directCliMode()`
 * into a shared chunk.
 */

import { BASELINE_TRUST_SCORE } from '../../handlers/tools/audit-trust-paths.js'
import {
    MAX_CLI_PATH_LENGTH,
    isSafeCliPath,
} from '../../utils/config-file-safety.js'
import { isForbiddenProjectKey, PROJECT_KEY_CONTROL_CHAR_RE } from '../../utils/project-registry-guards.js'
import { isRecord } from '../../utils/type-guards.js'

export interface StagedAuditTrustRequest {
    cwd: string
    workspaceId?: string | undefined
    projectNumber?: number | undefined
    configPath?: string | undefined
    stagedPaths?: readonly string[] | undefined
    modifiedPaths?: readonly string[] | undefined
}

export interface StagedAuditTrustResult {
    trustScore: number
    baselineScore: number
    criticalBlocker: boolean
    mode: 'git' | 'fast_baseline' | 'fallback'
}

export function fallbackAuditTrustResult(): StagedAuditTrustResult {
    return {
        trustScore: BASELINE_TRUST_SCORE,
        baselineScore: BASELINE_TRUST_SCORE,
        criticalBlocker: false,
        mode: 'fallback',
    }
}

const STDIN_ALLOWED_KEYS = new Set([
    'cwd',
    'workspaceId',
    'projectNumber',
    'configPath',
    'stagedPaths',
    'modifiedPaths',
])

function isBoundedStringArray(val: unknown): val is string[] {
    if (!Array.isArray(val) || val.length > 5000) return false
    for (const item of val) {
        if (typeof item !== 'string' || item.length > MAX_CLI_PATH_LENGTH) return false
    }
    return true
}

export function parseStdinAuditTrustRequest(raw: unknown): StagedAuditTrustRequest | null {
    if (!isRecord(raw)) return null
    for (const key of Object.keys(raw)) {
        if (!STDIN_ALLOWED_KEYS.has(key)) return null
    }
    if (typeof raw['cwd'] !== 'string') return null
    if (raw['cwd'].length > MAX_CLI_PATH_LENGTH || PROJECT_KEY_CONTROL_CHAR_RE.test(raw['cwd'])) return null
    if (!isSafeCliPath(raw['cwd'])) return null
    const cwd = raw['cwd'].trim()
    if (cwd.length === 0) return null
    const out: StagedAuditTrustRequest = { cwd }
    if (raw['workspaceId'] !== undefined) {
        if (
            typeof raw['workspaceId'] !== 'string' ||
            raw['workspaceId'].length > 255 ||
            PROJECT_KEY_CONTROL_CHAR_RE.test(raw['workspaceId'])
        ) {
            return null
        }
        const trimmedWs = raw['workspaceId'].trim()
        if (
            trimmedWs === '' ||
            isForbiddenProjectKey(raw['workspaceId']) ||
            isForbiddenProjectKey(trimmedWs) ||
            trimmedWs === '*'
        ) {
            return null
        }
        out.workspaceId = trimmedWs
    }
    if (raw['projectNumber'] !== undefined) {
        const num = raw['projectNumber']
        if (typeof num !== 'number' || !Number.isSafeInteger(num) || num <= 0) return null
        out.projectNumber = num
    }
    if (raw['configPath'] !== undefined) {
        if (
            typeof raw['configPath'] !== 'string' ||
            raw['configPath'].length > MAX_CLI_PATH_LENGTH ||
            PROJECT_KEY_CONTROL_CHAR_RE.test(raw['configPath']) ||
            raw['configPath'].trim() === '' ||
            !isSafeCliPath(raw['configPath'])
        ) {
            return null
        }
        out.configPath = raw['configPath']
    }
    if (raw['stagedPaths'] !== undefined) {
        if (!isBoundedStringArray(raw['stagedPaths'])) return null
        out.stagedPaths = raw['stagedPaths']
    }
    if (raw['modifiedPaths'] !== undefined) {
        if (!isBoundedStringArray(raw['modifiedPaths'])) return null
        out.modifiedPaths = raw['modifiedPaths']
    }
    return out
}

export const MAX_STDIN_JSON_BYTES = 262_144

export interface ReadBoundedStdinOptions {
    stream?: NodeJS.ReadableStream | undefined
    idleTimeoutMs?: number | undefined
    totalTimeoutMs?: number | undefined
    maxBytes?: number | undefined
}

const DEFAULT_STDIN_IDLE_TIMEOUT_MS = 10_000
const DEFAULT_STDIN_TOTAL_TIMEOUT_MS = 30_000

function destroyReadableStream(stream: NodeJS.ReadableStream): void {
    try {
        if ('destroy' in stream && typeof stream.destroy === 'function') {
            const destroyFn: unknown = Reflect.get(stream, 'destroy')
            if (typeof destroyFn === 'function') {
                Reflect.apply(destroyFn, stream, [])
            }
        }
    } catch {
        // Best-effort stream teardown so callers still observe the original rejection.
    }
}

interface ValidatedBoundedStdinOptions {
    stream: NodeJS.ReadableStream
    idleTimeoutMs: number
    totalTimeoutMs: number
    maxBytes: number
}

function parseBoundedStdinOptions(options?: ReadBoundedStdinOptions): ValidatedBoundedStdinOptions {
    const stream: NodeJS.ReadableStream = options?.stream ?? process.stdin
    const idleTimeoutMs = options?.idleTimeoutMs ?? DEFAULT_STDIN_IDLE_TIMEOUT_MS
    const totalTimeoutMs = options?.totalTimeoutMs ?? DEFAULT_STDIN_TOTAL_TIMEOUT_MS
    const maxBytes = options?.maxBytes ?? MAX_STDIN_JSON_BYTES
    if (!Number.isSafeInteger(idleTimeoutMs) || idleTimeoutMs <= 0) {
        throw new RangeError('idleTimeoutMs must be a positive safe integer.')
    }
    if (!Number.isSafeInteger(totalTimeoutMs) || totalTimeoutMs <= 0) {
        throw new RangeError('totalTimeoutMs must be a positive safe integer.')
    }
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
        throw new RangeError('maxBytes must be a positive safe integer.')
    }
    return { stream, idleTimeoutMs, totalTimeoutMs, maxBytes }
}

function attachBoundedStdinListeners(
    stream: NodeJS.ReadableStream,
    handlers: {
        onData: (chunk: Buffer | string) => void
        onEnd: () => void
        onError: (err: unknown) => void
        onClose: () => void
    }
): () => void {
    stream.on('data', handlers.onData)
    stream.on('end', handlers.onEnd)
    stream.on('error', handlers.onError)
    stream.on('close', handlers.onClose)
    return () => {
        stream.removeListener('data', handlers.onData)
        stream.removeListener('end', handlers.onEnd)
        stream.removeListener('error', handlers.onError)
        stream.removeListener('close', handlers.onClose)
    }
}

function createStdinTimerController(
    idleTimeoutMs: number,
    totalTimeoutMs: number,
    onTimeout: (err: Error) => void
): { resetIdle: () => void; clearAll: () => void } {
    let idleTimer: ReturnType<typeof setTimeout> | undefined
    let totalTimer: ReturnType<typeof setTimeout> | undefined
    const resetIdle = (): void => {
        if (idleTimer !== undefined) clearTimeout(idleTimer)
        idleTimer = setTimeout(() => {
            onTimeout(new Error('stdin JSON read timed out (idle)'))
        }, idleTimeoutMs)
        idleTimer.unref()
    }
    totalTimer = setTimeout(() => {
        onTimeout(new Error('stdin JSON read timed out (overall)'))
    }, totalTimeoutMs)
    totalTimer.unref()
    resetIdle()
    const clearAll = (): void => {
        if (idleTimer !== undefined) clearTimeout(idleTimer)
        if (totalTimer !== undefined) clearTimeout(totalTimer)
        idleTimer = undefined
        totalTimer = undefined
    }
    return { resetIdle, clearAll }
}

export function readBoundedStdin(options?: ReadBoundedStdinOptions): Promise<string> {
    let parsed: ValidatedBoundedStdinOptions
    try {
        parsed = parseBoundedStdinOptions(options)
    } catch (err: unknown) {
        return Promise.reject(err instanceof Error ? err : new Error(String(err)))
    }
    const { stream, idleTimeoutMs, totalTimeoutMs, maxBytes } = parsed
    const capLabel = maxBytes === 256 * 1024 ? '256KB' : `${String(maxBytes)}-byte`

    return new Promise<string>((resolve, reject) => {
        const chunks: Buffer[] = []
        let total = 0
        let settled = false
        const detachRef: { fn?: () => void } = {}
        const timers = createStdinTimerController(idleTimeoutMs, totalTimeoutMs, (err) => {
            fail(err)
        })
        const cleanup = (): void => {
            timers.clearAll()
            detachRef.fn?.()
        }
        const fail = (err: Error): void => {
            if (settled) return
            settled = true
            cleanup()
            destroyReadableStream(stream)
            reject(err)
        }
        detachRef.fn = attachBoundedStdinListeners(stream, {
            onData: (chunk) => {
                if (settled) return
                timers.resetIdle()
                const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf-8')
                total += buf.length
                if (total > maxBytes) {
                    fail(new Error(`stdin JSON payload exceeds ${capLabel} cap`))
                    return
                }
                chunks.push(buf)
            },
            onEnd: () => {
                if (settled) return
                settled = true
                cleanup()
                resolve(Buffer.concat(chunks).toString('utf-8').replace(/^\uFEFF/, ''))
            },
            onError: (err) => {
                fail(err instanceof Error ? err : new Error(String(err)))
            },
            onClose: () => {
                if (!settled) fail(new Error('stdin closed prematurely before end'))
            },
        })
    })
}
