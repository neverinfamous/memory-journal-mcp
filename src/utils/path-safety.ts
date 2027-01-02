import fs from 'node:fs'
import path from 'node:path'
import { MemoryJournalMcpError } from '../types/errors.js'
import { getErrnoCode } from './type-guards.js'

/**
 * Base class for security-related errors.
 * Extends MemoryJournalMcpError with VALIDATION category.
 */
export class SecurityError extends MemoryJournalMcpError {
    constructor(message: string, code: string) {
        super(message, code, 'validation', {
            suggestion: 'Check input for security violations',
            recoverable: false,
        })
        this.name = 'SecurityError'
    }
}

/**
 * Thrown when path traversal is detected in input
 */
export class PathTraversalError extends SecurityError {
    constructor(targetPath: string) {
        super(`Path traversal detected: '${targetPath}'`, 'PATH_TRAVERSAL')
        this.name = 'PathTraversalError'
    }
}

/**
 * Reject encoded separators/dots/nulls and `..` segments, returning the decoded directory path.
 * [INVARIANT] `skipRawDotCheck = true` skips raw `..` checks when `decodedDir === dirPath` and requires callers to have already run `hasUnsafeRawPathSegments(dirPath, true)`.
 * @throws PathTraversalError on any traversal indicator
 */
export function decodeSafeDirPath(dirPath: string, skipRawDotCheck = false): string {
    if (/%2f|%5c|%2e|%00/i.test(dirPath) || dirPath.includes('\0')) {
        throw new PathTraversalError(dirPath)
    }
    let decodedDir: string
    try {
        decodedDir = decodeURIComponent(dirPath)
    } catch {
        throw new PathTraversalError(dirPath)
    }
    if (decodedDir.includes('\0')) {
        throw new PathTraversalError(decodedDir)
    }
    if (!skipRawDotCheck || decodedDir !== dirPath) {
        const normalized = decodedDir.replace(/\\/g, '/')
        const segments = normalized.split('/')
        if (segments.some((s) => s === '..')) {
            throw new PathTraversalError(decodedDir)
        }
    }
    return decodedDir
}

export function selectPathModule(targetInput: string): typeof path {
    return WIN_DRIVE_PATH_RE.test(targetInput) ? path.win32 : path
}

/**
 * Resolve the real path of the target, stepping up to the nearest existing ancestor so symlinked
 * parents cannot be used to escape when the final node does not exist yet.
 */
function resolveRealTargetPath(targetInput: string): string {
    const pathMod = selectPathModule(targetInput)
    const normalizedInput = pathMod === path.win32 ? targetInput.replace(/\//g, '\\') : targetInput
    const resolved = pathMod.resolve(normalizedInput)

    const root = pathMod.parse(resolved).root
    let currentDir = resolved
    let existingRealPath = ''

    while (currentDir !== root) {
        try {
            existingRealPath = fs.realpathSync.native(currentDir)
            break
        } catch (err: unknown) {
            let stat: fs.Stats | undefined
            try {
                stat = fs.lstatSync(currentDir, { throwIfNoEntry: false })
            } catch {
                // Inaccessible segment (e.g., EACCES/ENOTDIR); step up to parent
                stat = undefined
            }
            if (stat?.isSymbolicLink()) {
                throw new PathTraversalError(
                    `Dangling symbolic link cannot be verified inside sandbox boundaries: ${currentDir}`
                )
            }
            if (stat !== undefined) {
                if (getErrnoCode(err) !== 'ENOENT') throw err
            }
        }
        currentDir = pathMod.dirname(currentDir)
    }

    if (!existingRealPath) {
        try {
            existingRealPath = fs.realpathSync.native(currentDir)
        } catch {
            existingRealPath = currentDir
        }
    }

    // The target path is the successfully evaluated real path plus any non-existent trailing segments
    const remainder = pathMod.relative(currentDir, resolved)
    return remainder ? pathMod.join(existingRealPath, remainder) : existingRealPath
}

const ALLOWED_ROOTS_CACHE_TTL_MS = 2_000
const ALLOWED_ROOTS_CACHE_MAX = 128
const allowedRootsCache = new Map<string, { expiresAt: number; roots: readonly string[] }>()

export function buildAllowedRootsCacheKey(rawRoots: readonly string[]): string {
    const hasRelative = rawRoots.some((r) => !selectPathModule(r).isAbsolute(r))
    return hasRelative ? `${process.cwd()}\0${rawRoots.join('\0')}` : rawRoots.join('\0')
}

export function getCachedAllowedRoots(cacheKey: string, now = Date.now()): readonly string[] | undefined {
    const cached = allowedRootsCache.get(cacheKey)
    if (cached === undefined) return undefined
    if (cached.expiresAt > now && cached.expiresAt - now <= ALLOWED_ROOTS_CACHE_TTL_MS) {
        allowedRootsCache.delete(cacheKey)
        allowedRootsCache.set(cacheKey, cached)
        return cached.roots
    }
    allowedRootsCache.delete(cacheKey)
    return undefined
}

export function setCachedAllowedRoots(cacheKey: string, roots: string[], now = Date.now()): void {
    allowedRootsCache.delete(cacheKey)
    if (allowedRootsCache.size >= ALLOWED_ROOTS_CACHE_MAX) {
        for (const [k, v] of allowedRootsCache) {
            if (v.expiresAt <= now || v.expiresAt - now > ALLOWED_ROOTS_CACHE_TTL_MS) allowedRootsCache.delete(k)
        }
        while (allowedRootsCache.size >= ALLOWED_ROOTS_CACHE_MAX) {
            const oldestKey = allowedRootsCache.keys().next().value
            if (oldestKey === undefined) break
            allowedRootsCache.delete(oldestKey)
        }
    }
    allowedRootsCache.set(cacheKey, {
        expiresAt: now + ALLOWED_ROOTS_CACHE_TTL_MS,
        roots: Object.freeze([...roots]),
    })
}

/** Resolve configured IO roots to real paths (cached 2s per rawRoots tuple; fails closed if empty or unresolvable). */
function resolveAllowedRoots(rawRoots: string[]): readonly string[] {
    if (rawRoots.length === 0) {
        throw new PathTraversalError(
            'No allowed input/output roots configured for sandbox boundary. Please configure ALLOWED_IO_ROOTS env variable or pass --allowed-io-roots with absolute paths (e.g. C:\\my\\path) to enable filesystem operations.'
        )
    }
    const cacheKey = buildAllowedRootsCacheKey(rawRoots)
    const now = Date.now()
    const cached = getCachedAllowedRoots(cacheKey, now)
    if (cached !== undefined) return cached

    const allowedRoots: string[] = []
    for (const root of rawRoots) {
        if (root.trim() === '') continue
        const pathMod = selectPathModule(root)
        const normalizedRoot = pathMod === path.win32 ? root.replace(/\//g, '\\') : root
        const resolvedRoot = pathMod.resolve(normalizedRoot)
        try {
            allowedRoots.push(fs.realpathSync.native(resolvedRoot))
        } catch (err: unknown) {
            if (getErrnoCode(err) === 'ENOENT') {
                allowedRoots.push(resolveRealTargetPath(resolvedRoot))
                continue
            }
            // Skip inaccessible/broken-symlink roots so other valid roots still resolve; fail closed below if none remain.
        }
    }
    if (allowedRoots.length === 0) {
        throw new PathTraversalError(
            'None of the configured allowed input/output roots could be resolved safely.'
        )
    }
    setCachedAllowedRoots(cacheKey, allowedRoots, now)
    return allowedRoots
}

export const WIN_DRIVE_PATH_RE = /^[a-zA-Z]:[\\/]/

function isNormalizedPathInsideRoot(normalizedRoot: string, normalizedTarget: string, sep: string): boolean {
    if (normalizedTarget === normalizedRoot) return true
    if (!normalizedTarget.startsWith(normalizedRoot)) return false
    return normalizedRoot.endsWith(sep) || normalizedTarget.charCodeAt(normalizedRoot.length) === sep.charCodeAt(0)
}

/** Returns true when `targetPath` resolves structurally inside at least one root in `allowedRoots`. */
export function isWithinAllowedRoots(targetPath: string, allowedRoots: readonly string[]): boolean {
    const targetIsWin = WIN_DRIVE_PATH_RE.test(targetPath)
    let winTarget: string | undefined
    let posixTarget: string | undefined
    for (const root of allowedRoots) {
        const winSyntax = targetIsWin || WIN_DRIVE_PATH_RE.test(root)
        const pathMod = winSyntax ? path.win32 : path
        const caseFold = winSyntax || process.platform === 'win32'
        const normalizedTarget = winSyntax
            ? (winTarget ??= path.win32.resolve(targetPath).toLowerCase())
            : (posixTarget ??= caseFold ? pathMod.resolve(targetPath).toLowerCase() : pathMod.resolve(targetPath))
        const normalizedRoot = caseFold ? pathMod.resolve(root).toLowerCase() : pathMod.resolve(root)
        if (isNormalizedPathInsideRoot(normalizedRoot, normalizedTarget, pathMod.sep)) return true
    }
    return false
}

const WIN_RESERVED_DEVICE_BASE_RE =
    /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[0-9\u00b9\u00b2\u00b3]|LPT[0-9\u00b9\u00b2\u00b3])$/i

export const WIN_RESERVED_DEVICE_RE =
    /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[0-9\u00b9\u00b2\u00b3]|LPT[0-9\u00b9\u00b2\u00b3])\s*(?:\..*)?$/i

export function isWinReservedDeviceName(segment: string): boolean {
    const dotIdx = segment.indexOf('.')
    const base = (dotIdx === -1 ? segment : segment.slice(0, dotIdx)).trimEnd()
    return WIN_RESERVED_DEVICE_BASE_RE.test(base)
}

function trimTrailingDotsAndSpaces(value: string): string {
    let end = value.length
    while (end > 0) {
        const ch = value.charCodeAt(end - 1)
        if (ch !== 46 && ch !== 32) break
        end--
    }
    return end === value.length ? value : value.slice(0, end)
}

function trimTrailingSlashes(value: string): string {
    let end = value.length
    while (end > 0 && value.charCodeAt(end - 1) === 47) {
        end--
    }
    return end === value.length ? value : value.slice(0, end)
}
export const WIN_DRIVE_RELATIVE_RE = /^[A-Za-z]:(?![\\/])/
const WIN_DRIVE_PREFIX_RE = /^[A-Za-z]:(?=[\\/])/

export function hasUnsafeAdsColon(dirPath: string): boolean {
    const colonIdx = dirPath.indexOf(':')
    if (colonIdx === -1) return false
    if (WIN_DRIVE_RELATIVE_RE.test(dirPath.trimStart())) return true
    return dirPath.replace(WIN_DRIVE_PREFIX_RE, '').includes(':')
}

export function hasTrailingDotOrSpaceSegment(targetPath: string): boolean {
    const segments = targetPath.split(/[\\/]/)
    for (let i = 0; i < segments.length; i++) {
        const seg = segments[i]
        if (seg === undefined || seg === '' || seg === '.' || seg === '..') continue
        if (i === 0 && /^[A-Za-z]:$/.test(seg)) continue
        if (/[.\s]$/.test(seg)) return true
    }
    return false
}

export function hasUnsafeRawPathSegments(targetPath: string, checkDots: boolean): boolean {
    const segments = targetPath.split(/[\\/]/)
    for (let i = 0; i < segments.length; i++) {
        const seg = segments[i]
        if (seg === undefined || seg === '' || seg === '.') continue
        if (seg === '..') {
            if (checkDots) return true
            continue
        }
        if (i === 0 && /^[A-Za-z]:$/.test(seg)) continue
        if (isWinReservedDeviceName(seg) || /\s$/.test(seg)) return true
    }
    return false
}

export function stripWinTrailingDotsAndSpaces(targetPath: string): string {
    if (!/[. ](?:$|[\\/])/.test(targetPath)) return targetPath
    return targetPath
        .split(/([\\/])/)
        .map((part, idx) => {
            if (part === '' || part === '/' || part === '\\' || part === '.' || part === '..') {
                return part
            }
            if (idx === 0 && /^[A-Za-z]:$/.test(part)) return part
            return trimTrailingDotsAndSpaces(part)
        })
        .join('')
}

/**
 * Returns true if any non-drive path segment matches a Win32 reserved device name
 * (`CON`, `PRN`, `AUX`, `NUL`, `CONIN$`, `CONOUT$`, `COM0`–`COM9`/`¹²³`, `LPT0`–`LPT9`/`¹²³`, incl. trailing dots/spaces).
 */
export function hasWinReservedDeviceSegment(targetPath: string): boolean {
    const segments = targetPath.split(/[\\/]/)
    for (let i = 0; i < segments.length; i++) {
        const seg = segments[i]
        if (seg === undefined || seg === '' || seg === '.' || seg === '..') continue
        if (i === 0 && /^[A-Za-z]:$/.test(seg)) continue
        if (isWinReservedDeviceName(seg)) return true
    }
    return false
}

const UNC_OR_WIN_DEVICE_PREFIX_RE = /^[\\/]{2}/

function extractUncShareRoot(rawPath: string): { hostShare: string; segments: string[] } | null {
    const normalized = rawPath.trimStart().replace(/\\/g, '/')
    if (!normalized.startsWith('//')) return null
    const rest = trimTrailingSlashes(normalized.slice(2))
    const parts = rest.split('/')
    const host = parts[0] ?? ''
    const share = parts[1] ?? ''
    if (host === '' || host === '.' || host === '?' || share === '') return null
    return {
        hostShare: `//${host.toLowerCase()}/${share.toLowerCase()}`,
        segments: parts.map((s) => s.toLowerCase()),
    }
}

function isWithinLogicalUncRoot(targetPath: string, providedRoots: readonly string[]): boolean {
    const forward = targetPath.trimStart().replace(/\\/g, '/')
    if (forward.split('/').some((s) => s === '..')) return false
    const targetUnc = extractUncShareRoot(targetPath)
    if (targetUnc === null) return false
    return providedRoots.some((root) => {
        const rootUnc = extractUncShareRoot(root)
        if (rootUnc?.hostShare !== targetUnc.hostShare) return false
        if (targetUnc.segments.length < rootUnc.segments.length) return false
        for (let i = 0; i < rootUnc.segments.length; i++) {
            if (targetUnc.segments[i] !== rootUnc.segments[i]) return false
        }
        return true
    })
}

export function hasUncOrWinDevicePrefix(targetPath: string, providedRoots: readonly string[]): boolean {
    const trimmed = targetPath.trimStart()
    if (!UNC_OR_WIN_DEVICE_PREFIX_RE.test(trimmed)) return false
    // Reject `\\.\` / `\\?\` / `\/.\` / `/\?\` / `//./` / `//?/` (and bare `//.` / `//?`) Win32 device namespace prefixes unconditionally
    if (/^[\\/]{2}[.?](?:[\\/]|$)/.test(trimmed)) return true
    // On Windows (or for prefixes containing a backslash), block UNC paths prior to any fs syscall unless within a configured UNC root's share and prefix
    const leadingTwo = trimmed.slice(0, 2)
    if (process.platform !== 'win32' && !leadingTwo.includes('\\')) return false
    return !isWithinLogicalUncRoot(trimmed, providedRoots)
}

/**
 * Validates that a directory path is structurally safe and resolves within `providedRoots`.
 * Fails closed if `providedRoots` is empty or cannot be resolved.
 *
 * @param dirPath - The directory path to validate
 * @param providedRoots - Explicit allowed IO root paths
 * @throws PathTraversalError if the path escapes the sandboxed boundaries
 */
export function assertSafeDirectoryPath(dirPath: string, providedRoots: string[]): void {
    if (
        dirPath.trim() === '' ||
        dirPath.includes('\0') ||
        hasUncOrWinDevicePrefix(dirPath, providedRoots) ||
        hasUnsafeAdsColon(dirPath) ||
        hasUnsafeRawPathSegments(dirPath, true)
    ) {
        throw new PathTraversalError(dirPath)
    }
    const decodedDir = decodeSafeDirPath(dirPath, true)
    if (
        decodedDir !== dirPath &&
        (hasUncOrWinDevicePrefix(decodedDir, providedRoots) ||
            hasUnsafeAdsColon(decodedDir) ||
            hasUnsafeRawPathSegments(decodedDir, false))
    ) {
        throw new PathTraversalError(decodedDir)
    }
    const allowedRoots = resolveAllowedRoots(providedRoots)

    // [BOUNDARY] Verify BOTH raw and decoded paths are structurally inside at least one allowed root
    // (blocks symlink escapes via literal percent-encoded names like `%41` that decode differently).
    const rawTarget = resolveRealTargetPath(dirPath)
    if (!isWithinAllowedRoots(rawTarget, allowedRoots)) {
        throw new PathTraversalError(
            `Directory path escapes allowed sandbox boundaries: ${dirPath}`
        )
    }

    if (decodedDir !== dirPath) {
        const decodedTarget = resolveRealTargetPath(decodedDir)
        if (!isWithinAllowedRoots(decodedTarget, allowedRoots)) {
            throw new PathTraversalError(
                `Directory path escapes allowed sandbox boundaries: ${decodedDir}`
            )
        }
    }

    const winTrimmed = stripWinTrailingDotsAndSpaces(decodedDir)
    if (
        winTrimmed !== decodedDir &&
        !isWithinAllowedRoots(resolveRealTargetPath(winTrimmed), allowedRoots)
    ) {
        throw new PathTraversalError(
            `Directory path escapes allowed sandbox boundaries: ${winTrimmed}`
        )
    }
}

function assertNotSymbolicLink(candidatePath: string): void {
    try {
        const stats = fs.lstatSync(candidatePath)
        if (stats.isSymbolicLink()) {
            throw new PathTraversalError(
                `Symlinks are strictly forbidden for file operations: ${candidatePath}`
            )
        }
    } catch (err: unknown) {
        if (err instanceof PathTraversalError) {
            throw err
        }
        const code = typeof err === 'object' && err !== null && 'code' in err ? err.code : undefined
        if (code === 'ENOENT') return
        throw err
    }
}

/**
 * Validates basename traversal/encoding/device rules and refuses symlinks inside an
 * already-validated parent directory.
 */
export function assertSafeChildFile(rawDir: string, rawBase: string, filePath?: string): void {
    const pathMod: typeof path = WIN_DRIVE_PATH_RE.test(rawDir) ? path.win32 : path
    let decodedBase: string
    try {
        decodedBase = decodeURIComponent(rawBase)
    } catch {
        throw new PathTraversalError(`Malformed URL-encoding in file name: ${rawBase}`)
    }
    if (
        rawBase === '' ||
        decodedBase === '' ||
        /[\\/:]/.test(rawBase) ||
        /[\\/:]/.test(decodedBase) ||
        decodedBase === '..' ||
        decodedBase === '.' ||
        decodedBase.includes('\0') ||
        /[.\s]$/.test(rawBase) ||
        /[.\s]$/.test(decodedBase) ||
        WIN_RESERVED_DEVICE_RE.test(rawBase) ||
        WIN_RESERVED_DEVICE_RE.test(decodedBase)
    ) {
        throw new PathTraversalError(`File name escapes allowed sandbox boundaries: ${decodedBase}`)
    }

    let decodedDir: string
    try {
        decodedDir = decodeURIComponent(rawDir)
    } catch {
        throw new PathTraversalError(`Malformed URL-encoding in directory path: ${rawDir}`)
    }

    const targetPath = filePath ?? pathMod.join(rawDir, rawBase)
    const candidates = new Set([
        targetPath,
        pathMod.join(rawDir, decodedBase),
        pathMod.join(decodedDir, decodedBase),
    ])
    for (const candidate of candidates) {
        assertNotSymbolicLink(candidate)
    }
}

/**
 * Validates that a file path is strictly bounded and refuses symlinks (on both raw and
 * percent-decoded paths) to prevent any file-level traversal tricks.
 */
export function assertSafeFilePath(filePath: string, providedRoots: string[]): void {
    if (
        filePath.trim() === '' ||
        WIN_DRIVE_RELATIVE_RE.test(filePath.trimStart()) ||
        hasUncOrWinDevicePrefix(filePath, providedRoots)
    ) {
        throw new PathTraversalError(filePath)
    }
    const pathMod: typeof path = WIN_DRIVE_PATH_RE.test(filePath) ? path.win32 : path
    const rawDir = pathMod.dirname(filePath)
    assertSafeDirectoryPath(rawDir, providedRoots)

    // [BOUNDARY] The directory check never sees the basename; reject URL-encoded separators/traversal hidden in it.
    assertSafeChildFile(rawDir, pathMod.basename(filePath), filePath)
}
