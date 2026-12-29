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
import {
    MAX_CLI_PATH_LENGTH,
    isSafeCliPath,
    readSafeRegularConfigTextSync,
} from '../../utils/config-file-safety.js'
import { ValidationError } from '../../types/errors.js'
import type { ProjectRegistryEntry } from '../../types/index.js'
import {
    PROJECT_KEY_CONTROL_CHAR_RE,
    isForbiddenProjectKey,
    parseAuditMatchersRecord,
    parseAuditProfileArray,
} from '../../utils/project-registry-guards.js'
import { createNullProtoRecord, getErrnoCode, isRecord } from '../../utils/type-guards.js'
import { readCachedConfigObject } from '../../utils/registry-config-file.js'
import { defaultDbPath } from '../default-paths.js'
import { formatCliError, stripAnsiAndControlChars } from './cli-output.js'
export { MAX_CLI_PATH_LENGTH, isSafeCliPath }
export {
    MAX_STDIN_JSON_BYTES,
    readBoundedStdin,
    type ReadBoundedStdinOptions,
} from './audit-trust-stdin.js'

export const MAX_STDIN_JSON_DEPTH = 64

/**
 * [INVARIANT] O(N) string-aware nesting-depth pre-check so deeply nested payloads within
 * the 256 KB cap fail deterministically with a validation error before `JSON.parse`.
 */
export function assertJsonMaxDepth(raw: string, maxDepth: number = MAX_STDIN_JSON_DEPTH): void {
    let depth = 0
    let inString = false
    let escaped = false
    for (let i = 0; i < raw.length; i++) {
        const ch = raw.charCodeAt(i)
        if (inString) {
            if (escaped) {
                escaped = false
            } else if (ch === 0x5c /* \\ */) {
                escaped = true
            } else if (ch === 0x22 /* " */) {
                inString = false
            }
            continue
        }
        if (ch === 0x22 /* " */) {
            inString = true
        } else if (ch === 0x7b /* { */ || ch === 0x5b /* [ */) {
            depth += 1
            if (depth > maxDepth) {
                throw new ValidationError(
                    `stdin JSON payload exceeds maximum nesting depth of ${String(maxDepth)}`
                )
            }
        } else if (ch === 0x7d /* } */ || ch === 0x5d /* ] */) {
            if (depth > 0) depth -= 1
        }
    }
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
    // [INVARIANT] O_NONBLOCK prevents openSync from blocking if a FIFO is swapped in between lstatSync and openSync before fstatSync verifies isFile().
    const flags =
        fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0)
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
    const ancestorCache = new Map<string, boolean>()
    for (const filePath of candidates) {
        if (hasSymlinkAncestorSync(filePath, ancestorCache)) {
            continue
        }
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
 * any candidate whose ancestor directory is a symlink or non-directory). Returns an idempotent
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
        if (rawEnvCfg.length > MAX_CLI_PATH_LENGTH || PROJECT_KEY_CONTROL_CHAR_RE.test(rawEnvCfg)) {
            throw new ValidationError('Invalid MEMORY_JOURNAL_CONFIG path.')
        }
        const envCfg = rawEnvCfg.trim()
        if (envCfg !== '') {
            if (!isSafeCliPath(rawEnvCfg)) {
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
        let stat: fs.Stats | undefined
        try {
            stat = fs.lstatSync(cand, { throwIfNoEntry: false })
        } catch (err: unknown) {
            const code = getErrnoCode(err)
            if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EACCES') {
                continue
            }
            throw err
        }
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
        let st: fs.Stats | undefined
        try {
            st = fs.lstatSync(cur, { throwIfNoEntry: false })
        } catch {
            visited.push(cur)
            for (const v of visited) cache?.set(v, true)
            return true
        }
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
    return stripAnsiAndControlChars(formatCliError(value), { preserveNewlines: false }).slice(0, 200)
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
        assertJsonMaxDepth(raw)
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

function readSafeOptionalAuditDbPath(value: unknown, label: string): string | undefined {
    if (value === undefined || value === null) return undefined
    if (typeof value !== 'string') {
        throw new ValidationError(`Invalid ${label}: expected a string.`)
    }
    if (value.length > MAX_CLI_PATH_LENGTH || PROJECT_KEY_CONTROL_CHAR_RE.test(value)) {
        throw new ValidationError(`Unsafe ${label} rejected.`)
    }
    const trimmed = value.trim()
    if (trimmed === '') return undefined
    if (trimmed === ':memory:') {
        throw new ValidationError(`Unsafe ${label} rejected: ':memory:' is not supported.`)
    }
    if (!isSafeCliPath(value)) {
        throw new ValidationError(`Unsafe ${label} rejected.`)
    }
    return trimmed
}

/** Shared config discovery, DB file verification, and registry normalization for Audit Trust CLI commands. */
export function resolveAuditCliDbAndRegistry(
    cwd: string,
    configPath?: string,
    env: NodeJS.ProcessEnv = process.env
): { dbPath: string; registry: Record<string, ProjectRegistryEntry> | undefined } {
    const hasExplicitConfig = configPath !== undefined
    const hasExplicitEnvConfig =
        !hasExplicitConfig &&
        typeof env['MEMORY_JOURNAL_CONFIG'] === 'string' &&
        env['MEMORY_JOURNAL_CONFIG'].trim() !== ''
    if (
        hasExplicitConfig &&
        (configPath.length > MAX_CLI_PATH_LENGTH ||
            PROJECT_KEY_CONTROL_CHAR_RE.test(configPath) ||
            !isSafeCliPath(configPath) ||
            configPath.trim() === '')
    ) {
        throw new ValidationError('Unsafe config path rejected.')
    }
    const resolvedConfigFile = hasExplicitConfig
        ? path.resolve(cwd, configPath.trim())
        : discoverDefaultConfigPath(cwd, env)
    if (!isSafeCliPath(resolvedConfigFile) || hasSymlinkAncestorSync(resolvedConfigFile)) {
        throw new ValidationError('Unsafe resolved config path rejected.')
    }
    let configObj: Record<string, unknown> | undefined
    try {
        configObj = readCachedConfigObject(resolvedConfigFile)
    } catch (err: unknown) {
        throw new ValidationError(`Failed to read config file: ${formatCliError(err)}`)
    }
    // [INVARIANT] readCachedConfigObject returns undefined on ENOENT; fail closed for explicit configs.
    if ((hasExplicitConfig || hasExplicitEnvConfig) && configObj === undefined) {
        throw new ValidationError(`Config file not found: '${resolvedConfigFile}'.`)
    }
    const rawCfgDb =
        readSafeOptionalAuditDbPath(configObj?.['db'], 'database path') ??
        readSafeOptionalAuditDbPath(configObj?.['database'], 'database path') ??
        readSafeOptionalAuditDbPath(configObj?.['dbPath'], 'database path')
    const hasExplicitCfgDb = hasExplicitConfig && rawCfgDb !== undefined
    const nonEmptyEnvDb = hasExplicitCfgDb ? undefined : readSafeOptionalAuditDbPath(env['DB_PATH'], 'database path')
    const fromConfig = rawCfgDb !== undefined && (hasExplicitConfig || nonEmptyEnvDb === undefined)
    const rawCandidateDb = fromConfig ? rawCfgDb : (nonEmptyEnvDb ?? defaultDbPath)
    if (!isSafeCliPath(rawCandidateDb)) {
        throw new ValidationError('Unsafe database path rejected.')
    }
    const candidateDb = fromConfig
        ? path.isAbsolute(rawCandidateDb)
            ? rawCandidateDb
            : path.resolve(path.dirname(resolvedConfigFile), rawCandidateDb)
        : path.resolve(cwd, rawCandidateDb)
    if (!isSafeCliPath(candidateDb) || hasSymlinkAncestorSync(candidateDb)) {
        throw new ValidationError('Unsafe resolved database path rejected.')
    }
    const dbStat = fs.lstatSync(candidateDb, { throwIfNoEntry: false })
    if (dbStat === undefined || dbStat.isSymbolicLink() || !dbStat.isFile()) {
        throw new ValidationError(`Database file not found or unsafe: '${candidateDb}'.`)
    }
    const rawReg =
        (!hasExplicitConfig ? parseEnvProjectRegistry(env) : undefined) ??
        (isRecord(configObj?.['projectRegistry']) ? configObj['projectRegistry'] : undefined)
    return { dbPath: candidateDb, registry: normalizeAuditProjectRegistry(rawReg) }
}
