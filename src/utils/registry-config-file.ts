import { randomBytes } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { createRequire } from 'node:module'
import {
    assertSafeConfigWriteTargetSync,
    readSafeRegularConfigTextSync,
    type ConfigFileStatSummary,
} from './config-file-safety.js'
import { ValidationError } from '../types/errors.js'
import {
    hasTrailingDotOrSpaceSegment,
    hasUncOrWinDevicePrefix,
    hasUnsafeAdsColon,
    hasWinReservedDeviceSegment,
} from './path-safety.js'
import { PROJECT_KEY_CONTROL_CHAR_RE } from './workspace-registry-paths.js'

const MAX_REGISTRY_CONFIG_PATH_LENGTH = 4096
const WIN_NT_OBJECT_PREFIX_RE = /^[\\/]\?\?[\\/]/

interface YamlModule {
    parse: (text: string) => unknown
    stringify: (value: unknown) => string
}

let cachedYamlModule: YamlModule | undefined
function getYamlModule(): YamlModule {
    if (cachedYamlModule === undefined) {
        const req = createRequire(import.meta.url)
        const mod: unknown = req('yaml')
        if (!isRecord(mod)) {
            throw new RegistryConfigError('Failed to load yaml module.')
        }
        const parseFn = mod['parse']
        const stringifyFn = mod['stringify']
        if (typeof parseFn !== 'function' || typeof stringifyFn !== 'function') {
            throw new RegistryConfigError('Failed to load yaml module.')
        }
        cachedYamlModule = {
            parse: (text: string): unknown =>
                Reflect.apply(parseFn, mod, [
                    text,
                    { maxAliasCount: 0, uniqueKeys: true, schema: 'core', prettyErrors: false },
                ]),
            stringify: (value: unknown): string => String(Reflect.apply(stringifyFn, mod, [value])),
        }
    }
    return cachedYamlModule
}

/**
 * Thrown when a project-registry file exists but cannot be trusted.
 * Callers must not replace the file with an empty registry after this error.
 */
export class RegistryConfigError extends Error {
    constructor(message: string, options?: { cause?: unknown }) {
        super(message, options)
        this.name = 'RegistryConfigError'
    }
}

interface CachedRegistryFile {
    mtimeMs: number
    size: number
    ino?: bigint | undefined
    dev?: bigint | undefined
    checkedAtMs: number
    parsed: Record<string, unknown> | undefined
}

const REGISTRY_FILE_CACHE_MAX = 32
const REGISTRY_STAT_TTL_MS = 1000
const registryFileCache = new Map<string, CachedRegistryFile>()
const registryMissingFileCache = new Map<string, number>()

function setMissingFileCacheEntry(resolved: string, checkedAtMs: number): void {
    if (!registryMissingFileCache.has(resolved) && registryMissingFileCache.size >= REGISTRY_FILE_CACHE_MAX) {
        const oldestKey = registryMissingFileCache.keys().next().value
        if (oldestKey !== undefined) {
            registryMissingFileCache.delete(oldestKey)
        }
    }
    registryMissingFileCache.set(resolved, checkedAtMs)
}

function deepFreezeRecord<T>(value: T, seen = new WeakSet()): T {
    if (typeof value !== 'object' || value === null || seen.has(value)) return value
    seen.add(value)
    for (const child of Object.values(value)) deepFreezeRecord(child, seen)
    return Object.freeze(value)
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isYamlPath(configPath: string): boolean {
    return /\.ya?ml$/i.test(configPath)
}

/**
 * Parse raw JSON or YAML content from a config file path.
 * Throws `RegistryConfigError` on syntax errors.
 */
export function parseConfigObjectContent(configPath: string, raw: string): unknown {
    const cleanRaw = raw.replace(/^\uFEFF/, '')
    const yamlMode = isYamlPath(configPath)
    try {
        return yamlMode ? getYamlModule().parse(cleanRaw) : JSON.parse(cleanRaw)
    } catch (err) {
        throw new RegistryConfigError(
            `Refusing to load project registry from ${configPath}: invalid ${yamlMode ? 'YAML' : 'JSON'}`,
            { cause: err }
        )
    }
}

function toRegistryCacheKey(resolved: string): string {
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function setRegistryFileCacheEntry(
    resolved: string,
    entry: CachedRegistryFile
): void {
    const cacheKey = toRegistryCacheKey(resolved)
    registryMissingFileCache.delete(cacheKey)
    if (!registryFileCache.has(cacheKey) && registryFileCache.size >= REGISTRY_FILE_CACHE_MAX) {
        const oldestKey = registryFileCache.keys().next().value
        if (oldestKey !== undefined) {
            registryFileCache.delete(oldestKey)
        }
    }
    registryFileCache.set(cacheKey, entry)
}

function markMissingRegistryFile(resolved: string, now: number): void {
    const cacheKey = toRegistryCacheKey(resolved)
    registryFileCache.delete(cacheKey)
    setMissingFileCacheEntry(cacheKey, now)
}

function isMissingRegistryFileCached(resolved: string, now: number): boolean {
    const missingAt = registryMissingFileCache.get(toRegistryCacheKey(resolved))
    return missingAt !== undefined && now >= missingAt && now - missingAt < REGISTRY_STAT_TTL_MS
}

function statSafeRegistryFile(resolved: string, now: number): fs.BigIntStats | undefined {
    const cacheKey = toRegistryCacheKey(resolved)
    let preStat: fs.BigIntStats | undefined
    try {
        preStat = fs.lstatSync(resolved, { throwIfNoEntry: false, bigint: true })
    } catch (err) {
        registryFileCache.delete(cacheKey)
        registryMissingFileCache.delete(cacheKey)
        throw err
    }
    if (preStat === undefined) {
        markMissingRegistryFile(resolved, now)
        return undefined
    }
    registryMissingFileCache.delete(cacheKey)
    if (preStat.isSymbolicLink() || !preStat.isFile()) {
        registryFileCache.delete(cacheKey)
        throw new RegistryConfigError(
            `Refusing to load project registry from symlink or non-regular file: ${resolved}`
        )
    }
    return preStat
}

function verifySafeRegistryAncestors(resolved: string, cacheKey: string): void {
    try {
        assertSafeRegistryAncestorDirs(resolved)
    } catch (err) {
        registryFileCache.delete(cacheKey)
        registryMissingFileCache.delete(cacheKey)
        throw new RegistryConfigError(
            `Refusing to load project registry from ${resolved}: ${err instanceof Error ? err.message : String(err)}`,
            { cause: err }
        )
    }
}

function isSameCachedStat(cached: CachedRegistryFile, preStat: fs.BigIntStats): boolean {
    if (
        cached.mtimeMs !== Number(preStat.mtimeMs) ||
        cached.size !== Number(preStat.size)
    ) {
        return false
    }
    if (cached.ino !== undefined && cached.ino !== 0n && preStat.ino !== 0n && cached.ino !== preStat.ino) {
        return false
    }
    if (cached.dev !== undefined && cached.dev !== 0n && preStat.dev !== 0n && cached.dev !== preStat.dev) {
        return false
    }
    return true
}

/**
 * Read and parse a config file object with `(mtimeMs, size, ino, dev)` and 1,000 ms stat-TTL caching;
 * returns a deeply frozen object (`deepFreezeRecord` — clone before mutating) or `undefined` on `ENOENT`.
 */
export function readCachedConfigObject(configPath: string): Record<string, unknown> | undefined {
    const resolved = path.resolve(configPath)
    const cacheKey = toRegistryCacheKey(resolved)
    const now = Date.now()
    // [BOUNDARY] Verify ancestor dirs even on TTL cache hits so mid-TTL symlink swaps fail closed.
    verifySafeRegistryAncestors(resolved, cacheKey)
    const preCached = registryFileCache.get(cacheKey)
    if (preCached !== undefined && now >= preCached.checkedAtMs && now - preCached.checkedAtMs < REGISTRY_STAT_TTL_MS) {
        return preCached.parsed
    }
    if (isMissingRegistryFileCached(resolved, now)) return undefined
    const hasNoFollow = (fs.constants.O_NOFOLLOW ?? 0) !== 0
    const preStat =
        hasNoFollow && preCached === undefined ? undefined : statSafeRegistryFile(resolved, now)
    if (preStat !== undefined) {
        if (preCached?.parsed !== undefined && isSameCachedStat(preCached, preStat)) {
            preCached.checkedAtMs = now
            return preCached.parsed
        }
    } else if (!hasNoFollow) {
        return undefined
    }

    let safe: { content: string; stat: ConfigFileStatSummary } | undefined
    try {
        safe = readSafeRegularConfigTextSync(resolved, undefined, {
            skipPreLstat: preStat !== undefined,
            ...(preStat !== undefined ? { preLstat: preStat } : {}),
        })
    } catch (err) {
        registryFileCache.delete(cacheKey)
        throw new RegistryConfigError(
            `Refusing to load project registry from ${resolved}: ${err instanceof Error ? err.message : String(err)}`,
            { cause: err }
        )
    }
    if (safe === undefined) {
        markMissingRegistryFile(resolved, now)
        return undefined
    }
    const { content: raw, stat } = safe
    const cached = registryFileCache.get(cacheKey)
    // [INVARIANT] Truncate to integer ms to match Number(preStat.mtimeMs) from BigIntStats so stat-cache hits stay aligned.
    const statMtimeMs = Math.trunc(stat.mtimeMs)
    if (
        cached?.parsed !== undefined &&
        cached.mtimeMs === statMtimeMs &&
        cached.size === stat.size &&
        (preStat === undefined || isSameCachedStat(cached, preStat))
    ) {
        cached.checkedAtMs = now
        return cached.parsed
    }
    let parsed: unknown
    try {
        parsed = parseConfigObjectContent(resolved, raw)
    } catch (err: unknown) {
        registryFileCache.delete(cacheKey)
        throw err
    }
    if (!isRecord(parsed)) {
        registryFileCache.delete(cacheKey)
        throw new RegistryConfigError(
            `Refusing to load project registry from ${resolved}: config root must be an object`
        )
    }
    deepFreezeRecord(parsed)
    setRegistryFileCacheEntry(resolved, {
        mtimeMs: statMtimeMs,
        size: stat.size,
        ...(preStat !== undefined ? { ino: preStat.ino, dev: preStat.dev } : {}),
        checkedAtMs: now,
        parsed,
    })
    return parsed
}

const DARWIN_OS_SYMLINK_DIRS = new Set(['/var', '/tmp', '/etc'])

function assertSafeRegistryAncestorDirs(resolved: string): void {
    let cur = path.dirname(resolved)
    while (true) {
        const st = fs.lstatSync(cur, { throwIfNoEntry: false })
        const isDarwinRootAlias =
            process.platform === 'darwin' && DARWIN_OS_SYMLINK_DIRS.has(cur)
        if (st !== undefined && !isDarwinRootAlias && (st.isSymbolicLink() || !st.isDirectory())) {
            throw new Error(`Ancestor directory is a symlink or non-directory: ${cur}`)
        }
        const parent = path.dirname(cur)
        if (parent === cur) break
        cur = parent
    }
}

function assertSafeRegistryWriteTarget(resolved: string): void {
    try {
        assertSafeRegistryAncestorDirs(resolved)
        assertSafeConfigWriteTargetSync(resolved)
    } catch (err) {
        registryFileCache.delete(toRegistryCacheKey(resolved))
        throw new RegistryConfigError(
            `Refusing to write project registry to ${resolved}: ${err instanceof Error ? err.message : String(err)}`,
            { cause: err }
        )
    }
}

/**
 * Atomically persist a JSON or YAML registry config file via temp file + rename.
 */
export function writeProjectRegistryFile(configPath: string, config: Record<string, unknown>): void {
    const resolved = path.resolve(configPath)
    invalidateRegistryFileCache(resolved)
    assertSafeRegistryWriteTarget(resolved)
    fs.mkdirSync(path.dirname(resolved), { recursive: true, mode: 0o700 })
    assertSafeRegistryWriteTarget(resolved)
    const serialized = isYamlPath(resolved)
        ? getYamlModule().stringify(config)
        : JSON.stringify(config, null, 4)
    const tmpPath = `${resolved}.${String(process.pid)}.${randomBytes(8).toString('hex')}.tmp`
    let wroteTemp = false
    try {
        const fd = fs.openSync(
            tmpPath,
            fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
            0o600
        )
        wroteTemp = true
        try {
            fs.writeFileSync(fd, serialized, 'utf-8')
            if (process.platform !== 'win32') {
                fs.fchmodSync(fd, 0o600)
            }
        } finally {
            fs.closeSync(fd)
        }
        invalidateRegistryFileCache(resolved)
        // [BOUNDARY] Re-verify ancestor directories and target leaf immediately before rename to narrow TOCTOU symlink-swap windows.
        assertSafeRegistryWriteTarget(resolved)
        fs.renameSync(tmpPath, resolved)
        try {
            const stat = fs.lstatSync(resolved)
            if (!stat.isSymbolicLink() && stat.isFile()) {
                setRegistryFileCacheEntry(resolved, {
                    mtimeMs: Math.trunc(stat.mtimeMs),
                    size: stat.size,
                    checkedAtMs: Date.now(),
                    // [INVARIANT] structuredClone normalizes nested null-proto maps to plain objects (matching JSON.parse); consumers guard prototype keys.
                    parsed: deepFreezeRecord(structuredClone(config)),
                })
            }
        } catch {
            // Cache remains cleared if post-rename stat fails.
        }
    } catch (writeErr) {
        if (wroteTemp) {
            try {
                fs.rmSync(tmpPath, { force: true })
            } catch {
                // [SIDE-EFFECT] Best-effort temp cleanup; rethrow original write error below.
            }
        }
        throw writeErr
    }
}

/**
 * Read a project registry config.
 * A missing file is an empty registry. Invalid JSON/YAML, a non-object payload,
 * or a permission error throws so callers cannot write the fallback back.
 */
export function readProjectRegistryFile(configPath: string): {
    config: Record<string, unknown>
    registry: Record<string, unknown>
} {
    let parsed: Record<string, unknown> | undefined
    try {
        parsed = readCachedConfigObject(configPath)
    } catch (err) {
        if (err instanceof RegistryConfigError) throw err
        const detail = err instanceof Error ? err.message : String(err)
        throw new RegistryConfigError(
            `Refusing to load project registry from ${configPath}: ${detail}`,
            { cause: err }
        )
    }
    if (parsed === undefined) {
        const registry: Record<string, unknown> = {}
        return { config: { projectRegistry: registry }, registry }
    }

    const cloned: Record<string, unknown> = { ...parsed }
    const existing = cloned['projectRegistry']
    if (existing === undefined) {
        const registry: Record<string, unknown> = {}
        cloned['projectRegistry'] = registry
        return { config: cloned, registry }
    }
    if (!isRecord(existing)) {
        throw new RegistryConfigError(
            `Refusing to load project registry from ${configPath}: projectRegistry must be an object`
        )
    }
    const registryClone: Record<string, unknown> = { ...existing }
    cloned['projectRegistry'] = registryClone
    return { config: cloned, registry: registryClone }
}

/** Clear cached parsed config state for `configPath` ahead of atomic writes. */
export function invalidateRegistryFileCache(configPath: string): void {
    const cacheKey = toRegistryCacheKey(path.resolve(configPath))
    registryFileCache.delete(cacheKey)
    registryMissingFileCache.delete(cacheKey)
}

function assertSafeRegistryConfigPath(p: string, label: string): void {
    if (
        p.length > MAX_REGISTRY_CONFIG_PATH_LENGTH ||
        PROJECT_KEY_CONTROL_CHAR_RE.test(p) ||
        WIN_NT_OBJECT_PREFIX_RE.test(p) ||
        hasUncOrWinDevicePrefix(p, []) ||
        hasUnsafeAdsColon(p) ||
        hasWinReservedDeviceSegment(p) ||
        hasTrailingDotOrSpaceSegment(p)
    ) {
        throw new ValidationError(`Unsafe ${label} rejected.`)
    }
}

/** Resolve the authoritative project-registry config file path from ConfigManager, env override, or default location. */
export function resolveRegistryConfigPath(
    configuredPath?: string,
    env: NodeJS.ProcessEnv = process.env,
    homeDir: string = os.homedir()
): string {
    if (configuredPath !== undefined) {
        if (
            configuredPath.length > MAX_REGISTRY_CONFIG_PATH_LENGTH ||
            PROJECT_KEY_CONTROL_CHAR_RE.test(configuredPath)
        ) {
            throw new ValidationError('Unsafe config path rejected.')
        }
        const trimmed = configuredPath.trim()
        if (trimmed === '') {
            throw new ValidationError('Registry config path must not be blank.')
        }
        assertSafeRegistryConfigPath(trimmed, 'config path')
        return path.resolve(trimmed)
    }
    const rawEnvPath = env['MEMORY_JOURNAL_CONFIG']
    if (rawEnvPath !== undefined) {
        if (
            rawEnvPath.length > MAX_REGISTRY_CONFIG_PATH_LENGTH ||
            PROJECT_KEY_CONTROL_CHAR_RE.test(rawEnvPath)
        ) {
            throw new ValidationError('Unsafe MEMORY_JOURNAL_CONFIG rejected.')
        }
        const envPath = rawEnvPath.trim()
        if (envPath !== '') {
            assertSafeRegistryConfigPath(envPath, 'MEMORY_JOURNAL_CONFIG')
            return path.resolve(envPath)
        }
    }
    return path.resolve(homeDir, '.gemini', 'config', 'memory-journal.config.json')
}
