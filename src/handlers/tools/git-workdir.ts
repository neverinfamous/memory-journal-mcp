import * as fs from 'node:fs'
import * as path from 'node:path'
import type { ToolHandlerConfig } from '../../types/index.js'
import { ValidationError } from '../../types/errors.js'
import { parsePositiveProjectNumber } from '../../utils/safe-positive-int.js'
import { assertSafeDirectoryPath, PathTraversalError } from '../../utils/security-utils.js'
import {
    cwdMatchesRegistryPath,
    findCanonicalRegistryKey,
    loadProjectRegistryFromConfig,
} from '../../utils/workspace-resolver.js'
import { sameWorkspaceScope } from '../../utils/workspace-registry-match.js'
import { filterRegistryForNetworkTransport } from '../../utils/project-registry-guards.js'

export interface GitWorkingDirInput {
    cwd?: string | undefined
    repo?: string | undefined
    repo_name?: string | undefined
    workspace_id?: string | undefined
    workspaceId?: string | undefined
    project_number?: number | string | undefined
    path?: string | undefined
}

function hasGitAncestor(dir: string): boolean {
    let current = path.resolve(dir)
    for (let depth = 0; depth < 10; depth++) {
        if (fs.existsSync(path.join(current, '.git'))) return true
        const parent = path.dirname(current)
        if (parent === current) break
        current = parent
    }
    return false
}

export function buildAllowedGitRoots(
    config: ToolHandlerConfig | undefined,
    registry: ToolHandlerConfig['projectRegistry']
): string[] {
    return [
        ...(config?.allowedIoRoots ?? []),
        ...Object.values(registry ?? {})
            .map((entry) => entry.path)
            .filter((entryPath) => entryPath.length > 0),
    ]
}

export function formatRegisteredReposHint(registry: ToolHandlerConfig['projectRegistry']): string {
    const keys = Object.keys(registry ?? {})
    return keys.length > 0
        ? `Registered repositories: ${keys.join(', ')}.`
        : 'No repositories are registered in projectRegistry.'
}

export function parseGitProjectNumber(raw: number | string | undefined): number | undefined {
    if (raw === undefined) return undefined
    const parsed = parsePositiveProjectNumber(raw)
    if (parsed === undefined) {
        throw new ValidationError(
            `Invalid project_number '${String(raw)}': expected a positive integer.`
        )
    }
    return parsed
}

function findMatchedRegistryKey(
    registry: NonNullable<ToolHandlerConfig['projectRegistry']>,
    target: string,
    allowBareExistingDir = false
): string | undefined {
    const byKey =
        findCanonicalRegistryKey(target, registry) ??
        (Object.hasOwn(registry, target) ? target : undefined)
    if (byKey !== undefined) return byKey
    const trimmed = target.trim()
    if (trimmed === '..') return undefined
    const allowCwdMatch = isPathLikeGitTarget(target)
        ? fs.existsSync(target)
        : allowBareExistingDir && fs.existsSync(target)
    if (!allowCwdMatch) return undefined
    return Object.entries(registry).find(
        ([, entry]) => Boolean(entry.path) && cwdMatchesRegistryPath(entry.path, target)
    )?.[0]
}

export function assertConsistentGitScope(
    registry: ToolHandlerConfig['projectRegistry'],
    pNum: number | undefined,
    trimmedRawTarget: string | undefined,
    target: string | undefined
): void {
    if (!registry || pNum === undefined || trimmedRawTarget === undefined || trimmedRawTarget === '' || trimmedRawTarget === '*') {
        return
    }
    const owners = Object.entries(registry)
        .filter(([, entry]) => entry.project_number === pNum)
        .map(([key]) => key)
    if (
        trimmedRawTarget.toLowerCase() === 'default' &&
        owners.length > 0 &&
        !owners.some((o) => o.toLowerCase() === 'default')
    ) {
        throw new ValidationError(
            `project_number ${String(pNum)} belongs to workspace '${owners[0] ?? ''}', not 'default'.`
        )
    }
    if (target === undefined || target === '') return
    const matchedKey = findMatchedRegistryKey(registry, target)
    if (matchedKey !== undefined) {
        const registeredProj = registry[matchedKey]?.project_number
        if (registeredProj !== undefined && registeredProj !== pNum) {
            throw new ValidationError(
                `project_number ${String(pNum)} does not match registered project ${String(registeredProj)} for workspace '${matchedKey}'.`
            )
        }
        if (owners.length > 0 && !owners.some((o) => o.toLowerCase() === matchedKey.toLowerCase())) {
            throw new ValidationError(
                `project_number ${String(pNum)} belongs to workspace '${owners[0] ?? ''}', not '${matchedKey}'.`
            )
        }
    } else if (owners.length > 0) {
        throw new ValidationError(
            `project_number ${String(pNum)} belongs to workspace '${owners[0] ?? ''}', not '${target}'.`
        )
    }
}

const PATH_LIKE_GIT_TARGET_RE = /[/\\:%~]|^\s|\s$|^\.|\.$|\.\./

export function isPathLikeGitTarget(target: string): boolean {
    return target.includes('\0') || PATH_LIKE_GIT_TARGET_RE.test(target)
}

function assertSafeGitTargetDirectory(target: string, allowedRoots: string[]): boolean {
    try {
        assertSafeDirectoryPath(target, allowedRoots)
        return fs.existsSync(target)
    } catch (err: unknown) {
        // [INVARIANT] Plain unregistered workspace names (e.g. 'test-ws') are not directory paths;
        // when server cwd is outside allowedRoots, let non-path-like targets fall through to ValidationError
        // while still rejecting path-like traversals, encodings, ADS colons, and Windows device names.
        if (
            !isPathLikeGitTarget(target) &&
            err instanceof PathTraversalError &&
            err.message.includes('Directory path escapes allowed sandbox boundaries:')
        ) {
            return false
        }
        throw err
    }
}

export function findRegistryRootForPath(
    registry: ToolHandlerConfig['projectRegistry'],
    target: string
): string | undefined {
    if (!registry) return undefined
    for (const regEntry of Object.values(registry)) {
        if (
            regEntry.path !== '' &&
            cwdMatchesRegistryPath(regEntry.path, target) &&
            fs.existsSync(regEntry.path)
        ) {
            return regEntry.path
        }
    }
    return undefined
}

const WIN32_DRIVE_ABS_RE = /^[A-Za-z]:[\\/]/
const WIN32_UNC_ABS_RE = /^[\\/]{2}[^.\\/?]+[\\/][^\\/]+/

/** Reject drive-root-relative (`\foo`, `/foo`), drive-relative (`C:foo`), and cross-OS prefixes on `networkTransport`. */
export function isCrossPlatformAbsolutePath(candidate: string): boolean {
    if (process.platform === 'win32') {
        return WIN32_DRIVE_ABS_RE.test(candidate) || WIN32_UNC_ABS_RE.test(candidate)
    }
    return path.posix.isAbsolute(candidate)
}

export function assertAbsoluteGitPathOnNetworkTransport(
    candidate: string,
    fieldName: string,
    config?: ToolHandlerConfig
): void {
    if (config?.runtime?.networkTransport === true && !isCrossPlatformAbsolutePath(candidate)) {
        throw new ValidationError(
            `Relative ${fieldName} '${candidate}' is not allowed on network transport; pass a registered workspace name or an absolute allowed directory path.`
        )
    }
}

export function resolveExplicitGitTarget(
    target: string | undefined,
    pNum: number | undefined,
    registry: ToolHandlerConfig['projectRegistry'],
    allowedRoots: string[],
    config?: ToolHandlerConfig
): string | undefined {
    if (target !== undefined && target !== '') {
        if (registry) {
            const canonicalKey = findCanonicalRegistryKey(target, registry)
            const entry =
                canonicalKey !== undefined && Object.hasOwn(registry, canonicalKey)
                    ? registry[canonicalKey]
                    : Object.hasOwn(registry, target)
                      ? registry[target]
                      : undefined
            if (entry?.path !== undefined && entry.path !== '' && fs.existsSync(entry.path)) {
                return entry.path
            }
        }
        if (isPathLikeGitTarget(target)) {
            assertAbsoluteGitPathOnNetworkTransport(target, 'repo', config)
        }
        if (
            allowedRoots.length > 0 &&
            assertSafeGitTargetDirectory(target, allowedRoots) &&
            isPathLikeGitTarget(target)
        ) {
            return findRegistryRootForPath(registry, target) ?? target
        }
        throw new ValidationError(
            `Git repository '${target}' did not resolve to an existing path. ${formatRegisteredReposHint(registry)} Pass repo, project_number, or a registered cwd.`
        )
    }
    if (pNum !== undefined && !Number.isNaN(pNum)) {
        for (const entry of Object.values(registry ?? {})) {
            if (entry.project_number === pNum && entry.path !== '' && fs.existsSync(entry.path)) {
                return entry.path
            }
        }
        throw new ValidationError(
            `Git repository for project ${String(pNum)} did not resolve to an existing path. ${formatRegisteredReposHint(registry)}`
        )
    }
    return undefined
}

export function resolveFallbackGitCwd(
    config: ToolHandlerConfig | undefined,
    registry: ToolHandlerConfig['projectRegistry']
): string {
    const currentCwd = process.cwd()
    const defaultWs = config?.defaultWorkspaceId?.trim()
    if (defaultWs !== undefined && defaultWs !== '' && defaultWs !== '*' && defaultWs.toLowerCase() !== 'default') {
        const canonicalKey = registry
            ? (findCanonicalRegistryKey(defaultWs, registry) ??
              (Object.hasOwn(registry, defaultWs) ? defaultWs : undefined))
            : undefined
        const defaultEntry = canonicalKey !== undefined && registry !== undefined ? registry[canonicalKey] : undefined
        if (defaultEntry?.path !== undefined && defaultEntry.path !== '' && fs.existsSync(defaultEntry.path)) {
            return defaultEntry.path
        }
        if (
            config?.runtime?.networkTransport !== true &&
            hasGitAncestor(currentCwd) &&
            (registry === undefined || path.basename(currentCwd).toLowerCase() === defaultWs.toLowerCase())
        ) {
            return currentCwd
        }
        throw new ValidationError(
            `Configured workspace '${defaultWs}' did not resolve to an existing git repository path. ${formatRegisteredReposHint(registry)}`
        )
    }
    // [BOUNDARY] Suppress process.cwd() fallback on network transport to prevent host-CWD repo leakage.
    if (config?.runtime?.networkTransport === true) {
        throw new ValidationError(
            `No git repository target was resolved on network transport. ${formatRegisteredReposHint(registry)} Pass repo, workspace_id, project_number, or an allowed cwd.`
        )
    }
    if (hasGitAncestor(currentCwd)) return currentCwd
    for (const entry of Object.values(registry ?? {})) {
        if (entry.path !== '' && cwdMatchesRegistryPath(entry.path, currentCwd) && fs.existsSync(entry.path)) {
            return entry.path
        }
    }
    throw new ValidationError(
        `No git repository found at server cwd (${currentCwd}) and no matching repo, workspace_id, or project_number was resolved. ${formatRegisteredReposHint(registry)} Pass repo, project_number, or cwd.`
    )
}

const STRIPPED_GIT_ENV_RE =
    /^GIT_(?:CONFIG(?:_|$)|DIR$|WORK_TREE$|COMMON_DIR$|INDEX_FILE$|OBJECT_DIRECTORY$|ALTERNATE_OBJECT_DIRECTORIES$|CEILING_DIRECTORIES$|DISCOVERY_ACROSS_FILESYSTEM$|NAMESPACE$|SUPER_PREFIX$|PREFIX$|EXEC_PATH$|EXTERNAL_DIFF$|SSH(?:_COMMAND)?$|ASKPASS$|PROXY_COMMAND$|TEMPLATE_DIR$|ATTR_SOURCE$|PAGER$)/i

/**
 * Clone `process.env` with git repo, config, and helper override variables stripped
 * case-insensitively (covering Windows case-insensitive env blocks without `Reflect.deleteProperty`)
 * so `{ cwd }` and explicit `-c` flags control repo discovery deterministically.
 */
export function getSanitizedGitEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {}
    for (const [key, value] of Object.entries(process.env)) {
        if (value === undefined || STRIPPED_GIT_ENV_RE.test(key)) continue
        env[key] = value
    }
    return env
}

function normalizeGitTargetIdentity(
    raw: string,
    registry: ToolHandlerConfig['projectRegistry']
): string {
    const trimmed = raw.trim()
    if (registry !== undefined) {
        const matched = findMatchedRegistryKey(registry, trimmed)
        if (matched !== undefined) return matched.toLowerCase()
    }
    const slug = trimmed.split(/[/\\]/).filter(Boolean).pop() ?? trimmed
    if (registry !== undefined) {
        const slugMatched = findCanonicalRegistryKey(slug, registry)
        if (slugMatched !== undefined) return slugMatched.toLowerCase()
    }
    return slug
}

export function assertNoConflictingGitTargets(
    input: GitWorkingDirInput,
    registry: ToolHandlerConfig['projectRegistry']
): void {
    const repoVal = input.repo?.trim()
    const repoNameVal = input.repo_name?.trim()
    if (
        repoVal !== undefined &&
        repoNameVal !== undefined &&
        normalizeGitTargetIdentity(repoVal, registry) !==
            normalizeGitTargetIdentity(repoNameVal, registry)
    ) {
        throw new ValidationError("Conflicting values provided for 'repo' and 'repo_name'.")
    }
    const wsVal = input.workspace_id?.trim()
    const wsAliasVal = input.workspaceId?.trim()
    if (
        wsVal !== undefined &&
        wsAliasVal !== undefined &&
        !(wsVal === '*' && wsAliasVal === '*') &&
        (wsVal === '*' || wsAliasVal === '*' || !sameWorkspaceScope(wsVal, wsAliasVal, registry))
    ) {
        throw new ValidationError("Conflicting values provided for 'workspace_id' and 'workspaceId'.")
    }
    let firstIdentity: string | undefined
    for (const rawTarget of [input.repo, input.repo_name, input.workspace_id, input.workspaceId]) {
        if (typeof rawTarget !== 'string') continue
        const trimmed = rawTarget.trim()
        if (trimmed === '' || trimmed === '*' || trimmed.toLowerCase() === 'default') continue
        const normalized = normalizeGitTargetIdentity(trimmed, registry)
        if (firstIdentity === undefined) {
            firstIdentity = normalized
        } else if (normalized !== firstIdentity) {
            throw new ValidationError('Conflicting repository/workspace target aliases were provided.')
        }
    }
}

function validateExplicitGitCwd(
    rawCwd: string,
    target: string | undefined,
    pNum: number | undefined,
    registry: ToolHandlerConfig['projectRegistry'],
    config?: ToolHandlerConfig
): string {
    const cwdPath = rawCwd.trim()
    if (cwdPath === '') {
        throw new ValidationError("Invalid cwd '': expected a non-empty directory path.")
    }
    assertAbsoluteGitPathOnNetworkTransport(cwdPath, 'cwd', config)
    const roots = buildAllowedGitRoots(config, registry)
    if (roots.length === 0) {
        throw new Error('Git working directory must be a registered repository path or an allowed I/O root')
    }
    assertSafeDirectoryPath(cwdPath, roots)
    if (!fs.existsSync(cwdPath)) {
        throw new Error(`Git working directory does not exist: ${cwdPath}`)
    }
    if (registry && (pNum !== undefined || target !== undefined)) {
        const cwdMatch = findMatchedRegistryKey(registry, cwdPath, true)
        if (cwdMatch === undefined) {
            const targetReg = target !== undefined ? findMatchedRegistryKey(registry, target) : undefined
            if (targetReg !== undefined) {
                throw new ValidationError(
                    `cwd '${cwdPath}' is not registered for workspace '${targetReg}'.`
                )
            }
            const matchedByProj =
                pNum !== undefined
                    ? Object.entries(registry).find(([, cfg]) => cfg?.project_number === pNum)?.[0]
                    : undefined
            if (matchedByProj !== undefined) {
                throw new ValidationError(
                    `cwd '${cwdPath}' is not registered for project_number ${String(pNum)} (expected workspace '${matchedByProj}').`
                )
            }
        }
        if (pNum !== undefined && cwdMatch !== undefined) {
            const regProj = registry[cwdMatch]?.project_number
            if (regProj !== undefined && regProj !== pNum) {
                throw new ValidationError(
                    `project_number ${String(pNum)} does not match registered project ${String(regProj)} for workspace '${cwdMatch}'.`
                )
            }
            const ownerWs = Object.entries(registry).find(
                ([k, cfg]) => k.toLowerCase() !== cwdMatch.toLowerCase() && cfg?.project_number === pNum
            )?.[0]
            if (ownerWs !== undefined) {
                throw new ValidationError(
                    `project_number ${String(pNum)} belongs to workspace '${ownerWs}', not '${cwdMatch}'.`
                )
            }
        }
        if (target !== undefined && cwdMatch !== undefined) {
            const targetMatch = findMatchedRegistryKey(registry, target) ?? target
            if (targetMatch.toLowerCase() !== cwdMatch.toLowerCase()) {
                throw new ValidationError(
                    `cwd '${cwdPath}' (workspace '${cwdMatch}') does not match target workspace '${target}'.`
                )
            }
        }
    }
    return cwdPath
}

export function assertNonBlankGitTargetFields(input: GitWorkingDirInput): void {
    for (const [key, val] of [
        ['repo', input.repo],
        ['repo_name', input.repo_name],
        ['workspace_id', input.workspace_id],
        ['workspaceId', input.workspaceId],
    ] as const) {
        if (val?.trim() === '') {
            throw new ValidationError(
                `Invalid ${key} '${val}': expected a non-empty repository or workspace identifier.`
            )
        }
    }
}

export function resolveGitWorkingDir(input: GitWorkingDirInput, config?: ToolHandlerConfig): string {
    assertNonBlankGitTargetFields(input)
    const isNetwork = config?.runtime?.networkTransport === true
    const rawRegistry = config?.projectRegistry ?? (isNetwork ? undefined : loadProjectRegistryFromConfig())
    const registry = filterRegistryForNetworkTransport(rawRegistry, isNetwork, config?.allowedIoRoots)
    assertNoConflictingGitTargets(input, registry)
    const rawTarget = input.repo ?? input.repo_name ?? input.workspace_id ?? input.workspaceId
    const trimmedRawTarget = rawTarget?.trim()
    // [INVARIANT] Sentinel workspaces ('default', '*') never name a repository; fall through to project_number.
    const target =
        trimmedRawTarget !== undefined && ['default', '*'].includes(trimmedRawTarget.toLowerCase())
            ? undefined
            : trimmedRawTarget
    const pNum = parseGitProjectNumber(input.project_number)
    assertConsistentGitScope(registry, pNum, trimmedRawTarget, target)
    if (input.cwd !== undefined) {
        return validateExplicitGitCwd(input.cwd, target, pNum, registry, config)
    }
    if (trimmedRawTarget !== undefined && (trimmedRawTarget === '*' || trimmedRawTarget.toLowerCase() === 'default') && pNum === undefined) {
        throw new ValidationError(
            `workspace_id '${trimmedRawTarget}' cannot identify a git repository without repo, project_number, or cwd. ${formatRegisteredReposHint(registry)}`
        )
    }
    return (
        resolveExplicitGitTarget(
            target,
            pNum,
            registry,
            buildAllowedGitRoots(config, registry),
            config
        ) ?? resolveFallbackGitCwd(config, registry)
    )
}
