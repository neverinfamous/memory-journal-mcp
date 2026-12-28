import { constants as fsConstants, promises as fs } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { basename, dirname, join } from 'node:path'
import { logger } from '../utils/logger.js'
import { getErrnoCode as readErrCode } from '../utils/type-guards.js'

export const MAX_METRICS_SNAPSHOT_BYTES = 10 * 1024 * 1024
export const DEFAULT_STALE_TMP_AGE_MS = 5 * 60 * 1000
const WINDOWS_RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])
const MAX_RENAME_RETRIES = 3

function escapeRegexLiteral(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function buildMetricsTempFilePattern(fileName: string): RegExp {
    return new RegExp(`^${escapeRegexLiteral(fileName)}\\.\\d+\\.\\d+\\.[0-9a-f]{8}\\.tmp$`)
}

function delayUnref(ms: number): Promise<void> {
    return new Promise((resolve) => {
        const timer = setTimeout(resolve, ms)
        timer.unref()
    })
}

async function assertSafeMetricsTarget(
    filePath: string,
    allowMissing: boolean
): Promise<{ dev: bigint; ino: bigint } | undefined> {
    try {
        const info = await fs.lstat(filePath, { bigint: true })
        if (info.isSymbolicLink() || !info.isFile()) {
            throw new Error(`Refusing to access symlink or non-regular metrics file: ${filePath}`)
        }
        return { dev: info.dev, ino: info.ino }
    } catch (err: unknown) {
        if (allowMissing && readErrCode(err) === 'ENOENT') return undefined
        throw err
    }
}

async function renameMetricsTempFile(tmpPath: string, filePath: string, attempt = 0): Promise<void> {
    try {
        await fs.rename(tmpPath, filePath)
    } catch (err: unknown) {
        const code = readErrCode(err)
        if (
            process.platform === 'win32' &&
            code !== undefined &&
            WINDOWS_RETRYABLE_RENAME_CODES.has(code) &&
            attempt < MAX_RENAME_RETRIES
        ) {
            await delayUnref(25 * (attempt + 1))
            await renameMetricsTempFile(tmpPath, filePath, attempt + 1)
            return
        }
        throw err
    }
}

/**
 * Best-effort cleanup of orphaned `*.<pid>.<ts>.<hex>.tmp` siblings older than `maxAgeMs`.
 * Skips symlinks and non-regular files via `lstat`; never throws.
 */
export async function cleanupStaleMetricsTempFiles(
    filePath: string,
    maxAgeMs = DEFAULT_STALE_TMP_AGE_MS,
    nowMs = Date.now()
): Promise<number> {
    if (filePath.trim() === '') return 0
    const dir = dirname(filePath)
    const pattern = buildMetricsTempFilePattern(basename(filePath))
    let entries: string[]
    try {
        entries = await fs.readdir(dir)
    } catch (err: unknown) {
        if (readErrCode(err) !== 'ENOENT') {
            logger.debug('Failed to list directory for stale metrics temp cleanup', {
                module: 'Metrics',
                error: err instanceof Error ? err.message : String(err),
            })
        }
        return 0
    }
    const candidates = entries.filter((name) => pattern.test(name))
    if (candidates.length === 0) return 0

    const results = await Promise.allSettled(
        candidates.map(async (name): Promise<boolean> => {
            const candidatePath = join(dir, name)
            const info = await fs.lstat(candidatePath)
            if (info.isSymbolicLink() || !info.isFile()) return false
            if (nowMs - info.mtimeMs < maxAgeMs) return false
            await fs.rm(candidatePath, { force: true })
            return true
        })
    )
    let removed = 0
    for (const res of results) {
        if (res.status === 'fulfilled' && res.value) {
            removed++
        } else if (res.status === 'rejected') {
            logger.debug('Skipped stale metrics temp file during cleanup', {
                module: 'Metrics',
                error: res.reason instanceof Error ? res.reason.message : String(res.reason),
            })
        }
    }
    return removed
}

/** Atomically writes metrics state to `filePath` with `0o600` permissions and symlink protection. */
export async function writeMetricsSnapshotFile(filePath: string, state: string): Promise<void> {
    if (filePath.trim() === '') {
        throw new Error('Metrics snapshot filePath must be a non-empty path')
    }
    await assertSafeMetricsTarget(filePath, true)
    const tmpPath = `${filePath}.${String(process.pid)}.${String(Date.now())}.${randomUUID().slice(0, 8)}.tmp`
    let attemptedTempWrite = false
    try {
        await fs.mkdir(dirname(filePath), { recursive: true, mode: 0o700 })
        const fh = await fs.open(
            tmpPath,
            fsConstants.O_WRONLY |
                fsConstants.O_CREAT |
                fsConstants.O_EXCL |
                (fsConstants.O_NOFOLLOW ?? 0),
            0o600
        )
        attemptedTempWrite = true
        try {
            await fh.writeFile(state, 'utf8')
            if (process.platform !== 'win32') {
                await fh.chmod(0o600)
            }
        } finally {
            await fh.close()
        }
        await assertSafeMetricsTarget(filePath, true)
        await renameMetricsTempFile(tmpPath, filePath)
    } catch (error) {
        if (attemptedTempWrite) {
            await fs.rm(tmpPath, { force: true }).catch((rmErr: unknown) => {
                logger.debug('Failed to clean up temporary metrics snapshot file', {
                    module: 'Metrics',
                    error: rmErr instanceof Error ? rmErr.message : String(rmErr),
                })
            })
        }
        throw error
    }
}

/**
 * Reads a metrics snapshot without following symlinks and enforces a 10 MB cap.
 * [SIDE-EFFECT] Sweeps stale `.tmp` files on read.
 * [INVARIANT] On Win32 (`O_NOFOLLOW === 0`), compares `lstat` pre-stat `dev`/`ino` against `fstat` post-open to guard against TOCTOU swaps.
 */
export async function readMetricsSnapshotFile(filePath: string): Promise<string | undefined> {
    if (filePath.trim() === '') {
        throw new Error('Metrics snapshot filePath must be a non-empty path')
    }
    await cleanupStaleMetricsTempFiles(filePath)
    let preStat: { dev: bigint; ino: bigint } | undefined
    if ((fsConstants.O_NOFOLLOW ?? 0) === 0) {
        try {
            preStat = await assertSafeMetricsTarget(filePath, false)
        } catch (err: unknown) {
            if (readErrCode(err) === 'ENOENT') return undefined
            throw err
        }
    }
    let handle: fs.FileHandle
    try {
        handle = await fs.open(
            filePath,
            fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0)
        )
    } catch (err: unknown) {
        const code = readErrCode(err)
        if (code === 'ENOENT') return undefined
        if (code === 'ELOOP' || code === 'ENXIO') {
            throw new Error(`Refusing to load symlink or non-regular metrics file: ${filePath}`, {
                cause: err,
            })
        }
        throw err
    }
    try {
        const stat = await handle.stat({ bigint: true })
        if (!stat.isFile()) {
            throw new Error(`Refusing to load non-regular metrics file: ${filePath}`)
        }
        if (preStat !== undefined && (preStat.dev !== stat.dev || preStat.ino !== stat.ino)) {
            throw new Error(`Refusing to load metrics file replaced during open: ${filePath}`)
        }
        if (stat.size > MAX_METRICS_SNAPSHOT_BYTES) {
            throw new Error(
                `Metrics snapshot exceeds maximum allowed size (${String(MAX_METRICS_SNAPSHOT_BYTES)} bytes)`
            )
        }
        const chunks: Buffer[] = []
        let totalBytes = 0
        const chunkBuf = Buffer.allocUnsafe(64 * 1024)
        for (;;) {
            // eslint-disable-next-line no-await-in-loop -- sequential bounded chunked read on single descriptor
            const { bytesRead } = await handle.read(chunkBuf, 0, chunkBuf.length, null)
            if (bytesRead === 0) break
            totalBytes += bytesRead
            if (totalBytes > MAX_METRICS_SNAPSHOT_BYTES) {
                throw new Error(
                    `Metrics snapshot exceeds maximum allowed size (${String(MAX_METRICS_SNAPSHOT_BYTES)} bytes)`
                )
            }
            chunks.push(Buffer.from(chunkBuf.subarray(0, bytesRead)))
        }
        return Buffer.concat(chunks, totalBytes).toString('utf8')
    } finally {
        await handle.close().catch((err: unknown) => {
            logger.debug('Failed to close metrics snapshot handle', {
                module: 'Metrics',
                error: err instanceof Error ? err.message : String(err),
            })
        })
    }
}
