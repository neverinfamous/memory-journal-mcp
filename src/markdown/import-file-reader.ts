/**
 * File-level markdown reader for `importer.ts`.
 */

import { open } from 'node:fs/promises'
import { join } from 'node:path'
import { constants } from 'node:fs'
import { parseFrontmatter } from './frontmatter.js'
import { assertSafeChildFileAsync } from '../utils/security-utils.js'
import { logger } from '../utils/logger.js'
import { getErrnoCode } from '../utils/type-guards.js'
import { MAX_CONTENT_LENGTH } from '../handlers/tools/schemas/entry-constants.js'
import type { ParsedFile } from './importer.js'

const MAX_IMPORT_FILE_SIZE_BYTES = 5 * 1024 * 1024
const MAX_IMPORT_CONTENT_LENGTH = MAX_CONTENT_LENGTH

async function readBoundedUtf8FromHandle(
    handle: Awaited<ReturnType<typeof open>>,
    maxBytes: number,
    filename: string
): Promise<string> {
    const chunks: Buffer[] = []
    const chunkBuf = Buffer.alloc(64 * 1024)
    const readNext = async (total: number): Promise<number> => {
        const { bytesRead } = await handle.read(chunkBuf, 0, chunkBuf.length, null)
        if (bytesRead === 0) return total
        const nextTotal = total + bytesRead
        if (nextTotal > maxBytes) {
            throw new Error(
                `File exceeds maximum size limit of 5MB (${String(nextTotal)} bytes): ${filename}`
            )
        }
        chunks.push(Buffer.from(chunkBuf.subarray(0, bytesRead)))
        return readNext(nextTotal)
    }
    const total = await readNext(0)
    return Buffer.concat(chunks, total).toString('utf-8')
}

export async function readAndParseMarkdownFile(
    sourceDir: string,
    filename: string
): Promise<{ parsed?: ParsedFile; skipped?: boolean }> {
    let handle
    try {
        const filepath = join(sourceDir, filename)
        await assertSafeChildFileAsync(sourceDir, filename, filepath)
        try {
            handle = await open(filepath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
        } catch (err: unknown) {
            if (getErrnoCode(err) === 'ELOOP') {
                throw new Error(`Refusing to read symlink during import: ${filename}`, {
                    cause: err,
                })
            }
            throw err
        }

        const stats = await handle.stat()
        if (!stats.isFile()) {
            throw new Error(`Refusing to import non-regular file: ${filename}`)
        }
        if (stats.size > MAX_IMPORT_FILE_SIZE_BYTES) {
            throw new Error(
                `File exceeds maximum size limit of 5MB (${String(stats.size)} bytes)`
            )
        }

        const content = await readBoundedUtf8FromHandle(handle, MAX_IMPORT_FILE_SIZE_BYTES, filename)
        const { metadata, body } = parseFrontmatter(content)
        if (!body.trim()) {
            return { skipped: true }
        }
        if (body.length > MAX_IMPORT_CONTENT_LENGTH) {
            throw new Error(
                `Imported entry body exceeds maximum length of ${String(MAX_IMPORT_CONTENT_LENGTH)} characters: ${filename}`
            )
        }
        return { parsed: { filename, body, metadata } }
    } finally {
        if (handle) {
            await Promise.resolve(handle.close()).catch((closeErr: unknown) => {
                logger.debug('Failed to close import file handle', {
                    module: 'Importer',
                    filename,
                    error: closeErr instanceof Error ? closeErr.message : String(closeErr),
                })
            })
        }
    }
}
