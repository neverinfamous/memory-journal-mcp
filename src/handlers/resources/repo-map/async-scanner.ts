/**
 * Repo Map — Async Bounded Filesystem Scanner & Code-Map Detector
 *
 * [BOUNDARY] Mirrors `scanner.ts` symlink-free containment checks using non-blocking
 * `fs.promises` I/O so large repository walks never stall the MCP server event loop.
 */

import * as fs from 'node:fs'
import * as path from 'node:path'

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
    currentPath: string,
    segments: readonly string[],
    index: number
): Promise<boolean> {
    if (index >= segments.length) return true
    const seg = segments[index]
    if (seg === undefined) return true
    const nextPath = path.join(currentPath, seg)
    const segStat = await fs.promises.lstat(nextPath)
    if (segStat.isSymbolicLink() || !segStat.isDirectory()) return false
    return verifyPrefixSegmentsAsync(nextPath, segments, index + 1)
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
        const allDirs = await verifyPrefixSegmentsAsync(canonicalRoot, parsed.segments, 0)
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
        return { ok: false, error: `Requested subpath '${parsed.normalized}' does not exist.` }
    }
}

/**
 * Safely read at most `maxBytes` asynchronously from a non-symlink regular file within `canonicalRoot`.
 */
export async function readSmallRegularFileAsync(
    canonicalRoot: string,
    filePath: string,
    maxBytes: number
): Promise<string | null> {
    try {
        const lstat = await fs.promises.lstat(filePath)
        if (lstat.isSymbolicLink() || !lstat.isFile()) return null
        const realFile = await fs.promises.realpath(filePath)
        if (!isPathContained(canonicalRoot, realFile)) return null
        const noFollow = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0
        const handle = await fs.promises.open(realFile, fs.constants.O_RDONLY | noFollow)
        try {
            const stat = await handle.stat()
            if (!stat.isFile()) return null
            const readLen = Math.min(stat.size, maxBytes)
            if (readLen <= 0) return ''
            const buf = Buffer.alloc(readLen)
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
            const fullPath = path.join(canonicalRoot, ...relPath.split('/'))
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

async function drainCountDirBatchAsync(
    queue: PendingCountDir[],
    budget: WalkBudget,
    offset = 0
): Promise<number> {
    if (offset >= queue.length || budget.visited >= MAX_WALK_ENTRIES) {
        if (budget.visited >= MAX_WALK_ENTRIES) budget.truncated = true
        return 0
    }
    const nextOffset = Math.min(offset + SUBDIR_SCAN_CONCURRENCY, queue.length)
    const batch = queue.slice(offset, nextOffset)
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
    let count = 0
    for (const res of lists) {
        if (res === null) continue
        const { item, entries } = res
        for (const entry of entries) {
            if (budget.visited >= MAX_WALK_ENTRIES) {
                budget.truncated = true
                return count
            }
            budget.visited += 1
            if (entry.isSymbolicLink()) continue
            const relPath = item.relPrefix === '' ? entry.name : `${item.relPrefix}/${entry.name}`
            if (entry.isDirectory()) {
                if (!IGNORED_DIR_NAMES.has(entry.name.toLowerCase()) && !isIgnoredRelPath(relPath)) {
                    queue.push({ dirPath: path.join(item.dirPath, entry.name), relPrefix: relPath })
                }
            } else if (entry.isFile() && !isSecretFileName(entry.name)) {
                count += 1
            }
        }
    }
    return count + (nextOffset < queue.length && budget.visited < MAX_WALK_ENTRIES
        ? await drainCountDirBatchAsync(queue, budget, nextOffset)
        : 0)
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
    offset: number,
    nextDepth: number,
    maxDepth: number,
    budget: WalkBudget
): Promise<number> {
    if (offset >= tasks.length) return 0
    const slice = tasks.slice(offset, offset + SUBDIR_SCAN_CONCURRENCY)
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
    let sum = 0
    for (const c of totals) sum += c
    const rest = offset + slice.length < tasks.length
        ? await runWalkChildBatchAsync(tasks, offset + slice.length, nextDepth, maxDepth, budget)
        : 0
    return sum + rest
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
            ? await runWalkChildBatchAsync(dirTasks, 0, currentDepth + 1, maxDepth, budget)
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
