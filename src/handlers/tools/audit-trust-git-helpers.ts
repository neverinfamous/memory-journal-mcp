/**
 * [INTENT] Pure LRU, path/ref validation, loose/packed HEAD resolution, name-status
 * token parsing, and sanitized `spawn` proxy helpers for `audit-trust-git.ts`.
 * [INVARIANT] Zero subprocess spawns occur in this leaf module; all `.git/` probes
 * execute through `readContainedBoundedFileAsync` (`O_NOFOLLOW` + `realpath` + byte caps).
 */
import { spawn } from 'node:child_process'
import * as path from 'node:path'
import { readContainedBoundedFileAsync } from '../resources/core/briefing/system-section-helpers.js'
import { ValidationError } from '../../types/errors.js'
import { getSanitizedGitEnv } from './git-workdir.js'

const MAX_FILES_PER_COMMIT = 500
const PACKED_REFS_MAX_BYTES = 65_536
const RENAME_OR_COPY_STATUS_RE = /^[RC]\d*$/
export const HEX_SHA_7_40_RE = /^[0-9a-f]{7,40}$/i
export const HEX_SHA_40_RE = /^[0-9a-f]{40}$/
const WIN32_RESERVED_DEVICE_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i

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
            WIN32_RESERVED_DEVICE_RE.test(seg)
        ) {
            return null
        }
    }
    return segs
}

function lookupPackedRefOid(packedContent: string, refRel: string): string {
    let idx = 0
    while (idx < packedContent.length) {
        const nlIdx = packedContent.indexOf('\n', idx)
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
    const refOid = (refContent ?? '').trim().toLowerCase()
    if (HEX_SHA_40_RE.test(refOid)) return refOid
    const packed = await readContainedBoundedFileAsync(
        cwd,
        ['.git', 'packed-refs'],
        PACKED_REFS_MAX_BYTES,
        'prefix'
    )
    return packed !== null ? lookupPackedRefOid(packed, refRel) : ''
}

// [BOUNDARY] Proxy wrapper injecting `getSanitizedGitEnv()` into vendored `streamGitRecords` across 2- and 3-arg `spawn` overloads.
export function createSanitizedGitSpawn(): typeof spawn {
    const sanitizedEnv = getSanitizedGitEnv()
    return new Proxy(spawn, {
        apply(target, _thisArg, argArray: unknown[]) {
            const cmd = typeof argArray[0] === 'string' ? argArray[0] : 'git'
            const second = argArray[1]
            const spawnArgs: readonly string[] = Array.isArray(second)
                ? second.filter((a): a is string => typeof a === 'string')
                : []
            const rawOpts = Array.isArray(second) ? argArray[2] : second
            const mergedOpts =
                typeof rawOpts === 'object' && rawOpts !== null
                    ? { ...rawOpts, env: sanitizedEnv }
                    : { env: sanitizedEnv }
            return target(cmd, spawnArgs, mergedOpts)
        },
    })
}
