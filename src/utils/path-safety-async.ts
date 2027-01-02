/**
 * Asynchronous path-containment and symlink guards for async I/O handlers.
 * Mirrors the synchronous guarantees in `path-safety.ts` without blocking the event loop.
 * [BOUNDARY] Enforces dangling-symlink ancestor rejection (`resolveRealTargetPathAsync`), dual raw/percent-decoded/Windows-trimmed `allowedRoots` containment (`assertSafeDirectoryPathAsync`), and child-symlink rejection (`assertSafeChildFileAsync`).
 */

import * as fsPromises from 'node:fs/promises'
import * as path from 'node:path'
import { getErrnoCode } from './type-guards.js'
import {
    buildAllowedRootsCacheKey,
    decodeSafeDirPath,
    getCachedAllowedRoots,
    hasUncOrWinDevicePrefix,
    hasUnsafeAdsColon,
    hasUnsafeRawPathSegments,
    isWithinAllowedRoots,
    PathTraversalError,
    selectPathModule,
    setCachedAllowedRoots,
    stripWinTrailingDotsAndSpaces,
    WIN_DRIVE_PATH_RE,
    WIN_DRIVE_RELATIVE_RE,
    WIN_RESERVED_DEVICE_RE,
} from './path-safety.js'

async function resolveRealTargetPathAsync(targetInput: string): Promise<string> {
    const pathMod = selectPathModule(targetInput)
    const normalizedInput = pathMod === path.win32 ? targetInput.replace(/\//g, '\\') : targetInput
    const resolved = pathMod.resolve(normalizedInput)
    const root = pathMod.parse(resolved).root
    let currentDir = resolved
    let existingRealPath = ''

    while (currentDir !== root) {
        try {
            // eslint-disable-next-line no-await-in-loop -- Sequential ancestor walk stops at first existing directory
            existingRealPath = await fsPromises.realpath(currentDir)
            break
        } catch (err: unknown) {
            // eslint-disable-next-line no-await-in-loop -- Inspects failing ancestor sequentially to reject dangling symlinks
            const stat = await fsPromises.lstat(currentDir).catch(() => undefined)
            if (stat?.isSymbolicLink()) {
                throw new PathTraversalError(
                    `Dangling symbolic link cannot be verified inside sandbox boundaries: ${currentDir}`
                )
            }
            if (stat !== undefined && getErrnoCode(err) !== 'ENOENT') {
                throw err
            }
        }
        currentDir = pathMod.dirname(currentDir)
    }

    if (!existingRealPath) {
        existingRealPath = await fsPromises.realpath(currentDir).catch(() => currentDir)
    }

    const remainder = pathMod.relative(currentDir, resolved)
    return remainder ? pathMod.join(existingRealPath, remainder) : existingRealPath
}

const READ_BOUNDED_CHUNK_BYTES = 65_536

export async function readAllBytesBounded(
    handle: Pick<fsPromises.FileHandle, 'read'>,
    maxBytes: number,
    sizeHint?: number
): Promise<Buffer> {
    if (maxBytes <= 0) return Buffer.alloc(0)
    const initialSize =
        sizeHint !== undefined && Number.isFinite(sizeHint) && sizeHint > 0
            ? Math.min(maxBytes, Math.trunc(sizeHint))
            : Math.min(maxBytes, READ_BOUNDED_CHUNK_BYTES)
    const firstBuf = Buffer.allocUnsafe(initialSize)
    let firstOffset = 0
    while (firstOffset < initialSize) {
        // eslint-disable-next-line no-await-in-loop -- Sequential bounded read into initial buffer
        const { bytesRead } = await handle.read(
            firstBuf,
            firstOffset,
            initialSize - firstOffset,
            firstOffset
        )
        if (bytesRead === 0) return firstBuf.subarray(0, firstOffset)
        firstOffset += bytesRead
    }
    if (firstOffset >= maxBytes) return firstBuf
    const chunks: Buffer[] = [firstBuf]
    let totalBytes = firstOffset
    while (totalBytes < maxBytes) {
        const chunkLen = Math.min(READ_BOUNDED_CHUNK_BYTES, maxBytes - totalBytes)
        const chunk = Buffer.allocUnsafe(chunkLen)
        // eslint-disable-next-line no-await-in-loop -- Sequential bounded chunk read for concurrent growth
        const { bytesRead } = await handle.read(chunk, 0, chunkLen, totalBytes)
        if (bytesRead === 0) break
        chunks.push(bytesRead === chunkLen ? chunk : chunk.subarray(0, bytesRead))
        totalBytes += bytesRead
    }
    return chunks.length === 1 ? firstBuf : Buffer.concat(chunks, totalBytes)
}

async function resolveAllowedRootsAsync(rawRoots: string[]): Promise<readonly string[]> {
    if (rawRoots.length === 0) {
        throw new PathTraversalError(
            'No allowed input/output roots configured for sandbox boundary. Please configure ALLOWED_IO_ROOTS env variable or pass --allowed-io-roots with absolute paths (e.g. C:\\my\\path) to enable filesystem operations.'
        )
    }
    const cacheKey = buildAllowedRootsCacheKey(rawRoots)
    const now = Date.now()
    const cached = getCachedAllowedRoots(cacheKey, now)
    if (cached !== undefined) return cached

    const resolvedList = await Promise.all(
        rawRoots.map(async (root): Promise<string | undefined> => {
            if (root.trim() === '') return undefined
            const pathMod = selectPathModule(root)
            const normalizedRoot = pathMod === path.win32 ? root.replace(/\//g, '\\') : root
            const resolvedRoot = pathMod.resolve(normalizedRoot)
            try {
                return await fsPromises.realpath(resolvedRoot)
            } catch (err: unknown) {
                if (getErrnoCode(err) === 'ENOENT') {
                    return resolveRealTargetPathAsync(resolvedRoot)
                }
                return undefined
            }
        })
    )
    const allowedRoots = resolvedList.filter((entry): entry is string => entry !== undefined)
    if (allowedRoots.length === 0) {
        throw new PathTraversalError(
            'None of the configured allowed input/output roots could be resolved safely.'
        )
    }
    setCachedAllowedRoots(cacheKey, allowedRoots, now)
    return allowedRoots
}

/**
 * Asynchronous version of `assertSafeDirectoryPath` for async handlers and scanners.
 */
export async function assertSafeDirectoryPathAsync(
    dirPath: string,
    providedRoots: string[]
): Promise<void> {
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
    const allowedRoots = await resolveAllowedRootsAsync(providedRoots)
    const rawTarget = await resolveRealTargetPathAsync(dirPath)
    if (!isWithinAllowedRoots(rawTarget, allowedRoots)) {
        throw new PathTraversalError(
            `Directory path escapes allowed sandbox boundaries: ${dirPath}`
        )
    }

    if (decodedDir !== dirPath) {
        const decodedTarget = await resolveRealTargetPathAsync(decodedDir)
        if (!isWithinAllowedRoots(decodedTarget, allowedRoots)) {
            throw new PathTraversalError(
                `Directory path escapes allowed sandbox boundaries: ${decodedDir}`
            )
        }
    }

    const winTrimmed = stripWinTrailingDotsAndSpaces(decodedDir)
    if (winTrimmed !== decodedDir) {
        const winTarget = await resolveRealTargetPathAsync(winTrimmed)
        if (!isWithinAllowedRoots(winTarget, allowedRoots)) {
            throw new PathTraversalError(
                `Directory path escapes allowed sandbox boundaries: ${winTrimmed}`
            )
        }
    }
}

async function assertNotSymbolicLinkAsync(candidatePath: string): Promise<void> {
    try {
        const stats = await fsPromises.lstat(candidatePath)
        if (stats.isSymbolicLink()) {
            throw new PathTraversalError(
                `Symlinks are strictly forbidden for file operations: ${candidatePath}`
            )
        }
    } catch (err: unknown) {
        if (err instanceof PathTraversalError) throw err
        if (getErrnoCode(err) === 'ENOENT') return
        throw err
    }
}

/**
 * Asynchronous version of `assertSafeChildFile`: validates basename rules and rejects child symlinks
 * inside an already-verified parent directory without re-walking ancestor directories.
 */
export async function assertSafeChildFileAsync(
    rawDir: string,
    rawBase: string,
    filePath?: string
): Promise<void> {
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
    await Promise.all([...candidates].map((candidate) => assertNotSymbolicLinkAsync(candidate)))
}

/**
 * Asynchronous version of `assertSafeFilePath` for non-blocking file boundary checks.
 */
export async function assertSafeFilePathAsync(
    filePath: string,
    providedRoots: string[]
): Promise<void> {
    if (
        filePath.trim() === '' ||
        WIN_DRIVE_RELATIVE_RE.test(filePath.trimStart()) ||
        hasUncOrWinDevicePrefix(filePath, providedRoots)
    ) {
        throw new PathTraversalError(filePath)
    }
    const pathMod: typeof path = WIN_DRIVE_PATH_RE.test(filePath) ? path.win32 : path
    const rawDir = pathMod.dirname(filePath)
    await assertSafeDirectoryPathAsync(rawDir, providedRoots)
    await assertSafeChildFileAsync(rawDir, pathMod.basename(filePath), filePath)
}
