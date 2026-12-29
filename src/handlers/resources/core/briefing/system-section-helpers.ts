/**
 * Briefing — System Section Helpers
 */

import * as fs from 'node:fs'
import * as fsPromises from 'node:fs/promises'
import { execFile } from 'node:child_process'
import * as path from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

import { logger } from '../../../../utils/logger.js'
import { isWinReservedDeviceName } from '../../../../utils/path-safety.js'
import { readAllBytesBounded } from '../../../../utils/path-safety-async.js'
import { fenceNonCanonicalRefOrKey } from '../../../../utils/security-utils.js'
import { getErrnoCode, isRecord } from '../../../../utils/type-guards.js'
import { sliceUntrustedInline } from '../../fencing-helpers.js'
import { buildRepoMapGitEnv, resolveSafeLocalGitRootAsync } from '../../repo-map/git-files.js'
import { clipPreview } from './preview-helpers.js'
import { isPathContained } from '../../repo-map/scanner.js'
import { CODE_MAP_CANDIDATES } from '../../repo-map/types.js'
import type { GitHistorySummary } from './system-section.js'

const MAX_COMMIT_SUBJECT_LEN = 120
const BADGE_NOISE_FETCH_BUFFER = 5
const CHORE_BADGES_SUBJECT_RE = /^chore\(badges\):/i
const CHORE_DOCS_BADGES_SUBJECT_RE = /^chore\(docs\):\s*(?:update|bump)\b.*\bbadges\b/i

/** True for automated badge-refresh chores (`chore(badges): …` or `chore(docs): update|bump … badges`) that crowd out signal in Recent. */
export function isBadgeNoiseCommitSubject(subject: string): boolean {
    const trimmed = subject.trim()
    return CHORE_BADGES_SUBJECT_RE.test(trimmed) || CHORE_DOCS_BADGES_SUBJECT_RE.test(trimmed)
}

async function findPackageJsonRootAsync(startDir: string): Promise<string | undefined> {
    let current = path.resolve(startDir)
    while (current !== path.dirname(current)) {
        // eslint-disable-next-line no-await-in-loop -- sequential ancestor walk terminates at first package.json
        const exists = await fsPromises.access(path.join(current, 'package.json')).then(
            () => true,
            () => false
        )
        if (exists) return current
        current = path.dirname(current)
    }
    return undefined
}

/**
 * Async non-blocking project-root resolver for briefing reads.
 *
 * [BOUNDARY] Never falls back to the server's own install directory:
 * an unregistered cwd without a `package.json` ancestor must not render memory-journal-mcp's own
 * Git History / Code map. Falls back to the resolved cwd itself (non-Node repos still get `git log`).
 */
export async function resolveProjectRootAsync(startPath?: string): Promise<string> {
    const cwdTarget =
        startPath !== undefined && startPath !== '' ? startPath : process.cwd()
    return (await findPackageJsonRootAsync(cwdTarget)) ?? path.resolve(cwdTarget)
}

function parseCommitImpactTrailer(raw: string | undefined): number | undefined {
    if (raw === undefined) return undefined
    const first = raw.split(',')[0]?.trim() ?? ''
    if (!/^(?:0(?:\.\d+)?|1(?:\.0+)?)$/.test(first)) return undefined
    const num = Number(first)
    return Number.isFinite(num) ? num : undefined
}

export function parseGitCommitLines(
    out: string,
    commitCount: number,
    fence = true
): GitHistorySummary {
    const lines = out
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)

    const cap = Math.floor(commitCount)
    if (!Number.isFinite(commitCount) || cap <= 0) {
        return {
            stats: { total: 0, highImpact: 0, lowImpact: 0, avgConfidence: 1.0 },
            commits: [],
        }
    }
    let highImpact = 0
    let lowImpact = 0

    const filteredCommits: GitHistorySummary['commits'] = []
    for (const line of lines) {
        const usesUs = line.includes('\x1f')
        const parts = usesUs ? line.split('\x1f') : line.split('|')
        const rawHash = (parts[0] ?? '').trim()
        const hash = fence ? fenceNonCanonicalRefOrKey(rawHash) : rawHash
        const lastPart = (parts[parts.length - 1] ?? '').trim()
        const impactTrailer =
            usesUs && parts.length >= 3 ? parseCommitImpactTrailer(lastPart) : undefined
        const hasTrailingDate =
            !usesUs &&
            parts.length >= 3 &&
            /^(?:\d+\s+\w+\s+ago|\d{4}-\d{2}-\d{2}(?:[T ][\d:.+Z-]+)?)$/i.test(lastPart)
        const subject = usesUs
            ? (parts.length >= 3 ? parts.slice(1, -1).join(' ') : (parts[1] ?? '')).trim()
            : hasTrailingDate
              ? parts.slice(1, -1).join('|').trim()
              : parts.slice(1).join('|').trim()
        const typeMatch = /^([a-zA-Z]+)(?:\([^)]+\))?(!)?:/i.exec(subject)
        const commitType = typeMatch?.[1]?.toLowerCase()
        const isBreaking = Boolean(typeMatch?.[2])
        if (filteredCommits.length < cap && !isBadgeNoiseCommitSubject(subject)) {
            const isHigh =
                impactTrailer !== undefined
                    ? impactTrailer >= 0.7 || isBreaking
                    : commitType === 'feat' || commitType === 'fix' || isBreaking
            if (isHigh) {
                highImpact++
            } else {
                lowImpact++
            }
            const clippedSubject = clipPreview(subject, MAX_COMMIT_SUBJECT_LEN)
            filteredCommits.push({
                hash,
                ...(commitType !== undefined ? { type: commitType } : {}),
                isBreaking,
                message: fence
                    ? sliceUntrustedInline(clippedSubject, MAX_COMMIT_SUBJECT_LEN + 1)
                    : clippedSubject,
            })
        }
    }

    return {
        stats: {
            total: filteredCommits.length,
            highImpact,
            lowImpact,
            avgConfidence: 1.0,
        },
        commits: filteredCommits,
    }
}

/** Fence cached raw git commit fields with the active request's nonce on each read. */
export function fenceGitHistorySummary(summary: GitHistorySummary): GitHistorySummary {
    return {
        ...summary,
        commits: summary.commits.map((c) => ({
            ...c,
            hash: fenceNonCanonicalRefOrKey(c.hash),
            message: sliceUntrustedInline(c.message, MAX_COMMIT_SUBJECT_LEN + 1),
        })),
    }
}

let briefingTimeFormatter: Intl.DateTimeFormat | undefined

export function formatBriefingLocalTime(now = new Date()): string {
    try {
        briefingTimeFormatter ??= new Intl.DateTimeFormat('en-US', {
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            hour12: false,
            timeZoneName: 'short',
        })
        const parts = briefingTimeFormatter.formatToParts(now)
        const get = (type: string): string => parts.find((p) => p.type === type)?.value ?? ''
        return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')} ${get('timeZoneName')}`
    } catch (error) {
        logger.debug('Intl.DateTimeFormat failed for briefing local time; falling back to UTC', {
            module: 'BRIEFING',
            operation: 'format-local-time',
            error: error instanceof Error ? error.message : String(error),
        })
        return now.toISOString().slice(0, 16).replace('T', ' ') + ' UTC'
    }
}

/**
 * Async git log for the briefing system summary.
 * [INTENT] Single subprocess: the briefing no longer renders commit hyperlinks, so the
 * `@{u}..HEAD` push-state probe (and its 404-link failure mode) is gone.
 */
export async function fetchGitHistoryFromRepoAsync(
    root: string,
    commitCount: number,
    fence = true,
    allowedIoRoots?: readonly string[]
): Promise<GitHistorySummary> {
    const canonicalRoot = await resolveSafeLocalGitRootAsync(root, allowedIoRoots)
    if (canonicalRoot === null) {
        throw new Error('Repository .git directory failed safety verification.')
    }
    if (!Number.isFinite(commitCount) || commitCount <= 0) {
        return parseGitCommitLines('', 0, fence)
    }
    const normalizedCount = Math.floor(commitCount)
    if (normalizedCount <= 0) {
        return parseGitCommitLines('', 0, fence)
    }
    const fetchLimit = normalizedCount + BADGE_NOISE_FETCH_BUFFER
    const { stdout } = await execFileAsync(
        'git',
        [
            '--no-optional-locks',
            '-c',
            'core.fsmonitor=false',
            'log',
            '-n',
            String(fetchLimit),
            '--abbrev=8',
            '--format=%h%x1f%s%x1f%(trailers:key=History-Impact,valueonly=true,separator=,)',
        ],
        {
            cwd: canonicalRoot,
            encoding: 'utf-8',
            timeout: 3000,
            windowsHide: true,
            env: buildRepoMapGitEnv(canonicalRoot),
        }
    )
    return parseGitCommitLines(stdout, normalizedCount, fence)
}

function isMissingPathError(error: unknown): boolean {
    const code = getErrnoCode(error)
    return code === 'ENOENT' || code === 'ENOTDIR'
}

const UNSAFE_REL_CONTROL_RE = /\p{Cc}/u

function isUnsafeRelSegment(seg: string | undefined): boolean {
    return (
        seg === undefined ||
        seg === '' ||
        seg === '.' ||
        seg === '..' ||
        seg.includes('/') ||
        seg.includes('\\') ||
        seg.includes(':') ||
        seg.includes('\0') ||
        UNSAFE_REL_CONTROL_RE.test(seg) ||
        /[. ]$/.test(seg) ||
        isWinReservedDeviceName(seg)
    )
}

async function isSafeCodeMapCandidateAsync(
    canonicalRoot: string,
    relPath: string
): Promise<string | null> {
    const segments = relPath.split('/')
    let currentPath = canonicalRoot
    try {
        for (let i = 0; i < segments.length; i++) {
            const seg = segments[i]
            if (isUnsafeRelSegment(seg)) return null
            currentPath = path.join(currentPath, seg ?? '')
            // eslint-disable-next-line no-await-in-loop -- sequential prefix walk rejects intermediate symlinked dirs before leaf check
            const stat = await fsPromises.lstat(currentPath)
            if (stat.isSymbolicLink()) return null
            const isLeaf = i === segments.length - 1
            if (isLeaf ? !stat.isFile() : !stat.isDirectory()) return null
        }
        const realCandidate = await fsPromises.realpath(currentPath)
        return isPathContained(canonicalRoot, realCandidate) ? relPath : null
    } catch (error: unknown) {
        if (isMissingPathError(error)) return null
        throw error
    }
}

/** Probe standard code-map locations under `root`, returning the first matching relative POSIX path. */
export async function readCodeMapPathAsync(root: string | null): Promise<string | null> {
    if (root === null) return null
    let canonicalRoot: string
    try {
        canonicalRoot = await fsPromises.realpath(root)
    } catch (error: unknown) {
        if (isMissingPathError(error)) return null
        throw error
    }
    const checks = await Promise.allSettled(
        CODE_MAP_CANDIDATES.map((relPath) => isSafeCodeMapCandidateAsync(canonicalRoot, relPath))
    )
    let firstError: unknown
    let hasError = false
    for (let i = 0; i < checks.length; i++) {
        const res = checks[i]
        if (res === undefined) continue
        if (res.status === 'fulfilled' && res.value !== null) {
            return res.value
        }
        if (res.status === 'rejected') {
            if (!hasError) {
                hasError = true
                firstError = res.reason
            }
            logger.debug('Briefing code-map candidate probe failed', {
                module: 'BRIEFING',
                operation: 'code-map-probe',
                candidate: CODE_MAP_CANDIDATES[i],
                error: res.reason instanceof Error ? res.reason.message : String(res.reason),
            })
        }
    }
    if (hasError) throw firstError
    return null
}

async function readOpenedBoundedFileAsync(
    realTarget: string,
    maxBytes: number,
    mode: 'prefix' | 'exact'
): Promise<string | null> {
    const noFollow = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0
    let handle: fsPromises.FileHandle
    try {
        handle = await fsPromises.open(realTarget, fs.constants.O_RDONLY | noFollow)
    } catch (error: unknown) {
        if (isMissingPathError(error)) return null
        throw error
    }
    try {
        const openedStat = await handle.stat()
        if (!openedStat.isFile()) return null
        if (mode === 'exact' && openedStat.size > maxBytes) return null
        const readLen = Math.min(maxBytes, Math.max(0, openedStat.size))
        if (readLen === 0) return ''
        const buf = await readAllBytesBounded(handle, readLen)
        return buf.toString('utf-8')
    } finally {
        await Promise.resolve(handle.close()).catch((closeErr: unknown) => {
            logger.debug('Briefing bounded file handle close failed', {
                operation: 'readOpenedBoundedFileAsync',
                error: closeErr instanceof Error ? closeErr.message : String(closeErr),
            })
        })
    }
}

/**
 * Safely read at most `maxBytes` from a non-symlink regular file under `root`
 * without excluding `.test-output` or `coverage` via `IGNORED_DIR_NAMES`.
 */
export async function readContainedBoundedFileAsync(
    root: string,
    relSegments: readonly string[],
    maxBytes: number,
    mode: 'prefix' | 'exact',
    label?: string
): Promise<string | null> {
    if (relSegments.length === 0) return null
    let canonicalRoot: string
    try {
        canonicalRoot = await fsPromises.realpath(root)
    } catch (error: unknown) {
        if (isMissingPathError(error)) return null
        throw error
    }

    let curDir = canonicalRoot
    for (let i = 0; i < relSegments.length - 1; i++) {
        const seg = relSegments[i]
        if (isUnsafeRelSegment(seg)) return null
        curDir = path.join(curDir, seg ?? '')
        let dirStat: fs.Stats
        try {
            // eslint-disable-next-line no-await-in-loop -- sequential segment lstat verifies symlink-free parent chain
            dirStat = await fsPromises.lstat(curDir)
        } catch (error: unknown) {
            if (isMissingPathError(error)) return null
            throw error
        }
        if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return null
    }

    const fileSeg = relSegments[relSegments.length - 1]
    if (fileSeg === undefined || isUnsafeRelSegment(fileSeg)) return null
    const targetPath = path.join(curDir, fileSeg)
    if (!isPathContained(canonicalRoot, targetPath)) return null

    let fileStat: fs.Stats
    try {
        fileStat = await fsPromises.lstat(targetPath)
    } catch (error: unknown) {
        if (isMissingPathError(error)) return null
        throw error
    }
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
        if (!fileStat.isFile() && label !== undefined) {
            logger.debug('Failed to read optional briefing file', {
                module: 'BRIEFING',
                operation: label,
                error: fileStat.isDirectory() ? 'EISDIR: illegal operation on a directory' : 'Not a regular file',
            })
        }
        return null
    }

    let realTarget: string
    try {
        realTarget = await fsPromises.realpath(targetPath)
    } catch (error: unknown) {
        if (isMissingPathError(error)) return null
        throw error
    }
    if (!isPathContained(canonicalRoot, realTarget)) return null

    return readOpenedBoundedFileAsync(realTarget, maxBytes, mode)
}

/** Read `.test-output/health-status.json` `ok` flag (null when absent; throws on transient read/parse errors). */
export async function readLocalCheckAsync(root: string | null): Promise<boolean | null> {
    if (root === null) return null
    const content = await readContainedBoundedFileAsync(
        root,
        ['.test-output', 'health-status.json'],
        16_384,
        'exact'
    )
    if (content === null) return null
    const parsed: unknown = JSON.parse(content)
    return isRecord(parsed) && typeof parsed['ok'] === 'boolean' ? parsed['ok'] : null
}

/**
 * Resolve and verify that a network-transport `repoRoot` falls inside at least one realpath-resolved `allowedIoRoots` entry.
 *
 * [BOUNDARY] Fails closed (returns `null`) when `allowedIoRoots` is unset/empty, `realpath(repoRoot)` fails,
 * or no fulfilled `allowedIoRoots` entry contains the resolved `repoRoot`. Returns the canonical `realTarget`
 * so callers reuse it downstream without redundant `realpath` calls.
 */
export async function resolveNetworkRootWithinAllowedRootsAsync(
    repoRoot: string,
    allowedIoRoots: readonly string[] | undefined
): Promise<string | null> {
    if (allowedIoRoots === undefined || allowedIoRoots.length === 0) return null
    let realTarget: string
    try {
        realTarget = await fsPromises.realpath(repoRoot)
    } catch (error: unknown) {
        if (!isMissingPathError(error)) {
            logger.debug('Network repoRoot realpath failed (fail closed)', {
                module: 'BRIEFING',
                operation: 'resolve-network-root',
                error: getErrnoCode(error) ?? 'UNKNOWN',
            })
        }
        return null
    }
    const settled = await Promise.allSettled(
        allowedIoRoots.filter((root) => root.length > 0).map((root) => fsPromises.realpath(root))
    )
    const allowed = settled.some(
        (res) => res.status === 'fulfilled' && isPathContained(res.value, realTarget)
    )
    return allowed ? realTarget : null
}
