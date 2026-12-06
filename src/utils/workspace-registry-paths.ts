import * as path from 'node:path'

/**
 * [BOUNDARY] Pure in-memory registry path matching helpers.
 * Worker-safe (`node:path` only).
 */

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
    let bestMatchLength = -1
    let bestMatch: ResolvedPathContext | undefined = undefined
    for (const key in registry) {
        if (!Object.hasOwn(registry, key)) continue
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
