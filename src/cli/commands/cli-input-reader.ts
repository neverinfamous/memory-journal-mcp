import fs from 'node:fs'
import path from 'node:path'
import { ValidationError } from '../../types/errors.js'
import {
    hasTrailingDotOrSpaceSegment,
    hasUnsafeAdsColon,
    hasWinReservedDeviceSegment,
} from '../../utils/path-safety.js'
import { PROJECT_KEY_CONTROL_CHAR_RE } from '../../utils/workspace-registry-paths.js'
import { CliExitError } from './db-core.js'
import { formatCliError } from './cli-output.js'

/** Maximum CLI input file / stdin size (2 MiB) to prevent memory exhaustion or device hangs. */
export const MAX_CLI_INPUT_BYTES = 2 * 1024 * 1024
/** Maximum raw CLI path length (UTF-16 code units) checked before trimming or filesystem syscalls. */
export const MAX_CLI_PATH_LENGTH = 4096
const STDIN_TIMEOUT_MS = 3000
const STDIN_TOTAL_TIMEOUT_MS = 15_000

const UNC_OR_WIN_DEVICE_PREFIX_RE = /^[\\/]{2}/
const WIN32_DRIVE_REL_RE = /^[a-zA-Z]:(?![\\/])/
const WIN_NT_OBJ_PREFIX_RE = /^[\\/]\?\?[\\/]/

/** Reject oversized paths, null bytes, control chars, and Unicode line/paragraph separators (`\u2028`/`\u2029`) before `.trim()`. */
export function assertRawCliPathBounds(
    rawPath: string,
    flagName: string,
    nullByteMessage?: string
): void {
    if (rawPath.length > MAX_CLI_PATH_LENGTH) {
        throw new ValidationError(
            `Invalid ${flagName} path: exceeds maximum length of ${String(MAX_CLI_PATH_LENGTH)} characters.`
        )
    }
    if (rawPath.includes('\0')) {
        throw new ValidationError(
            nullByteMessage ?? `Invalid ${flagName} path: null bytes are not allowed.`
        )
    }
    if (PROJECT_KEY_CONTROL_CHAR_RE.test(rawPath)) {
        throw new ValidationError(`Invalid ${flagName} path: control characters are not allowed.`)
    }
}

/** Reject syntactically unsafe Win32/UNC/ADS/device paths before any filesystem syscall. */
export function assertSyntacticallySafeCliPath(trimmedPath: string, flagName: string): void {
    if (trimmedPath.length === 0) {
        throw new ValidationError(`Must provide a non-empty ${flagName} path.`)
    }
    if (trimmedPath.includes('\0')) {
        throw new ValidationError(`Invalid ${flagName} path: null bytes are not allowed.`)
    }
    if (
        UNC_OR_WIN_DEVICE_PREFIX_RE.test(trimmedPath) ||
        WIN32_DRIVE_REL_RE.test(trimmedPath) ||
        WIN_NT_OBJ_PREFIX_RE.test(trimmedPath) ||
        hasUnsafeAdsColon(trimmedPath) ||
        hasWinReservedDeviceSegment(trimmedPath) ||
        hasTrailingDotOrSpaceSegment(trimmedPath)
    ) {
        throw new ValidationError(
            `Unsafe ${flagName} path: UNC, drive-relative, NT object, Win32 device, trailing dot/space, or alternate data stream paths are not allowed.`
        )
    }
}

const DARWIN_OS_SYMLINK_DIRS = new Set(['/var', '/tmp', '/etc'])

/**
 * [BOUNDARY] Read a CLI input file safely with Win32 UNC/ADS/device checks, ancestor symlink rejection,
 * `lstatSync` + `O_NOFOLLOW` + `O_NONBLOCK` + `dev`/`ino` identity verification, and a strict byte limit.
 */
export function readBoundedCliInputFile(
    rawPath: string,
    flagName: string,
    maxBytes = MAX_CLI_INPUT_BYTES
): string {
    assertRawCliPathBounds(rawPath, flagName)
    const trimmed = rawPath.trim()
    assertSyntacticallySafeCliPath(trimmed, flagName)

    const resolvedPath = path.resolve(trimmed)
    const resolvedDir = path.dirname(resolvedPath)
    let cur = resolvedDir
    while (true) {
        const dirStat = fs.lstatSync(cur, { throwIfNoEntry: false })
        const isDarwinRootAlias =
            process.platform === 'darwin' && DARWIN_OS_SYMLINK_DIRS.has(cur)
        if (!isDarwinRootAlias && dirStat !== undefined && (dirStat.isSymbolicLink() || !dirStat.isDirectory())) {
            throw new ValidationError(`${flagName} ancestor directory must be a non-symlink directory: ${cur}`)
        }
        const parent = path.dirname(cur)
        if (parent === cur) break
        cur = parent
    }

    const lstat = fs.lstatSync(resolvedPath, { bigint: true, throwIfNoEntry: false })
    if (lstat === undefined) {
        throw new ValidationError(`File not found for ${flagName}: ${resolvedPath}`)
    }
    if (lstat.isSymbolicLink() || !lstat.isFile()) {
        throw new ValidationError(
            `${flagName} must point to a regular non-symlink file: ${resolvedPath}`
        )
    }
    if (lstat.size > BigInt(maxBytes)) {
        throw new ValidationError(
            `${flagName} exceeds maximum allowed size of ${String(maxBytes)} bytes.`
        )
    }

    const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0)
    let fd: number
    try {
        fd = fs.openSync(resolvedPath, openFlags)
    } catch (err: unknown) {
        throw new ValidationError(`Failed to open ${flagName}: ${formatCliError(err)}`)
    }
    try {
        const fstat = fs.fstatSync(fd, { bigint: true })
        if (!fstat.isFile() || fstat.size > BigInt(maxBytes)) {
            throw new ValidationError(
                `${flagName} failed regular-file or ${String(maxBytes)}-byte size check.`
            )
        }
        if (lstat.ino !== 0n && fstat.ino !== 0n && (lstat.dev !== fstat.dev || lstat.ino !== fstat.ino)) {
            throw new ValidationError(`${flagName} changed during open; aborting read.`)
        }
        const buf = Buffer.allocUnsafe(Math.min(maxBytes + 1, 16_384))
        const chunks: Buffer[] = []
        let totalBytes = 0
        while (true) {
            const bytesRead = fs.readSync(fd, buf, 0, buf.length, null)
            if (bytesRead === 0) break
            totalBytes += bytesRead
            if (totalBytes > maxBytes) {
                throw new ValidationError(
                    `${flagName} exceeds maximum allowed size of ${String(maxBytes)} bytes.`
                )
            }
            chunks.push(Buffer.from(buf.subarray(0, bytesRead)))
        }
        return Buffer.concat(chunks, totalBytes).toString('utf-8').replace(/^\uFEFF/, '')
    } finally {
        fs.closeSync(fd)
    }
}

function makeStdinCloseError(): string {
    return 'Error: Stdin stream closed before EOF. Use --file or --content.\n'
}

/** Read piped CLI stdin with idle stall timeout, overall deadline, and 2 MiB size cap. */
export async function readPipedStdinWithTimeout(): Promise<string> {
    const chunks: Buffer[] = []
    let totalBytes = 0
    let hasInput = false
    let idleTimeoutId: ReturnType<typeof setTimeout> | undefined
    let totalTimeoutId: ReturnType<typeof setTimeout> | undefined
    let settled = false
    return await new Promise<string>((resolve, reject) => {
        const cleanup = (): void => {
            if (idleTimeoutId !== undefined) clearTimeout(idleTimeoutId)
            if (totalTimeoutId !== undefined) clearTimeout(totalTimeoutId)
            process.stdin.off('data', onData)
            process.stdin.off('end', onEnd)
            process.stdin.off('error', onError)
            process.stdin.off('close', onClose)
            process.stdin.pause()
        }
        const failStdin = (err: Error, stderrMsg?: string): void => {
            if (settled) return
            settled = true
            cleanup()
            if (stderrMsg !== undefined) process.stderr.write(formatCliError(stderrMsg))
            reject(err)
        }
        const resetIdleTimer = (): void => {
            if (idleTimeoutId !== undefined) clearTimeout(idleTimeoutId)
            const msg = hasInput
                ? 'Error: Stdin stream stalled before EOF. Use --file or --content.\n'
                : 'Error: Timed out waiting for stdin. You must provide --file or --content when running in a non-interactive shell.\n'
            idleTimeoutId = setTimeout(() => { failStdin(new CliExitError(1), msg) }, STDIN_TIMEOUT_MS)
            idleTimeoutId.unref()
        }
        const onData = (chunk: string | Buffer): void => {
            if (settled) return
            hasInput = true
            const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
            totalBytes += buf.length
            if (totalBytes > MAX_CLI_INPUT_BYTES) {
                failStdin(new ValidationError(`Piped stdin exceeds maximum allowed size of ${String(MAX_CLI_INPUT_BYTES)} bytes.`))
                return
            }
            chunks.push(buf)
            resetIdleTimer()
        }
        const onEnd = (): void => {
            if (settled) return
            settled = true
            cleanup()
            resolve(Buffer.concat(chunks, totalBytes).toString('utf8').replace(/^\uFEFF/, ''))
        }
        const onError = (err: Error): void => { failStdin(err) }
        const onClose = (): void => { if (!settled) failStdin(new CliExitError(1), makeStdinCloseError()) }
        resetIdleTimer()
        totalTimeoutId = setTimeout(() => {
            failStdin(new CliExitError(1), 'Error: Exceeded overall stdin read deadline. Use --file or --content.\n')
        }, STDIN_TOTAL_TIMEOUT_MS)
        totalTimeoutId.unref()
        process.stdin.on('data', onData)
        process.stdin.once('end', onEnd)
        process.stdin.once('error', onError)
        process.stdin.once('close', onClose)
        process.stdin.resume()
    })
}
