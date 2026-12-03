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

/**
 * True when cwd is the registry root or a directory inside it.
 * Uses `path.win32` + case-folding whenever either path has Windows drive syntax,
 * and case-folds on Windows hosts.
 */
export function cwdMatchesRegistryPath(registryPath: string, cwd: string): boolean {
    const regIsWinDrive = WIN_DRIVE_PATH_RE.test(registryPath)
    const cwdIsWinDrive = WIN_DRIVE_PATH_RE.test(cwd)
    if (
        regIsWinDrive !== cwdIsWinDrive &&
        process.platform !== 'win32' &&
        (regIsWinDrive ? cwd.startsWith('/') : registryPath.startsWith('/'))
    ) {
        return false
    }
    const isWinSyntax = regIsWinDrive || cwdIsWinDrive
    const pathMod = isWinSyntax ? path.win32 : path
    const caseFold = isWinSyntax || process.platform === 'win32'
    const rawRoot = isWinSyntax ? registryPath.replace(/\//g, '\\') : registryPath
    const rawTarget = isWinSyntax ? cwd.replace(/\//g, '\\') : cwd
    const root = caseFold ? pathMod.resolve(rawRoot).toLowerCase() : pathMod.resolve(rawRoot)
    const target = caseFold ? pathMod.resolve(rawTarget).toLowerCase() : pathMod.resolve(rawTarget)
    const relative = pathMod.relative(root, target)
    if (relative === '') return true
    return !(
        relative === '..' ||
        relative.startsWith(`..${pathMod.sep}`) ||
        pathMod.isAbsolute(relative)
    )
}

export function findBestMatchingPathEntry(
    targetPath: string,
    registry: Record<string, RegistryPathEntry>
): ResolvedPathContext | undefined {
    let bestMatchLength = -1
    let bestMatch: ResolvedPathContext | undefined = undefined
    for (const [key, entry] of Object.entries(registry)) {
        const entryPath = entry.path
        // [INVARIANT] An empty path would `path.resolve('')` to process.cwd() and match everything.
        if (
            entryPath === undefined ||
            entryPath === null ||
            entryPath.trim() === '' ||
            !cwdMatchesRegistryPath(entryPath, targetPath)
        ) {
            continue
        }
        const isWinSyntax = WIN_DRIVE_PATH_RE.test(entryPath)
        const pathMod = isWinSyntax ? path.win32 : path
        const normalized = isWinSyntax ? entryPath.replace(/\//g, '\\') : entryPath
        const resolvedLength = pathMod.resolve(normalized).length
        if (resolvedLength > bestMatchLength) {
            bestMatchLength = resolvedLength
            bestMatch = { workspaceId: key, projectNumber: entry.project_number }
        }
    }
    return bestMatch
}
