/**
 * Symlink-safe filesystem, backward-seek, and rotation helpers for `audit-logger.ts`,
 * plus tool-call audit scope resolution (`resolveToolCallAuditScope`) for `interceptor.ts`.
 */

import { constants as fsConstants } from 'node:fs'
import { lstat, open, rename } from 'node:fs/promises'
import { logger } from '../utils/logger.js'
import type { getRequestContext } from '../utils/request-context.js'
import { getErrnoCode, isRecord } from '../utils/type-guards.js'
import type { AuditEntry, AuditSearchFilters } from './types.js'
import { isGetPromptToolName } from './audit-prompt-codemode-scope.js'
import {
    compileAuditSearchFilters,
    extractEntryToResourceRewriteTarget,
    matchesAuditFilters,
    type CompiledAuditSearchFilters,
} from './audit-filter-helpers.js'
import {
    extractBatchArgsScope,
    extractProjectRegistryNamedProject,
    extractProjectRegistryNamedWorkspace,
    isProjectRegistryNamedCall,
} from './audit-batch-scope.js'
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
    extractExecuteCodeAuditScope,
    extractRawProjectArgClass,
    extractRawWorkspaceArgClass,
    hasUriScopeFallbackSuppression,
    isExecuteCodeAuditToolName,
    isPromptDispatchToolName,
    parseAuditLine,
    resolvePromptDispatchTargetName,
    type AuditScopeMetadata,
} from './audit-query-helpers.js'

export { registerDynamicMemoryUriRoots }

const AUDIT_SEARCH_CHUNK_BYTES = 65_536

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

function decodeReversedAuditChunk(
    chunkSlice: Buffer,
    trailingBytes: Buffer,
    startOffset: number
): { chunkText: string | undefined; trailingBytes: Buffer; overflowSkipped: number } {
    const combined =
        trailingBytes.length > 0 ? Buffer.concat([chunkSlice, trailingBytes]) : chunkSlice
    const firstNl = combined.indexOf(0x0a)
    if (startOffset === 0) {
        if (firstNl === -1 && combined.length > 1_048_576) {
            return { chunkText: undefined, trailingBytes: Buffer.alloc(0), overflowSkipped: 1 }
        }
        return { chunkText: combined.toString('utf-8'), trailingBytes: Buffer.alloc(0), overflowSkipped: 0 }
    }
    if (firstNl === -1) {
        if (combined.length > 1_048_576) {
            return { chunkText: undefined, trailingBytes: Buffer.alloc(0), overflowSkipped: 1 }
        }
        return {
            chunkText: undefined,
            trailingBytes: trailingBytes.length > 0 ? combined : Buffer.from(chunkSlice),
            overflowSkipped: 0,
        }
    }
    return {
        chunkText: combined.subarray(firstNl + 1).toString('utf-8'),
        trailingBytes: Buffer.from(combined.subarray(0, firstNl)),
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
    let trailingBytes: Buffer = Buffer.alloc(0)
    let skippedLines = 0
    while (pos > 0) {
        const readLen = Math.min(AUDIT_SEARCH_CHUNK_BYTES, pos)
        const startOffset = pos - readLen
        // eslint-disable-next-line no-await-in-loop -- sequential backward chunk read with early limitReached exit
        const { bytesRead } = await fh.read(buf, 0, readLen, startOffset)
        if (bytesRead > 0) {
            const decoded = decodeReversedAuditChunk(
                buf.subarray(0, bytesRead),
                trailingBytes,
                startOffset
            )
            trailingBytes = decoded.trailingBytes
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
    if (remainingLimit <= 0) {
        return { skippedLines: 0, limitReached: true }
    }
    if ((fsConstants.O_NOFOLLOW ?? 0) === 0 && (await isUnsafeSymlinkOrSpecialFile(filePath))) {
        return { skippedLines: 0, limitReached: false }
    }
    let fh: Awaited<ReturnType<typeof open>>
    try {
        fh = await open(filePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0))
    } catch (err: unknown) {
        const code = getErrnoCode(err)
        if (code === 'ENOENT' || code === 'EISDIR' || code === 'ELOOP') {
            return { skippedLines: 0, limitReached: false }
        }
        throw err
    }

    try {
        const info = await fh.stat()
        if (info.size === 0 || !info.isFile()) return { skippedLines: 0, limitReached: false }

        const compiled =
            'filters' in filters && 'startRaw' in filters
                ? filters
                : compileAuditSearchFilters(filters)
        const buf = Buffer.alloc(Math.min(AUDIT_SEARCH_CHUNK_BYTES, info.size))
        return await readAuditChunksBackward(fh, buf, info.size, compiled, remainingLimit, results)
    } finally {
        await Promise.resolve(fh.close()).catch(() => undefined)
    }
}

/**
 * Append `payload` to a regular non-symlink file using `O_NOFOLLOW` + handle `fstat`/`chmod`,
 * preventing symlink TOCTOU races between `lstat` and path-based `appendFile`/`chmod`.
 */
export async function appendRegularFileNoFollow(filePath: string, payload: string): Promise<void> {
    if ((fsConstants.O_NOFOLLOW ?? 0) === 0 && (await isUnsafeSymlinkOrSpecialFile(filePath))) {
        throw new Error(`Refusing to write log to symlink or non-regular file: ${filePath}`)
    }
    let fh: Awaited<ReturnType<typeof open>>
    try {
        fh = await open(
            filePath,
            fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_APPEND | (fsConstants.O_NOFOLLOW ?? 0),
            0o600
        )
    } catch (err: unknown) {
        if (getErrnoCode(err) === 'ELOOP') {
            throw new Error(`Refusing to write log to symlink or non-regular file: ${filePath}`, {
                cause: err,
            })
        }
        throw err
    }
    let closed = false
    try {
        const info = await fh.stat()
        if (!info.isFile()) {
            throw new Error(`Refusing to write log to non-regular file: ${filePath}`)
        }
        await fh.writeFile(payload, 'utf-8')
        if (process.platform !== 'win32' && (info.mode & 0o777) !== 0o600) {
            await fh.chmod(0o600).catch(() => undefined)
        }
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
        fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0)
    ).catch(() => null)
    if (archiveFh === null) return
    try {
        const archiveStat = await archiveFh.stat()
        if (archiveStat.isFile() && (archiveStat.mode & 0o777) !== 0o600) {
            await archiveFh.chmod(0o600).catch(() => undefined)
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
            if (getErrnoCode(err) !== 'ENOENT') {
                const message = err instanceof Error ? err.message : String(err)
                logger.debug(`Audit log stat failed before rotation: ${message}`, {
                    module: 'Audit',
                })
            }
            return null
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

function summarizeArgAndBatchPresence(rec: Record<string, unknown>, toolName: string, runtime?: object | null): {
    batchScope: ReturnType<typeof extractBatchArgsScope>
    hasBatch: boolean
    hasExplicitWs: boolean
    hasExplicitWildcard: boolean
    hasOverlongWs: boolean
    hasExplicitInvalidWs: boolean
    hasExplicitProj: boolean
    isNamedProjCall: boolean
} {
    const batchScope = extractBatchArgsScope(rec)
    const hasBatch = batchScope.hasBatchContainer === true
    const codeScope = isExecuteCodeAuditToolName(toolName) ? extractExecuteCodeAuditScope(rec, runtime) : undefined
    let wsClass = extractRawWorkspaceArgClass(rec, hasBatch)
    const isNamedProjCall = !hasBatch && isProjectRegistryNamedCall(rec, toolName)
    if (isNamedProjCall && wsClass.kind === 'absent') {
        wsClass = extractProjectRegistryNamedWorkspace(rec)
    }
    const hasExplicitWs =
        wsClass.kind !== 'absent' ||
        codeScope?.hasExplicitWs === true ||
        (hasBatch &&
            (batchScope.workspaceId !== undefined ||
                batchScope.explicitWildcardWorkspace ||
                batchScope.anyInvalidWs === true ||
                batchScope.hasMixedWs === true ||
                batchScope.hasPartialWs === true ||
                batchScope.suppressedMalformedOrOversized === true))
    const hasExplicitWildcard =
        wsClass.kind === 'wildcard' ||
        codeScope?.explicitWildcardWorkspace === true ||
        (wsClass.kind === 'absent' && batchScope.explicitWildcardWorkspace)
    const hasOverlongWs = (wsClass.kind === 'valid' && wsClass.overlong === true) || codeScope?.hasOverlongWs === true
    const hasExplicitInvalidWs =
        wsClass.kind === 'blank' ||
        wsClass.kind === 'invalid' ||
        codeScope?.hasExplicitInvalidWs === true ||
        (hasBatch && (batchScope.anyInvalidWs === true || batchScope.suppressedMalformedOrOversized === true))
    const hasExplicitProj =
        extractRawProjectArgClass(rec, hasBatch).kind !== 'absent' ||
        codeScope?.hasExplicitProj === true ||
        (isNamedProjCall && extractProjectRegistryNamedProject(rec).kind !== 'absent') ||
        (hasBatch &&
            (batchScope.projectNumber !== undefined ||
                batchScope.explicitZeroProject ||
                batchScope.hasMixedProj === true ||
                batchScope.hasPartialProj === true ||
                batchScope.suppressedMalformedOrOversized === true))
    return { batchScope, hasBatch, hasExplicitWs, hasExplicitWildcard, hasOverlongWs, hasExplicitInvalidWs, hasExplicitProj, isNamedProjCall }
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
    if (uriTarget === undefined) return extractAuditScopeFromArgs(args, reqCtx, runtime, false, toolName)
    const uriDetails = extractAuditScopeFromUriDetails(uriTarget)
    const uriScope = uriDetails.scope
    const uriWildcard = uriDetails.explicitWildcardWorkspace
    const uriSuppress = hasUriScopeFallbackSuppression(uriDetails)
    const rec = isRecord(args) ? args : undefined
    if (rec === undefined) return applyActiveSessionScopeFallback(uriScope, reqCtx, uriWildcard, runtime, uriSuppress)
    const { batchScope, hasBatch, hasExplicitWs, hasExplicitWildcard, hasOverlongWs, hasExplicitInvalidWs, hasExplicitProj, isNamedProjCall } =
        summarizeArgAndBatchPresence(rec, toolName, runtime)
    if (!hasExplicitWs && !hasExplicitProj) {
        return applyActiveSessionScopeFallback(uriScope, reqCtx, uriWildcard, runtime, uriSuppress)
    }
    const argScope = extractAuditScopeFromArgs(args, reqCtx, runtime, true, toolName)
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
        (hasBatch && batchScope.suppressFallback) ||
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
