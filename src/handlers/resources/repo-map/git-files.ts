/**
 * Repo Map — Git-Aware `.gitignore` Path Filter
 *
 * [INTENT] Pre-fetches Git-visible relative file paths and ancestor directory prefixes via
 * `git ls-files -z --cached --others --exclude-standard` when a repository root has `.git`,
 * allowing `async-scanner.ts` to prune `.gitignore`d runtime/build trees in O(1) without
 * bypassing symlink, secret-filename, or containment guards.
 *
 * [BOUNDARY] Spawns `git` via `execFile` (no shell) with `getSanitizedGitEnv()`, a bounded
 * 3-second timeout, and a 4 MiB buffer cap. Returns `null` on non-git directories or any
 * subprocess error so `async-scanner.ts` falls back cleanly to `fs.promises.readdir`.
 */

import { execFile } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { promisify } from 'node:util'

import { logger } from '../../../utils/logger.js'
import { getSanitizedGitEnv } from '../../tools/git-workdir.js'

const execFileAsync = promisify(execFile)

const GIT_LS_FILES_TIMEOUT_MS = 3_000
const GIT_LS_FILES_MAX_BUFFER = 4 * 1024 * 1024
const IS_WIN32 = process.platform === 'win32'

export interface GitAllowedPathSet {
    readonly files: ReadonlySet<string>
    readonly dirs: ReadonlySet<string>
    readonly caseInsensitive: boolean
}

/**
 * Parse NUL-delimited `git ls-files -z` output into visible file paths and ancestor directories.
 */
export function parseGitAllowedPathsOutput(
    raw: string,
    caseInsensitive = IS_WIN32
): GitAllowedPathSet {
    const files = new Set<string>()
    const dirs = new Set<string>()
    for (const rawEntry of raw.split('\0')) {
        if (rawEntry.length === 0) continue
        const normalized = rawEntry.includes('\\') ? rawEntry.replace(/\\/g, '/') : rawEntry
        if (normalized.startsWith('/')) continue
        if (normalized.includes('..') && normalized.split('/').includes('..')) continue
        const key = caseInsensitive ? normalized.toLowerCase() : normalized
        files.add(key)
        let slashIdx = key.lastIndexOf('/')
        while (slashIdx !== -1) {
            const prefix = key.slice(0, slashIdx)
            if (dirs.has(prefix)) break
            dirs.add(prefix)
            slashIdx = key.lastIndexOf('/', slashIdx - 1)
        }
    }
    return { files, dirs, caseInsensitive }
}

/**
 * Load Git-visible paths (respecting `.gitignore` and `.git/info/exclude`) for `repoRoot`.
 * Returns `null` when `repoRoot` is not a Git repository or `git ls-files` fails.
 */
export async function loadGitAllowedPathsAsync(
    repoRoot: string,
    relSubpath: string
): Promise<GitAllowedPathSet | null> {
    if (repoRoot.length === 0) return null
    try {
        await fs.promises.lstat(path.join(repoRoot, '.git'))
    } catch {
        return null
    }
    const args = ['--no-optional-locks', 'ls-files', '-z', '--cached', '--others', '--exclude-standard']
    if (relSubpath.length > 0) {
        args.push('--', relSubpath)
    }
    try {
        const { stdout } = await execFileAsync('git', args, {
            cwd: repoRoot,
            env: getSanitizedGitEnv(),
            windowsHide: true,
            timeout: GIT_LS_FILES_TIMEOUT_MS,
            maxBuffer: GIT_LS_FILES_MAX_BUFFER,
            encoding: 'utf8',
        })
        return parseGitAllowedPathsOutput(stdout)
    } catch (err: unknown) {
        logger.debug('git ls-files failed; falling back to readdir', {
            module: 'RESOURCES',
            operation: 'repo-map-git-files',
            error: err instanceof Error ? err.message : String(err),
        })
        return null
    }
}
