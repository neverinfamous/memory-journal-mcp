/**
 * Synchronous bounded directory-search helpers backing `searchDirectory`.
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import { logger } from '../../../../utils/logger.js'
import type { GrepMatch, SearchDirectoryOptions } from './directory-search.js'

export interface SyncDirectorySearchDeps {
    maxGrepFileBytes: number
    maxSearchDepth: number
    maxSearchDirents: number
    maxSearchFiles: number
    ignoredDirs: ReadonlySet<string>
    buildMatcher: (query: string, options: SearchDirectoryOptions) => RegExp
    compileFilePatternMatcher: (pattern: string | undefined) => ((name: string) => boolean) | null
    isContainedDirPath: (rootReal: string, candidateReal: string) => boolean
    scanContentLines: (
        fullPath: string,
        content: string,
        matcher: RegExp,
        results: GrepMatch[],
        maxResults: number,
        isRegex: boolean
    ) => void
}

/**
 * Read at most `maxBytes` bytes synchronously from an open file descriptor.
 */
function readBytesBoundedSync(fd: number, expectedSize: number, maxBytes: number): Buffer {
    const initialCap = Math.min(maxBytes, Math.max(1, expectedSize + 1))
    const base = Buffer.allocUnsafe(initialCap)
    let offset = 0
    let totalRead = 0
    const extraChunks: Buffer[] = []
    while (totalRead < maxBytes) {
        const useBase = offset < base.length
        const target = useBase
            ? base
            : Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes - totalRead))
        const startPos = useBase ? offset : 0
        const readLen = useBase ? base.length - offset : target.length
        const bytesRead = fs.readSync(fd, target, startPos, readLen, null)
        if (bytesRead === 0) break
        totalRead += bytesRead
        if (useBase) offset += bytesRead
        else extraChunks.push(target.subarray(0, bytesRead))
    }
    return extraChunks.length === 0
        ? base.subarray(0, offset)
        : Buffer.concat([base.subarray(0, offset), ...extraChunks])
}

// [BOUNDARY] Enforces openSync(O_NOFOLLOW | O_NONBLOCK) -> fstatSync + post-open lstatSync dev/ino match and maxGrepFileBytes + 1 over-read cap against symlink swaps and concurrent growth.
function readAndScanFileSync(
    fullPath: string,
    matcher: RegExp,
    results: GrepMatch[],
    maxResults: number,
    isRegex: boolean,
    deps: SyncDirectorySearchDeps
): void {
    let fd: number | undefined
    try {
        fd = fs.openSync(
            fullPath,
            fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0)
        )
        const stat = fs.fstatSync(fd, { bigint: true })
        if (!stat.isFile() || stat.size > BigInt(deps.maxGrepFileBytes)) {
            return
        }
        const postLstat = fs.lstatSync(fullPath, { bigint: true })
        if (
            postLstat.isSymbolicLink() ||
            !postLstat.isFile() ||
            stat.dev !== postLstat.dev ||
            stat.ino !== postLstat.ino
        ) {
            return
        }
        const data = readBytesBoundedSync(fd, Number(stat.size), deps.maxGrepFileBytes + 1)
        if (data.length > deps.maxGrepFileBytes) return
        deps.scanContentLines(fullPath, data.toString('utf8'), matcher, results, maxResults, isRegex)
    } catch (err) {
        logger.debug('Skipping unreadable or locked file during search', {
            module: 'DirectorySearch',
            file: fullPath,
            error: err instanceof Error ? err.message : String(err),
        })
    } finally {
        if (fd !== undefined) {
            try {
                fs.closeSync(fd)
            } catch (closeErr) {
                logger.debug('Failed to close file descriptor during search', {
                    module: 'DirectorySearch',
                    file: fullPath,
                    error: closeErr instanceof Error ? closeErr.message : String(closeErr),
                })
            }
        }
    }
}

export function runSearchDirectorySync(
    dir: string,
    query: string,
    options: SearchDirectoryOptions,
    deps: SyncDirectorySearchDeps
): GrepMatch[] {
    const results: GrepMatch[] = []
    const maxResults =
        typeof options.maxResults === 'number' &&
        Number.isSafeInteger(options.maxResults) &&
        options.maxResults > 0
            ? options.maxResults
            : 500
    const isRegex = options.isRegex === true
    const matcher = deps.buildMatcher(query, options)
    const fileMatcher = deps.compileFilePatternMatcher(options.filePattern)
    const state = { dirents: 0, files: 0 }

    let rootRealPath: string
    try {
        const rootStat = fs.lstatSync(dir)
        if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return results
        rootRealPath = fs.realpathSync(dir)
    } catch (err) {
        logger.debug('Skipping unreadable search root directory', {
            module: 'DirectorySearch',
            dir,
            error: err instanceof Error ? err.message : String(err),
        })
        return results
    }

    function traverse(currentDir: string, depth: number): void {
        if (
            depth > deps.maxSearchDepth ||
            results.length >= maxResults ||
            state.dirents >= deps.maxSearchDirents ||
            state.files >= deps.maxSearchFiles
        ) {
            return
        }
        let entries: fs.Dirent[]
        try {
            let realCurrent = currentDir
            if (depth > 0) {
                const dirStat = fs.lstatSync(currentDir)
                if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return
                realCurrent = fs.realpathSync(currentDir)
                if (!deps.isContainedDirPath(rootRealPath, realCurrent)) return
            }
            entries = fs.readdirSync(realCurrent, { withFileTypes: true })
        } catch (err) {
            if (typeof err !== 'object' || err === null || !('code' in err) || err.code !== 'ENOENT') {
                logger.debug('Skipping unreadable directory during search', {
                    module: 'DirectorySearch',
                    dir: currentDir,
                    error: err instanceof Error ? err.message : String(err),
                })
            }
            return
        }
        for (const entry of entries) {
            if (
                ++state.dirents > deps.maxSearchDirents ||
                state.files >= deps.maxSearchFiles ||
                results.length >= maxResults
            ) {
                break
            }
            if (entry.isSymbolicLink()) continue
            const fullPath = path.join(currentDir, entry.name)
            if (entry.isDirectory()) {
                if (!deps.ignoredDirs.has(entry.name)) traverse(fullPath, depth + 1)
            } else if (entry.isFile() && (fileMatcher === null || fileMatcher(entry.name))) {
                if (++state.files > deps.maxSearchFiles) break
                readAndScanFileSync(fullPath, matcher, results, maxResults, isRegex, deps)
            }
        }
    }

    traverse(rootRealPath, 0)
    return results
}
