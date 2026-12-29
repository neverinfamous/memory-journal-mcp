/**
 * [INTENT] Pure LRU, path/ref validation, loose/packed HEAD resolution, name-status
 * token parsing, and sanitized `spawn` proxy helpers for `audit-trust-git.ts`.
 * [INVARIANT] `.git/` HEAD/ref probes execute without subprocesses through
 * `readContainedBoundedFileAsync` (`O_NOFOLLOW` + `realpath` + byte caps); only
 * `checkGitTreeEntriesBatchAsync` spawns bounded `git --no-optional-locks cat-file --batch-check`.
 */
import { spawn } from 'node:child_process'
import * as path from 'node:path'
import { readContainedBoundedFileAsync } from '../resources/core/briefing/system-section-helpers.js'
import { ValidationError } from '../../types/errors.js'
import { isWinReservedDeviceName } from '../../utils/path-safety.js'
import { getSanitizedGitEnv } from './git-workdir.js'

const MAX_FILES_PER_COMMIT = 500
const PACKED_REFS_MAX_BYTES = 65_536
const RENAME_OR_COPY_STATUS_RE = /^[RC]\d*$/
export const HEX_SHA_7_40_RE = /^[0-9a-f]{7,40}$/i
export const HEX_SHA_40_RE = /^[0-9a-f]{40}$/

export interface AncestryCommitFileEntry {
    readonly file: string
    readonly oldFile?: string | undefined
}

export function toError(reason: unknown): Error {
    if (reason instanceof Error) return reason
    if (typeof reason === 'string' || typeof reason === 'number' || typeof reason === 'boolean') {
        return new Error(String(reason))
    }
    return new Error('Git subprocess failed')
}

export function assertNonBlankCwd(cwd: string): void {
    if (cwd.trim() === '') {
        throw new ValidationError('Git working directory cwd must not be empty.')
    }
}

export function normalizeCacheRoot(cwd: string): string {
    const resolved = path.resolve(cwd)
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

export function detachString(value: string): string {
    return Buffer.from(value, 'utf-8').toString('utf-8')
}

export function getBoundedLru<V extends object | string>(
    cache: Map<string, V>,
    key: string
): V | undefined {
    const hit = cache.get(key)
    if (hit !== undefined) {
        cache.delete(key)
        cache.set(key, hit)
    }
    return hit
}

export function setBoundedLru<V extends object | string>(
    cache: Map<string, V>,
    maxEntries: number,
    key: string,
    value: V
): void {
    if (maxEntries <= 0) return
    if (cache.has(key)) {
        cache.delete(key)
    } else if (cache.size >= maxEntries) {
        const oldest = cache.keys().next().value
        if (oldest !== undefined) cache.delete(oldest)
    }
    cache.set(key, value)
}

export function parseNameStatusTokens(filesBlock: string): {
    files: readonly AncestryCommitFileEntry[]
    isFilesTruncated: boolean
} {
    const rawFiles: AncestryCommitFileEntry[] = []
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
        if (rawFiles.length >= MAX_FILES_PER_COMMIT) {
            isFilesTruncated = true
            break
        }
        rawFiles.push(
            Object.freeze(oldFile !== undefined && oldFile !== '' ? { file, oldFile } : { file })
        )
    }
    if (!isFilesTruncated) return { files: Object.freeze(rawFiles), isFilesTruncated: false }
    // [INVARIANT] Detach V8 SlicedStrings from truncated oversized commit records before LRU caching.
    const detached = rawFiles.map((entry) =>
        Object.freeze(
            entry.oldFile !== undefined
                ? { file: detachString(entry.file), oldFile: detachString(entry.oldFile) }
                : { file: detachString(entry.file) }
        )
    )
    return { files: Object.freeze(detached), isFilesTruncated: true }
}

function hasUnsafeRefChar(segment: string): boolean {
    for (let i = 0; i < segment.length; i++) {
        const code = segment.charCodeAt(i)
        if (code <= 0x1f || code === 0x7f || code === 0x5c || code === 0x3a) return true
    }
    return false
}

function parseSafeBranchRefSegments(refRel: string): string[] | null {
    if (
        !refRel.startsWith('refs/heads/') ||
        refRel.length <= 'refs/heads/'.length ||
        refRel.length > 240
    ) {
        return null
    }
    const segs = refRel.split('/')
    for (const seg of segs) {
        if (
            seg.length === 0 ||
            seg === '.' ||
            seg === '..' ||
            seg.endsWith('.lock') ||
            seg.endsWith('.') ||
            seg.endsWith(' ') ||
            hasUnsafeRefChar(seg) ||
            isWinReservedDeviceName(seg)
        ) {
            return null
        }
    }
    return segs
}

function lookupPackedRefOid(packedContent: string, refRel: string, mayBeTruncated = false): string {
    let idx = 0
    while (idx < packedContent.length) {
        const nlIdx = packedContent.indexOf('\n', idx)
        if (nlIdx === -1 && mayBeTruncated) break
        const rawLine = nlIdx === -1 ? packedContent.slice(idx) : packedContent.slice(idx, nlIdx)
        idx = nlIdx === -1 ? packedContent.length : nlIdx + 1
        const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
        if (line.length < 42 || line.startsWith('#') || line.startsWith('^') || line[40] !== ' ') {
            continue
        }
        if (line.slice(41) !== refRel) continue
        const oid = line.slice(0, 40).toLowerCase()
        return HEX_SHA_40_RE.test(oid) ? oid : ''
    }
    return ''
}

// [INVARIANT] Pure bounded `.git/HEAD` + loose/packed branch-ref probe (zero subprocess spawns);
// returns `''` on non-branch symrefs or `.git` pointer files so callers fall back cleanly to `git`.
export async function readLooseGitHeadOidAsync(cwd: string): Promise<string> {
    if (cwd.trim() === '') return ''
    // [BOUNDARY] Catch non-ENOENT fs probe errors (ELOOP/EBUSY/EPERM/EACCES during concurrent git writes)
    // so all callers fall back cleanly to `git` instead of throwing raw filesystem errors.
    try {
        const headContent = await readContainedBoundedFileAsync(cwd, ['.git', 'HEAD'], 256, 'exact')
        if (headContent === null) return ''
        const headRaw = headContent.trim()
        const lowerHead = headRaw.toLowerCase()
        if (HEX_SHA_40_RE.test(lowerHead)) return lowerHead
        if (!headRaw.startsWith('ref:')) return ''
        const refRel = headRaw.slice('ref:'.length).trim()
        const refSegs = parseSafeBranchRefSegments(refRel)
        if (refSegs === null) return ''
        const refContent = await readContainedBoundedFileAsync(cwd, ['.git', ...refSegs], 128, 'exact')
        if (refContent !== null) {
            const refOid = refContent.trim().toLowerCase()
            return HEX_SHA_40_RE.test(refOid) ? refOid : ''
        }
        const packed = await readContainedBoundedFileAsync(
            cwd,
            ['.git', 'packed-refs'],
            PACKED_REFS_MAX_BYTES,
            'prefix'
        )
        const mayBeTruncated = packed !== null && Buffer.byteLength(packed, 'utf8') >= PACKED_REFS_MAX_BYTES
        return packed !== null ? lookupPackedRefOid(packed, refRel, mayBeTruncated) : ''
    } catch {
        return ''
    }
}

// [BOUNDARY] Proxy wrapper injecting `getSanitizedGitEnv()` (plus optional `GIT_CEILING_DIRECTORIES` and
// `-c core.fsmonitor=false`) into vendored `streamGitRecords` across 2- and 3-arg `spawn` overloads.
export function createSanitizedGitSpawn(ceilingDir?: string): typeof spawn {
    const baseEnv = getSanitizedGitEnv()
    const sanitizedEnv =
        ceilingDir !== undefined && ceilingDir.length > 0
            ? { ...baseEnv, GIT_CEILING_DIRECTORIES: ceilingDir }
            : baseEnv
    return new Proxy(spawn, {
        apply(target, _thisArg, argArray: unknown[]) {
            const cmd = typeof argArray[0] === 'string' ? argArray[0] : 'git'
            const second = argArray[1]
            const rawArgs: readonly string[] = Array.isArray(second)
                ? second.filter((a): a is string => typeof a === 'string')
                : []
            const spawnArgs: readonly string[] = ['-c', 'core.fsmonitor=false', ...rawArgs]
            const rawOpts = Array.isArray(second) ? argArray[2] : second
            const mergedOpts =
                typeof rawOpts === 'object' && rawOpts !== null
                    ? { ...rawOpts, env: sanitizedEnv }
                    : { env: sanitizedEnv }
            return target(cmd, spawnArgs, mergedOpts)
        },
    })
}

const CAT_FILE_VALID_TYPES = new Set(['blob', 'commit'])

const MAX_CAT_FILE_STDOUT_BYTES = 4 * 1024 * 1024

function parseCatFileTreeCheckOutput(
    chunks: readonly Buffer[],
    shas: readonly string[],
    paths: readonly string[]
): Map<string, Set<string>> | null {
    const lines = Buffer.concat(chunks).toString('utf-8').split(/\r?\n/)
    if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
    if (lines.length !== shas.length * paths.length) return null
    const result = new Map<string, Set<string>>()
    let idx = 0
    for (const sha of shas) {
        const hitSet = new Set<string>()
        result.set(sha, hitSet)
        for (const p of paths) {
            const out = lines[idx++]?.trim()
            if (out !== undefined && CAT_FILE_VALID_TYPES.has(out)) {
                hitSet.add(p)
            }
        }
    }
    return result
}

/**
 * [INVARIANT] Batch-probe `(sha, path)` membership in a single `git cat-file --batch-check`
 * subprocess so narrow `queryPaths` probes avoid `O(distinctShas)` full-tree `ls-tree` spawns.
 * Whitespace or NUL paths return `null` to fall back to `ls-tree -z` because `cat-file --batch-check`
 * (without `-Z`) splits stdin lines on ASCII whitespace even when `%(rest)` is omitted.
 */
export function checkGitTreeEntriesBatchAsync(
    cwd: string,
    shas: readonly string[],
    paths: readonly string[],
    ceilingDir?: string
): Promise<Map<string, Set<string>> | null> {
    if (cwd.trim() === '') return Promise.resolve(null)
    if (shas.length === 0 || paths.length === 0) return Promise.resolve(new Map())
    for (const sha of shas) {
        if (!HEX_SHA_40_RE.test(sha)) return Promise.resolve(null)
    }
    for (const p of paths) {
        if (/[\s\0]/.test(p)) return Promise.resolve(null)
    }
    const stdinLines: string[] = []
    for (const sha of shas) {
        for (const p of paths) {
            stdinLines.push(`${sha}:${p}\n`)
        }
    }
    const env =
        ceilingDir !== undefined && ceilingDir !== ''
            ? { ...getSanitizedGitEnv(), GIT_CEILING_DIRECTORIES: ceilingDir }
            : getSanitizedGitEnv()
    return new Promise((resolve) => {
        const child = spawn(
            'git',
            ['-c', 'core.fsmonitor=false', '--no-optional-locks', 'cat-file', '--batch-check=%(objecttype)'],
            {
                cwd,
                windowsHide: true,
                env,
                stdio: ['pipe', 'pipe', 'ignore'],
            }
        )
        const chunks: Buffer[] = []
        let settled = false
        const finish = (val: Map<string, Set<string>> | null): void => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            resolve(val)
        }
        const timer = setTimeout(() => {
            child.kill()
            finish(null)
        }, 8000)
        timer.unref()
        let stdoutBytes = 0
        child.stdout.on('data', (chunk: Buffer) => {
            if (settled) return
            stdoutBytes += chunk.length
            if (stdoutBytes > MAX_CAT_FILE_STDOUT_BYTES) {
                child.kill()
                finish(null)
                return
            }
            chunks.push(chunk)
        })
        child.stdout.on('error', () => {
            child.kill()
            finish(null)
        })
        child.on('error', () => {
            finish(null)
        })
        child.on('close', (code) => {
            finish(code === 0 ? parseCatFileTreeCheckOutput(chunks, shas, paths) : null)
        })
        child.stdin.on('error', () => {
            child.kill()
            finish(null)
        })
        child.stdin.end(stdinLines.join(''), 'utf-8')
    })
}
