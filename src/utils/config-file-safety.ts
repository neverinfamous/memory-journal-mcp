import { constants as fsConstants } from 'node:fs'
import * as fs from 'node:fs'
import * as path from 'node:path'
import {
    hasTrailingDotOrSpaceSegment,
    hasUncOrWinDevicePrefix,
    hasUnsafeAdsColon,
    hasWinReservedDeviceSegment,
} from './path-safety.js'
import { PROJECT_KEY_CONTROL_CHAR_RE } from './project-registry-guards.js'
import { getErrnoCode as readFsCode } from './type-guards.js'

export const MAX_CLI_PATH_LENGTH = 4096
const WIN_DRIVE_RELATIVE_RE = /^[A-Za-z]:(?![\\/])/
const WIN_NT_OBJ_PREFIX_RE = /^[\\/]\?\?[\\/]/

/**
 * [BOUNDARY] Callers must pass raw CLI/env path strings prior to `.trim()` and exempt
 * non-filesystem sentinel literals (such as `':memory:'` or `'stderr'`) beforehand.
 */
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

export const MAX_CONFIG_FILE_BYTES = 5 * 1024 * 1024

export interface ConfigFileStatSummary {
    size: number
    mtimeMs: number
    mode: number
    ino: bigint
    dev: bigint
}

function statOpenConfigFd(
    fd: number,
    filePath: string,
    preBigStat: fs.BigIntStats | undefined
): ConfigFileStatSummary {
    // [INVARIANT] Always read 64-bit bigint fstat so callers record (ino, dev) on cold POSIX reads too,
    // and pair pre-open lstat dev/ino on platforms where O_NOFOLLOW is a no-op (win32).
    const fdBigStat = fs.fstatSync(fd, { bigint: true })
    if (!fdBigStat.isFile()) {
        throw new Error(`Refusing to read non-regular config file: ${filePath}`)
    }
    if (
        preBigStat !== undefined &&
        (fdBigStat.dev !== preBigStat.dev || fdBigStat.ino !== preBigStat.ino)
    ) {
        throw new Error(
            `Refusing to read config file changed during open (TOCTOU symlink/file swap): ${filePath}`
        )
    }
    return {
        size: Number(fdBigStat.size),
        mtimeMs: Number(fdBigStat.mtimeMs),
        mode: Number(fdBigStat.mode),
        ino: fdBigStat.ino,
        dev: fdBigStat.dev,
    }
}

/**
 * Safely reads a regular non-symlink config file with `O_NOFOLLOW | O_NONBLOCK` (preventing
 * blocking on FIFOs/pipes before `fstatSync` rejects non-regular files) and a 5 MB byte limit.
 * Passing `options.skipPreLstat: true` without `options.preLstat` disables Win32 symlink/TOCTOU
 * protection where `O_NOFOLLOW` is `0`.
 * Returns `undefined` when the file does not exist (`ENOENT`).
 */
export function readSafeRegularConfigTextSync(
    filePath: string,
    maxBytes = MAX_CONFIG_FILE_BYTES,
    options?: { skipPreLstat?: boolean; preLstat?: fs.BigIntStats }
): { content: string; stat: ConfigFileStatSummary } | undefined {
    let preBigStat: fs.BigIntStats | undefined
    if ((fsConstants.O_NOFOLLOW ?? 0) === 0) {
        if (options?.preLstat !== undefined) {
            preBigStat = options.preLstat
        } else if (options?.skipPreLstat !== true) {
            let linkStat: fs.BigIntStats
            try {
                linkStat = fs.lstatSync(filePath, { bigint: true })
            } catch (err: unknown) {
                if (readFsCode(err) === 'ENOENT') return undefined
                throw err
            }
            if (linkStat.isSymbolicLink() || !linkStat.isFile()) {
                throw new Error(`Refusing to read symlink or non-regular config file: ${filePath}`)
            }
            preBigStat = linkStat
        }
    }

    let fd: number
    try {
        fd = fs.openSync(
            filePath,
            fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0)
        )
    } catch (err: unknown) {
        const code = readFsCode(err)
        if (code === 'ENOENT') return undefined
        if (code === 'ELOOP') {
            throw new Error(`Refusing to read symlink or non-regular config file: ${filePath}`, {
                cause: err,
            })
        }
        throw err
    }
    try {
        const stat = statOpenConfigFd(fd, filePath, preBigStat)
        if (stat.size > maxBytes) {
            throw new Error(`Config file exceeds maximum allowed size (${String(maxBytes)} bytes)`)
        }
        const chunks: Buffer[] = []
        let totalRead = 0
        const chunkBuf = Buffer.allocUnsafe(Math.min(65_536, maxBytes + 1))
        while (true) {
            const remaining = maxBytes + 1 - totalRead
            const toRead = Math.min(chunkBuf.length, remaining)
            const bytesRead = fs.readSync(fd, chunkBuf, 0, toRead, null)
            if (bytesRead === 0) break
            totalRead += bytesRead
            if (totalRead > maxBytes) {
                throw new Error(`Config file exceeds maximum allowed size (${String(maxBytes)} bytes)`)
            }
            chunks.push(Buffer.from(chunkBuf.subarray(0, bytesRead)))
        }
        return { content: Buffer.concat(chunks, totalRead).toString('utf-8').replace(/^\uFEFF/, ''), stat }
    } finally {
        fs.closeSync(fd)
    }
}

const DARWIN_OS_SYMLINK_DIRS = new Set(['/var', '/tmp', '/etc'])

/**
 * Rejects symlinked or non-directory ancestor segments for a resolved config file path.
 */
export function assertSafeConfigAncestorDirsSync(resolvedPath: string): void {
    let cur = path.dirname(resolvedPath)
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

/**
 * Rejects overwriting existing symlinks or non-regular files when persisting config data.
 */
export function assertSafeConfigWriteTargetSync(targetPath: string): void {
    const existing = fs.lstatSync(targetPath, { throwIfNoEntry: false })
    if (existing !== undefined && (existing.isSymbolicLink() || !existing.isFile())) {
        throw new Error(`Refusing to overwrite symlink or non-regular config file: ${targetPath}`)
    }
}
