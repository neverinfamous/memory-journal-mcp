/**
 * Repo Map — Async Bounded Filesystem Scanner
 *
 * [BOUNDARY] Consumes shared symlink-free containment predicates and async prefix verifiers
 * from `scanner.ts` using non-blocking `fs.promises` I/O so large repository walks never stall
 * the MCP server event loop. Re-exports `resolveSafeSubpathAsync`, `readSmallRegularFileAsync`,
 * and `detectCodeMapSummaryAsync` from `file-reader.ts` for backward compatibility.
 */

import * as fs from 'node:fs'
import * as path from 'node:path'

import { logger } from '../../../utils/logger.js'
import { loadGitAllowedPathsAsync, type GitAllowedPathSet } from './git-files.js'
import {
    detectCodeMapSummaryAsync,
    readSmallRegularFileAsync,
    resolveSafeSubpathAsync,
} from './file-reader.js'
import {
    IGNORED_DIR_NAMES,
    isIgnoredRelPath,
    isOsJunkFileName,
    isPathContained,
    isSecretFileName,
    NAME_COLLATOR,
    verifyContainedUnrestrictedDirAsync,
} from './scanner.js'
import { MAX_WALK_ENTRIES, type RepoMapNode } from './types.js'

export { detectCodeMapSummaryAsync, readSmallRegularFileAsync, resolveSafeSubpathAsync }

interface WalkBudget {
    visited: number
    truncated: boolean
    activeReaddirs: number
    waiters: (() => void)[]
    waitersHead: number
}

async function withScanSlot<T>(budget: WalkBudget, fn: () => Promise<T>): Promise<T> {
    if (budget.activeReaddirs >= SUBDIR_SCAN_CONCURRENCY) {
        await new Promise<void>((resolve) => {
            budget.waiters.push(resolve)
        })
    } else {
        budget.activeReaddirs += 1
    }
    try {
        return await fn()
    } finally {
        if (budget.waitersHead < budget.waiters.length) {
            const next = budget.waiters[budget.waitersHead]
            budget.waitersHead += 1
            if (budget.waitersHead === budget.waiters.length) {
                budget.waiters.length = 0
                budget.waitersHead = 0
            }
            if (next !== undefined) next()
        } else {
            budget.activeReaddirs -= 1
        }
    }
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
    budget: WalkBudget,
    gitAllowed: GitAllowedPathSet | null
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
        const gitKey = gitAllowed?.caseInsensitive === true ? relPath.toLowerCase() : relPath
        if (entry.isDirectory()) {
            if (gitAllowed !== null && !gitAllowed.dirs.has(gitKey)) continue
            if (!IGNORED_DIR_NAMES.has(entry.name.toLowerCase()) && !isIgnoredRelPath(relPath)) {
                queue.push({ dirPath: path.join(dirPath, entry.name), relPrefix: relPath })
            }
        } else if (
            entry.isFile() &&
            (gitAllowed === null || gitAllowed.files.has(gitKey)) &&
            !isOsJunkFileName(entry.name) &&
            !isSecretFileName(entry.name)
        ) {
            delta += 1
        }
    }
    return { delta, exhausted: false }
}

async function drainCountDirBatchAsync(
    queue: PendingCountDir[],
    budget: WalkBudget,
    gitAllowed: GitAllowedPathSet | null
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
                    const entries = await withScanSlot(budget, () => {
                        if (budget.visited >= MAX_WALK_ENTRIES) {
                            budget.truncated = true
                            return Promise.resolve<fs.Dirent[]>([])
                        }
                        return fs.promises.readdir(item.dirPath, { withFileTypes: true })
                    })
                    return entries.length > 0 ? { item, entries } : null
                } catch (err: unknown) {
                    const code = err instanceof Error && 'code' in err ? String(err.code) : ''
                    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
                        logger.debug('Repo-map readdir failed', { dirPath: item.dirPath, code, error: err instanceof Error ? err.message : String(err) })
                    }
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
                budget,
                gitAllowed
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
    budget: WalkBudget,
    gitAllowed: GitAllowedPathSet | null
): Promise<number> {
    if (budget.visited >= MAX_WALK_ENTRIES) {
        budget.truncated = true
        return Promise.resolve(0)
    }
    return drainCountDirBatchAsync([{ dirPath, relPrefix }], budget, gitAllowed)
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
    budget: WalkBudget,
    gitAllowed: GitAllowedPathSet | null
): Promise<number> {
    let total = 0
    for (let offset = 0; offset < tasks.length; offset += SUBDIR_SCAN_CONCURRENCY) {
        if (budget.visited >= MAX_WALK_ENTRIES) {
            budget.truncated = true
            break
        }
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
                        budget,
                        gitAllowed
                    )
                    task.node.fileCount = sub.fileCount
                    task.node.children = sub.nodes
                    return sub.fileCount
                }
                const fileCount = await countFilesRecursiveAsync(
                    task.childPath,
                    task.relPath,
                    budget,
                    gitAllowed
                )
                task.node.fileCount = fileCount
                return fileCount
            })
        )
        for (const c of totals) total += c
    }
    return total
}

function makeWalkNode(name: string, relPath: string, isDirectory: boolean): RepoMapNode {
    return { name, relPath, isDirectory, fileCount: isDirectory ? 0 : 1, children: [], label: null, labelSource: null }
}

async function walkDirectoryLevelAsync(
    dirPath: string,
    relPrefix: string,
    currentDepth: number,
    maxDepth: number,
    budget: WalkBudget,
    gitAllowed: GitAllowedPathSet | null
): Promise<{ nodes: RepoMapNode[]; fileCount: number }> {
    let entries: fs.Dirent[]
    try {
        entries = await withScanSlot(budget, () => {
            if (budget.visited >= MAX_WALK_ENTRIES) {
                budget.truncated = true
                return Promise.resolve<fs.Dirent[]>([])
            }
            return fs.promises.readdir(dirPath, { withFileTypes: true })
        })
    } catch (err: unknown) {
        const code = err instanceof Error && 'code' in err ? String(err.code) : ''
        if (code !== 'ENOENT' && code !== 'ENOTDIR') {
            logger.debug('Repo-map readdir failed', { dirPath, code, error: err instanceof Error ? err.message : String(err) })
        }
        return { nodes: [], fileCount: 0 }
    }
    if (entries.length === 0) return { nodes: [], fileCount: 0 }
    if (budget.visited >= MAX_WALK_ENTRIES) {
        budget.truncated = true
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
        const gitKey = gitAllowed?.caseInsensitive === true ? relPath.toLowerCase() : relPath
        if (entry.isDirectory()) {
            if (gitAllowed !== null && !gitAllowed.dirs.has(gitKey)) continue
            if (IGNORED_DIR_NAMES.has(entry.name.toLowerCase()) || isIgnoredRelPath(relPath)) continue
            const node = makeWalkNode(entry.name, relPath, true)
            nodes.push(node)
            dirTasks.push({
                node,
                childPath: path.join(dirPath, entry.name),
                relPath,
                recurse: currentDepth < maxDepth,
            })
        } else if (
            entry.isFile() &&
            (gitAllowed === null || gitAllowed.files.has(gitKey)) &&
            !isOsJunkFileName(entry.name) &&
            !isSecretFileName(entry.name)
        ) {
            nodes.push(makeWalkNode(entry.name, relPath, false))
            regularFileCount += 1
        }
    }
    const dirFileCount =
        dirTasks.length > 0
            ? await runWalkChildBatchAsync(dirTasks, currentDepth + 1, maxDepth, budget, gitAllowed)
            : 0
    return { nodes, fileCount: regularFileCount + dirFileCount }
}

export async function isStillContainedDirectoryAsync(
    canonicalRoot: string,
    targetDir: string
): Promise<boolean> {
    try {
        if (!isPathContained(canonicalRoot, targetDir)) return false
        if (path.relative(canonicalRoot, targetDir) === '') {
            const stat = await fs.promises.lstat(targetDir)
            if (stat.isSymbolicLink() || !stat.isDirectory()) return false
            return isPathContained(canonicalRoot, await fs.promises.realpath(targetDir))
        }
        return await verifyContainedUnrestrictedDirAsync(canonicalRoot, targetDir)
    } catch {
        return false
    }
}

export async function scanRepositoryTreeAsync(
    targetDir: string,
    relSubpath: string,
    maxDepth: number,
    canonicalRoot?: string,
    allowedIoRoots?: readonly string[]
): Promise<{ nodes: RepoMapNode[]; totalFiles: number; walkTruncated: boolean }> {
    if (
        canonicalRoot !== undefined &&
        !(await isStillContainedDirectoryAsync(canonicalRoot, targetDir))
    ) {
        return { nodes: [], totalFiles: 0, walkTruncated: true }
    }
    const gitRoot = canonicalRoot ?? (relSubpath === '' ? targetDir : '')
    const gitAllowed = await loadGitAllowedPathsAsync(gitRoot, relSubpath, allowedIoRoots)
    const budget: WalkBudget = {
        visited: 0,
        truncated: false,
        activeReaddirs: 0,
        waiters: [],
        waitersHead: 0,
    }
    const result = await walkDirectoryLevelAsync(
        targetDir,
        relSubpath,
        1,
        maxDepth,
        budget,
        gitAllowed
    )
    return {
        nodes: result.nodes,
        totalFiles: result.fileCount,
        walkTruncated: budget.truncated,
    }
}
