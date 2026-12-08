/**
 * Repo Map — Async Bounded Filesystem Scanner & Code-Map Detector
 *
 * [BOUNDARY] Mirrors `scanner.ts` symlink-free containment checks using non-blocking
 * `fs.promises` I/O so large repository walks never stall the MCP server event loop.
 */

import * as fs from 'node:fs'
import * as path from 'node:path'

import { sanitizeDisplayIdentifier } from '../fencing-helpers.js'
import {
    hasRestrictedSegments,
    IGNORED_DIR_NAMES,
    isIgnoredRelPath,
    isPathContained,
    isSecretFileName,
    NAME_COLLATOR,
    parseCodeMapSummaryContent,
} from './scanner.js'
import {
    CODE_MAP_CANDIDATES,
    MAX_WALK_ENTRIES,
    type CodeMapSummary,
    type RepoMapNode,
} from './types.js'

const CONTROL_CHAR_RE = /\p{Cc}/u
const WIN_DRIVE_RE = /^[A-Za-z]:/

interface WalkBudget {
    visited: number
    truncated: boolean
}

function validateRelativeSegments(
    rawSubpath: string | undefined
):
    | { kind: 'root' }
    | { kind: 'error'; error: string }
    | { kind: 'segments'; normalized: string; segments: string[] } {
    if (rawSubpath === undefined || rawSubpath === '') return { kind: 'root' }
    const trimmed = rawSubpath.trim()
    if (trimmed === '' || trimmed === '.' || trimmed === './') return { kind: 'root' }
    if (
        CONTROL_CHAR_RE.test(trimmed) ||
        trimmed.startsWith('/') ||
        trimmed.startsWith('\\') ||
        WIN_DRIVE_RE.test(trimmed) ||
        trimmed.includes(':')
    ) {
        return { kind: 'error', error: 'Invalid path parameter: must be a relative repository subpath.' }
    }
    const normalized = trimmed.replace(/\\/g, '/').replace(/\/+$/g, '')
    const segments = normalized.split('/')
    for (const seg of segments) {
        if (seg === '' || seg === '.' || seg === '..') {
            return {
                kind: 'error',
                error: 'Invalid path parameter: traversal or empty path segment rejected.',
            }
        }
    }
    if (hasRestrictedSegments(segments)) {
        return { kind: 'error', error: 'Requested subpath targets an ignored or restricted directory.' }
    }
    return { kind: 'segments', normalized, segments }
}

async function verifyPrefixSegmentsAsync(
    startPath: string,
    segments: readonly string[]
): Promise<boolean> {
    let currentPath = startPath
    for (const seg of segments) {
        currentPath = path.join(currentPath, seg)
        // eslint-disable-next-line no-await-in-loop -- sequential prefix walk rejects symlinked/non-dir segments before descent
        const segStat = await fs.promises.lstat(currentPath)
        if (segStat.isSymbolicLink() || !segStat.isDirectory()) return false
    }
    return true
}

export async function resolveSafeSubpathAsync(
    canonicalRoot: string,
    rawSubpath: string | undefined
): Promise<{ ok: true; targetDir: string; relPosix: string } | { ok: false; error: string }> {
    const parsed = validateRelativeSegments(rawSubpath)
    if (parsed.kind === 'root') {
        return { ok: true, targetDir: canonicalRoot, relPosix: '' }
    }
    if (parsed.kind === 'error') {
        return { ok: false, error: parsed.error }
    }
    const candidate = path.resolve(canonicalRoot, ...parsed.segments)
    try {
        const allDirs = await verifyPrefixSegmentsAsync(canonicalRoot, parsed.segments)
        if (!allDirs) {
            return { ok: false, error: 'Requested subpath is not a regular directory.' }
        }
        const realCandidate = await fs.promises.realpath(candidate)
        if (!isPathContained(canonicalRoot, realCandidate)) {
            return { ok: false, error: 'Requested subpath escapes repository root.' }
        }
        const resolvedRel = path.relative(canonicalRoot, realCandidate).replace(/\\/g, '/')
        if (resolvedRel !== '' && hasRestrictedSegments(resolvedRel.split('/'))) {
            return {
                ok: false,
                error: 'Requested subpath targets an ignored or restricted directory.',
            }
        }
        return {
            ok: true,
            targetDir: realCandidate,
            relPosix: resolvedRel !== '' ? resolvedRel : parsed.segments.join('/'),
        }
    } catch {
        return {
            ok: false,
            error: `Requested subpath '${sanitizeDisplayIdentifier(parsed.normalized, 64)}' does not exist.`,
        }
    }
}

function isVerifiedDirContainedAsync(
    canonicalRoot: string,
    dirPath: string,
    verifiedDirs: Map<string, Promise<boolean>>
): Promise<boolean> {
    const cached = verifiedDirs.get(dirPath)
    if (cached !== undefined) return cached
    const check = fs.promises
        .realpath(dirPath)
        .then(
            (realDir) => isPathContained(canonicalRoot, realDir),
            () => false
        )
    verifiedDirs.set(dirPath, check)
    return check
}

/**
 * Safely read at most `maxBytes` asynchronously from a non-symlink regular file within `canonicalRoot`.
 */
export async function readSmallRegularFileAsync(
    canonicalRoot: string,
    filePath: string,
    maxBytes: number,
    verifiedDirs?: Map<string, Promise<boolean>>
): Promise<string | null> {
    try {
        const lstat = await fs.promises.lstat(filePath)
        if (lstat.isSymbolicLink() || !lstat.isFile()) return null
        if (verifiedDirs !== undefined) {
            const dirOk = await isVerifiedDirContainedAsync(
                canonicalRoot,
                path.dirname(filePath),
                verifiedDirs
            )
            if (!dirOk) return null
        }
        const openTarget =
            verifiedDirs !== undefined
                ? filePath
                : await (async () => {
                      const realFile = await fs.promises.realpath(filePath)
                      return isPathContained(canonicalRoot, realFile) ? realFile : null
                  })()
        if (openTarget === null) return null
        const noFollow = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0
        const handle = await fs.promises.open(openTarget, fs.constants.O_RDONLY | noFollow)
        try {
            const stat = await handle.stat()
            if (!stat.isFile()) return null
            const readLen = Math.min(stat.size, maxBytes)
            if (readLen <= 0) return ''
            const buf = Buffer.allocUnsafe(readLen)
            const { bytesRead } = await handle.read(buf, 0, readLen, 0)
            return buf.toString('utf8', 0, bytesRead)
        } finally {
            await handle.close()
        }
    } catch {
        return null
    }
}

export async function detectCodeMapSummaryAsync(
    canonicalRoot: string
): Promise<CodeMapSummary | null> {
    const results = await Promise.all(
        CODE_MAP_CANDIDATES.map(async (relPath) => {
            const segments = relPath.split('/')
            if (segments.length > 1) {
                const dirsOk = await verifyPrefixSegmentsAsync(
                    canonicalRoot,
                    segments.slice(0, -1)
                ).catch(() => false)
                if (!dirsOk) return null
            }
            const fullPath = path.join(canonicalRoot, ...segments)
            const content = await readSmallRegularFileAsync(canonicalRoot, fullPath, 65_536)
            return content !== null ? parseCodeMapSummaryContent(relPath, content) : null
        })
    )
    return results.find((entry) => entry !== null) ?? null
}

const SUBDIR_SCAN_CONCURRENCY = 6

interface PendingCountDir {
    dirPath: string
    relPrefix: string
}

function tallyScannedDirEntries(
    entries: fs.Dirent[],
    relPrefix: string,
    dirPath: string,
    queue: PendingCountDir[],
    budget: WalkBudget
): { delta: number; exhausted: boolean } {
    let delta = 0
    for (const entry of entries) {
        if (budget.visited >= MAX_WALK_ENTRIES) {
            budget.truncated = true
            return { delta, exhausted: true }
        }
        budget.visited += 1
        if (entry.isSymbolicLink()) continue
        const relPath = relPrefix === '' ? entry.name : `${relPrefix}/${entry.name}`
        if (entry.isDirectory()) {
            if (!IGNORED_DIR_NAMES.has(entry.name.toLowerCase()) && !isIgnoredRelPath(relPath)) {
                queue.push({ dirPath: path.join(dirPath, entry.name), relPrefix: relPath })
            }
        } else if (entry.isFile() && !isSecretFileName(entry.name)) {
            delta += 1
        }
    }
    return { delta, exhausted: false }
}

async function drainCountDirBatchAsync(
    queue: PendingCountDir[],
    budget: WalkBudget
): Promise<number> {
    let offset = 0
    let totalCount = 0
    while (offset < queue.length && budget.visited < MAX_WALK_ENTRIES) {
        const nextOffset = Math.min(offset + SUBDIR_SCAN_CONCURRENCY, queue.length)
        const batch = queue.slice(offset, nextOffset)
        // eslint-disable-next-line no-await-in-loop -- bounded concurrency batches enforce MAX_WALK_ENTRIES budget between waves
        const lists = await Promise.all(
            batch.map(async (item) => {
                try {
                    const entries = await fs.promises.readdir(item.dirPath, { withFileTypes: true })
                    return { item, entries }
                } catch {
                    return null
                }
            })
        )
        for (const res of lists) {
            if (res === null) continue
            const tallied = tallyScannedDirEntries(
                res.entries,
                res.item.relPrefix,
                res.item.dirPath,
                queue,
                budget
            )
            totalCount += tallied.delta
            if (tallied.exhausted) return totalCount
        }
        offset = nextOffset
    }
    if (offset < queue.length && budget.visited >= MAX_WALK_ENTRIES) {
        budget.truncated = true
    }
    return totalCount
}

function countFilesRecursiveAsync(
    dirPath: string,
    relPrefix: string,
    budget: WalkBudget
): Promise<number> {
    if (budget.visited >= MAX_WALK_ENTRIES) {
        budget.truncated = true
        return Promise.resolve(0)
    }
    return drainCountDirBatchAsync([{ dirPath, relPrefix }], budget)
}

interface PendingWalkChildTask {
    node: RepoMapNode
    childPath: string
    relPath: string
    recurse: boolean
}

async function runWalkChildBatchAsync(
    tasks: PendingWalkChildTask[],
    nextDepth: number,
    maxDepth: number,
    budget: WalkBudget
): Promise<number> {
    let total = 0
    for (let offset = 0; offset < tasks.length; offset += SUBDIR_SCAN_CONCURRENCY) {
        const slice = tasks.slice(offset, offset + SUBDIR_SCAN_CONCURRENCY)
        // eslint-disable-next-line no-await-in-loop -- bounded concurrency batches throttle readdir fan-out and enforce walk budget
        const totals = await Promise.all(
            slice.map(async (task) => {
                if (budget.visited >= MAX_WALK_ENTRIES) {
                    budget.truncated = true
                    return 0
                }
                if (task.recurse) {
                    const sub = await walkDirectoryLevelAsync(
                        task.childPath,
                        task.relPath,
                        nextDepth,
                        maxDepth,
                        budget
                    )
                    task.node.fileCount = sub.fileCount
                    task.node.children = sub.nodes
                    return sub.fileCount
                }
                const fileCount = await countFilesRecursiveAsync(task.childPath, task.relPath, budget)
                task.node.fileCount = fileCount
                return fileCount
            })
        )
        for (const c of totals) total += c
    }
    return total
}

async function walkDirectoryLevelAsync(
    dirPath: string,
    relPrefix: string,
    currentDepth: number,
    maxDepth: number,
    budget: WalkBudget
): Promise<{ nodes: RepoMapNode[]; fileCount: number }> {
    let entries: fs.Dirent[]
    try {
        entries = await fs.promises.readdir(dirPath, { withFileTypes: true })
    } catch {
        return { nodes: [], fileCount: 0 }
    }
    entries.sort((a, b) => {
        const aDir = a.isDirectory() ? 0 : 1
        const bDir = b.isDirectory() ? 0 : 1
        if (aDir !== bDir) return aDir - bDir
        return NAME_COLLATOR.compare(a.name, b.name)
    })

    const nodes: RepoMapNode[] = []
    const dirTasks: PendingWalkChildTask[] = []
    let regularFileCount = 0
    for (const entry of entries) {
        if (budget.visited >= MAX_WALK_ENTRIES) {
            budget.truncated = true
            break
        }
        budget.visited += 1
        if (entry.isSymbolicLink()) continue
        const relPath = relPrefix === '' ? entry.name : `${relPrefix}/${entry.name}`
        if (entry.isDirectory()) {
            if (IGNORED_DIR_NAMES.has(entry.name.toLowerCase()) || isIgnoredRelPath(relPath)) {
                continue
            }
            const node: RepoMapNode = {
                name: entry.name,
                relPath,
                isDirectory: true,
                fileCount: 0,
                children: [],
                label: null,
                labelSource: null,
            }
            nodes.push(node)
            dirTasks.push({
                node,
                childPath: path.join(dirPath, entry.name),
                relPath,
                recurse: currentDepth < maxDepth,
            })
        } else if (entry.isFile() && !isSecretFileName(entry.name)) {
            nodes.push({
                name: entry.name,
                relPath,
                isDirectory: false,
                fileCount: 1,
                children: [],
                label: null,
                labelSource: null,
            })
            regularFileCount += 1
        }
    }
    const dirFileCount =
        dirTasks.length > 0
            ? await runWalkChildBatchAsync(dirTasks, currentDepth + 1, maxDepth, budget)
            : 0
    return { nodes, fileCount: regularFileCount + dirFileCount }
}

export async function isStillContainedDirectoryAsync(
    canonicalRoot: string,
    targetDir: string
): Promise<boolean> {
    try {
        const stat = await fs.promises.lstat(targetDir)
        if (stat.isSymbolicLink()) return false
        const real = await fs.promises.realpath(targetDir)
        return isPathContained(canonicalRoot, real)
    } catch {
        return false
    }
}

export async function scanRepositoryTreeAsync(
    targetDir: string,
    relSubpath: string,
    maxDepth: number,
    canonicalRoot?: string
): Promise<{ nodes: RepoMapNode[]; totalFiles: number; walkTruncated: boolean }> {
    if (
        canonicalRoot !== undefined &&
        !(await isStillContainedDirectoryAsync(canonicalRoot, targetDir))
    ) {
        return { nodes: [], totalFiles: 0, walkTruncated: true }
    }
    const budget: WalkBudget = { visited: 0, truncated: false }
    const result = await walkDirectoryLevelAsync(targetDir, relSubpath, 1, maxDepth, budget)
    return {
        nodes: result.nodes,
        totalFiles: result.fileCount,
        walkTruncated: budget.truncated,
    }
}
