/**
 * [INTENT] Directory path validation guards for registered project roots.
 * [SIDE-EFFECT] Uses synchronous `fs.lstatSync`/`fs.realpathSync.native` ancestor checks.
 * [BOUNDARY] Rejects relative paths, UNC shares, encoded/literal traversal segments,
 * filesystem roots, OS system directories, symlink/non-directory ancestors, and `allowedRoots` escapes.
 */

import fs from 'node:fs'
import path from 'node:path'
import {
    hasTrailingDotOrSpaceSegment,
    hasUnsafeAdsColon,
    hasWinReservedDeviceSegment,
} from './path-safety.js'
import { assertSafeDirectoryPath } from './security-utils.js'
import { getErrnoCode } from './type-guards.js'
import { PROJECT_KEY_CONTROL_CHAR_RE } from './workspace-registry-match.js'

const WIN_DRIVE_PATH_RE = /^[A-Za-z]:[\\/]/
const ENCODED_TRAVERSAL_RE = /%(?:2f|5c|2e|00)/i

const SYSTEM_DIR_EXACT = new Set([
    '/usr',
    '/bin',
    '/sbin',
    '/var/run',
    '/etc',
    '/proc',
    '/sys',
    '/dev',
    '/windows',
    'c:/windows',
])

const SYSTEM_DIR_PREFIXES = [
    '/bin/',
    '/sbin/',
    '/var/run/',
    '/etc/',
    '/proc/',
    '/sys/',
    '/dev/',
    '/windows/',
    'c:/windows/',
]

function selectPathModule(rawPath: string): typeof path {
    return WIN_DRIVE_PATH_RE.test(rawPath) ? path.win32 : path
}

function trimTrailingPathSeparators(value: string): string {
    let end = value.length
    while (end > 0) {
        const ch = value.charCodeAt(end - 1)
        if (ch !== 47 && ch !== 92) break
        end--
    }
    return end === value.length ? value : value.slice(0, end)
}

function trimTrailingSlashes(value: string): string {
    let end = value.length
    while (end > 0 && value.charCodeAt(end - 1) === 47) {
        end--
    }
    return end === value.length ? value : value.slice(0, end)
}

function trimTrailingDotsAndWhitespace(value: string): string {
    let end = value.length
    while (end > 0) {
        const ch = value.charAt(end - 1)
        if (ch !== '.' && ch.trim() !== '') break
        end--
    }
    return end === value.length ? value : value.slice(0, end)
}

function isSystemOrRootDirectory(
    rawInput: string,
    resolvedPath: string,
    pathMod: typeof path
): boolean {
    const parsedRoot = trimTrailingPathSeparators(pathMod.parse(resolvedPath).root).toLowerCase()
    const resolvedFolded = trimTrailingPathSeparators(resolvedPath).toLowerCase()
    if (resolvedFolded === '' || resolvedFolded === parsedRoot) {
        return true
    }

    const forwardResolved = trimTrailingSlashes(resolvedPath.replace(/\\/g, '/')).toLowerCase()
    const forwardRaw = trimTrailingSlashes(path.posix.normalize(rawInput.replace(/\\/g, '/'))).toLowerCase()
    const driveStripped = forwardResolved.replace(/^[a-z]:/, '')

    for (const candidate of [forwardResolved, forwardRaw, driveStripped]) {
        const trimmedSegs = candidate
            .split('/')
            .map((s, i) => (i === 0 && /^[a-z]:$/.test(s) ? s : trimTrailingDotsAndWhitespace(s)))
            .join('/')
        for (const variant of trimmedSegs !== candidate ? [candidate, trimmedSegs] : [candidate]) {
            if (variant === '' || SYSTEM_DIR_EXACT.has(variant)) {
                return true
            }
            if (SYSTEM_DIR_PREFIXES.some((prefix) => variant.startsWith(prefix))) {
                return true
            }
        }
    }
    return false
}

function hasUnsafeExistingAncestor(
    resolvedPath: string,
    pathMod: typeof path
): boolean {
    let current = resolvedPath
    let checkedDeepestExisting = false
    while (true) {
        try {
            const stat = fs.lstatSync(current)
            if (stat.isSymbolicLink()) return true
            if (!checkedDeepestExisting) {
                checkedDeepestExisting = true
                if (!stat.isDirectory()) return true
            }
        } catch (err: unknown) {
            if (getErrnoCode(err) !== 'ENOENT') {
                return true
            }
        }
        const parent = pathMod.dirname(current)
        if (parent === current) {
            return false
        }
        current = parent
    }
}

/**
 * Validate a project directory path: rejects relative paths, UNC shares, traversal segments,
 * filesystem roots, OS system directories, symlinks/non-directory ancestors, and `allowedRoots` escapes.
 */
export function isValidProjectPath(p: string, allowedRoots?: string[]): boolean {
    if (p === '' || PROJECT_KEY_CONTROL_CHAR_RE.test(p) || /^[\\/]{2}/.test(p.trimStart())) {
        return false
    }
    if (
        ENCODED_TRAVERSAL_RE.test(p) ||
        hasUnsafeAdsColon(p) ||
        hasWinReservedDeviceSegment(p) ||
        hasTrailingDotOrSpaceSegment(p)
    ) {
        return false
    }
    const pathMod = selectPathModule(p)
    const slashSplit = p.replace(/\\/g, '/').split('/')
    const normalizedSplit = pathMod.normalize(p).split(pathMod.sep)
    if (slashSplit.includes('..') || normalizedSplit.includes('..')) {
        return false
    }
    if (!pathMod.isAbsolute(p)) {
        return false
    }

    const resolved = pathMod.resolve(p)
    if (isSystemOrRootDirectory(p, resolved, pathMod) || hasUnsafeExistingAncestor(resolved, pathMod)) {
        return false
    }

    let decoded: string
    try {
        decoded = decodeURIComponent(p)
    } catch {
        return false
    }
    if (decoded !== p) {
        if (
            PROJECT_KEY_CONTROL_CHAR_RE.test(decoded) ||
            /^[\\/]{2}/.test(decoded.trimStart()) ||
            hasUnsafeAdsColon(decoded) ||
            hasWinReservedDeviceSegment(decoded) ||
            hasTrailingDotOrSpaceSegment(decoded) ||
            decoded.replace(/\\/g, '/').split('/').includes('..')
        ) {
            return false
        }
        const decodedPathMod = selectPathModule(decoded)
        if (decodedPathMod.normalize(decoded).split(decodedPathMod.sep).includes('..')) {
            return false
        }
        const decodedResolved = decodedPathMod.resolve(decoded)
        if (
            isSystemOrRootDirectory(decoded, decodedResolved, decodedPathMod) ||
            hasUnsafeExistingAncestor(decodedResolved, decodedPathMod)
        ) {
            return false
        }
    }

    if (allowedRoots !== undefined) {
        try {
            assertSafeDirectoryPath(p, allowedRoots)
        } catch {
            return false
        }
    }
    return true
}
