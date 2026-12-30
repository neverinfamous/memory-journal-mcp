/**
 * Repo Map — Safe Async Subpath Resolution, File Reader & Code-Map Detector
 *
 * [INTENT] Provides symlink-free subpath resolution, bounded non-blocking file reads,
 * and `code-map.md` section discovery for `memory://repo-map/{+repo}`.
 * [BOUNDARY] Re-checks `isSecretFileName` and `hasRestrictedSegments` after `realpath`
 * before `O_NOFOLLOW` open (`lstat` complements `O_NOFOLLOW`, which is a no-op on `win32`).
 */

import * as fs from 'node:fs'
import * as path from 'node:path'

import { logger } from '../../../utils/logger.js'
import { readAllBytesBounded } from '../../../utils/path-safety-async.js'
import { sanitizeDisplayIdentifier } from '../fencing-helpers.js'
import {
    hasRestrictedSegments,
    isPathContained,
    isSecretFileName,
    isVerifiedDirContainedAsync,
    parseCodeMapSummaryContent,
    validateRelativeSegments,
    verifyContainedUnrestrictedDirAsync,
    verifyPrefixSegmentsAsync,
} from './scanner.js'
import { CODE_MAP_CANDIDATES, type CodeMapSummary } from './types.js'

export async function resolveSafeSubpathAsync(
    canonicalRoot: string,
    rawSubpath: string | undefined
): Promise<{ ok: true; targetDir: string; relPosix: string } | { ok: false; error: string }> {
    const parsed = validateRelativeSegments(rawSubpath)
    if (parsed.kind === 'root') {
        return { ok: true, targetDir: canonicalRoot, relPosix: '' }
    }
    if (parsed.kind === 'error') {
        return { ok: false, error: parsed.error }
    }
    const candidate = path.resolve(canonicalRoot, ...parsed.segments)
    try {
        const allDirs = await verifyPrefixSegmentsAsync(canonicalRoot, parsed.segments)
        if (!allDirs) {
            return { ok: false, error: 'Requested subpath is not a regular directory.' }
        }
        const realCandidate = await fs.promises.realpath(candidate)
        if (!isPathContained(canonicalRoot, realCandidate)) {
            return { ok: false, error: 'Requested subpath escapes repository root.' }
        }
        const resolvedRel = path.relative(canonicalRoot, realCandidate).replace(/\\/g, '/')
        if (resolvedRel !== '' && hasRestrictedSegments(resolvedRel.split('/'))) {
            return {
                ok: false,
                error: 'Requested subpath targets an ignored or restricted directory.',
            }
        }
        return {
            ok: true,
            targetDir: realCandidate,
            relPosix: resolvedRel !== '' ? resolvedRel : parsed.segments.join('/'),
        }
    } catch {
        return {
            ok: false,
            error: `Requested subpath '${sanitizeDisplayIdentifier(parsed.normalized, 64)}' does not exist.`,
        }
    }
}

/**
 * Safely read at most `maxBytes` asynchronously from a non-symlink regular file within `canonicalRoot`.
 * [BOUNDARY] Re-checks `isSecretFileName` and `hasRestrictedSegments` after `realpath` before `O_NOFOLLOW` open
 * to block symlink-to-secret/ignored-dir escapes (`lstat` complements `O_NOFOLLOW`, which is a no-op on `win32`).
 */
export async function readSmallRegularFileAsync(
    canonicalRoot: string,
    filePath: string,
    maxBytes: number,
    verifiedDirs?: Map<string, Promise<boolean>>
): Promise<string | null> {
    try {
        if (!isPathContained(canonicalRoot, filePath) || isSecretFileName(path.basename(filePath))) {
            return null
        }
        const lstat = await fs.promises.lstat(filePath)
        if (lstat.isSymbolicLink() || !lstat.isFile()) return null
        const parentDir = path.dirname(filePath)
        const dirOk =
            verifiedDirs !== undefined
                ? await isVerifiedDirContainedAsync(canonicalRoot, parentDir, verifiedDirs)
                : await verifyContainedUnrestrictedDirAsync(canonicalRoot, parentDir)
        if (!dirOk) return null
        const realFile = await fs.promises.realpath(filePath)
        if (
            !isPathContained(canonicalRoot, realFile) ||
            isSecretFileName(path.basename(realFile))
        ) {
            return null
        }
        const relReal = path.relative(canonicalRoot, realFile).replace(/\\/g, '/')
        if (relReal === '') return null
        const dirSegments = relReal.split('/').slice(0, -1)
        if (dirSegments.length > 0 && hasRestrictedSegments(dirSegments)) {
            return null
        }
        const openTarget = realFile
        const noFollow = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0
        const handle = await fs.promises.open(openTarget, fs.constants.O_RDONLY | noFollow)
        try {
            const stat = await handle.stat()
            if (!stat.isFile()) return null
            if (Number.isNaN(maxBytes) || maxBytes <= 0) return ''
            const readLen = Math.min(stat.size, maxBytes)
            if (readLen <= 0) return ''
            const buf = await readAllBytesBounded(handle, readLen)
            return buf.toString('utf8')
        } finally {
            await handle.close()
        }
    } catch (err: unknown) {
        const code = err instanceof Error && 'code' in err ? String(err.code) : ''
        if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'ELOOP') {
            logger.debug('Repo-map file read failed', {
                module: 'RepoMap',
                file: path.basename(filePath),
                code,
            })
        }
        return null
    }
}

export async function detectCodeMapSummaryAsync(
    canonicalRoot: string
): Promise<CodeMapSummary | null> {
    const verifiedDirs = new Map<string, Promise<boolean>>()
    const results = await Promise.all(
        CODE_MAP_CANDIDATES.map(async (relPath) => {
            const fullPath = path.join(canonicalRoot, ...relPath.split('/'))
            const content = await readSmallRegularFileAsync(
                canonicalRoot,
                fullPath,
                65_536,
                verifiedDirs
            )
            return content !== null ? parseCodeMapSummaryContent(relPath, content) : null
        })
    )
    return results.find((entry) => entry !== null) ?? null
}
