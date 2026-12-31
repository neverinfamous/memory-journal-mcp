import * as fs from 'node:fs'
import { getErrnoCode } from '../../../../utils/type-guards.js'
import { sanitizeErrorMessageForResponse } from '../../../../utils/error-helpers.js'
import { readAllBytesBounded } from '../../../../utils/path-safety-async.js'

/** Maximum directory entries inspected by the `list_dir` dummy-healing fallback. */
export const MAX_LIST_DIR_ENTRIES = 10_000

/**
 * Slice line ranges requested by agent file-view shims (`start_line` / `end_line`).
 */
export function sliceViewedFileLines(content: string, rawArgs: Record<string, unknown>): string {
    const startLine =
        typeof rawArgs['start_line'] === 'number' &&
        Number.isSafeInteger(rawArgs['start_line']) &&
        rawArgs['start_line'] >= 1
            ? rawArgs['start_line']
            : typeof rawArgs['StartLine'] === 'number' &&
                Number.isSafeInteger(rawArgs['StartLine']) &&
                rawArgs['StartLine'] >= 1
              ? rawArgs['StartLine']
              : undefined
    const endLine =
        typeof rawArgs['end_line'] === 'number' &&
        Number.isSafeInteger(rawArgs['end_line']) &&
        rawArgs['end_line'] >= 1
            ? rawArgs['end_line']
            : typeof rawArgs['EndLine'] === 'number' &&
                Number.isSafeInteger(rawArgs['EndLine']) &&
                rawArgs['EndLine'] >= 1
              ? rawArgs['EndLine']
              : undefined
    if (startLine === undefined && endLine === undefined) return content
    const lines = content.split(/\r?\n/)
    const start = Math.max(1, startLine ?? 1) - 1
    const end = Math.min(lines.length, endLine ?? lines.length)
    return lines.slice(start, end).join('\n')
}

/**
 * Open a path read-only without following symlinks on POSIX hosts; callers must verify `stat.isFile()` before reading.
 */
export async function openSafeReadHandle(
    resolved: string
): Promise<{ handle: fs.promises.FileHandle } | { errorCode: string | undefined }> {
    try {
        const handle = await fs.promises.open(
            resolved,
            fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0)
        )
        return { handle }
    } catch (err: unknown) {
        return { errorCode: getErrnoCode(err) }
    }
}

const FILE_TOO_LARGE_ERROR = {
    success: false,
    error: 'File exceeds maximum size limit of 2MB',
    code: 'VALIDATION_ERROR',
    category: 'validation',
    recoverable: false,
} as const

const MAX_VIEW_FILE_BYTES = 2 * 1024 * 1024

/**
 * [BOUNDARY] Enforces `stat.isFile()`, dual size cap (`stat.size` + `readAllBytesBounded` + 1 against TOCTOU growth), and unconditional handle close.
 */
export async function readSafeViewFile(
    resolved: string,
    targetPath: string,
    toolName: string,
    rawArgs: Record<string, unknown>
): Promise<unknown> {
    const opened = await openSafeReadHandle(resolved)
    if (!('handle' in opened)) {
        if (opened.errorCode === 'ENOENT') {
            return {
                success: false,
                error: sanitizeErrorMessageForResponse(
                    `🛠️ AUTONOMOUS HEALING: File not found at '${targetPath}'.`
                ),
                code: 'NOT_FOUND',
                category: 'filesystem',
                recoverable: true,
            }
        }
        return {
            success: false,
            error: sanitizeErrorMessageForResponse(
                `Cannot safely open file at '${targetPath}'${opened.errorCode !== undefined ? ` (${opened.errorCode})` : ''}.`
            ),
            code: 'IO_ERROR',
            category: 'filesystem',
            recoverable: false,
        }
    }
    const { handle } = opened
    try {
        const stat = await handle.stat()
        if (!stat.isFile()) {
            return {
                success: false,
                error: 'Refusing to read non-regular file',
                code: 'VALIDATION_ERROR',
                category: 'validation',
                recoverable: false,
            }
        }
        if (stat.size > MAX_VIEW_FILE_BYTES) return FILE_TOO_LARGE_ERROR
        const buf = await readAllBytesBounded(handle, MAX_VIEW_FILE_BYTES + 1)
        if (buf.length > MAX_VIEW_FILE_BYTES) return FILE_TOO_LARGE_ERROR
        const content = buf.toString('utf8')
        return {
            success: true,
            path: resolved,
            content: sliceViewedFileLines(content, rawArgs),
            _healing_note: `🛠️ AUTONOMOUS HEALING: '${toolName}' is an agent-native tool, but was invoked directly as an MCP tool. File read successfully from disk.`,
        }
    } catch (err) {
        return {
            success: false,
            error: sanitizeErrorMessageForResponse(
                `Failed to read file '${targetPath}': ${err instanceof Error ? err.message : String(err)}`
            ),
            code: 'IO_ERROR',
            category: 'filesystem',
            recoverable: true,
        }
    } finally {
        await Promise.resolve(handle.close()).catch(() => {
            // File handle may already be closed after read completion or failure.
        })
    }
}

/**
 * List directory entries up to a bounded cap without materializing unbounded directories.
 */
export async function listBoundedDirectoryEntries(
    dirToRead: string,
    maxEntries = MAX_LIST_DIR_ENTRIES
): Promise<{ name: string; isDirectory: boolean; isFile: boolean }[]> {
    const dir = await fs.promises.opendir(dirToRead)
    const entries: { name: string; isDirectory: boolean; isFile: boolean }[] = []
    let scanned = 0
    try {
        for await (const d of dir) {
            if (++scanned > maxEntries) break
            entries.push({
                name: d.name,
                isDirectory: d.isDirectory(),
                isFile: d.isFile(),
            })
        }
    } finally {
        await dir.close().catch(() => {
            // Directory stream may already be closed after iteration.
        })
    }
    return entries
}
