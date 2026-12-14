import { constants as fsConstants } from 'node:fs'
import * as fs from 'node:fs'

export const MAX_CONFIG_FILE_BYTES = 5 * 1024 * 1024

function readFsCode(err: unknown): string | undefined {
    return typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'string'
        ? err.code
        : undefined
}

/**
 * Safely reads a regular non-symlink config file with `O_NOFOLLOW` and a 5 MB byte limit.
 * Returns `undefined` when the file does not exist (`ENOENT`).
 */
export function readSafeRegularConfigTextSync(
    filePath: string,
    maxBytes = MAX_CONFIG_FILE_BYTES,
    options?: { skipPreLstat?: boolean }
): { content: string; stat: fs.Stats } | undefined {
    if (options?.skipPreLstat !== true && fsConstants.O_NOFOLLOW === undefined) {
        let linkStat: fs.Stats
        try {
            linkStat = fs.lstatSync(filePath)
        } catch (err: unknown) {
            if (readFsCode(err) === 'ENOENT') return undefined
            throw err
        }
        if (linkStat.isSymbolicLink() || !linkStat.isFile()) {
            throw new Error(`Refusing to read symlink or non-regular config file: ${filePath}`)
        }
    }

    let fd: number
    try {
        fd = fs.openSync(filePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0))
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
        const stat = fs.fstatSync(fd)
        if (!stat.isFile()) {
            throw new Error(`Refusing to read non-regular config file: ${filePath}`)
        }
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

/**
 * Rejects overwriting existing symlinks or non-regular files when persisting config data.
 */
export function assertSafeConfigWriteTargetSync(targetPath: string): void {
    const existing = fs.lstatSync(targetPath, { throwIfNoEntry: false })
    if (existing !== undefined && (existing.isSymbolicLink() || !existing.isFile())) {
        throw new Error(`Refusing to overwrite symlink or non-regular config file: ${targetPath}`)
    }
}
