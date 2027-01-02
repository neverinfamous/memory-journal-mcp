/**
 * Asynchronous git working directory resolution for async git tools.
 * Mirrors `resolveGitWorkingDir` in `git-workdir.ts` without blocking `existsSync` or sync `realpathSync`.
 */

import * as fsPromises from 'node:fs/promises'
import * as path from 'node:path'
import type { ToolHandlerConfig } from '../../types/index.js'
import { ValidationError } from '../../types/errors.js'
import { assertSafeDirectoryPathAsync, PathTraversalError } from '../../utils/security-utils.js'
import {
    cwdMatchesRegistryPath,
    findCanonicalRegistryKey,
    isEffectiveNetworkTransport,
    resolveEffectiveProjectRegistry,
} from '../../utils/workspace-resolver.js'
import { sameWorkspaceScope } from '../../utils/workspace-registry-match.js'
import {
    assertAbsoluteGitPathOnNetworkTransport,
    assertAbsoluteGitTargetsOnNetworkTransport,
    assertNonBlankGitTargetFields,
    buildAllowedGitRoots,
    formatRegisteredReposHint,
    isCrossPlatformAbsolutePath,
    isPathLikeGitTarget,
    parseGitProjectNumber,
    type GitWorkingDirInput,
} from './git-workdir.js'

async function pathExistsAsync(targetPath: string): Promise<boolean> {
    return fsPromises.access(targetPath).then(
        () => true,
        () => false
    )
}

async function hasGitAncestorAsync(dir: string): Promise<boolean> {
    let current = path.resolve(dir)
    for (let depth = 0; depth < 10; depth++) {
        // eslint-disable-next-line no-await-in-loop -- sequential ancestor walk short-circuits at first .git
        if (await pathExistsAsync(path.join(current, '.git'))) return true
        const parent = path.dirname(current)
        if (parent === current) break
        current = parent
    }
    return false
}

async function findMatchedRegistryKeyAsync(
    registry: NonNullable<ToolHandlerConfig['projectRegistry']>,
    target: string,
    allowBareExistingDir = false,
    networkTransport = false
): Promise<string | undefined> {
    const byKey =
        findCanonicalRegistryKey(target, registry) ??
        (Object.hasOwn(registry, target) ? target : undefined)
    if (byKey !== undefined) return byKey
    const trimmed = target.trim()
    if (trimmed === '..') return undefined
    if (networkTransport && !isCrossPlatformAbsolutePath(trimmed)) return undefined
    const allowCwdMatch = (isPathLikeGitTarget(target) || allowBareExistingDir)
        ? await pathExistsAsync(target)
        : false
    if (!allowCwdMatch) return undefined
    return Object.entries(registry).find(
        ([, entry]) => Boolean(entry.path) && cwdMatchesRegistryPath(entry.path, target)
    )?.[0]
}

async function assertConsistentGitScopeAsync(
    registry: ToolHandlerConfig['projectRegistry'],
    pNum: number | undefined,
    trimmedRawTarget: string | undefined,
    target: string | undefined,
    networkTransport = false
): Promise<void> {
    if (
        !registry ||
        pNum === undefined ||
        trimmedRawTarget === undefined ||
        trimmedRawTarget === '' ||
        trimmedRawTarget === '*'
    ) {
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
    const matchedKey = await findMatchedRegistryKeyAsync(registry, target, false, networkTransport)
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

async function assertSafeGitTargetDirectoryAsync(
    target: string,
    allowedRoots: string[]
): Promise<boolean> {
    try {
        await assertSafeDirectoryPathAsync(target, allowedRoots)
        return await pathExistsAsync(target)
    } catch (err: unknown) {
        // [INVARIANT] Let bare unregistered workspace names (e.g. 'test-ws') fall through to ValidationError when server cwd is outside allowedRoots, while path-like traversals, encodings, ADS colons, and Windows device names still fail closed.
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

async function validateExplicitGitCwdAsync(
    rawCwd: string,
    target: string | undefined,
    pNum: number | undefined,
    registry: ToolHandlerConfig['projectRegistry'],
    config?: ToolHandlerConfig
): Promise<string> {
    const cwdPath = rawCwd.trim()
    if (cwdPath === '') {
        throw new ValidationError("Invalid cwd '': expected a non-empty directory path.")
    }
    assertAbsoluteGitPathOnNetworkTransport(cwdPath, 'cwd', config)
    const roots = buildAllowedGitRoots(config, registry)
    if (roots.length === 0) {
        throw new Error(
            'Git working directory must be a registered repository path or an allowed I/O root'
        )
    }
    await assertSafeDirectoryPathAsync(cwdPath, roots)
    if (!(await pathExistsAsync(cwdPath))) {
        throw new Error(`Git working directory does not exist: ${cwdPath}`)
    }
    if (registry && (pNum !== undefined || target !== undefined)) {
        const netTransport = isEffectiveNetworkTransport(config?.runtime)
        const cwdMatch = await findMatchedRegistryKeyAsync(registry, cwdPath, true, netTransport)
        if (cwdMatch === undefined) {
            const targetReg =
                target !== undefined
                    ? await findMatchedRegistryKeyAsync(registry, target, false, netTransport)
                    : undefined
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
            const targetMatch =
                (await findMatchedRegistryKeyAsync(registry, target, false, netTransport)) ?? target
            if (targetMatch.toLowerCase() !== cwdMatch.toLowerCase()) {
                throw new ValidationError(
                    `cwd '${cwdPath}' (workspace '${cwdMatch}') does not match target workspace '${target}'.`
                )
            }
        }
    }
    return cwdPath
}

async function findRegistryRootForPathAsync(
    registry: ToolHandlerConfig['projectRegistry'],
    target: string
): Promise<string | undefined> {
    if (!registry) return undefined
    const matching = Object.values(registry).filter(
        (entry) => entry.path !== '' && cwdMatchesRegistryPath(entry.path, target)
    )
    if (matching.length === 0) return undefined
    const exists = await Promise.all(matching.map((entry) => pathExistsAsync(entry.path)))
    const idx = exists.findIndex(Boolean)
    return idx >= 0 ? matching[idx]?.path : undefined
}

async function resolveExplicitGitTargetAsync(
    target: string | undefined,
    pNum: number | undefined,
    registry: ToolHandlerConfig['projectRegistry'],
    allowedRoots: string[],
    config?: ToolHandlerConfig
): Promise<string | undefined> {
    if (target !== undefined && target !== '') {
        if (registry) {
            const canonicalKey = findCanonicalRegistryKey(target, registry)
            const entry =
                canonicalKey !== undefined && Object.hasOwn(registry, canonicalKey)
                    ? registry[canonicalKey]
                    : Object.hasOwn(registry, target)
                      ? registry[target]
                      : undefined
            if (
                entry?.path !== undefined &&
                entry.path !== '' &&
                (await pathExistsAsync(entry.path))
            ) {
                return entry.path
            }
        }
        if (isPathLikeGitTarget(target)) {
            assertAbsoluteGitPathOnNetworkTransport(target, 'repo', config)
        }
        if (
            allowedRoots.length > 0 &&
            (await assertSafeGitTargetDirectoryAsync(target, allowedRoots)) &&
            isPathLikeGitTarget(target)
        ) {
            return (await findRegistryRootForPathAsync(registry, target)) ?? target
        }
        throw new ValidationError(
            `Git repository '${target}' did not resolve to an existing path. ${formatRegisteredReposHint(registry)} Pass repo, project_number, or a registered cwd.`
        )
    }
    if (pNum !== undefined && !Number.isNaN(pNum)) {
        const candidates = Object.values(registry ?? {}).filter(
            (entry) => entry.project_number === pNum && entry.path !== ''
        )
        const matches = await Promise.all(candidates.map((entry) => pathExistsAsync(entry.path)))
        const hitIdx = matches.findIndex(Boolean)
        const hit = hitIdx >= 0 ? candidates[hitIdx] : undefined
        if (hit !== undefined) return hit.path
        throw new ValidationError(
            `Git repository for project ${String(pNum)} did not resolve to an existing path. ${formatRegisteredReposHint(registry)}`
        )
    }
    return undefined
}

async function resolveFallbackGitCwdAsync(
    config: ToolHandlerConfig | undefined,
    registry: ToolHandlerConfig['projectRegistry']
): Promise<string> {
    const currentCwd = process.cwd()
    const defaultWs = config?.defaultWorkspaceId?.trim()
    if (
        defaultWs !== undefined &&
        defaultWs !== '' &&
        defaultWs !== '*' &&
        defaultWs.toLowerCase() !== 'default'
    ) {
        const canonicalKey = registry
            ? (findCanonicalRegistryKey(defaultWs, registry) ??
              (Object.hasOwn(registry, defaultWs) ? defaultWs : undefined))
            : undefined
        const defaultEntry =
            canonicalKey !== undefined && registry !== undefined ? registry[canonicalKey] : undefined
        if (
            defaultEntry?.path !== undefined &&
            defaultEntry.path !== '' &&
            (await pathExistsAsync(defaultEntry.path))
        ) {
            return defaultEntry.path
        }
        if (
            !isEffectiveNetworkTransport(config?.runtime) &&
            (await hasGitAncestorAsync(currentCwd)) &&
            (registry === undefined || path.basename(currentCwd).toLowerCase() === defaultWs.toLowerCase())
        ) {
            return currentCwd
        }
        throw new ValidationError(
            `Configured workspace '${defaultWs}' did not resolve to an existing git repository path. ${formatRegisteredReposHint(registry)}`
        )
    }
    // [BOUNDARY] Suppress process.cwd() fallback on network transport to prevent host-CWD repo leakage.
    if (isEffectiveNetworkTransport(config?.runtime)) {
        throw new ValidationError(
            `No git repository target was resolved on network transport. ${formatRegisteredReposHint(registry)} Pass repo, workspace_id, project_number, or an allowed cwd.`
        )
    }
    if (await hasGitAncestorAsync(currentCwd)) return currentCwd
    for (const entry of Object.values(registry ?? {})) {
        if (entry.path !== '' && cwdMatchesRegistryPath(entry.path, currentCwd)) {
            // eslint-disable-next-line no-await-in-loop -- sequential probe short-circuits on first existing registry path
            if (await pathExistsAsync(entry.path)) return entry.path
        }
    }
    throw new ValidationError(
        `No git repository found at server cwd (${currentCwd}) and no matching repo, workspace_id, or project_number was resolved. ${formatRegisteredReposHint(registry)} Pass repo, project_number, or cwd.`
    )
}

async function normalizeGitTargetIdentityAsync(
    raw: string,
    registry: ToolHandlerConfig['projectRegistry'],
    networkTransport = false
): Promise<string> {
    const trimmed = raw.trim()
    if (registry !== undefined) {
        const matched = await findMatchedRegistryKeyAsync(registry, trimmed, false, networkTransport)
        if (matched !== undefined) return matched.toLowerCase()
    }
    const slug = trimmed.split(/[/\\]/).filter(Boolean).pop() ?? trimmed
    if (registry !== undefined) {
        const slugMatched = findCanonicalRegistryKey(slug, registry)
        if (slugMatched !== undefined) return slugMatched.toLowerCase()
    }
    return slug
}

async function assertNoConflictingGitTargetsAsync(
    input: GitWorkingDirInput,
    registry: ToolHandlerConfig['projectRegistry'],
    networkTransport = false
): Promise<void> {
    const repoVal = input.repo?.trim()
    const repoNameVal = input.repo_name?.trim()
    if (
        repoVal !== undefined &&
        repoNameVal !== undefined &&
        (await normalizeGitTargetIdentityAsync(repoVal, registry, networkTransport)) !==
            (await normalizeGitTargetIdentityAsync(repoNameVal, registry, networkTransport))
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
        // eslint-disable-next-line no-await-in-loop -- sequential validation of at most 4 alias strings
        const normalized = await normalizeGitTargetIdentityAsync(trimmed, registry, networkTransport)
        if (firstIdentity === undefined) {
            firstIdentity = normalized
        } else if (normalized !== firstIdentity) {
            throw new ValidationError('Conflicting repository/workspace target aliases were provided.')
        }
    }
}

export async function resolveGitWorkingDirAsync(
    input: GitWorkingDirInput,
    config?: ToolHandlerConfig
): Promise<string> {
    assertNonBlankGitTargetFields(input)
    const registry = resolveEffectiveProjectRegistry(
        config?.projectRegistry,
        config?.runtime,
        config?.allowedIoRoots
    )
    assertAbsoluteGitTargetsOnNetworkTransport(input, registry, config)
    await assertNoConflictingGitTargetsAsync(input, registry, isEffectiveNetworkTransport(config?.runtime))
    const rawTarget = input.repo ?? input.repo_name ?? input.workspace_id ?? input.workspaceId
    const trimmedRawTarget = rawTarget?.trim()
    const target =
        trimmedRawTarget !== undefined && ['default', '*'].includes(trimmedRawTarget.toLowerCase())
            ? undefined
            : trimmedRawTarget
    const pNum = parseGitProjectNumber(input.project_number)
    await assertConsistentGitScopeAsync(
        registry,
        pNum,
        trimmedRawTarget,
        target,
        isEffectiveNetworkTransport(config?.runtime)
    )
    if (input.cwd !== undefined) {
        return validateExplicitGitCwdAsync(input.cwd, target, pNum, registry, config)
    }
    if (
        trimmedRawTarget !== undefined &&
        (trimmedRawTarget === '*' || trimmedRawTarget.toLowerCase() === 'default') &&
        pNum === undefined
    ) {
        throw new ValidationError(
            `workspace_id '${trimmedRawTarget}' cannot identify a git repository without repo, project_number, or cwd. ${formatRegisteredReposHint(registry)}`
        )
    }
    return (
        (await resolveExplicitGitTargetAsync(
            target,
            pNum,
            registry,
            buildAllowedGitRoots(config, registry),
            config
        )) ?? (await resolveFallbackGitCwdAsync(config, registry))
    )
}
