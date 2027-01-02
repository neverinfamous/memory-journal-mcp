import type * as FsPromises from 'node:fs/promises'
import type * as PathModule from 'node:path'
import type { ToolDefinition, ToolContext } from '../../../types/index.js'
import { formatHandlerError, sanitizeErrorMessageForResponse } from '../../../utils/error-helpers.js'
import { AggregateMcpError, ValidationError } from '../../../types/errors.js'
import { sendProgress } from '../../../utils/progress-utils.js'
import { importMarkdownEntries, processImportBatch, convertFile } from '../../../markdown/index.js'
import type { ParsedFile } from '../../../markdown/index.js'
import { OPEN_WORLD_IO_WRITE } from '../../../utils/annotations.js'
import {
    assertAbsoluteIoPathOnNetworkTransport,
    wildcardWriteRejection,
    MAX_IMPORT_FILE_BYTES,
    resolveImportScope,
} from './io-shared.js'
import {
    ImportMarkdownSchema,
    ImportMarkdownSchemaMcp,
    ImportMarkdownOutputSchema,
    ImportExternalSchema,
    ImportExternalSchemaMcp,
    ImportExternalOutputSchema,
} from './schemas.js'

const FILENAME_COLLATOR = new Intl.Collator()

type ExternalFileOutcome =
    | { filename: string; skipped: true }
    | { filename: string; error: string }
    | { filename: string; parsed: ParsedFile }

async function readBoundedHandleUtf8(
    handle: Awaited<ReturnType<typeof FsPromises.open>>,
    maxBytes: number,
    initialSize: number
): Promise<string> {
    let buf = Buffer.allocUnsafe(Math.min(Math.max(initialSize, 0) + 1, maxBytes + 1))
    let totalRead = 0
    while (true) {
        // eslint-disable-next-line no-await-in-loop -- bounded sequential chunk read up to maxBytes
        const { bytesRead } = await handle.read(buf, totalRead, buf.length - totalRead, totalRead)
        if (bytesRead === 0) return buf.subarray(0, totalRead).toString('utf-8')
        const nextTotal = totalRead + bytesRead
        if (nextTotal > maxBytes) {
            throw new Error(
                `File exceeds maximum size limit of ${String(maxBytes / (1024 * 1024))}MB (grew during read)`
            )
        }
        if (nextTotal === buf.length) {
            const grownLen = Math.min(buf.length * 2, maxBytes + 1)
            const nextBuf = Buffer.allocUnsafe(grownLen)
            buf.copy(nextBuf, 0, 0, nextTotal)
            buf = nextBuf
        }
        totalRead = nextTotal
    }
}

async function readSingleExternalFile(
    fs: typeof FsPromises,
    path: typeof PathModule,
    openFlags: number,
    assertSafeChildFileAsync: (rawDir: string, rawBase: string, filePath?: string) => Promise<void>,
    input: ReturnType<typeof ImportExternalSchema.parse>,
    filename: string
): Promise<ExternalFileOutcome> {
    let handle
    try {
        const filepath = path.join(input.source_dir, filename)
        await assertSafeChildFileAsync(input.source_dir, filename, filepath)
        handle = await fs.open(filepath, openFlags)
        const stats = await handle.stat({ bigint: true })
        if (!stats.isFile()) {
            throw new Error(`Refusing to import non-regular file: ${filename}`)
        }
        if (stats.size > BigInt(MAX_IMPORT_FILE_BYTES)) {
            throw new Error(
                `File exceeds maximum size limit of ${String(MAX_IMPORT_FILE_BYTES / (1024 * 1024))}MB (${String(stats.size)} bytes)`
            )
        }
        const postLstat = await fs.lstat(filepath, { bigint: true })
        if (
            postLstat.isSymbolicLink() ||
            !postLstat.isFile() ||
            stats.dev !== postLstat.dev ||
            stats.ino !== postLstat.ino
        ) {
            throw new Error(`Refusing to import symlink or file swapped during open: ${filename}`)
        }
        const content = await readBoundedHandleUtf8(handle, MAX_IMPORT_FILE_BYTES, Number(stats.size))
        const converted = convertFile(content, filename, input.source_format, input.default_entry_type)
        if (!converted.body.trim()) return { filename, skipped: true }
        return { filename, parsed: { filename, body: converted.body, metadata: converted.metadata } }
    } catch (err) {
        return { filename, error: sanitizeErrorMessageForResponse(err instanceof Error ? err.message : String(err)) }
    } finally {
        // Ignore close errors during finally cleanup after read/conversion completes.
        if (handle) await Promise.resolve(handle.close()).catch(() => undefined)
    }
}

async function readExternalFileChunks(
    fs: typeof FsPromises,
    path: typeof PathModule,
    openFlags: number,
    assertSafeChildFileAsync: (rawDir: string, rawBase: string, filePath?: string) => Promise<void>,
    pinnedInput: ReturnType<typeof ImportExternalSchema.parse>,
    pinnedSourceDir: string,
    mdFiles: string[]
): Promise<{
    parsedFiles: ParsedFile[]
    errors: { file: string; error: string }[]
    emptySkipped: number
}> {
    const parsedFiles: ParsedFile[] = []
    const errors: { file: string; error: string }[] = []
    let emptySkipped = 0
    const READ_CONCURRENCY = 16
    const chunks: string[][] = []
    for (let i = 0; i < mdFiles.length; i += READ_CONCURRENCY) {
        chunks.push(mdFiles.slice(i, i + READ_CONCURRENCY))
    }

    await chunks.reduce(async (prev, chunk) => {
        await prev
        if ((await fs.realpath(pinnedSourceDir)) !== pinnedSourceDir) {
            throw new Error('Source directory realpath changed during import scan.')
        }
        const outcomes = await Promise.all(
            chunk.map((filename) =>
                readSingleExternalFile(
                    fs,
                    path,
                    openFlags,
                    assertSafeChildFileAsync,
                    pinnedInput,
                    filename
                )
            )
        )
        for (const item of outcomes) {
            if ('error' in item) errors.push({ file: item.filename, error: item.error })
            else if ('skipped' in item) emptySkipped++
            else parsedFiles.push(item.parsed)
        }
    }, Promise.resolve())
    return { parsedFiles, errors, emptySkipped }
}

async function readAndConvertExternalFiles(
    input: ReturnType<typeof ImportExternalSchema.parse>,
    allowedRoots: string[]
): Promise<{
    parsedFiles: ParsedFile[]
    errors: { file: string; error: string }[]
    emptySkipped: number
}> {
    const fs = await import('node:fs/promises')
    const path = await import('node:path')
    const { constants } = await import('node:fs')
    const { assertSafeDirectoryPathAsync, assertSafeChildFileAsync } = await import(
        '../../../utils/security-utils.js'
    )

    // [BOUNDARY] Pin realpath + opendir cap (10,000) + O_RDONLY|O_NOFOLLOW to prevent symlink-swap TOCTOU during external import.
    await assertSafeDirectoryPathAsync(input.source_dir, allowedRoots)
    const pinnedSourceDir = await fs.realpath(input.source_dir)
    await assertSafeDirectoryPathAsync(pinnedSourceDir, allowedRoots)
    const pinnedInput = { ...input, source_dir: pinnedSourceDir }
    const MAX_DIRECTORY_SCAN_ENTRIES = 10_000
    const allMdFiles: string[] = []
    let scannedEntries = 0
    const dir = await fs.opendir(pinnedSourceDir)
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
    allMdFiles.sort(FILENAME_COLLATOR.compare)
    const mdFiles = allMdFiles.slice(0, input.limit)
    const openFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
    return await readExternalFileChunks(
        fs,
        path,
        openFlags,
        assertSafeChildFileAsync,
        pinnedInput,
        pinnedSourceDir,
        mdFiles
    )
}

async function executeImportExternal(
    params: unknown,
    context: ToolContext
): Promise<Record<string, unknown>> {
    const { db, progress } = context
    const input = ImportExternalSchema.parse(params ?? {})
    const rejectedExternal = wildcardWriteRejection(input.workspace_id)
    if (rejectedExternal !== undefined) return rejectedExternal
    assertAbsoluteIoPathOnNetworkTransport(input.source_dir, 'source_dir', context.config)
    const { wsId, effectiveProjectNum } = resolveImportScope(input, context.config)
    if (effectiveProjectNum !== undefined && effectiveProjectNum <= 0) {
        throw new ValidationError('project_number must be a positive integer')
    }
    const allowedRoots = context.config?.allowedIoRoots ?? []

    await sendProgress(progress, 0, 2, 'Reading and converting files...')
    const { parsedFiles, errors, emptySkipped } = await readAndConvertExternalFiles(input, allowedRoots)

    await sendProgress(progress, 1, 2, 'Importing entries...')
    const result = await processImportBatch(
        parsedFiles,
        db,
        {
            dry_run: input.dry_run,
            ...(wsId !== undefined ? { workspaceId: wsId } : {}),
            ...(effectiveProjectNum !== undefined ? { project_number: effectiveProjectNum } : {}),
            ...(context.config !== undefined ? { config: context.config } : {}),
        },
        context.vectorManager
    )
    result.skipped += emptySkipped

    if (errors.length > 0) {
        result.success = false
        result.errors.push(...errors)
    }
    if (!result.success && result.errors.length > 0) {
        const successCount = result.created + result.updated + result.skipped
        const total = successCount + result.errors.length
        throw new AggregateMcpError(
            `Importing ${String(total)} entries: ${String(successCount)} succeeded, ${String(result.errors.length)} failed.`,
            result.errors.map((e) => ({ message: e.error, file: e.file })),
            { result }
        )
    }
    await sendProgress(progress, 2, 2, 'Import complete')
    const out: Record<string, unknown> = {}
    return Object.assign(out, result)
}

async function executeImportMarkdown(
    params: unknown,
    context: ToolContext
): Promise<unknown> {
    const { db } = context
    const input = ImportMarkdownSchema.parse(params ?? {})
    const rejectedImport = wildcardWriteRejection(input.workspace_id)
    if (rejectedImport !== undefined) return rejectedImport
    assertAbsoluteIoPathOnNetworkTransport(input.source_dir, 'source_dir', context.config)
    const { wsId, effectiveProjectNum } = resolveImportScope(input, context.config)
    if (effectiveProjectNum !== undefined && effectiveProjectNum <= 0) {
        throw new ValidationError('project_number must be a positive integer')
    }

    // [BOUNDARY] Enforce explicitly configured allowedIoRoots with no process.cwd() fallback.
    const allowedRoots = context.config?.allowedIoRoots ?? []

    await sendProgress(context.progress, 0, 1, 'Importing markdown files...')

    const result = await importMarkdownEntries(
        input.source_dir,
        db,
        {
            dry_run: input.dry_run,
            limit: input.limit,
            ...(wsId !== undefined ? { workspaceId: wsId } : {}),
            ...(effectiveProjectNum !== undefined ? { project_number: effectiveProjectNum } : {}),
            ...(context.config !== undefined ? { config: context.config } : {}),
        },
        context.vectorManager,
        allowedRoots
    )

    if (!result.success && result.errors.length > 0) {
        const successCount = result.created + result.updated + result.skipped
        const total = successCount + result.errors.length
        const message = `Importing ${String(total)} entries: ${String(successCount)} succeeded, ${String(result.errors.length)} failed.`

        throw new AggregateMcpError(
            message,
            result.errors.map((e) => ({ message: e.error, file: e.file })),
            { result }
        )
    }

    await sendProgress(context.progress, 1, 1, 'Import complete')
    return result
}

export function getIoImportTools(context: ToolContext): ToolDefinition[] {
    return [
        {
            name: 'import_markdown',
            title: 'Import from Markdown Files',
            description:
                'Import frontmattered Markdown files (.md) into the journal. ' +
                'If a file has an mj_id in its frontmatter and the entry exists, it is updated. ' +
                'Otherwise, a new entry is created. Tags and relationships are reconciled automatically. ' +
                'Use dry_run: true to preview what would happen without writing.',
            group: 'io',
            inputSchema: ImportMarkdownSchemaMcp,
            outputSchema: ImportMarkdownOutputSchema,
            annotations: OPEN_WORLD_IO_WRITE,
            handler: async (params: unknown) => {
                try {
                    return await executeImportMarkdown(params, context)
                } catch (err) {
                    return formatHandlerError(err)
                }
            },
        },
        {
            name: 'import_external',
            title: 'Import from External Tools',
            description:
                'Import knowledge management exports (Notion, Obsidian, Logseq) into the journal. ' +
                'Normalizes wikilinks, YAML frontmatter, and block hierarchies automatically. ' +
                'Use dry_run: true to preview what would happen without writing.',
            group: 'io',
            inputSchema: ImportExternalSchemaMcp,
            outputSchema: ImportExternalOutputSchema,
            annotations: OPEN_WORLD_IO_WRITE,
            handler: async (params: unknown) => {
                try {
                    return await executeImportExternal(params, context)
                } catch (err) {
                    return formatHandlerError(err)
                }
            },
        },
    ]
}
