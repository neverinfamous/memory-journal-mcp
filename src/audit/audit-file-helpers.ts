/**
 * Symlink-safe filesystem, backward-seek, and rotation helpers for `audit-logger.ts`,
 * plus tool-call audit scope resolution (`resolveToolCallAuditScope`) for `interceptor.ts`.
 */

import { constants as fsConstants, type BigIntStats } from 'node:fs'
import { lstat, open, rename } from 'node:fs/promises'
import { logger } from '../utils/logger.js'
import type { getRequestContext } from '../utils/request-context.js'
import { getErrnoCode, isRecord } from '../utils/type-guards.js'
import type { AuditEntry, AuditSearchFilters } from './types.js'
import { isGetPromptToolName } from './audit-prompt-codemode-scope.js'
import { DUMMY_FS_TOOL_SET } from '../auth/scope-map.js'
import { DUMMY_FILE_VIEW_TOOL_NAMES } from '../handlers/tools/core/dummy-healing/alias-catalog.js'
import {
    compileAuditSearchFilters,
    extractEntryToResourceRewriteTarget,
    extractMemoryUriFromFileViewArgs,
    matchesAuditFilters,
    type CompiledAuditSearchFilters,
} from './audit-filter-helpers.js'
import { isProjectRegistryNamedCall } from './audit-batch-scope.js'
import {
    findMemoryUriInArgs,
    registerDynamicMemoryUriRoots,
    resourceFallbackToolNames,
} from './audit-line-parser.js'
import {
    applyActiveSessionScopeFallback,
    extractAuditScopeFromArgs,
    extractAuditScopeFromPromptArgs,
    extractAuditScopeFromUriDetails,
    extractToolArgAuditScopeSummary,
    hasUriScopeFallbackSuppression,
    isPromptDispatchToolName,
    parseAuditLine,
    resolvePromptDispatchTargetName,
    type AuditScopeMetadata,
} from './audit-query-helpers.js'

export { registerDynamicMemoryUriRoots }

const AUDIT_SEARCH_CHUNK_BYTES = 65_536
const DUMMY_FILE_VIEW_TOOL_SET = new Set<string>(DUMMY_FILE_VIEW_TOOL_NAMES)

export { getErrnoCode as nodeErrorCode }

/**
 * Returns true if `filePath` exists as a symbolic link or non-regular file (directory, FIFO, device).
 * Returns false on `ENOENT` so callers can create new log files normally.
 */
export async function isUnsafeSymlinkOrSpecialFile(filePath: string): Promise<boolean> {
    try {
        const info = await lstat(filePath)
        return info.isSymbolicLink() || !info.isFile()
    } catch (err: unknown) {
        if (getErrnoCode(err) === 'ENOENT') return false
        return true
    }
}

async function statRegularFileNoFollow(filePath: string): Promise<BigIntStats | null | 'unsafe'> {
    try {
        const info = await lstat(filePath, { bigint: true })
        return info.isSymbolicLink() || !info.isFile() ? 'unsafe' : info
    } catch (err: unknown) {
        return getErrnoCode(err) === 'ENOENT' ? null : 'unsafe'
    }
}

// [BOUNDARY] Concatenates reverse-ordered chunks and skips newline-less lines exceeding 1_048_576 bytes (1 MiB) to bound memory.
function decodeReversedAuditChunk(
    chunkSlice: Buffer,
    trailingChunks: Buffer[],
    trailingLength: number,
    startOffset: number
): { chunkText: string | undefined; trailingChunks: Buffer[]; trailingLength: number; overflowSkipped: number } {
    const firstNl = chunkSlice.indexOf(0x0a)
    if (startOffset === 0) {
        if (firstNl === -1 && chunkSlice.length + trailingLength > 1_048_576) {
            return { chunkText: undefined, trailingChunks: [], trailingLength: 0, overflowSkipped: 1 }
        }
        const chunkText = trailingLength > 0
            ? Buffer.concat([chunkSlice, ...trailingChunks.reverse()], chunkSlice.length + trailingLength).toString('utf-8')
            : chunkSlice.toString('utf-8')
        return { chunkText, trailingChunks: [], trailingLength: 0, overflowSkipped: 0 }
    }
    if (firstNl === -1) {
        if (chunkSlice.length + trailingLength > 1_048_576) {
            return { chunkText: undefined, trailingChunks: [], trailingLength: 0, overflowSkipped: 1 }
        }
        trailingChunks.push(Buffer.from(chunkSlice))
        return { chunkText: undefined, trailingChunks, trailingLength: trailingLength + chunkSlice.length, overflowSkipped: 0 }
    }
    const tail = chunkSlice.subarray(firstNl + 1)
    const chunkText = trailingLength > 0
        ? Buffer.concat([tail, ...trailingChunks.reverse()], tail.length + trailingLength).toString('utf-8')
        : tail.toString('utf-8')
    const prefix = firstNl > 0 ? Buffer.from(chunkSlice.subarray(0, firstNl)) : undefined
    return {
        chunkText,
        trailingChunks: prefix !== undefined ? [prefix] : [],
        trailingLength: prefix !== undefined ? prefix.length : 0,
        overflowSkipped: 0,
    }
}

function processDecodedAuditLines(
    chunkText: string,
    compiledFilters: CompiledAuditSearchFilters,
    remainingLimit: number,
    results: AuditEntry[]
): { skippedLines: number; limitReached: boolean } {
    let skippedLines = 0
    const lines = chunkText.split('\n')
    for (let i = lines.length - 1; i >= 0; i--) {
        const rawLine = lines[i]
        if (rawLine === undefined || rawLine.length === 0) continue
        const entry = parseAuditLine(rawLine)
        if (entry === null) {
            skippedLines++
            continue
        }
        if (!matchesAuditFilters(entry, compiledFilters)) continue
        results.push(entry)
        if (results.length >= remainingLimit) {
            return { skippedLines, limitReached: true }
        }
    }
    return { skippedLines, limitReached: false }
}

async function readAuditChunksBackward(
    fh: Awaited<ReturnType<typeof open>>,
    buf: Buffer,
    initialPos: number,
    compiledFilters: CompiledAuditSearchFilters,
    remainingLimit: number,
    results: AuditEntry[]
): Promise<{ skippedLines: number; limitReached: boolean }> {
    let pos = initialPos
    let trailingChunks: Buffer[] = []
    let trailingLength = 0
    let skippedLines = 0
    while (pos > 0) {
        const readLen = Math.min(AUDIT_SEARCH_CHUNK_BYTES, pos)
        const startOffset = pos - readLen
        // eslint-disable-next-line no-await-in-loop -- sequential backward chunk read with early limitReached exit
        const { bytesRead } = await fh.read(buf, 0, readLen, startOffset)
        if (bytesRead > 0) {
            const decoded = decodeReversedAuditChunk(
                buf.subarray(0, bytesRead),
                trailingChunks,
                trailingLength,
                startOffset
            )
            trailingChunks = decoded.trailingChunks
            trailingLength = decoded.trailingLength
            skippedLines += decoded.overflowSkipped
            if (decoded.chunkText !== undefined) {
                const lineRes = processDecodedAuditLines(
                    decoded.chunkText,
                    compiledFilters,
                    remainingLimit,
                    results
                )
                skippedLines += lineRes.skippedLines
                if (lineRes.limitReached) {
                    return { skippedLines, limitReached: true }
                }
            }
        }
        pos = startOffset
    }
    return { skippedLines, limitReached: false }
}

export async function searchAuditFileBackward(
    filePath: string,
    filters: AuditSearchFilters | CompiledAuditSearchFilters,
    remainingLimit: number,
    results: AuditEntry[]
): Promise<{ skippedLines: number; limitReached: boolean }> {
    if (!Number.isFinite(remainingLimit) || remainingLimit <= 0) {
        return { skippedLines: 0, limitReached: true }
    }
    const useWin32StatPair = (fsConstants.O_NOFOLLOW ?? 0) === 0
    const preStat = useWin32StatPair ? await statRegularFileNoFollow(filePath) : undefined
    if (preStat === 'unsafe' || preStat === null) {
        return { skippedLines: 0, limitReached: false }
    }
    let fh: Awaited<ReturnType<typeof open>>
    try {
        fh = await open(filePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0))
    } catch (err: unknown) {
        const code = getErrnoCode(err)
        if (code === 'ENOENT' || code === 'EISDIR' || code === 'ELOOP' || code === 'ENXIO') {
            return { skippedLines: 0, limitReached: false }
        }
        throw err
    }

    try {
        // [INVARIANT] Use 64-bit bigint stats on Win32 NTFS so dev/ino TOCTOU pairing never truncates in float64.
        const info = await fh.stat({ bigint: true })
        if (preStat !== undefined && (preStat.dev !== info.dev || preStat.ino !== info.ino)) {
            return { skippedLines: 0, limitReached: false }
        }
        const fileSize = Number(info.size)
        if (fileSize === 0 || !info.isFile()) return { skippedLines: 0, limitReached: false }

        const compiled =
            'filters' in filters && 'startRaw' in filters
                ? filters
                : compileAuditSearchFilters(filters)
        const buf = Buffer.alloc(Math.min(AUDIT_SEARCH_CHUNK_BYTES, fileSize))
        return await readAuditChunksBackward(fh, buf, fileSize, compiled, remainingLimit, results)
    } finally {
        await Promise.resolve(fh.close()).catch(() => undefined)
    }
}

/**
 * Append `payload` to a regular non-symlink file using `O_NOFOLLOW` + handle `fstat`/`chmod`,
 * preventing symlink TOCTOU races between `lstat` and path-based `appendFile`/`chmod`.
 */
export async function appendRegularFileNoFollow(filePath: string, payload: string): Promise<void> {
    const useWin32StatPair = (fsConstants.O_NOFOLLOW ?? 0) === 0
    const preStat = useWin32StatPair ? await statRegularFileNoFollow(filePath) : undefined
    if (preStat === 'unsafe') {
        throw new Error(`Refusing to write log to symlink or non-regular file: ${filePath}`)
    }
    const noFollowNonBlock = (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0)
    const openFlags =
        useWin32StatPair && preStat === null
            ? fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL
            : useWin32StatPair && preStat !== null
              ? fsConstants.O_WRONLY | fsConstants.O_APPEND
              : fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_APPEND | noFollowNonBlock
    let fh: Awaited<ReturnType<typeof open>>
    try {
        fh = await open(filePath, openFlags, 0o600)
    } catch (err: unknown) {
        const errCode = getErrnoCode(err)
        if (errCode === 'ELOOP' || errCode === 'ENXIO' || (useWin32StatPair && preStat === null && errCode === 'EEXIST')) {
            throw new Error(`Refusing to write log to symlink or non-regular file: ${filePath}`, {
                cause: err,
            })
        }
        throw err
    }
    let closed = false
    try {
        const info = await fh.stat({ bigint: true })
        if (!info.isFile()) {
            throw new Error(`Refusing to write log to non-regular file: ${filePath}`)
        }
        if (preStat !== undefined && preStat !== null && (preStat.dev !== info.dev || preStat.ino !== info.ino)) {
            throw new Error(`Refusing to write log to swapped file target: ${filePath}`)
        }
        if (process.platform !== 'win32' && (Number(info.mode) & 0o777) !== 0o600) {
            await fh.chmod(0o600).catch((err: unknown) => {
                logger.warning('Unable to enforce mode 0600 on audit log file', {
                    module: 'AuditLogger',
                    filePath,
                    error: err instanceof Error ? err.message : String(err),
                })
            })
        }
        await fh.writeFile(payload, 'utf-8')
        await fh.close()
        closed = true
    } finally {
        if (!closed) {
            await fh.close().catch(() => undefined)
        }
    }
}

async function rotateArchiveSlot(logPath: string, index: number): Promise<boolean> {
    const oldFile = `${logPath}.${String(index)}`
    const newFile = `${logPath}.${String(index + 1)}`
    const [oldUnsafe, newUnsafe] = await Promise.all([
        isUnsafeSymlinkOrSpecialFile(oldFile),
        isUnsafeSymlinkOrSpecialFile(newFile),
    ])
    if (oldUnsafe || newUnsafe) {
        logger.error('Refusing to rotate over symlink or non-regular audit archive', { module: 'Audit' })
        return false
    }
    await rename(oldFile, newFile).catch((err: unknown) => {
        if (getErrnoCode(err) === 'ENOENT') return
        const message = err instanceof Error ? err.message : String(err)
        logger.error(`Audit log rotation failed: ${message}`, { module: 'Audit' })
        throw err
    })
    return true
}

async function rotateArchivesSequentially(logPath: string, index: number): Promise<boolean> {
    if (index < 1) return true
    if (!(await rotateArchiveSlot(logPath, index))) return false
    return rotateArchivesSequentially(logPath, index - 1)
}

async function ensureArchiveFileMode(archivePath: string): Promise<void> {
    if (process.platform === 'win32') return
    const archiveFh = await open(
        archivePath,
        fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0)
    ).catch((err: unknown) => {
        if (getErrnoCode(err) !== 'ENOENT') {
            logger.debug('Unable to open rotated audit log archive to enforce mode 0600', {
                module: 'AuditLogger',
                archivePath,
                error: err instanceof Error ? err.message : String(err),
            })
        }
        return null
    })
    if (archiveFh === null) return
    try {
        const archiveStat = await archiveFh.stat()
        if (archiveStat.isFile() && (archiveStat.mode & 0o777) !== 0o600) {
            await archiveFh.chmod(0o600).catch((err: unknown) => {
                logger.debug('Unable to enforce mode 0600 on rotated audit log archive', {
                    module: 'AuditLogger',
                    archivePath,
                    error: err instanceof Error ? err.message : String(err),
                })
            })
        }
    } finally {
        await archiveFh.close().catch(() => undefined)
    }
}

/**
 * Rotate the audit log file if its size meets or exceeds `maxSizeBytes`,
 * returning the updated approximate size in bytes or `null` on failure.
 */
export async function rotateAuditLogFiles(
    logPath: string,
    maxSizeBytes: number,
    maxArchives: number
): Promise<number | null> {
    try {
        const info = await lstat(logPath).catch((err: unknown) => {
            if (getErrnoCode(err) === 'ENOENT') return null
            throw err
        })
        if (info !== null && (info.isSymbolicLink() || !info.isFile())) {
            logger.error('Refusing to rotate symlink or non-regular audit log file', { module: 'Audit' })
            return null
        }
        const currentSize = info?.size ?? 0
        if (!info || info.size < maxSizeBytes) return currentSize

        if (!(await rotateArchivesSequentially(logPath, maxArchives - 1))) {
            return null
        }

        const firstArchive = `${logPath}.1`
        if (await isUnsafeSymlinkOrSpecialFile(firstArchive)) {
            logger.error('Refusing to overwrite symlink or non-regular .1 audit archive', { module: 'Audit' })
            return null
        }
        await rename(logPath, firstArchive)
        await ensureArchiveFileMode(firstArchive)
        return 0
    } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        logger.error(`Rotate failed: ${message}`, { module: 'Audit' })
        return null
    }
}

function resolveTargetMemoryUri(
    toolName: string,
    args: unknown,
    canTargetResource: boolean,
    sensitiveTarget: string | undefined,
    isNamedProj: boolean,
    agentHealing: boolean
): string | undefined {
    if (toolName === 'get_entry_by_id') {
        return extractEntryToResourceRewriteTarget(toolName, args, agentHealing)
    }
    if (DUMMY_FILE_VIEW_TOOL_SET.has(toolName)) {
        return isRecord(args) ? extractMemoryUriFromFileViewArgs(args) : undefined
    }
    if (DUMMY_FS_TOOL_SET.has(toolName)) {
        return undefined
    }
    const allowBareBriefing = !isNamedProj && resourceFallbackToolNames.has(toolName)
    const rawArgUri =
        !isNamedProj && (canTargetResource || sensitiveTarget !== undefined)
            ? findMemoryUriInArgs(args, allowBareBriefing)
            : undefined
    return (
        (sensitiveTarget !== undefined && /^memory:\/\//i.test(sensitiveTarget)
            ? `memory://${sensitiveTarget.slice('memory://'.length)}`
            : undefined) ??
        rawArgUri ??
        (/^memory:\/\//i.test(toolName)
            ? `memory://${toolName.slice('memory://'.length)}`
            : undefined)
    )
}

/**
 * [BOUNDARY] Resolve workspace/project audit scope across prompt, resource, and tool calls.
 * [INVARIANT] Prefer explicit arg scope per dimension over URI scope when both exist; inherit URI
 * dimensions only when absent and matching, and suppress session fallback on dropped/invalid scope.
 */
export function resolveToolCallAuditScope(
    toolName: string,
    args: unknown,
    canTargetResource: boolean,
    sensitiveTarget: string | undefined,
    reqCtx: ReturnType<typeof getRequestContext>,
    runtime?: object | null
): AuditScopeMetadata {
    if (isPromptDispatchToolName(toolName)) {
        const mode = isGetPromptToolName(toolName) ? 'get_prompt_tool' : 'direct_prompt_tool'
        return extractAuditScopeFromPromptArgs(resolvePromptDispatchTargetName(toolName, args), args, reqCtx, runtime, mode)
    }
    const isNamedProj = isProjectRegistryNamedCall(isRecord(args) ? args : {}, toolName)
    const uriTarget = resolveTargetMemoryUri(
        toolName,
        args,
        canTargetResource,
        sensitiveTarget,
        isNamedProj,
        reqCtx?.agentHealing !== false
    )
    if (uriTarget === undefined) return extractAuditScopeFromArgs(args, reqCtx, runtime, false, toolName, isNamedProj)
    const uriDetails = extractAuditScopeFromUriDetails(uriTarget)
    const uriScope = uriDetails.scope
    const uriWildcard = uriDetails.explicitWildcardWorkspace
    const uriSuppress = hasUriScopeFallbackSuppression(uriDetails)
    const rec = isRecord(args) ? args : undefined
    if (rec === undefined) return applyActiveSessionScopeFallback(uriScope, reqCtx, uriWildcard, runtime, uriSuppress)
    const { argScope, batchScope, hasBatch, suppressBatchFallback, hasExplicitWs, hasExplicitWildcard, hasOverlongWs, hasExplicitInvalidWs, hasExplicitProj, isNamedProjCall } =
        extractToolArgAuditScopeSummary(rec, toolName, runtime, isNamedProj)
    if (!hasExplicitWs && !hasExplicitProj) {
        return applyActiveSessionScopeFallback(uriScope, reqCtx, uriWildcard, runtime, uriSuppress)
    }
    const canInheritUriWorkspace =
        !hasExplicitWs &&
        uriScope.workspaceId !== undefined &&
        (!hasExplicitProj || (argScope.projectNumber !== undefined && uriScope.projectNumber === argScope.projectNumber))
    const canInheritUriProject =
        !hasExplicitProj &&
        !hasExplicitWildcard &&
        !hasExplicitInvalidWs &&
        !hasOverlongWs &&
        !isNamedProjCall &&
        uriScope.projectNumber !== undefined &&
        (!hasExplicitWs ||
            (argScope.workspaceId !== undefined &&
                uriScope.workspaceId?.toLowerCase() === argScope.workspaceId.toLowerCase()))
    const droppedUriCounterpart =
        (!hasExplicitWs && uriScope.workspaceId !== undefined && !canInheritUriWorkspace) ||
        (!hasExplicitProj && uriScope.projectNumber !== undefined && !canInheritUriProject)
    const mergedScope: AuditScopeMetadata = {
        ...(hasExplicitWs
            ? argScope.workspaceId !== undefined ? { workspaceId: argScope.workspaceId } : {}
            : canInheritUriWorkspace && uriScope.workspaceId !== undefined ? { workspaceId: uriScope.workspaceId } : {}),
        ...(hasExplicitProj
            ? argScope.projectNumber !== undefined ? { projectNumber: argScope.projectNumber } : {}
            : canInheritUriProject && uriScope.projectNumber !== undefined ? { projectNumber: uriScope.projectNumber } : {}),
    }
    const suppressFallback =
        droppedUriCounterpart ||
        hasExplicitInvalidWs ||
        hasOverlongWs ||
        isNamedProjCall ||
        (hasBatch && (suppressBatchFallback || batchScope.suppressFallback)) ||
        (hasExplicitProj ? argScope.projectNumber === undefined : uriDetails.explicitInvalidProject) ||
        (!hasExplicitWs && (uriDetails.explicitInvalidWorkspace === true || uriDetails.explicitBlankWorkspace === true))
    return applyActiveSessionScopeFallback(
        mergedScope,
        reqCtx,
        hasExplicitWs ? hasExplicitWildcard : uriWildcard,
        runtime,
        suppressFallback
    )
}
