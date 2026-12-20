/**
 * Shared environment, SQLCipher key-discovery, config-discovery, and bounded-stdin helpers
 * for the standalone Audit Trust CLI (`audit-trust.ts` & `audit-trust-record.ts`).
 *
 * [BOUNDARY] Kept in a dedicated leaf module so `audit-trust-record.ts` does not import
 * `audit-trust.ts`, preventing `tsup` from hoisting `audit-trust.ts`'s `import.meta.url`
 * direct-execution check into a shared `dist/chunk-*.js` file.
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { readSafeRegularConfigTextSync } from '../../utils/config-file-safety.js'
import {
    hasTrailingDotOrSpaceSegment,
    hasUncOrWinDevicePrefix,
    hasUnsafeAdsColon,
    hasWinReservedDeviceSegment,
} from '../../utils/path-safety.js'
import { isForbiddenProjectKey } from '../../utils/project-registry-guards.js'
import { resolveRegistryConfigPath } from '../../utils/registry-config-file.js'
import { createNullProtoRecord, isRecord } from '../../utils/type-guards.js'

const MAX_STDIN_JSON_BYTES = 262_144
const SQLITE_PLAIN_HEADER = Buffer.from('SQLite format 3\0', 'utf-8')

function isEncryptedSqliteFile(dbPath: string): boolean {
    let preStat: fs.BigIntStats
    try {
        preStat = fs.lstatSync(dbPath, { bigint: true })
    } catch {
        return false
    }
    if (preStat.isSymbolicLink() || !preStat.isFile()) {
        return false
    }
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0)
    let fd: number
    try {
        fd = fs.openSync(dbPath, flags)
    } catch {
        return false
    }
    try {
        const postStat = fs.fstatSync(fd, { bigint: true })
        if (!postStat.isFile()) {
            return false
        }
        if (postStat.dev !== preStat.dev || postStat.ino !== preStat.ino) {
            return false
        }
        const header = Buffer.alloc(16)
        const bytesRead = fs.readSync(fd, header, 0, 16, 0)
        return bytesRead === 16 && !header.equals(SQLITE_PLAIN_HEADER)
    } catch {
        return false
    } finally {
        try {
            fs.closeSync(fd)
        } catch {
            // Best-effort descriptor cleanup
        }
    }
}

function readCipherKeyFromEnvFiles(candidates: readonly string[]): string | undefined {
    for (const filePath of candidates) {
        let loaded: ReturnType<typeof readSafeRegularConfigTextSync>
        try {
            loaded = readSafeRegularConfigTextSync(filePath)
        } catch {
            continue
        }
        if (loaded === undefined) continue
        const content = loaded.content.replace(/^\uFEFF/, '')
        for (const line of content.split('\n')) {
            const trimmed = line.trim()
            if (trimmed === '' || trimmed.startsWith('#')) continue
            const eqIdx = trimmed.indexOf('=')
            if (eqIdx <= 0) continue
            const key = trimmed.slice(0, eqIdx).trim()
            if (key !== 'MJ_DB_ENCRYPTION_KEY' && key !== 'DB_ENCRYPTION_KEY') {
                continue
            }
            const rawVal = trimmed.slice(eqIdx + 1).trim().replace(/^(["'])(.*)\1$/, '$2')
            if (rawVal !== '') return rawVal
        }
    }
    return undefined
}

/**
 * [BOUNDARY] When `dbPath` has an encrypted SQLCipher header and neither `MJ_DB_ENCRYPTION_KEY`
 * nor `DB_ENCRYPTION_KEY` is present in `process.env`, temporarily loads the cipher key from
 * `dirname(dbPath)`, `dirname(dbPath)/..`, the user config directory, or `cwd` `.env`/`secrets.env`
 * (checking DB/user locations before `cwd` so an untrusted repository `.env` cannot shadow a central DB key)
 * and restores `process.env` on `finally`. Plaintext SQLite files (`"SQLite format 3\0"`) are never touched.
 */
export function withScopedSqlCipherEnv(dbPath: string, cwd: string): () => void {
    const existingMj = process.env['MJ_DB_ENCRYPTION_KEY']?.trim()
    const existingDb = process.env['DB_ENCRYPTION_KEY']?.trim()
    if ((existingMj !== undefined && existingMj !== '') || (existingDb !== undefined && existingDb !== '')) {
        return () => undefined
    }
    if (!isEncryptedSqliteFile(dbPath)) {
        return () => undefined
    }
    const dbDir = path.dirname(path.resolve(dbPath))
    const dbParentDir = path.dirname(dbDir)
    const home = os.homedir()
    const found = readCipherKeyFromEnvFiles(
        Array.from(
            new Set([
                path.resolve(dbDir, 'secrets.env'),
                path.resolve(dbDir, '.env'),
                path.resolve(dbParentDir, 'secrets.env'),
                path.resolve(dbParentDir, '.env'),
                path.resolve(home, '.gemini', 'config', 'secrets.env'),
                path.resolve(home, '.gemini', 'config', '.env'),
                path.resolve(cwd, '.env'),
                path.resolve(cwd, 'secrets.env'),
            ])
        )
    )
    if (found === undefined) {
        return () => undefined
    }
    const hadMjKey = Object.hasOwn(process.env, 'MJ_DB_ENCRYPTION_KEY')
    const prevMjVal = process.env['MJ_DB_ENCRYPTION_KEY']
    process.env['MJ_DB_ENCRYPTION_KEY'] = found
    return () => {
        if (hadMjKey) {
            process.env['MJ_DB_ENCRYPTION_KEY'] = prevMjVal
        } else {
            Reflect.deleteProperty(process.env, 'MJ_DB_ENCRYPTION_KEY')
        }
    }
}

const WIN_DRIVE_RELATIVE_RE = /^[A-Za-z]:(?![\\/])/

function isSafeConfigEnvPath(p: string): boolean {
    return (
        !p.includes('\0') &&
        !WIN_DRIVE_RELATIVE_RE.test(p) &&
        !hasUncOrWinDevicePrefix(p, []) &&
        !hasUnsafeAdsColon(p) &&
        !hasWinReservedDeviceSegment(p) &&
        !hasTrailingDotOrSpaceSegment(p)
    )
}

export function discoverDefaultConfigPath(cwd: string, env: NodeJS.ProcessEnv = process.env): string {
    const envCfg = env['MEMORY_JOURNAL_CONFIG']?.trim()
    if (envCfg !== undefined && envCfg !== '') {
        if (!isSafeConfigEnvPath(envCfg)) {
            throw new Error('Invalid MEMORY_JOURNAL_CONFIG path.')
        }
        return path.resolve(envCfg)
    }
    const home = os.homedir()
    const candidates = [
        path.join(cwd, 'memory-journal.config.yaml'),
        path.join(cwd, 'memory-journal.config.yml'),
        path.join(cwd, 'memory-journal.config.json'),
        path.join(home, '.gemini', 'config', 'memory-journal.config.json'),
        path.join(home, '.gemini', 'config', 'memory-journal.config.yaml'),
        path.join(home, '.memory-journal', 'config.json'),
    ]
    for (const cand of candidates) {
        const stat = fs.lstatSync(cand, { throwIfNoEntry: false })
        if (stat !== undefined && !stat.isSymbolicLink() && stat.isFile()) return cand
    }
    return resolveRegistryConfigPath()
}

export function parseEnvProjectRegistry(env: NodeJS.ProcessEnv = process.env): Record<string, unknown> | undefined {
    const raw = env['PROJECT_REGISTRY']?.trim()
    if (raw === undefined || raw === '' || raw.length > 5 * 1024 * 1024) return undefined
    try {
        const parsed: unknown = JSON.parse(raw)
        if (!isRecord(parsed)) return undefined
        const out = createNullProtoRecord()
        for (const key of Object.keys(parsed)) {
            if (isForbiddenProjectKey(key)) return undefined
            out[key] = parsed[key]
        }
        return out
    } catch {
        return undefined
    }
}

export interface ReadBoundedStdinOptions {
    stream?: NodeJS.ReadableStream | undefined
    idleTimeoutMs?: number | undefined
    totalTimeoutMs?: number | undefined
    maxBytes?: number | undefined
}

const DEFAULT_STDIN_IDLE_TIMEOUT_MS = 10_000
const DEFAULT_STDIN_TOTAL_TIMEOUT_MS = 30_000

function destroyReadableStream(stream: NodeJS.ReadableStream): void {
    if ('destroy' in stream && typeof stream.destroy === 'function') {
        const destroyFn: unknown = Reflect.get(stream, 'destroy')
        if (typeof destroyFn === 'function') {
            Reflect.apply(destroyFn, stream, [])
        }
    }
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

export function readBoundedStdin(options?: ReadBoundedStdinOptions): Promise<string> {
    const stream: NodeJS.ReadableStream = options?.stream ?? process.stdin
    const idleTimeoutMs = options?.idleTimeoutMs ?? DEFAULT_STDIN_IDLE_TIMEOUT_MS
    const totalTimeoutMs = options?.totalTimeoutMs ?? DEFAULT_STDIN_TOTAL_TIMEOUT_MS
    const maxBytes = options?.maxBytes ?? MAX_STDIN_JSON_BYTES
    if (!Number.isSafeInteger(idleTimeoutMs) || idleTimeoutMs <= 0) {
        return Promise.reject(new RangeError('idleTimeoutMs must be a positive safe integer.'))
    }
    if (!Number.isSafeInteger(totalTimeoutMs) || totalTimeoutMs <= 0) {
        return Promise.reject(new RangeError('totalTimeoutMs must be a positive safe integer.'))
    }
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
        return Promise.reject(new RangeError('maxBytes must be a positive safe integer.'))
    }

    return new Promise<string>((resolve, reject) => {
        const chunks: Buffer[] = []
        let total = 0
        let settled = false
        let idleTimer: ReturnType<typeof setTimeout> | undefined
        let totalTimer: ReturnType<typeof setTimeout> | undefined
        const detachRef: { fn?: () => void } = {}

        const cleanup = (): void => {
            if (idleTimer !== undefined) {
                clearTimeout(idleTimer)
                idleTimer = undefined
            }
            if (totalTimer !== undefined) {
                clearTimeout(totalTimer)
                totalTimer = undefined
            }
            detachRef.fn?.()
        }

        const fail = (err: Error): void => {
            if (settled) return
            settled = true
            cleanup()
            destroyReadableStream(stream)
            reject(err)
        }

        const resetIdleTimer = (): void => {
            if (idleTimer !== undefined) clearTimeout(idleTimer)
            idleTimer = setTimeout(() => {
                fail(new Error('stdin JSON read timed out (idle)'))
            }, idleTimeoutMs)
            idleTimer.unref()
        }

        const onData = (chunk: Buffer | string): void => {
            if (settled) return
            resetIdleTimer()
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf-8')
            total += buf.length
            if (total > maxBytes) {
                const capLabel = maxBytes === 256 * 1024 ? '256KB' : `${String(maxBytes)}-byte`
                fail(new Error(`stdin JSON payload exceeds ${capLabel} cap`))
                return
            }
            chunks.push(buf)
        }

        const onEnd = (): void => {
            if (settled) return
            settled = true
            cleanup()
            resolve(Buffer.concat(chunks).toString('utf-8').replace(/^\uFEFF/, ''))
        }

        const onError = (err: unknown): void => {
            fail(err instanceof Error ? err : new Error(String(err)))
        }

        const onClose = (): void => {
            if (!settled) fail(new Error('stdin closed prematurely before end'))
        }

        totalTimer = setTimeout(() => {
            fail(new Error('stdin JSON read timed out (overall)'))
        }, totalTimeoutMs)
        totalTimer.unref()
        resetIdleTimer()
        detachRef.fn = attachBoundedStdinListeners(stream, { onData, onEnd, onError, onClose })
    })
}
