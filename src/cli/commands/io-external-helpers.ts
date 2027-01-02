import { constants } from 'node:fs'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { convertFile, type ParsedFile } from '../../markdown/index.js'
import { assertSafeDirectoryPathAsync } from '../../utils/security-utils.js'
import { formatCliError } from './cli-output.js'

const MAX_IMPORT_FILE_SIZE_BYTES = 5 * 1024 * 1024
const MAX_DIRECTORY_SCAN_ENTRIES = 10_000
const DEFAULT_EXTERNAL_IMPORT_LIMIT = 500
const READ_CONCURRENCY = 16
const FILENAME_COLLATOR = new Intl.Collator()

type ExternalImportFormat = 'notion' | 'obsidian' | 'logseq'

async function readBoundedHandleUtf8(
    handle: fs.FileHandle,
    maxBytes: number,
    initialSizeHint: number
): Promise<string> {
    let buf = Buffer.allocUnsafe(Math.min(Math.max(initialSizeHint + 1, 1024), maxBytes + 1))
    let totalRead = 0
    const readNext = async (): Promise<void> => {
        const remaining = buf.length - totalRead
        const { bytesRead } = await handle.read(buf, totalRead, remaining, null)
        if (bytesRead === 0) return
        const nextTotal = totalRead + bytesRead
        if (nextTotal > maxBytes) {
            throw new Error(
                `File exceeds maximum allowed import size (${String(maxBytes)} bytes)`
            )
        }
        if (nextTotal === buf.length) {
            const grownLen = Math.min(buf.length * 2, maxBytes + 1)
            const nextBuf = Buffer.allocUnsafe(grownLen)
            buf.copy(nextBuf, 0, 0, nextTotal)
            buf = nextBuf
        }
        totalRead = nextTotal
        await readNext()
    }
    await readNext()
    return buf.subarray(0, totalRead).toString('utf-8').replace(/^\uFEFF/, '')
}

async function readSingleExternalFile(
    resolvedDir: string,
    filename: string,
    format: ExternalImportFormat
): Promise<{ ok: true; file: ParsedFile | null } | { ok: false; error: string }> {
    let handle
    try {
        if (
            filename === '' ||
            filename === '.' ||
            filename === '..' ||
            filename.includes('\0') ||
            filename.includes('/') ||
            filename.includes('\\')
        ) {
            throw new Error(`Unsafe import filename: ${filename}`)
        }
        const filepath = path.resolve(resolvedDir, filename)
        const rel = path.relative(resolvedDir, filepath)
        if (rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
            throw new Error(`Import file escapes source directory: ${filename}`)
        }
        handle = await fs.open(
            filepath,
            constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
        )
        const stats = await handle.stat({ bigint: true })
        if (!stats.isFile()) {
            throw new Error(`Refusing to import non-regular file: ${filename}`)
        }
        const postLstat = await fs.lstat(filepath, { bigint: true })
        if (postLstat.isSymbolicLink() || !postLstat.isFile()) {
            throw new Error(`Refusing to import symlink or non-regular file: ${filename}`)
        }
        if (postLstat.dev !== stats.dev || postLstat.ino !== stats.ino) {
            throw new Error(`File changed during open; aborting import: ${filename}`)
        }
        if (stats.size > BigInt(MAX_IMPORT_FILE_SIZE_BYTES)) {
            throw new Error(
                `File exceeds maximum allowed import size (${String(MAX_IMPORT_FILE_SIZE_BYTES)} bytes)`
            )
        }
        const content = await readBoundedHandleUtf8(
            handle,
            MAX_IMPORT_FILE_SIZE_BYTES,
            Number(stats.size)
        )
        const converted = convertFile(content, filename, format)
        if (!converted.body.trim()) return { ok: true, file: null }
        return {
            ok: true,
            file: {
                filename,
                body: converted.body,
                metadata: converted.metadata,
            },
        }
    } catch (err) {
        return {
            ok: false,
            error: formatCliError(err),
        }
    } finally {
        if (handle) await Promise.resolve(handle.close()).catch(() => undefined)
    }
}

/**
 * Scan and convert external Notion/Obsidian/Logseq markdown files with bounded
 * directory scan entries (`10,000`), regular-file checks, and `O_NOFOLLOW`.
 */
export async function collectExternalMarkdownFiles(
    resolvedDir: string,
    format: ExternalImportFormat,
    limit = DEFAULT_EXTERNAL_IMPORT_LIMIT,
    configuredAllowedRoots?: readonly string[]
): Promise<{ parsedFiles: ParsedFile[]; errors: { file: string; error: string }[] }> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_DIRECTORY_SCAN_ENTRIES) {
        throw new Error(
            `Invalid external import limit '${String(limit)}'. Expected an integer between 1 and ${String(MAX_DIRECTORY_SCAN_ENTRIES)}.`
        )
    }
    const pinnedDir = await fs.realpath(resolvedDir)
    const allowedRoots =
        configuredAllowedRoots !== undefined && configuredAllowedRoots.length > 0
            ? [...configuredAllowedRoots]
            : [pinnedDir]
    await assertSafeDirectoryPathAsync(pinnedDir, allowedRoots)
    const allMdFiles: string[] = []
    let scannedEntries = 0
    const dir = await fs.opendir(pinnedDir)
    try {
        for await (const dirent of dir) {
            if (++scannedEntries > MAX_DIRECTORY_SCAN_ENTRIES) break
            if (dirent.isFile() && dirent.name.toLowerCase().endsWith('.md')) {
                allMdFiles.push(dirent.name)
                if (allMdFiles.length >= MAX_DIRECTORY_SCAN_ENTRIES) break
            }
        }
    } finally {
        await dir.close().catch(() => {
            // Directory stream may already be closed after iteration.
        })
    }
    allMdFiles.sort((a, b) => FILENAME_COLLATOR.compare(a, b))
    const mdFiles = allMdFiles.slice(0, limit)

    const parsedFiles: ParsedFile[] = []
    const errors: { file: string; error: string }[] = []
    const batches: string[][] = []
    for (let i = 0; i < mdFiles.length; i += READ_CONCURRENCY) {
        batches.push(mdFiles.slice(i, i + READ_CONCURRENCY))
    }

    await batches.reduce<Promise<void>>(async (prev, batch) => {
        await prev
        // [INVARIANT] Re-verify pinnedDir realpath before each read batch to defeat TOCTOU directory swaps during async import.
        if ((await fs.realpath(pinnedDir)) !== pinnedDir) {
            throw new Error('Source directory realpath changed during import scan.')
        }
        const settled = await Promise.all(
            batch.map((filename) => readSingleExternalFile(pinnedDir, filename, format))
        )
        for (let j = 0; j < settled.length; j++) {
            const outcome = settled[j]
            const filename = batch[j]
            if (outcome === undefined || filename === undefined) continue
            if (!outcome.ok) {
                errors.push({ file: filename, error: outcome.error })
            } else if (outcome.file !== null) {
                parsedFiles.push(outcome.file)
            }
        }
    }, Promise.resolve())
    return { parsedFiles, errors }
}
