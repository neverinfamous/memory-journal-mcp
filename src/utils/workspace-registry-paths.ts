/**
 * [BOUNDARY] Pure in-memory registry path matching helpers.
 * Worker-safe (`node:path` and zero-dependency `./type-guards.js`).
 */

import * as path from 'node:path'
import { PROTOTYPE_POLLUTION_KEYS } from './type-guards.js'

export interface RegistryPathEntry {
    path?: string | undefined
    project_number?: number | undefined
}

export interface ResolvedPathContext {
    workspaceId: string
    projectNumber: number | undefined
}

const WIN_DRIVE_PATH_RE = /^[a-zA-Z]:[\\/]/

function getMatchedRootLength(registryPath: string, cwd: string): number {
    if (registryPath.trim() === '' || cwd.trim() === '') {
        return -1
    }
    const regIsWinDrive = WIN_DRIVE_PATH_RE.test(registryPath)
    const cwdIsWinDrive = WIN_DRIVE_PATH_RE.test(cwd)
    if (
        regIsWinDrive !== cwdIsWinDrive &&
        process.platform !== 'win32' &&
        (regIsWinDrive ? cwd.startsWith('/') : registryPath.startsWith('/'))
    ) {
        return -1
    }
    const isWinSyntax = regIsWinDrive || cwdIsWinDrive
    const pathMod = isWinSyntax ? path.win32 : path
    const caseFold = isWinSyntax || process.platform === 'win32'
    const rawRoot = isWinSyntax ? registryPath.replace(/\//g, '\\') : registryPath
    const rawTarget = isWinSyntax ? cwd.replace(/\//g, '\\') : cwd
    const resolvedRoot = pathMod.resolve(rawRoot)
    const root = caseFold ? resolvedRoot.toLowerCase() : resolvedRoot
    const resolvedTarget = pathMod.resolve(rawTarget)
    const target = caseFold ? resolvedTarget.toLowerCase() : resolvedTarget
    const relative = pathMod.relative(root, target)
    if (relative === '') return resolvedRoot.length
    const isContained = !(
        relative === '..' ||
        relative.startsWith(`..${pathMod.sep}`) ||
        pathMod.isAbsolute(relative)
    )
    return isContained ? resolvedRoot.length : -1
}

/**
 * True when cwd is the registry root or a directory inside it.
 * Uses `path.win32` + case-folding whenever either path has Windows drive syntax,
 * and case-folds on Windows hosts.
 */
export function cwdMatchesRegistryPath(registryPath: string, cwd: string): boolean {
    return getMatchedRootLength(registryPath, cwd) >= 0
}

export function findBestMatchingPathEntry(
    targetPath: string,
    registry: Record<string, RegistryPathEntry>
): ResolvedPathContext | undefined {
    if (targetPath.trim() === '') {
        return undefined
    }
    let bestMatchLength = -1
    let bestMatch: ResolvedPathContext | undefined = undefined
    for (const key in registry) {
        if (!Object.hasOwn(registry, key) || PROTOTYPE_POLLUTION_KEYS.has(key)) continue
        const entry = registry[key]
        if (entry === undefined) continue
        const entryPath = entry.path
        // [INVARIANT] An empty path would `path.resolve('')` to process.cwd() and match everything.
        if (entryPath === undefined || entryPath === null || entryPath.trim() === '') {
            continue
        }
        const resolvedLength = getMatchedRootLength(entryPath, targetPath)
        if (resolvedLength > bestMatchLength) {
            bestMatchLength = resolvedLength
            bestMatch = { workspaceId: key, projectNumber: entry.project_number }
        }
    }
    return bestMatch
}

/** Maximum allowed length for workspace and project registry identifiers. */
export const MAX_WORKSPACE_ID_LENGTH = 255

/** Control characters and Unicode line/paragraph separators disallowed in project names and paths. */
export const PROJECT_KEY_CONTROL_CHAR_RE = /[\p{Cc}\u2028\u2029]/u

/** True only for untainted (`<= 255` chars, zero control chars) empty or space-only strings. */
export function isUntaintedBlankString(val: unknown): boolean {
    return (
        typeof val === 'string' &&
        val.length <= MAX_WORKSPACE_ID_LENGTH &&
        !PROJECT_KEY_CONTROL_CHAR_RE.test(val) &&
        val.trim() === ''
    )
}

/** Return true when a `{+repo}` path parameter starts/ends with `/`, contains `\`, or contains empty, `.` or `..` segments. */
export function hasInvalidRepoPathSegments(rawRepo: string): boolean {
    const trimmed = rawRepo.trim()
    if (
        trimmed === '' ||
        rawRepo.includes('\\') ||
        rawRepo.startsWith('/') ||
        rawRepo.endsWith('/') ||
        trimmed.startsWith('/') ||
        trimmed.endsWith('/')
    ) {
        return true
    }
    return rawRepo.split('/').some((seg) => {
        const s = seg.trim()
        return s === '' || s === '.' || s === '..'
    })
}
