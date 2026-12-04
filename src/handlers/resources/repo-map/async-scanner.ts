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

async function countEntriesAsync(
    dirPath: string,
    relPrefix: string,
    budget: WalkBudget,
    entries: readonly fs.Dirent[],
    index: number,
    acc: number
): Promise<number> {
    if (index >= entries.length) return acc
    if (budget.visited >= MAX_WALK_ENTRIES) {
        budget.truncated = true
        return acc
    }
    const entry = entries[index]
    if (entry === undefined) return acc
    budget.visited += 1
    let delta = 0
    if (!entry.isSymbolicLink()) {
        const relPath = relPrefix === '' ? entry.name : `${relPrefix}/${entry.name}`
        if (entry.isDirectory()) {
            if (!IGNORED_DIR_NAMES.has(entry.name.toLowerCase()) && !isIgnoredRelPath(relPath)) {
                delta = await countFilesRecursiveAsync(path.join(dirPath, entry.name), relPath, budget)
            }
        } else if (entry.isFile() && !isSecretFileName(entry.name)) {
            delta = 1
        }
    }
    return countEntriesAsync(dirPath, relPrefix, budget, entries, index + 1, acc + delta)
}

async function countFilesRecursiveAsync(
    dirPath: string,
    relPrefix: string,
    budget: WalkBudget
): Promise<number> {
    if (budget.visited >= MAX_WALK_ENTRIES) {
        budget.truncated = true
        return 0
    }
    let entries: fs.Dirent[]
    try {
        entries = await fs.promises.readdir(dirPath, { withFileTypes: true })
    } catch {
        return 0
    }
    return countEntriesAsync(dirPath, relPrefix, budget, entries, 0, 0)
}

async function visitDirectoryEntryAsync(
    entry: fs.Dirent,
    dirPath: string,
    relPrefix: string,
    currentDepth: number,
    maxDepth: number,
    budget: WalkBudget,
    nodes: RepoMapNode[]
): Promise<number> {
    if (entry.isSymbolicLink()) return 0
    const relPath = relPrefix === '' ? entry.name : `${relPrefix}/${entry.name}`
    if (entry.isDirectory()) {
        if (IGNORED_DIR_NAMES.has(entry.name.toLowerCase()) || isIgnoredRelPath(relPath)) return 0
        const childPath = path.join(dirPath, entry.name)
        if (currentDepth < maxDepth) {
            const sub = await walkDirectoryLevelAsync(
                childPath,
                relPath,
                currentDepth + 1,
                maxDepth,
                budget
            )
            nodes.push({
                name: entry.name,
                relPath,
                isDirectory: true,
                fileCount: sub.fileCount,
                children: sub.nodes,
                label: null,
                labelSource: null,
            })
            return sub.fileCount
        }
        const fileCount = await countFilesRecursiveAsync(childPath, relPath, budget)
        nodes.push({
            name: entry.name,
            relPath,
            isDirectory: true,
            fileCount,
            children: [],
            label: null,
            labelSource: null,
        })
        return fileCount
    }
    if (entry.isFile() && !isSecretFileName(entry.name)) {
        nodes.push({
            name: entry.name,
            relPath,
            isDirectory: false,
            fileCount: 1,
            children: [],
            label: null,
            labelSource: null,
        })
        return 1
    }
    return 0
}

async function processDirectoryEntriesAsync(
    dirPath: string,
    relPrefix: string,
    currentDepth: number,
    maxDepth: number,
    budget: WalkBudget,
    entries: readonly fs.Dirent[],
    index: number,
    nodes: RepoMapNode[],
    totalFiles: number
): Promise<number> {
    if (index >= entries.length) return totalFiles
    if (budget.visited >= MAX_WALK_ENTRIES) {
        budget.truncated = true
        return totalFiles
    }
    const entry = entries[index]
    if (entry === undefined) return totalFiles
    budget.visited += 1
    const delta = await visitDirectoryEntryAsync(
        entry,
        dirPath,
        relPrefix,
        currentDepth,
        maxDepth,
        budget,
        nodes
    )
    return processDirectoryEntriesAsync(
        dirPath,
        relPrefix,
        currentDepth,
        maxDepth,
        budget,
        entries,
        index + 1,
        nodes,
        totalFiles + delta
    )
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
    const fileCount = await processDirectoryEntriesAsync(
        dirPath,
        relPrefix,
        currentDepth,
        maxDepth,
        budget,
        entries,
        0,
        nodes,
        0
    )
    return { nodes, fileCount }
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
