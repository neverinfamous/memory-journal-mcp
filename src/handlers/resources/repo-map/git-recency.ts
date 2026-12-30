/**
 * Repo Map — Single-Pass Git Recency Overlay
 *
 * [INTENT] Computes latest commit SHA + short date per file and newest date per
 * ancestor directory in a single bounded `git log` invocation (zero per-file forks).
 */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

import { logger } from '../../../utils/logger.js'
import { buildRepoMapGitEnv, resolveSafeLocalGitRootAsync } from './git-files.js'
import { trimLeadingAndTrailingSlashes } from './scanner.js'
import type { GitRecencyEntry, GitRecencyResult } from './types.js'

const execFileAsync = promisify(execFile)

const GIT_LOG_COMMIT_WINDOW = '100'
const GIT_TIMEOUT_MS = 8_000
const GIT_MAX_BUFFER_BYTES = 2 * 1024 * 1024
const COMMIT_HEADER_RE = /^COMMIT:([0-9a-f]{7,64})\t(\d{4}-\d{2}-\d{2})$/i

function normalizeGitOutputPath(raw: string): string | null {
    let cleaned = raw.trim()
    if (cleaned === '') return null
    if (cleaned.startsWith('"') && cleaned.endsWith('"') && cleaned.length >= 2) {
        cleaned = cleaned.slice(1, -1)
    }
    const slashed = cleaned.replace(/\\/g, '/')
    const withoutDotSlash = slashed.startsWith('./') ? slashed.slice(2) : slashed
    const posix = trimLeadingAndTrailingSlashes(withoutDotSlash)
    return posix === '' ? null : posix
}

function bubbleDirDate(byDirDate: Map<string, string>, filePath: string, date: string): void {
    let slashIdx = filePath.lastIndexOf('/')
    while (slashIdx > 0) {
        const dirPath = filePath.slice(0, slashIdx)
        const existing = byDirDate.get(dirPath)
        if (existing === undefined || date > existing) {
            byDirDate.set(dirPath, date)
        }
        slashIdx = dirPath.lastIndexOf('/')
    }
}

export function parseGitRecencyOutput(stdout: string): GitRecencyResult {
    const byFile = new Map<string, GitRecencyEntry>()
    const byDirDate = new Map<string, string>()
    let currentCommit: GitRecencyEntry | null = null

    for (const rawLine of stdout.split(/\r?\n/)) {
        const line = rawLine.trim()
        if (line === '') continue
        const headerMatch = COMMIT_HEADER_RE.exec(line)
        if (headerMatch?.[1] !== undefined && headerMatch[2] !== undefined) {
            currentCommit = { sha: headerMatch[1], date: headerMatch[2] }
            continue
        }
        if (currentCommit === null) continue
        const relPosix = normalizeGitOutputPath(line)
        if (relPosix === null) continue
        if (!byFile.has(relPosix)) {
            byFile.set(relPosix, currentCommit)
        }
        bubbleDirDate(byDirDate, relPosix, currentCommit.date)
    }

    return { gitAvailable: true, byFile, byDirDate }
}

export async function fetchGitRecencyAsync(
    repoRoot: string,
    allowedIoRoots?: readonly string[]
): Promise<GitRecencyResult> {
    const canonicalRoot = await resolveSafeLocalGitRootAsync(repoRoot, allowedIoRoots)
    if (canonicalRoot === null) {
        return {
            gitAvailable: false,
            byFile: new Map<string, GitRecencyEntry>(),
            byDirDate: new Map<string, string>(),
        }
    }
    try {
        // [INVARIANT] Neutralize diff.orderFile/quotepath/renames/abbrev so parseGitRecencyOutput receives unescaped paths and >=7-char SHAs newest-commit-first.
        const { stdout } = await execFileAsync(
            'git',
            [
                '--no-optional-locks',
                '-c',
                'core.fsmonitor=false',
                '-c',
                'diff.orderFile=/dev/null',
                '-c',
                'core.quotepath=false',
                '-c',
                'core.abbrev=7',
                'log',
                '--relative',
                '--no-color',
                '--no-renames',
                '--name-only',
                '--format=COMMIT:%h%x09%cs',
                '-n',
                GIT_LOG_COMMIT_WINDOW,
            ],
            {
                cwd: canonicalRoot,
                encoding: 'utf8',
                timeout: GIT_TIMEOUT_MS,
                maxBuffer: GIT_MAX_BUFFER_BYTES,
                windowsHide: true,
                env: buildRepoMapGitEnv(canonicalRoot),
            }
        )
        return parseGitRecencyOutput(stdout)
    } catch (error) {
        logger.debug('Repo map git recency lookup degraded (non-critical)', {
            module: 'RESOURCES',
            operation: 'repo-map-git',
            error: error instanceof Error ? error.message : String(error),
        })
        return {
            gitAvailable: false,
            byFile: new Map<string, GitRecencyEntry>(),
            byDirDate: new Map<string, string>(),
        }
    }
}
