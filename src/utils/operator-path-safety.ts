/**
 * [BOUNDARY] Leaf operator path-safety helpers shared by `repo-map/generator.ts` and
 * `core/utilities-skills.ts` without pulling MCP resource registries or GitHub/OTel
 * graphs into CLI commands (`admin repo-map`).
 */

import * as fs from 'node:fs'
import { hasUncOrWinDevicePrefix, selectPathModule } from './path-safety.js'
import { assertSafeDirectoryPathAsync, assertSafeFilePathAsync } from './path-safety-async.js'
import { assertSafeDirectoryPath, assertSafeFilePath } from './security-utils.js'
import { getErrnoCode as getNodeErrnoCode } from './type-guards.js'

/** Return true if `currentPath` or any ancestor up to `root` is a symbolic link. */
async function hasSymlinkAncestorAsync(
    currentPath: string,
    root: string,
    pathMod: { dirname: (p: string) => string }
): Promise<boolean> {
    let current = currentPath
    for (;;) {
        // eslint-disable-next-line no-await-in-loop -- sequential ancestor walk short-circuits on first symlink
        const st = await fs.promises.lstat(current).catch((err: unknown) => {
            if (getNodeErrnoCode(err) === 'ENOENT') return null
            throw err
        })
        if (st?.isSymbolicLink() === true) return true
        if (current === root) return false
        const parent = pathMod.dirname(current)
        if (parent === current) return false
        current = parent
    }
}

/**
 * [BOUNDARY] Reject symlinked operator paths (or any symlinked ancestor directory) unless
 * their resolved target stays within explicitly configured `allowedRoots`.
 */
export async function assertOperatorPathNotSymlinkEscapeAsync(
    targetPath: string,
    allowedRoots: readonly string[],
    isDirectory: boolean
): Promise<void> {
    if (targetPath.trim() === '') {
        throw new Error('Operator path cannot be empty or whitespace')
    }
    if (hasUncOrWinDevicePrefix(targetPath, allowedRoots)) {
        throw new Error('UNC or Win32 device path is not permitted outside configured allowed roots')
    }
    const pathMod = selectPathModule(targetPath)
    const resolved = pathMod.resolve(targetPath)
    const root = pathMod.parse(resolved).root
    const hasSymlink = await hasSymlinkAncestorAsync(resolved, root, pathMod)
    if (!hasSymlink) return
    if (allowedRoots.length === 0) {
        throw new Error('Symlinked target or ancestor directory is not permitted')
    }
    if (isDirectory) {
        await assertSafeDirectoryPathAsync(targetPath, [...allowedRoots])
    } else {
        await assertSafeFilePathAsync(targetPath, [...allowedRoots])
    }
}

export function assertOperatorPathNotSymlinkEscape(
    targetPath: string,
    allowedRoots: readonly string[],
    isDirectory: boolean
): void {
    if (targetPath.trim() === '') {
        throw new Error('Operator path cannot be empty or whitespace')
    }
    if (hasUncOrWinDevicePrefix(targetPath, allowedRoots)) {
        throw new Error('UNC or Win32 device path is not permitted outside configured allowed roots')
    }
    const pathMod = selectPathModule(targetPath)
    const resolved = pathMod.resolve(targetPath)
    const root = pathMod.parse(resolved).root
    let current = resolved
    let hasSymlink = false
    for (;;) {
        let st: fs.Stats | undefined
        try {
            st = fs.lstatSync(current)
        } catch (err: unknown) {
            if (getNodeErrnoCode(err) !== 'ENOENT') throw err
        }
        if (st?.isSymbolicLink() === true) {
            hasSymlink = true
            break
        }
        if (current === root) break
        const parent = pathMod.dirname(current)
        if (parent === current) break
        current = parent
    }
    if (!hasSymlink) return
    if (allowedRoots.length === 0) {
        throw new Error('Symlinked target or ancestor directory is not permitted')
    }
    if (isDirectory) {
        assertSafeDirectoryPath(targetPath, [...allowedRoots])
    } else {
        assertSafeFilePath(targetPath, [...allowedRoots])
    }
}
