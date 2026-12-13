import { execFile, spawn } from 'node:child_process'
import * as path from 'node:path'
import { promisify } from 'node:util'
import type { AuditRunRecord } from '../../database/core/audit-runs-interfaces.js'
import { readContainedBoundedFileAsync } from '../resources/core/briefing/system-section-helpers.js'
import { ValidationError } from '../../types/errors.js'
import {
    FIELD_SEPARATOR,
    RECORD_SEPARATOR,
    streamGitRecords,
} from '../../vendor/lib-git-history/git-runner.js'
import { isNonSemanticCommitSubject } from './git-staleness-noise.js'
import { getSanitizedGitEnv } from './git-workdir.js'

const execFileAsync = promisify(execFile)

export const AUDIT_ANCESTRY_COMMIT_WINDOW = 501
const MAX_FILES_PER_COMMIT = 500
const MAX_TREE_CACHE_ENTRIES = 64
const MAX_CONCURRENT_GIT_TREES = 8
const RENAME_OR_COPY_STATUS_RE = /^[RC]\d*$/
const HEX_SHA_7_40_RE = /^[0-9a-f]{7,40}$/i
const HEX_SHA_40_RE = /^[0-9a-f]{40}$/

export interface AncestryCommitRecord {
    sha: string
    subject: string
    nonSemantic: boolean
    files: { file: string; oldFile?: string | undefined }[]
    isFilesTruncated: boolean
}

export interface GitAncestrySnapshot {
    headSha: string | null
    commits: AncestryCommitRecord[]
    headTreeFiles: ReadonlySet<string>
    treeBySha: ReadonlyMap<string, ReadonlySet<string>>
}

const IMMUTABLE_TREE_CACHE = new Map<string, ReadonlySet<string>>()
const INFLIGHT_TREE_READS = new Map<string, Promise<ReadonlySet<string> | null>>()

function parseNameStatusTokens(filesBlock: string): {
    files: { file: string; oldFile?: string | undefined }[]
    isFilesTruncated: boolean
} {
    const files: { file: string; oldFile?: string | undefined }[] = []
    let isFilesTruncated = false
    let idx = 0
    while (idx < filesBlock.length) {
        const nulIdx = filesBlock.indexOf('\0', idx)
        const end = nulIdx === -1 ? filesBlock.length : nulIdx
        const status = filesBlock.slice(idx, end).trim()
        idx = nulIdx === -1 ? filesBlock.length : nulIdx + 1
        if (status === '') continue
        let oldFile: string | undefined
        if (RENAME_OR_COPY_STATUS_RE.test(status)) {
            if (idx >= filesBlock.length) break
            const oldNul = filesBlock.indexOf('\0', idx)
            const oldEnd = oldNul === -1 ? filesBlock.length : oldNul
            oldFile = filesBlock.slice(idx, oldEnd)
            idx = oldNul === -1 ? filesBlock.length : oldNul + 1
        }
        if (idx >= filesBlock.length) break
        const fileNul = filesBlock.indexOf('\0', idx)
        const fileEnd = fileNul === -1 ? filesBlock.length : fileNul
        const file = filesBlock.slice(idx, fileEnd)
        idx = fileNul === -1 ? filesBlock.length : fileNul + 1
        if (file === '') continue
        if (files.length >= MAX_FILES_PER_COMMIT) {
            isFilesTruncated = true
            break
        }
        files.push(oldFile !== undefined && oldFile !== '' ? { file, oldFile } : { file })
    }
    return { files, isFilesTruncated }
}

export async function verifyGitCommitShaAsync(cwd: string, rawSha: string): Promise<string> {
    const trimmed = rawSha.trim()
    if (!HEX_SHA_7_40_RE.test(trimmed)) {
        throw new ValidationError('head_sha must be a 7..40 character hexadecimal Git commit SHA.')
    }
    try {
        const { stdout } = await execFileAsync(
            'git',
            ['--no-optional-locks', 'rev-parse', '--verify', `${trimmed}^{commit}`],
            {
                cwd,
                encoding: 'utf-8',
                windowsHide: true,
                timeout: 5000,
                env: getSanitizedGitEnv(),
            }
        )
        const canonical = stdout.trim().toLowerCase()
        if (!HEX_SHA_40_RE.test(canonical)) {
            throw new ValidationError(`Commit head_sha '${trimmed}' did not resolve to a valid commit SHA.`)
        }
        return canonical
    } catch (err) {
        if (err instanceof ValidationError) throw err
        throw new ValidationError(
            `Commit head_sha '${trimmed}' was not found in the registered git repository.`
        )
    }
}

function setImmutableTreeCache(cacheKey: string, value: ReadonlySet<string>): void {
    if (IMMUTABLE_TREE_CACHE.size >= MAX_TREE_CACHE_ENTRIES) {
        const oldest = IMMUTABLE_TREE_CACHE.keys().next().value
        if (oldest !== undefined) IMMUTABLE_TREE_CACHE.delete(oldest)
    }
    IMMUTABLE_TREE_CACHE.set(cacheKey, value)
}

async function readGitTreeFilesAtShaAsync(
    cwd: string,
    sha: string
): Promise<ReadonlySet<string> | null> {
    const normalizedRoot = path.resolve(cwd)
    const isFullSha = HEX_SHA_40_RE.test(sha)
    const cacheKey = `${normalizedRoot}\0${sha}`
    if (isFullSha) {
        const hit = IMMUTABLE_TREE_CACHE.get(cacheKey)
        if (hit !== undefined) {
            IMMUTABLE_TREE_CACHE.delete(cacheKey)
            IMMUTABLE_TREE_CACHE.set(cacheKey, hit)
            return hit
        }
    }
    const inflight = INFLIGHT_TREE_READS.get(cacheKey)
    if (inflight !== undefined) return inflight
    const promise = (async (): Promise<ReadonlySet<string> | null> => {
        try {
            const { stdout } = await execFileAsync(
                'git',
                ['--no-optional-locks', 'ls-tree', '-r', '--name-only', '-z', sha],
                {
                    cwd,
                    encoding: 'utf-8',
                    windowsHide: true,
                    timeout: 8000,
                    maxBuffer: 16 * 1024 * 1024,
                    env: getSanitizedGitEnv(),
                }
            )
            const files = new Set<string>(stdout.split('\0').filter((s) => s !== ''))
            if (isFullSha) setImmutableTreeCache(cacheKey, files)
            return files
        } catch {
            // [INVARIANT] Never negative-cache transient ls-tree timeouts/EAGAIN errors permanently.
            return null
        } finally {
            INFLIGHT_TREE_READS.delete(cacheKey)
        }
    })()
    INFLIGHT_TREE_READS.set(cacheKey, promise)
    return promise
}

async function populateTreeBatchesAsync(
    cwd: string,
    shaList: readonly string[],
    offset: number,
    treeBySha: Map<string, ReadonlySet<string>>
): Promise<void> {
    if (offset >= shaList.length) return
    const chunk = shaList.slice(offset, offset + MAX_CONCURRENT_GIT_TREES)
    const settled = await Promise.allSettled(chunk.map((s) => readGitTreeFilesAtShaAsync(cwd, s)))
    for (let i = 0; i < chunk.length; i++) {
        const sha = chunk[i]
        const item = settled[i]
        if (sha !== undefined && item?.status === 'fulfilled' && item.value !== null) {
            treeBySha.set(sha, item.value)
        }
    }
    await populateTreeBatchesAsync(cwd, shaList, offset + MAX_CONCURRENT_GIT_TREES, treeBySha)
}

export async function readFastGitHeadTokenAsync(cwd: string): Promise<string> {
    const headContent = await readContainedBoundedFileAsync(cwd, ['.git', 'HEAD'], 256, 'exact')
    if (headContent !== null) {
        const headRaw = headContent.trim()
        if (HEX_SHA_40_RE.test(headRaw.toLowerCase())) {
            return headRaw.toLowerCase()
        }
        if (headRaw.startsWith('ref:')) {
            const refRel = headRaw.slice('ref:'.length).trim()
            const refSegs = refRel.split('/').filter((s) => s !== '')
            if (
                refSegs.length > 0 &&
                !refSegs.some((s) => s === '.' || s === '..' || s.includes('\\'))
            ) {
                const refContent = await readContainedBoundedFileAsync(
                    cwd,
                    ['.git', ...refSegs],
                    128,
                    'exact'
                )
                const refOid = (refContent ?? '').trim().toLowerCase()
                if (HEX_SHA_40_RE.test(refOid)) return refOid
            }
        }
    }
    try {
        const { stdout } = await execFileAsync(
            'git',
            ['--no-optional-locks', 'rev-parse', '--verify', 'HEAD'],
            {
                cwd,
                encoding: 'utf-8',
                windowsHide: true,
                timeout: 3000,
                env: getSanitizedGitEnv(),
            }
        )
        const oid = stdout.trim().toLowerCase()
        return HEX_SHA_40_RE.test(oid) ? oid : ''
    } catch {
        return ''
    }
}

function createSanitizedGitSpawn(): typeof spawn {
    const sanitizedEnv = getSanitizedGitEnv()
    return new Proxy(spawn, {
        apply(target, _thisArg, argArray: unknown[]) {
            const [cmd, args, opts] = argArray
            const command = typeof cmd === 'string' ? cmd : 'git'
            const spawnArgs: readonly string[] = Array.isArray(args)
                ? args.filter((a): a is string => typeof a === 'string')
                : []
            const mergedOpts =
                typeof opts === 'object' && opts !== null
                    ? { ...opts, env: sanitizedEnv }
                    : { env: sanitizedEnv }
            return target(command, spawnArgs, mergedOpts)
        },
    })
}

export async function buildGitAncestrySnapshotAsync(
    cwd: string,
    runs: readonly AuditRunRecord[],
    maxCommits = AUDIT_ANCESTRY_COMMIT_WINDOW
): Promise<GitAncestrySnapshot> {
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
    const sanitizedSpawn = createSanitizedGitSpawn()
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
        const subject = sepIdx === -1 ? '' : header.slice(sepIdx + 1)
        const nonSemantic = isNonSemanticCommitSubject(subject)
        const parsedFiles =
            nlIdx === -1
                ? { files: [], isFilesTruncated: false }
                : parseNameStatusTokens(record.slice(nlIdx + 1))
        commits.push({
            sha,
            subject,
            nonSemantic,
            files: parsedFiles.files,
            isFilesTruncated: parsedFiles.isFilesTruncated,
        })
    }

    const headSha = commits[0]?.sha ?? null
    const commitShas = new Set<string>(commits.map((c) => c.sha))
    const distinctShas = new Set<string>()
    if (headSha !== null) distinctShas.add(headSha)
    for (const r of runs) {
        const lower = r.headSha.toLowerCase()
        if (lower.length === 40) {
            if (commitShas.has(lower)) distinctShas.add(lower)
        } else {
            const matched = commits.find((c) => c.sha.startsWith(lower))
            if (matched !== undefined) distinctShas.add(matched.sha)
        }
    }

    const shaList = Array.from(distinctShas)
    const treeBySha = new Map<string, ReadonlySet<string>>()
    await populateTreeBatchesAsync(cwd, shaList, 0, treeBySha)
    for (const sha of shaList) {
        if (!treeBySha.has(sha)) {
            throw new Error(`Failed to read Git tree at commit ${sha}`)
        }
    }
    return {
        headSha,
        commits,
        headTreeFiles: (headSha !== null ? treeBySha.get(headSha) : undefined) ?? new Set<string>(),
        treeBySha,
    }
}
