/**
 * Filesystem directory search helpers used by the grep_search dummy-healing fallback.
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import { ValidationError } from '../../../../types/errors.js'
import { logger } from '../../../../utils/logger.js'
import { readAllBytesBounded } from '../../../../utils/path-safety-async.js'
import { isSafeUserRegex, MAX_USER_REGEX_LENGTH } from './regex-safety.js'
import { runSearchDirectorySync } from './directory-search-sync.js'

const MAX_GREP_FILE_BYTES = 2 * 1024 * 1024

export { isSafeUserRegex }

export interface GrepMatch {
    file: string
    line: number
    text: string
}

export interface SearchDirectoryOptions {
    filePattern?: string | undefined
    caseInsensitive?: boolean | undefined
    isRegex?: boolean | undefined
    maxResults?: number | undefined
}

const IGNORED_DIRS = new Set([
    'node_modules', '.git', '.test-output', 'dist', '.cache', 'coverage', '.turbo',
])

const MAX_REGEX_LINE_LENGTH = 4096
const MAX_FILE_PATTERN_WILDCARDS = 8
const MAX_SEARCH_DIRENTS = 10_000
const MAX_SEARCH_FILES = 1_000
const MAX_SEARCH_DEPTH = 16

function buildMatcher(query: string, options: SearchDirectoryOptions): RegExp {
    const flags = options.caseInsensitive === true ? 'i' : ''
    if (options.isRegex === true) {
        if (!isSafeUserRegex(query)) {
            throw new ValidationError(
                `Unsafe regex pattern '${query}': max ${String(MAX_USER_REGEX_LENGTH)} chars, no nested quantifiers, repeated wildcards, or backreferences.`
            )
        }
        try {
            return new RegExp(query, flags)
        } catch (err) {
            throw new ValidationError(
                `Invalid regex pattern '${query}': ${err instanceof Error ? err.message : String(err)}`
            )
        }
    }
    return new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), flags)
}

function matchesWildcardPattern(text: string, pattern: string): boolean {
    let ti = 0
    let pi = 0
    let starIdx = -1
    let matchIdx = 0

    while (ti < text.length) {
        if (pi < pattern.length && pattern[pi] === text[ti]) {
            ti++
            pi++
        } else if (pi < pattern.length && pattern[pi] === '*') {
            starIdx = pi
            matchIdx = ti
            pi++
        } else if (starIdx !== -1) {
            pi = starIdx + 1
            matchIdx++
            ti = matchIdx
        } else {
            return false
        }
    }

    while (pi < pattern.length && pattern[pi] === '*') {
        pi++
    }
    return pi === pattern.length
}

function compileFilePatternMatcher(filePattern?: string): ((entryName: string) => boolean) | null {
    if (filePattern === undefined || filePattern.length === 0) return null
    if (filePattern.length > MAX_USER_REGEX_LENGTH) {
        throw new ValidationError(
            `filePattern exceeds maximum length of ${String(MAX_USER_REGEX_LENGTH)} characters.`
        )
    }
    const pattern = filePattern.toLowerCase().replace(/\*{2,}/g, '*')
    const wildcardCount = pattern.split('*').length - 1
    if (wildcardCount > MAX_FILE_PATTERN_WILDCARDS) {
        throw new ValidationError(
            `filePattern exceeds maximum wildcard count of ${String(MAX_FILE_PATTERN_WILDCARDS)}.`
        )
    }
    if (pattern.startsWith('*.') && !pattern.slice(2).includes('*')) {
        const suffix = pattern.slice(1)
        return (entryName: string) => entryName.toLowerCase().endsWith(suffix)
    }
    if (!pattern.includes('*')) {
        return (entryName: string) => entryName.toLowerCase() === pattern
    }
    return (entryName: string) => matchesWildcardPattern(entryName.toLowerCase(), pattern)
}

function scanContentLines(
    fullPath: string,
    content: string,
    matcher: RegExp,
    results: GrepMatch[],
    maxResults: number,
    isRegex = false
): void {
    if (content.length > 2 * 1024 * 1024) return
    const lines = content.split(/\r?\n/)
    for (let i = 0; i < lines.length; i++) {
        if (results.length >= maxResults) break
        const line = lines[i]
        if (typeof line !== 'string') continue
        // [BOUNDARY] Truncates regex-scanned lines to MAX_REGEX_LINE_LENGTH (4096) for ReDoS mitigation on minified files.
        const targetLine = isRegex && line.length > MAX_REGEX_LINE_LENGTH ? line.slice(0, MAX_REGEX_LINE_LENGTH) : line
        if (matcher.test(targetLine)) {
            results.push({ file: fullPath, line: i + 1, text: line.trimEnd() })
        }
    }
}

/** Search a single regular file without traversing any parent or sibling directory. */
export async function searchSingleFileAsync(
    filePath: string,
    query: string,
    options: SearchDirectoryOptions
): Promise<GrepMatch[]> {
    const results: GrepMatch[] = []
    const maxResults =
        typeof options.maxResults === 'number' &&
        Number.isSafeInteger(options.maxResults) &&
        options.maxResults > 0
            ? options.maxResults
            : 500
    const isRegex = options.isRegex === true
    const matcher = buildMatcher(query, options)
    const fileMatcher = compileFilePatternMatcher(options.filePattern)
    if (fileMatcher !== null && !fileMatcher(path.basename(filePath))) {
        return results
    }
    let handle: fs.promises.FileHandle | undefined
    try {
        handle = await fs.promises.open(
            filePath,
            fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0)
        )
        const stat = await handle.stat({ bigint: true })
        if (!stat.isFile() || stat.size > BigInt(MAX_GREP_FILE_BYTES)) return results
        const postLstat = await fs.promises.lstat(filePath, { bigint: true })
        if (
            !postLstat.isSymbolicLink() &&
            postLstat.isFile() &&
            stat.dev === postLstat.dev &&
            stat.ino === postLstat.ino
        ) {
            const buf = await readAllBytesBounded(
                handle,
                MAX_GREP_FILE_BYTES + 1,
                Number(stat.size) + 1
            )
            if (buf.length > MAX_GREP_FILE_BYTES) return results
            const content = buf.toString('utf8')
            scanContentLines(filePath, content, matcher, results, maxResults, isRegex)
        }
    } finally {
        if (handle !== undefined) await Promise.resolve(handle.close()).catch(() => undefined)
    }
    return results
}

// [BOUNDARY] Enforces open(O_NOFOLLOW | O_NONBLOCK) -> handle.stat + post-open lstat dev/ino match and MAX_GREP_FILE_BYTES + 1 over-read cap against symlink swaps and concurrent growth.
async function readAndScanFileAsync(
    fullPath: string,
    matcher: RegExp,
    results: GrepMatch[],
    maxResults: number,
    isRegex: boolean
): Promise<void> {
    let handle: fs.promises.FileHandle | undefined
    try {
        handle = await fs.promises.open(
            fullPath,
            fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0)
        )
        const stat = await handle.stat({ bigint: true })
        if (!stat.isFile() || stat.size > BigInt(MAX_GREP_FILE_BYTES)) return
        const postLstat = await fs.promises.lstat(fullPath, { bigint: true })
        if (
            !postLstat.isSymbolicLink() &&
            postLstat.isFile() &&
            stat.dev === postLstat.dev &&
            stat.ino === postLstat.ino
        ) {
            const buf = await readAllBytesBounded(
                handle,
                MAX_GREP_FILE_BYTES + 1,
                Number(stat.size) + 1
            )
            if (buf.length > MAX_GREP_FILE_BYTES) return
            const content = buf.toString('utf8')
            scanContentLines(fullPath, content, matcher, results, maxResults, isRegex)
        }
    } catch (err) {
        logger.debug('Skipping unreadable or locked file during search', {
            module: 'DirectorySearch',
            file: fullPath,
            error: err instanceof Error ? err.message : String(err),
        })
    } finally {
        if (handle !== undefined) await Promise.resolve(handle.close()).catch(() => undefined)
    }
}

async function flushFileScanBatch(
    batchPaths: readonly string[],
    matcher: RegExp,
    results: GrepMatch[],
    maxResults: number,
    isRegex: boolean
): Promise<void> {
    const settled = await Promise.allSettled(
        batchPaths.map(async (fullPath) => {
            const local: GrepMatch[] = []
            await readAndScanFileAsync(fullPath, matcher, local, maxResults, isRegex)
            return local
        })
    )
    for (const outcome of settled) {
        if (outcome.status !== 'fulfilled') continue
        for (const match of outcome.value) {
            if (results.length >= maxResults) return
            results.push(match)
        }
    }
}

interface DirectoryTraverseContext {
    readonly rootRealPath: string
    readonly matcher: RegExp
    readonly fileMatcher: ((name: string) => boolean) | null
    readonly results: GrepMatch[]
    readonly maxResults: number
    readonly isRegex: boolean
    readonly state: { dirents: number; files: number }
}

function isContainedDirPath(rootRealPath: string, candidateRealPath: string): boolean {
    const rel = path.relative(rootRealPath, candidateRealPath)
    return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel))
}

async function traverseDirectoryAsync(
    currentDir: string,
    depth: number,
    ctx: DirectoryTraverseContext
): Promise<void> {
    if (
        depth > MAX_SEARCH_DEPTH ||
        ctx.results.length >= ctx.maxResults ||
        ctx.state.dirents >= MAX_SEARCH_DIRENTS ||
        ctx.state.files >= MAX_SEARCH_FILES
    ) {
        return
    }
    let dirHandle: fs.Dir
    try {
        const dirStat = await fs.promises.lstat(currentDir)
        if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return
        const realCurrent = await fs.promises.realpath(currentDir)
        if (!isContainedDirPath(ctx.rootRealPath, realCurrent)) return
        dirHandle = await fs.promises.opendir(realCurrent)
    } catch (err) {
        logger.debug('Skipping unreadable directory during search', {
            module: 'DirectorySearch',
            dir: currentDir,
            error: err instanceof Error ? err.message : String(err),
        })
        return
    }
    const subdirs: string[] = []
    const dirFiles: string[] = []
    try {
        for await (const entry of dirHandle) {
            if (
                ++ctx.state.dirents > MAX_SEARCH_DIRENTS ||
                ctx.state.files >= MAX_SEARCH_FILES ||
                ctx.results.length >= ctx.maxResults
            ) {
                break
            }
            if (entry.isSymbolicLink()) continue
            const fullPath = path.join(currentDir, entry.name)
            if (entry.isDirectory()) {
                if (!IGNORED_DIRS.has(entry.name)) subdirs.push(fullPath)
            } else if (entry.isFile() && (ctx.fileMatcher === null || ctx.fileMatcher(entry.name))) {
                if (++ctx.state.files > MAX_SEARCH_FILES) break
                dirFiles.push(fullPath)
            }
        }
    } finally {
        await dirHandle.close().catch(() => {
            // Directory stream may already be closed after iteration.
        })
    }
    for (let offset = 0; offset < dirFiles.length && ctx.results.length < ctx.maxResults; offset += 16) {
        const batch = dirFiles.slice(offset, offset + 16)
        // eslint-disable-next-line no-await-in-loop -- bounded concurrent I/O per chunk stops cleanly at maxResults
        await flushFileScanBatch(batch, ctx.matcher, ctx.results, ctx.maxResults, ctx.isRegex)
    }
    await subdirs.reduce(async (prev, sub) => {
        await prev
        if (
            ctx.results.length >= ctx.maxResults ||
            ctx.state.dirents >= MAX_SEARCH_DIRENTS ||
            ctx.state.files >= MAX_SEARCH_FILES
        ) {
            return
        }
        await traverseDirectoryAsync(sub, depth + 1, ctx)
    }, Promise.resolve())
}

export async function searchDirectoryAsync(
    dir: string,
    query: string,
    options: SearchDirectoryOptions
): Promise<GrepMatch[]> {
    const results: GrepMatch[] = []
    const maxResults =
        typeof options.maxResults === 'number' &&
        Number.isSafeInteger(options.maxResults) &&
        options.maxResults > 0
            ? options.maxResults
            : 500
    let rootRealPath: string
    try {
        const rootStat = await fs.promises.lstat(dir)
        if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return results
        rootRealPath = await fs.promises.realpath(dir)
    } catch (err) {
        logger.debug('Skipping unreadable search root directory', {
            module: 'DirectorySearch',
            dir,
            error: err instanceof Error ? err.message : String(err),
        })
        return results
    }
    const ctx: DirectoryTraverseContext = {
        rootRealPath,
        matcher: buildMatcher(query, options),
        fileMatcher: compileFilePatternMatcher(options.filePattern),
        results,
        maxResults,
        isRegex: options.isRegex === true,
        state: { dirents: 0, files: 0 },
    }
    await traverseDirectoryAsync(rootRealPath, 0, ctx)
    return results
}

export function searchDirectory(
    dir: string,
    query: string,
    options: SearchDirectoryOptions
): GrepMatch[] {
    return runSearchDirectorySync(dir, query, options, {
        maxGrepFileBytes: MAX_GREP_FILE_BYTES,
        maxSearchDepth: MAX_SEARCH_DEPTH,
        maxSearchDirents: MAX_SEARCH_DIRENTS,
        maxSearchFiles: MAX_SEARCH_FILES,
        ignoredDirs: IGNORED_DIRS,
        buildMatcher,
        compileFilePatternMatcher,
        isContainedDirPath,
        scanContentLines,
    })
}
