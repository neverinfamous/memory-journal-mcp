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
import { isPathContained } from './scanner.js'

const execFileAsync = promisify(execFile)

const GIT_LS_FILES_TIMEOUT_MS = 3_000
const GIT_LS_FILES_MAX_BUFFER = 4 * 1024 * 1024
const GIT_DIR_FILE_MAX_BYTES = 4_096
const IS_WIN32 = process.platform === 'win32'
const GIT_DIR_PREFIX_RE = /^gitdir:[ \t]*([^\r\n]+)$/
const GIT_DIR_CONTROL_RE = /\p{Cc}/u
const WIN_UNC_OR_DEVICE_PREFIX_RE = /^[\\/]{2}/
const WIN_DRIVE_ABS_RE = /^[A-Za-z]:[\\/]/
const WIN_RESERVED_GIT_SEG_RE =
    /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[0-9\u00b9\u00b2\u00b3]|LPT[0-9\u00b9\u00b2\u00b3])(?:[ \t]*(?:\.[\s\S]*)?)?$/i

export interface GitAllowedPathSet {
    readonly files: ReadonlySet<string>
    readonly dirs: ReadonlySet<string>
    readonly caseInsensitive: boolean
}

function parseSafeGitDirTarget(content: string): string | null {
    let firstNonEmpty: string | undefined
    for (const line of content.split(/\r?\n/)) {
        const trimmedEnd = line.replace(/[ \t]+$/, '')
        if (trimmedEnd.length > 0) {
            firstNonEmpty = trimmedEnd
            break
        }
    }
    if (firstNonEmpty === undefined) return null
    const match = GIT_DIR_PREFIX_RE.exec(firstNonEmpty)
    const rawTarget = match?.[1]?.trim()
    if (rawTarget === undefined || rawTarget.length === 0) return null
    if (GIT_DIR_CONTROL_RE.test(rawTarget)) return null
    if (WIN_UNC_OR_DEVICE_PREFIX_RE.test(rawTarget)) {
        return null
    }
    const afterDrive = WIN_DRIVE_ABS_RE.test(rawTarget) ? rawTarget.slice(2) : rawTarget
    if (afterDrive.includes(':')) return null
    for (const seg of afterDrive.split(/[\\/]+/)) {
        if (seg.length > 0 && WIN_RESERVED_GIT_SEG_RE.test(seg)) return null
    }
    return rawTarget
}

async function readBoundedGitDirFileAsync(dotGitPath: string): Promise<string | null> {
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0)
    let fh: fs.promises.FileHandle | undefined
    try {
        fh = await fs.promises.open(dotGitPath, flags)
        const stat = await fh.stat()
        if (!stat.isFile() || stat.size > GIT_DIR_FILE_MAX_BYTES) return null
        const buf = Buffer.alloc(stat.size)
        const { bytesRead } = await fh.read(buf, 0, stat.size, 0)
        return buf.subarray(0, bytesRead).toString('utf8')
    } catch {
        return null
    } finally {
        if (fh !== undefined) await fh.close().catch(() => undefined)
    }
}

async function isGitDirTargetContainedAsync(
    canonicalRoot: string,
    rawTarget: string,
    allowedIoRoots?: readonly string[]
): Promise<boolean> {
    const resolvedTarget = path.resolve(canonicalRoot, rawTarget)
    let realGitDir: string
    try {
        const targetStat = await fs.promises.stat(resolvedTarget)
        if (!targetStat.isDirectory()) return false
        realGitDir = await fs.promises.realpath(resolvedTarget)
    } catch {
        return false
    }
    if (isPathContained(canonicalRoot, realGitDir)) return true
    if (allowedIoRoots === undefined || allowedIoRoots.length === 0) return false
    const settled = await Promise.allSettled(
        allowedIoRoots.filter((root) => root.length > 0).map((root) => fs.promises.realpath(root))
    )
    return settled.some(
        (res) => res.status === 'fulfilled' && isPathContained(res.value, realGitDir)
    )
}

/**
 * [BOUNDARY] Verify a pre-stat'd `<canonicalRoot>/.git` entry is a non-symlink directory
 * or a safe `.git` file whose `gitdir:` target passes Win32 UNC/device/ADS/DOS-name checks
 * and resolves inside `canonicalRoot` (or an explicitly allowed IO root).
 */
export async function verifySafeLocalGitRootFromStatAsync(
    canonicalRoot: string,
    dotGitStat: fs.Stats,
    allowedIoRoots?: readonly string[]
): Promise<boolean> {
    if (dotGitStat.isSymbolicLink()) return false
    if (dotGitStat.isDirectory()) return true
    if (!dotGitStat.isFile() || dotGitStat.size > GIT_DIR_FILE_MAX_BYTES) return false
    const content = await readBoundedGitDirFileAsync(path.join(canonicalRoot, '.git'))
    if (content === null) return false
    const rawTarget = parseSafeGitDirTarget(content)
    if (rawTarget === null) return false
    return isGitDirTargetContainedAsync(canonicalRoot, rawTarget, allowedIoRoots)
}

/**
 * [BOUNDARY] Verify `<repoRoot>/.git` is a non-symlink directory or a safe `.git` file
 * whose `gitdir:` target passes Win32 UNC/device/ADS/DOS-name checks and resolves inside
 * `repoRoot` (or an explicitly allowed IO root). Returns the canonical root path or `null`.
 */
export async function resolveSafeLocalGitRootAsync(
    repoRoot: string,
    allowedIoRoots?: readonly string[]
): Promise<string | null> {
    if (repoRoot.length === 0) return null
    let canonicalRoot: string
    let st: fs.Stats
    try {
        canonicalRoot = await fs.promises.realpath(repoRoot)
        st = await fs.promises.lstat(path.join(canonicalRoot, '.git'))
    } catch {
        return null
    }
    const safe = await verifySafeLocalGitRootFromStatAsync(canonicalRoot, st, allowedIoRoots)
    return safe ? canonicalRoot : null
}

/** Boolean wrapper around `resolveSafeLocalGitRootAsync`. */
export async function verifySafeLocalGitDirAsync(
    repoRoot: string,
    allowedIoRoots?: readonly string[]
): Promise<boolean> {
    return (await resolveSafeLocalGitRootAsync(repoRoot, allowedIoRoots)) !== null
}

/**
 * Build sanitized Git environment with `GIT_CEILING_DIRECTORIES` confining discovery to `repoRoot`.
 */
export function buildRepoMapGitEnv(repoRoot: string): NodeJS.ProcessEnv {
    const parent = path.dirname(repoRoot)
    return {
        ...getSanitizedGitEnv(),
        ...(parent !== repoRoot ? { GIT_CEILING_DIRECTORIES: parent } : {}),
    }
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
    relSubpath: string,
    allowedIoRoots?: readonly string[]
): Promise<GitAllowedPathSet | null> {
    const canonicalRoot = await resolveSafeLocalGitRootAsync(repoRoot, allowedIoRoots)
    if (canonicalRoot === null) {
        return null
    }
    const args = [
        '--no-optional-locks',
        '-c',
        'core.fsmonitor=false',
        '--literal-pathspecs',
        'ls-files',
        '-z',
        '--cached',
        '--others',
        '--exclude-standard',
    ]
    if (relSubpath.length > 0) {
        args.push('--', relSubpath)
    }
    try {
        const { stdout } = await execFileAsync('git', args, {
            cwd: canonicalRoot,
            env: buildRepoMapGitEnv(canonicalRoot),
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
