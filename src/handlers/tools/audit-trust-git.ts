/**
 * [INTENT] Git ancestry, commit-SHA verification, and tree-snapshot loader for
 * dynamic audit-trust scoring and `memory://briefing` Assurance probes.
 * [INVARIANT] Every subprocess spawn enforces `--no-optional-locks` + `getSanitizedGitEnv()`,
 * bounded LRU caches key on `(normalizeCacheRoot(cwd), 40-hex OID)` with `\0` delimiters,
 * and failed reads are never negative-cached.
 */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { AuditRunRecord } from '../../database/core/audit-runs-interfaces.js'
import { ValidationError } from '../../types/errors.js'
import {
    FIELD_SEPARATOR,
    RECORD_SEPARATOR,
    streamGitRecords,
} from '../../vendor/lib-git-history/git-runner.js'
import {
    HEX_SHA_40_RE,
    HEX_SHA_7_40_RE,
    assertNonBlankCwd,
    checkGitTreeEntriesBatchAsync,
    createSanitizedGitSpawn,
    detachString,
    getBoundedLru,
    normalizeCacheRoot,
    parseNameStatusTokens,
    readLooseGitHeadOidAsync,
    setBoundedLru,
    toError,
    type AncestryCommitFileEntry,
} from './audit-trust-git-helpers.js'
import { matchDirectoryPrefixes } from './audit-trust-paths.js'
import { isNonSemanticCommitSubject } from './git-staleness-noise.js'
import { getSanitizedGitEnv } from './git-workdir.js'

export type { AncestryCommitFileEntry } from './audit-trust-git-helpers.js'

const execFileAsync = promisify(execFile)

export const AUDIT_ANCESTRY_COMMIT_WINDOW = 501
const MAX_TREE_CACHE_ENTRIES = 64
const MAX_VERIFIED_SHA_CACHE_ENTRIES = 128
const MAX_COMMITS_CACHE_ENTRIES = 16
const MAX_CONCURRENT_GIT_TREES = 8

export interface AncestryCommitRecord {
    readonly sha: string
    readonly subject: string
    readonly nonSemantic: boolean
    readonly files: readonly AncestryCommitFileEntry[]
    readonly isFilesTruncated: boolean
}

export interface GitAncestrySnapshot {
    headSha: string | null
    commits: readonly AncestryCommitRecord[]
    headTreeFiles: ReadonlySet<string>
    treeBySha: ReadonlyMap<string, ReadonlySet<string>>
}

interface CachedCommitsEntry {
    readonly commits: readonly AncestryCommitRecord[]
    readonly commitShas: ReadonlySet<string>
}

const IMMUTABLE_TREE_CACHE = new Map<string, ReadonlySet<string>>()
const INFLIGHT_TREE_READS = new Map<string, Promise<ReadonlySet<string>>>()
const VERIFIED_COMMIT_SHA_CACHE = new Map<string, string>()
const IMMUTABLE_COMMITS_CACHE = new Map<string, CachedCommitsEntry>()
const INFLIGHT_COMMITS_READS = new Map<string, Promise<CachedCommitsEntry>>()

function buildGitEnv(ceilingDir?: string): NodeJS.ProcessEnv {
    const base = getSanitizedGitEnv()
    return ceilingDir !== undefined && ceilingDir !== ''
        ? { ...base, GIT_CEILING_DIRECTORIES: ceilingDir }
        : base
}

export async function verifyGitCommitShaAsync(
    cwd: string,
    rawSha: string,
    ceilingDir?: string
): Promise<string> {
    assertNonBlankCwd(cwd)
    const trimmed = rawSha.trim()
    if (!HEX_SHA_7_40_RE.test(trimmed)) {
        throw new ValidationError('head_sha must be a 7..40 character hexadecimal Git commit SHA.')
    }
    const lower = trimmed.toLowerCase()
    const normalizedRoot = normalizeCacheRoot(cwd)
    const fastHead = await readLooseGitHeadOidAsync(cwd)
    if (lower.length === 40 && fastHead === lower) return lower
    const verifyKey = fastHead !== '' ? `${normalizedRoot}\0${fastHead}\0${lower}` : ''
    if (verifyKey !== '') {
        const cached = getBoundedLru(VERIFIED_COMMIT_SHA_CACHE, verifyKey)
        if (cached !== undefined) return cached
    }
    try {
        const { stdout } = await execFileAsync(
            'git',
            ['-c', 'core.fsmonitor=false', '--no-optional-locks', 'rev-parse', '--verify', `${trimmed}^{commit}`],
            {
                cwd,
                encoding: 'utf-8',
                windowsHide: true,
                timeout: 5000,
                env: buildGitEnv(ceilingDir),
            }
        )
        const canonical = stdout.trim().toLowerCase()
        if (!HEX_SHA_40_RE.test(canonical)) {
            throw new ValidationError(`Commit head_sha '${trimmed}' did not resolve to a valid commit SHA.`)
        }
        if (verifyKey !== '') {
            setBoundedLru(VERIFIED_COMMIT_SHA_CACHE, MAX_VERIFIED_SHA_CACHE_ENTRIES, verifyKey, canonical)
        }
        return canonical
    } catch (err) {
        if (err instanceof ValidationError) throw err
        throw new ValidationError(
            `Commit head_sha '${trimmed}' was not found in the registered git repository.`
        )
    }
}

// [INVARIANT] Requires canonical 40-hex commit OIDs, enforces `--full-tree` for subdirectory `cwd`
// parity with `git log --name-status`, coalesces concurrent reads, and clears inflight state in `finally`.
async function readGitTreeFilesAtShaAsync(
    cwd: string,
    sha: string,
    ceilingDir?: string
): Promise<ReadonlySet<string>> {
    if (!HEX_SHA_40_RE.test(sha)) {
        throw new ValidationError(`Git tree lookup requires a canonical 40-hex commit SHA, got '${sha}'.`)
    }
    const cacheKey = `${normalizeCacheRoot(cwd)}\0${sha}`
    const hit = getBoundedLru(IMMUTABLE_TREE_CACHE, cacheKey)
    if (hit !== undefined) return hit
    const inflight = INFLIGHT_TREE_READS.get(cacheKey)
    if (inflight !== undefined) return inflight
    const promise = (async (): Promise<ReadonlySet<string>> => {
        try {
            const { stdout } = await execFileAsync(
                'git',
                [
                    '-c',
                    'core.fsmonitor=false',
                    '--no-optional-locks',
                    'ls-tree',
                    '--full-tree',
                    '-r',
                    '--name-only',
                    '-z',
                    '--end-of-options',
                    sha,
                ],
                {
                    cwd,
                    encoding: 'utf-8',
                    windowsHide: true,
                    timeout: 8000,
                    maxBuffer: 16 * 1024 * 1024,
                    env: buildGitEnv(ceilingDir),
                }
            )
            const files = new Set<string>()
            let start = 0
            while (start < stdout.length) {
                const end = stdout.indexOf('\0', start)
                const entry = end === -1 ? stdout.slice(start) : stdout.slice(start, end)
                if (entry.length > 0) files.add(entry)
                if (end === -1) break
                start = end + 1
            }
            setBoundedLru(IMMUTABLE_TREE_CACHE, MAX_TREE_CACHE_ENTRIES, cacheKey, files)
            return files
        } catch (err) {
            throw new Error(`Failed to read Git tree at commit ${sha}: ${toError(err).message}`, {
                cause: err,
            })
        } finally {
            INFLIGHT_TREE_READS.delete(cacheKey)
        }
    })()
    INFLIGHT_TREE_READS.set(cacheKey, promise)
    return promise
}

async function populateTreeBatchesAsync(
    cwd: string,
    coldShas: readonly string[],
    offset: number,
    treeBySha: Map<string, ReadonlySet<string>>,
    ceilingDir?: string
): Promise<void> {
    if (offset >= coldShas.length) return
    const chunk = coldShas.slice(offset, offset + MAX_CONCURRENT_GIT_TREES)
    const settled = await Promise.allSettled(
        chunk.map((s) => readGitTreeFilesAtShaAsync(cwd, s, ceilingDir))
    )
    let firstError: unknown
    for (let i = 0; i < chunk.length; i++) {
        const sha = chunk[i]
        const item = settled[i]
        if (sha === undefined || item === undefined) continue
        if (item.status === 'fulfilled') {
            treeBySha.set(sha, item.value)
        } else if (firstError === undefined) {
            firstError = item.reason
        }
    }
    if (firstError !== undefined) {
        throw toError(firstError)
    }
    await populateTreeBatchesAsync(cwd, coldShas, offset + MAX_CONCURRENT_GIT_TREES, treeBySha, ceilingDir)
}

export async function readFastGitHeadTokenAsync(cwd: string, ceilingDir?: string): Promise<string> {
    if (cwd.trim() === '') return ''
    const looseOid = await readLooseGitHeadOidAsync(cwd)
    if (looseOid !== '') return looseOid
    try {
        const { stdout } = await execFileAsync(
            'git',
            ['-c', 'core.fsmonitor=false', '--no-optional-locks', 'rev-parse', '--verify', 'HEAD'],
            {
                cwd,
                encoding: 'utf-8',
                windowsHide: true,
                timeout: 3000,
                env: buildGitEnv(ceilingDir),
            }
        )
        const oid = stdout.trim().toLowerCase()
        return HEX_SHA_40_RE.test(oid) ? oid : ''
    } catch {
        // [BOUNDARY] Best-effort cache-key probe returns '' on unborn HEAD or non-git directories.
        return ''
    }
}

async function readGitAncestryCommitsAsync(
    cwd: string,
    maxCommits: number,
    ceilingDir?: string
): Promise<CachedCommitsEntry> {
    // [INVARIANT] Use '--first-parent -m' (not '--no-merges') so merge-commit HEADs on main resolve
    // with linear first-parent file/rename diffs, and sanitize ambient GIT_* env overrides.
    const gitArgs = [
        '--no-optional-locks',
        'log',
        '--first-parent',
        '-m',
        '-M',
        '--name-status',
        '-z',
        `--format=${RECORD_SEPARATOR}%H${FIELD_SEPARATOR}%s`,
        '-n',
        String(maxCommits),
        'HEAD',
    ]
    const sanitizedSpawn = createSanitizedGitSpawn(ceilingDir)
    const commits: AncestryCommitRecord[] = []
    for await (const record of streamGitRecords(
        gitArgs,
        cwd,
        undefined,
        undefined,
        RECORD_SEPARATOR,
        sanitizedSpawn
    )) {
        const nlIdx = record.indexOf('\n')
        const header = (nlIdx === -1 ? record : record.slice(0, nlIdx)).replaceAll('\0', '')
        const sepIdx = header.indexOf(FIELD_SEPARATOR)
        const sha = (sepIdx === -1 ? header : header.slice(0, sepIdx)).trim().toLowerCase()
        if (!HEX_SHA_40_RE.test(sha)) continue
        const rawSubject = sepIdx === -1 ? '' : header.slice(sepIdx + 1)
        const nonSemantic = isNonSemanticCommitSubject(rawSubject)
        const parsedFiles =
            nlIdx === -1
                ? { files: Object.freeze([] as AncestryCommitFileEntry[]), isFilesTruncated: false }
                : parseNameStatusTokens(record.slice(nlIdx + 1))
        const subject = parsedFiles.isFilesTruncated ? detachString(rawSubject) : rawSubject
        commits.push(
            Object.freeze({
                sha: parsedFiles.isFilesTruncated ? detachString(sha) : sha,
                subject,
                nonSemantic,
                files: parsedFiles.files,
                isFilesTruncated: parsedFiles.isFilesTruncated,
            })
        )
    }
    const frozenCommits = Object.freeze(commits)
    return { commits: frozenCommits, commitShas: new Set<string>(frozenCommits.map((c) => c.sha)) }
}

function loadCoalescedCommitsAsync(
    cwd: string,
    maxCommits: number,
    commitsKey: string,
    ceilingDir?: string
): Promise<CachedCommitsEntry> {
    if (commitsKey === '') return readGitAncestryCommitsAsync(cwd, maxCommits, ceilingDir)
    const inflight = INFLIGHT_COMMITS_READS.get(commitsKey)
    if (inflight !== undefined) return inflight
    const promise = readGitAncestryCommitsAsync(cwd, maxCommits, ceilingDir).finally(() => {
        INFLIGHT_COMMITS_READS.delete(commitsKey)
    })
    INFLIGHT_COMMITS_READS.set(commitsKey, promise)
    return promise
}

async function resolveCommitsAndHeadTreeAsync(
    cwd: string,
    normalizedRoot: string,
    fastHead: string,
    maxCommits: number,
    ceilingDir?: string
): Promise<{
    entry: CachedCommitsEntry
    preloadedFastHeadTree: ReadonlySet<string> | undefined
}> {
    const commitsKey = fastHead !== '' ? `${normalizedRoot}\0${fastHead}\0${String(maxCommits)}` : ''
    const hit = commitsKey !== '' ? getBoundedLru(IMMUTABLE_COMMITS_CACHE, commitsKey) : undefined
    if (hit !== undefined) return { entry: hit, preloadedFastHeadTree: undefined }
    const [commitsSettled, headTreeSettled] = await Promise.allSettled([
        loadCoalescedCommitsAsync(cwd, maxCommits, commitsKey, ceilingDir),
        fastHead !== ''
            ? readGitTreeFilesAtShaAsync(cwd, fastHead, ceilingDir)
            : Promise.resolve(undefined),
    ])
    if (commitsSettled.status === 'rejected') {
        throw toError(commitsSettled.reason)
    }
    const entry = commitsSettled.value
    const actualHead = entry.commits[0]?.sha
    if (actualHead !== undefined) {
        setBoundedLru(
            IMMUTABLE_COMMITS_CACHE,
            MAX_COMMITS_CACHE_ENTRIES,
            `${normalizedRoot}\0${actualHead}\0${String(maxCommits)}`,
            entry
        )
    }
    if (headTreeSettled.status === 'fulfilled') {
        return { entry, preloadedFastHeadTree: headTreeSettled.value }
    }
    if (actualHead === fastHead) {
        throw toError(headTreeSettled.reason)
    }
    return { entry, preloadedFastHeadTree: undefined }
}

function resolveNarrowTargetPaths(
    headTree: ReadonlySet<string>,
    queryPaths: readonly string[]
): string[] {
    const matched = new Set<string>()
    const prefixSet = new Set<string>()
    for (const qp of queryPaths) {
        if (headTree.has(qp)) matched.add(qp)
        else prefixSet.add(qp)
    }
    if (prefixSet.size > 0) {
        matchDirectoryPrefixes(headTree, prefixSet, matched)
    }
    return Array.from(matched)
}

function collectNarrowTrackedPaths(
    commits: readonly AncestryCommitRecord[],
    targetPaths: readonly string[]
): string[] | null {
    if (targetPaths.length === 0 || targetPaths.length > 100) return null
    const tracked = new Set<string>(targetPaths)
    for (const commit of commits) {
        if (commit.isFilesTruncated) return null
        for (const f of commit.files) {
            if (f.oldFile !== undefined && tracked.has(f.file)) {
                tracked.add(f.oldFile)
                if (tracked.size > 250) return null
            }
        }
    }
    return Array.from(tracked)
}

async function populateSnapshotTreesAsync(
    cwd: string,
    headSha: string | null,
    commits: readonly AncestryCommitRecord[],
    coldShas: readonly string[],
    treeBySha: Map<string, ReadonlySet<string>>,
    queryPaths?: readonly string[],
    ceilingDir?: string
): Promise<void> {
    const narrowMode =
        queryPaths !== undefined && queryPaths.length > 0 && !queryPaths.includes('*')
    if (narrowMode && headSha !== null && !treeBySha.has(headSha) && coldShas.includes(headSha)) {
        treeBySha.set(headSha, await readGitTreeFilesAtShaAsync(cwd, headSha, ceilingDir))
    }
    const remainingColdShas = coldShas.filter((sha) => !treeBySha.has(sha))
    if (narrowMode && headSha !== null && remainingColdShas.length > 0) {
        const headTree = treeBySha.get(headSha)
        const trackedPaths =
            headTree !== undefined
                ? collectNarrowTrackedPaths(commits, resolveNarrowTargetPaths(headTree, queryPaths))
                : null
        const batchRes =
            trackedPaths !== null
                ? await checkGitTreeEntriesBatchAsync(cwd, remainingColdShas, trackedPaths, ceilingDir)
                : null
        if (batchRes !== null) {
            for (const [sha, files] of batchRes) treeBySha.set(sha, files)
            return
        }
    }
    await populateTreeBatchesAsync(cwd, remainingColdShas, 0, treeBySha, ceilingDir)
}

// [INVARIANT] Short-circuits `git log` on 0-run repos with resolved loose/packed HEAD;
// `resolveCommitsAndHeadTreeAsync` checks `actualHead === fastHead` when `headTreeSettled` rejects.
export async function buildGitAncestrySnapshotAsync(
    cwd: string,
    runs: readonly AuditRunRecord[],
    maxCommits = AUDIT_ANCESTRY_COMMIT_WINDOW,
    queryPaths?: readonly string[],
    ceilingDir?: string
): Promise<GitAncestrySnapshot> {
    assertNonBlankCwd(cwd)
    if (!Number.isSafeInteger(maxCommits) || maxCommits < 1) {
        throw new ValidationError('maxCommits must be a positive safe integer.')
    }
    const normalizedRoot = normalizeCacheRoot(cwd)
    const fastHead = await readLooseGitHeadOidAsync(cwd)
    if (runs.length === 0 && fastHead !== '') {
        const headTree = await readGitTreeFilesAtShaAsync(cwd, fastHead, ceilingDir)
        return {
            headSha: fastHead,
            commits: Object.freeze([]),
            headTreeFiles: headTree,
            treeBySha: new Map([[fastHead, headTree]]),
        }
    }

    const { entry, preloadedFastHeadTree } = await resolveCommitsAndHeadTreeAsync(
        cwd,
        normalizedRoot,
        fastHead,
        maxCommits,
        ceilingDir
    )
    const { commits, commitShas } = entry
    const headSha = commits[0]?.sha ?? null
    const distinctShas = new Set<string>()
    if (headSha !== null) distinctShas.add(headSha)
    for (const r of runs) {
        const lower = r.headSha.trim().toLowerCase()
        if (!HEX_SHA_7_40_RE.test(lower)) continue
        if (lower.length === 40) {
            if (commitShas.has(lower)) distinctShas.add(lower)
        } else {
            const matched = commits.find((c) => c.sha.startsWith(lower))
            if (matched !== undefined) distinctShas.add(matched.sha)
        }
    }

    const treeBySha = new Map<string, ReadonlySet<string>>()
    if (fastHead !== '' && preloadedFastHeadTree !== undefined && distinctShas.has(fastHead)) {
        treeBySha.set(fastHead, preloadedFastHeadTree)
    }
    const coldShas: string[] = []
    for (const sha of distinctShas) {
        if (treeBySha.has(sha)) continue
        const warmTree = getBoundedLru(IMMUTABLE_TREE_CACHE, `${normalizedRoot}\0${sha}`)
        if (warmTree !== undefined) {
            treeBySha.set(sha, warmTree)
        } else {
            coldShas.push(sha)
        }
    }
    await populateSnapshotTreesAsync(
        cwd,
        headSha,
        commits,
        coldShas,
        treeBySha,
        queryPaths,
        ceilingDir
    )
    return {
        headSha,
        commits,
        headTreeFiles: (headSha !== null ? treeBySha.get(headSha) : undefined) ?? new Set<string>(),
        treeBySha,
    }
}
