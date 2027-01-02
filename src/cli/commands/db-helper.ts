import * as crypto from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import * as fsPromises from 'node:fs/promises'
import * as path from 'node:path'
import type { IDatabaseAdapter, TeamRole } from '../../database/core/interfaces.js'
import type { ServerOptions } from '../../server/mcp-server/types.js'
import type { ToolHandlerConfig } from '../../types/index.js'
import { ValidationError } from '../../types/errors.js'
import {
    enforceTeamRbac,
    getCallerIdentity,
} from '../../handlers/tools/team/rbac.js'
import { assertSafeDirectoryPath, assertSafeFilePath } from '../../utils/security-utils.js'
import { getErrnoCode, PROTOTYPE_POLLUTION_KEYS } from '../../utils/type-guards.js'
import { assertRawCliPathBounds, assertSyntacticallySafeCliPath } from './cli-input-reader.js'
import {
    MAX_WORKSPACE_ID_LENGTH,
    PROJECT_KEY_CONTROL_CHAR_RE,
} from '../../utils/workspace-registry-match.js'
import {
    findCanonicalRegistryKey,
    loadProjectRegistryFromConfig,
    resolveCliQueryScope,
} from '../../utils/workspace-resolver.js'
import { CliExitError, getCliCommandDb, resolveCliServerOptions } from './db-core.js'

export { CliExitError, getCliCommandDb, resolveCliServerOptions }

export function enforceCliTeamRbac(
    db: IDatabaseAdapter,
    config: ToolHandlerConfig,
    requiredRole: TeamRole,
    workspaceId?: string
): void {
    enforceTeamRbac({ db, teamDb: db, config }, getCallerIdentity(), requiredRole, workspaceId)
}

/**
 * [BOUNDARY] Enforce Team RBAC on `--team` CLI read commands (`search`, `session`, `analytics`, `visualize`).
 * Rejects unresolved `projectNumber` on non-wildcard workspaces unconditionally, and rejects wildcard `'*'` without `projectNumber` unless the caller holds `'admin'` team RBAC role.
 */
export function enforceCliTeamReadScope(
    db: IDatabaseAdapter,
    config: ToolHandlerConfig,
    workspaceId: string,
    projectNumber: number | undefined
): void {
    const rbacActive = typeof db.isTeamRbacActive === 'function' && db.isTeamRbacActive()
    if (projectNumber === undefined) {
        enforceCliTeamRbac(db, config, rbacActive ? 'admin' : 'viewer', workspaceId)
        if (workspaceId === '*' && !rbacActive) {
            throw new ValidationError(
                "Cross-tenant wildcard '--workspace *' on --team reads requires an explicit --default-project unless the caller holds the 'admin' team RBAC role."
            )
        }
        if (workspaceId !== '*') {
            throw new ValidationError(
                'Missing project_number for --team read on shared/unregistered workspace. Pass --default-project or register the workspace in projectRegistry.'
            )
        }
        return
    }
    enforceCliTeamRbac(db, config, 'viewer', workspaceId)
}

/**
 * Validate a raw CLI workspace flag before `.trim()` so leading/trailing control chars,
 * overlong identifiers, blank strings, and prototype-pollution keys fail closed.
 */
export function assertValidRawCliWorkspaceFlag(
    raw: string | undefined,
    flagName = '--workspace'
): void {
    if (raw === undefined) return
    if (raw.length > MAX_WORKSPACE_ID_LENGTH || PROJECT_KEY_CONTROL_CHAR_RE.test(raw)) {
        throw new ValidationError(
            `Invalid ${flagName}: exceeds maximum length or contains forbidden control characters.`
        )
    }
    const trimmed = raw.trim()
    if (trimmed === '') {
        throw new ValidationError(
            `Invalid ${flagName} '': expected a non-empty workspace identifier.`
        )
    }
    if (PROTOTYPE_POLLUTION_KEYS.has(trimmed)) {
        throw new ValidationError(`Invalid ${flagName}: forbidden workspace identifier.`)
    }
}

/**
 * Resolve CLI read query scope and enforce Team RBAC + wildcard guards when `--team` is active.
 */
export function resolveCliReadScope(
    db: IDatabaseAdapter,
    serverOptions: ServerOptions,
    options: { workspace?: string | undefined; defaultProject?: number | undefined; team?: boolean | undefined }
): { workspaceId: string; projectNumber?: number } {
    assertValidRawCliWorkspaceFlag(options.workspace)
    const trimmedWs = options.workspace?.trim()
    const scope = resolveCliQueryScope(
        trimmedWs !== undefined && trimmedWs !== '' ? trimmedWs : undefined,
        options.defaultProject,
        serverOptions
    )
    if (options.team === true) {
        if (scope.projectNumber === undefined && scope.workspaceId !== '*') {
            const registry = serverOptions.projectRegistry ?? loadProjectRegistryFromConfig()
            const canonicalKey = findCanonicalRegistryKey(scope.workspaceId, registry)
            const regProject =
                canonicalKey !== undefined &&
                registry !== undefined &&
                Object.hasOwn(registry, canonicalKey)
                    ? registry[canonicalKey]?.project_number
                    : undefined
            if (
                typeof regProject === 'number' &&
                Number.isSafeInteger(regProject) &&
                regProject >= 1
            ) {
                scope.projectNumber = regProject
            }
        }
        enforceCliTeamReadScope(db, serverOptions, scope.workspaceId, scope.projectNumber)
    }
    return scope
}

const DARWIN_OS_SYMLINK_DIRS = new Set(['/var', '/tmp', '/etc'])

/** Walk `dirPath` and every existing ancestor upward, rejecting any symlink (exempting macOS `/var`, `/tmp`, `/etc`). */
export async function assertNonSymlinkCliAncestors(dirPath: string): Promise<void> {
    const ancestors: string[] = []
    let current = path.resolve(dirPath)
    while (true) {
        ancestors.push(current)
        const parent = path.dirname(current)
        if (parent === current) break
        current = parent
    }
    for (const ancestor of ancestors) {
        if (process.platform === 'darwin' && DARWIN_OS_SYMLINK_DIRS.has(ancestor)) {
            continue
        }
        try {
            // eslint-disable-next-line no-await-in-loop -- sequential upward ancestor check for fail-fast symlink rejection
            const stats = await fsPromises.lstat(ancestor)
            if (stats.isSymbolicLink()) {
                throw new Error(`Symlinks are forbidden for CLI directory paths: ${ancestor}`)
            }
        } catch (err: unknown) {
            if (getErrnoCode(err) !== 'ENOENT') {
                throw err
            }
        }
    }
}

/**
 * Validate a CLI directory flag against null bytes, ancestor symlinks, path traversal,
 * and `configuredAllowedRoots` containment (falling back to `[resolvedDir]` when unset or empty).
 */
export async function assertSafeCliDir(
    dir: string | undefined,
    label: string,
    configuredAllowedRoots?: readonly string[]
): Promise<string> {
    if (dir === undefined) {
        throw new Error(`--dir is required for ${label}`)
    }
    assertRawCliPathBounds(dir, '--dir', 'Invalid directory path: null bytes are not allowed')
    const trimmed = dir.trim()
    if (trimmed === '') {
        throw new Error(`--dir is required for ${label}`)
    }
    assertSyntacticallySafeCliPath(trimmed, '--dir')
    const resolvedDir = path.resolve(trimmed)
    await assertNonSymlinkCliAncestors(resolvedDir)
    const allowedRoots =
        configuredAllowedRoots !== undefined && configuredAllowedRoots.length > 0
            ? [...configuredAllowedRoots]
            : [resolvedDir]
    assertSafeDirectoryPath(resolvedDir, allowedRoots)
    return resolvedDir
}

/** Validate a CLI output file path against empty strings, null bytes, ancestor symlinks, and file symlinks. */
export async function assertSafeCliOutputFile(
    rawPath: string,
    flagName: string,
    configuredAllowedRoots?: readonly string[]
): Promise<string> {
    assertRawCliPathBounds(rawPath, flagName, 'Invalid destination path: null bytes are not allowed')
    const trimmed = rawPath.trim()
    if (trimmed === '') {
        throw new Error(`${flagName} path cannot be empty`)
    }
    assertSyntacticallySafeCliPath(trimmed, flagName)
    const resolvedPath = path.resolve(trimmed)
    const destDir = path.dirname(resolvedPath)
    await assertNonSymlinkCliAncestors(destDir)
    const allowedRoots =
        configuredAllowedRoots !== undefined && configuredAllowedRoots.length > 0
            ? [...configuredAllowedRoots]
            : [destDir]
    assertSafeFilePath(resolvedPath, allowedRoots)
    return resolvedPath
}

/** [SIDE-EFFECT] Validate, atomically write to a `0o600` temp file (`O_EXCL`), refuse symlink/non-regular overwrites, rename onto `safePath`, and best-effort unlink temp on failure. */
export async function writeSafeCliOutputFile(
    rawPath: string,
    flagName: string,
    content: string,
    configuredAllowedRoots?: readonly string[]
): Promise<string> {
    const safePath = await assertSafeCliOutputFile(rawPath, flagName, configuredAllowedRoots)
    await fsPromises.mkdir(path.dirname(safePath), { recursive: true, mode: 0o700 })
    try {
        const existing = await fsPromises.lstat(safePath)
        if (existing.isSymbolicLink() || !existing.isFile()) {
            throw new Error(`Refusing to overwrite symlink or non-regular file: ${safePath}`)
        }
    } catch (err: unknown) {
        if (getErrnoCode(err) !== 'ENOENT') throw err
    }

    const tmpPath = `${safePath}.${crypto.randomUUID()}.tmp`
    const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL
    const handle = await fsPromises.open(tmpPath, flags, 0o600)
    let renamed = false
    try {
        await handle.writeFile(content, 'utf-8')
        if (process.platform !== 'win32') {
            await handle.chmod(0o600)
        }
        await handle.close()
        await fsPromises.rename(tmpPath, safePath)
        renamed = true
        return safePath
    } finally {
        await handle.close().catch(() => undefined)
        if (!renamed) {
            await fsPromises.unlink(tmpPath).catch(() => undefined)
        }
    }
}
