/**
 * Shared environment, SQLCipher key-discovery, config-discovery, and bounded-stdin helpers
 * for the standalone Audit Trust CLI (`audit-trust.ts`, `audit-trust-record.ts`, & `audit-trust-query.ts`).
 *
 * [BOUNDARY] Kept in a dedicated leaf module so `audit-trust-record.ts` and `audit-trust-query.ts` do not import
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
import { ValidationError } from '../../types/errors.js'
import type { ProjectRegistryEntry } from '../../types/index.js'
import {
    PROJECT_KEY_CONTROL_CHAR_RE,
    isForbiddenProjectKey,
    parseAuditMatchersRecord,
    parseAuditProfileArray,
} from '../../utils/project-registry-guards.js'
import { createNullProtoRecord, isRecord } from '../../utils/type-guards.js'
import { formatCliError, stripAnsiAndControlChars } from './cli-output.js'

const MAX_STDIN_JSON_BYTES = 262_144
export const MAX_CLI_PATH_LENGTH = 4096
const WIN_DRIVE_RELATIVE_RE = /^[A-Za-z]:(?![\\/])/
const WIN_NT_OBJ_PREFIX_RE = /^[\\/]\?\?[\\/]/

export function isSafeCliPath(p: string): boolean {
    return (
        p.length > 0 &&
        p.length <= MAX_CLI_PATH_LENGTH &&
        !PROJECT_KEY_CONTROL_CHAR_RE.test(p) &&
        !WIN_DRIVE_RELATIVE_RE.test(p) &&
        !WIN_NT_OBJ_PREFIX_RE.test(p) &&
        !hasUncOrWinDevicePrefix(p, []) &&
        !hasUnsafeAdsColon(p) &&
        !hasWinReservedDeviceSegment(p) &&
        !hasTrailingDotOrSpaceSegment(p)
    )
}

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
 * [BOUNDARY] When `dbPath` has an encrypted SQLCipher header, checks `env` (defaulting to
 * `process.env`) for `MJ_DB_ENCRYPTION_KEY`/`DB_ENCRYPTION_KEY`: a key supplied via a custom
 * `env !== process.env` is temporarily bridged into `process.env['MJ_DB_ENCRYPTION_KEY']`;
 * otherwise loads the cipher key from `dirname(dbPath)`, `dirname(dbPath)/..`, the user config
 * directory, or `cwd` `.env`/`secrets.env` (checking DB/user locations before `cwd` and skipping
 * `cwd` when `hasSymlinkAncestorSync(path.resolve(cwd, '.env'))` is `true`). Returns an idempotent
 * restore callback; plaintext SQLite files (`"SQLite format 3\0"`) are never touched.
 */
export function withScopedSqlCipherEnv(
    dbPath: string,
    cwd: string,
    env: NodeJS.ProcessEnv = process.env
): () => void {
    const existingMj = env['MJ_DB_ENCRYPTION_KEY']?.trim()
    const existingDb = env['DB_ENCRYPTION_KEY']?.trim()
    const envProvidedKey =
        (existingMj !== undefined && existingMj !== '' ? existingMj : undefined) ??
        (existingDb !== undefined && existingDb !== '' ? existingDb : undefined)
    if (envProvidedKey !== undefined && env === process.env) {
        return () => undefined
    }
    if (!isEncryptedSqliteFile(dbPath)) {
        return () => undefined
    }
    let found: string | undefined = envProvidedKey
    if (found === undefined) {
        const dbDir = path.dirname(path.resolve(dbPath))
        const dbParentDir = path.dirname(dbDir)
        const home = os.homedir()
        const primaryCandidates = Array.from(
            new Set([
                path.resolve(dbDir, 'secrets.env'),
                path.resolve(dbDir, '.env'),
                path.resolve(dbParentDir, 'secrets.env'),
                path.resolve(dbParentDir, '.env'),
                path.resolve(home, '.gemini', 'config', 'secrets.env'),
                path.resolve(home, '.gemini', 'config', '.env'),
            ])
        )
        found = readCipherKeyFromEnvFiles(primaryCandidates)
        if (found === undefined) {
            const cwdEnvPath = path.resolve(cwd, '.env')
            if (!primaryCandidates.includes(cwdEnvPath) && !hasSymlinkAncestorSync(cwdEnvPath)) {
                found = readCipherKeyFromEnvFiles([cwdEnvPath, path.resolve(cwd, 'secrets.env')])
            }
        }
    }
    if (found === undefined) {
        return () => undefined
    }
    const hadMjKey = Object.hasOwn(process.env, 'MJ_DB_ENCRYPTION_KEY')
    const prevMjVal = process.env['MJ_DB_ENCRYPTION_KEY']
    process.env['MJ_DB_ENCRYPTION_KEY'] = found
    let restored = false
    return () => {
        if (restored) return
        restored = true
        if (hadMjKey) {
            process.env['MJ_DB_ENCRYPTION_KEY'] = prevMjVal
        } else {
            Reflect.deleteProperty(process.env, 'MJ_DB_ENCRYPTION_KEY')
        }
    }
}

export function discoverDefaultConfigPath(cwd: string, env: NodeJS.ProcessEnv = process.env): string {
    const rawEnvCfg = env['MEMORY_JOURNAL_CONFIG']
    if (rawEnvCfg !== undefined) {
        if (rawEnvCfg.length > 4096 || PROJECT_KEY_CONTROL_CHAR_RE.test(rawEnvCfg)) {
            throw new ValidationError('Invalid MEMORY_JOURNAL_CONFIG path.')
        }
        const envCfg = rawEnvCfg.trim()
        if (envCfg !== '') {
            if (!isSafeCliPath(envCfg)) {
                throw new ValidationError('Invalid MEMORY_JOURNAL_CONFIG path.')
            }
            return path.resolve(cwd, envCfg)
        }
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
    return path.resolve(home, '.gemini', 'config', 'memory-journal.config.json')
}

const DARWIN_OS_SYMLINK_DIRS = new Set(['/var', '/tmp', '/etc'])

/**
 * [INVARIANT] Walks ancestor directories of `targetPath` to reject symlinked or non-directory
 * ancestors; on `darwin`, OS root aliases (`/var`, `/tmp`, `/etc` -> `/private/*`) are exempted
 * to match `registry-config-file.ts` and `init-clients.ts`.
 */
export function hasSymlinkAncestorSync(targetPath: string, cache?: Map<string, boolean>): boolean {
    const visited: string[] = []
    let cur = path.dirname(path.resolve(targetPath))
    while (true) {
        const cached = cache?.get(cur)
        if (cached !== undefined) {
            for (const v of visited) cache?.set(v, cached)
            return cached
        }
        const st = fs.lstatSync(cur, { throwIfNoEntry: false })
        const isDarwinRootAlias =
            process.platform === 'darwin' && DARWIN_OS_SYMLINK_DIRS.has(cur)
        if (st !== undefined && !isDarwinRootAlias && (st.isSymbolicLink() || !st.isDirectory())) {
            visited.push(cur)
            for (const v of visited) cache?.set(v, true)
            return true
        }
        visited.push(cur)
        const parent = path.dirname(cur)
        if (parent === cur) break
        cur = parent
    }
    for (const v of visited) cache?.set(v, false)
    return false
}

function sanitizeEnvWarning(value: string): string {
    return stripAnsiAndControlChars(value, { preserveNewlines: false }).slice(0, 200)
}

/**
 * [INVARIANT] Normalize raw `projectRegistry` into a null-prototype map, dropping entire entries
 * on forbidden keys or malformed `project_number`, `audit_profile`, or `audit_matchers` so
 * partial metadata never bypasses downstream `project_number` mismatch checks.
 */
export function normalizeAuditProjectRegistry(
    rawReg: Record<string, unknown> | undefined
): Record<string, ProjectRegistryEntry> | undefined {
    if (rawReg === undefined) return undefined
    const clean = createNullProtoRecord<ProjectRegistryEntry>()
    for (const [k, v] of Object.entries(rawReg)) {
        if (isForbiddenProjectKey(k) || !isRecord(v)) continue
        const entry: ProjectRegistryEntry = {
            path: typeof v['path'] === 'string' ? v['path'] : '',
        }
        if (v['project_number'] !== undefined) {
            if (
                typeof v['project_number'] !== 'number' ||
                !Number.isSafeInteger(v['project_number']) ||
                v['project_number'] <= 0
            ) {
                continue
            }
            entry.project_number = v['project_number']
        }
        if (v['audit_profile'] !== undefined) {
            const prof = parseAuditProfileArray(v['audit_profile'])
            if (prof === undefined) continue
            entry.audit_profile = prof
        }
        if (v['audit_matchers'] !== undefined) {
            const matchers = parseAuditMatchersRecord(v['audit_matchers'])
            if (matchers === undefined) continue
            entry.audit_matchers = matchers
        }
        clean[k] = entry
    }
    return clean
}

export function parseEnvProjectRegistry(env: NodeJS.ProcessEnv = process.env): Record<string, unknown> | undefined {
    const raw = env['PROJECT_REGISTRY']?.trim()
    if (raw === undefined || raw === '') return undefined
    if (raw.length > 51_200) {
        process.stderr.write(`Warning: ignoring oversized PROJECT_REGISTRY env JSON (${String(raw.length)} chars).\n`)
        return undefined
    }
    try {
        const parsed: unknown = JSON.parse(raw)
        if (!isRecord(parsed)) {
            process.stderr.write('Warning: ignoring non-object PROJECT_REGISTRY env JSON.\n')
            return undefined
        }
        const out = createNullProtoRecord()
        for (const key of Object.keys(parsed)) {
            if (isForbiddenProjectKey(key)) {
                process.stderr.write(`Warning: ignoring PROJECT_REGISTRY env JSON with forbidden key '${sanitizeEnvWarning(key)}'.\n`)
                return undefined
            }
            out[key] = parsed[key]
        }
        return out
    } catch (err: unknown) {
        const msg = formatCliError(err)
        process.stderr.write(`Warning: ignoring malformed PROJECT_REGISTRY env JSON: ${sanitizeEnvWarning(msg)}\n`)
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
