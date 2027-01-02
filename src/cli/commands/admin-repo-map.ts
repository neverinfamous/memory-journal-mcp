/**
 * CLI `admin repo-map` subcommand — renders the live repository map using the
 * exact same engine as `memory://repo-map` / `memory://repo-map/{+repo}`.
 */

import type { Command } from 'commander'
import type { z } from 'zod'

import {
    generateRepoMapMarkdown,
} from '../../handlers/resources/repo-map/generator.js'
import { validateRelativeSegments } from '../../handlers/resources/repo-map/scanner.js'
import {
    DEFAULT_REPO_MAP_DEPTH,
    DEFAULT_REPO_MAP_MAX_ENTRIES,
    MAX_REPO_MAP_DEPTH,
    MAX_REPO_MAP_MAX_ENTRIES,
    MIN_REPO_MAP_DEPTH,
    MIN_REPO_MAP_MAX_ENTRIES,
} from '../../handlers/resources/repo-map/types.js'
import { parseCanonicalPositiveInt } from '../../utils/safe-positive-int.js'
import {
    PROJECT_KEY_CONTROL_CHAR_RE,
    exactRegistryKey,
    hasInvalidRepoPathSegments,
    isForbiddenProjectKey,
    resolveOwnedDefaultProjectNumber,
    sameWorkspaceScope,
    uniqueWorkspaceForProject,
    workspacesForProject,
} from '../../utils/write-scope.js'
import type { adminRepoMapOptionsSchema } from '../schemas.js'
import { assertRawCliPathBounds } from './cli-input-reader.js'
import { formatCliError } from './cli-output.js'
import { getCliCommandDb as getDb, resolveCliServerOptions } from './db-helper.js'

type RepoMapCliOptions = z.infer<typeof adminRepoMapOptionsSchema>

function resolveDefaultCliRepoTarget(
    serverOptions: Awaited<ReturnType<typeof getDb>>['serverOptions'],
    explicitDefaultProject?: number
): { workspaceId: string; projectNumber?: number | undefined; repoPath: string } {
    const registry = serverOptions.projectRegistry
    const rawExplicitDefaultWs = serverOptions.defaultWorkspaceId
    const explicitDefaultWs = rawExplicitDefaultWs?.trim()
    if (
        rawExplicitDefaultWs !== undefined &&
        explicitDefaultWs !== undefined &&
        explicitDefaultWs !== '' &&
        (isForbiddenProjectKey(rawExplicitDefaultWs) || hasInvalidRepoPathSegments(rawExplicitDefaultWs))
    ) {
        throw new Error(`Invalid default workspace '${explicitDefaultWs}' for admin repo-map.`)
    }
    const defaultProj = serverOptions.defaultProjectNumber
    if ((explicitDefaultWs === undefined || explicitDefaultWs === '') && defaultProj !== undefined) {
        const uniqueWs = uniqueWorkspaceForProject(defaultProj, registry)
        if (uniqueWs !== undefined && registry !== undefined) {
            const entry = registry[uniqueWs]
            if (entry?.path === undefined || entry.path.trim() === '') {
                throw new Error(`Registered project '${uniqueWs}' has no local 'path' configured.`)
            }
            assertMatchingDefaultProject(explicitDefaultProject, uniqueWs, defaultProj, registry)
            return { workspaceId: uniqueWs, projectNumber: defaultProj, repoPath: entry.path }
        }
    }

    const defaultWs =
        explicitDefaultWs !== undefined && explicitDefaultWs !== '' ? explicitDefaultWs : 'default'
    if (defaultWs === '*' || isForbiddenProjectKey(defaultWs) || hasInvalidRepoPathSegments(defaultWs)) {
        throw new Error(`Invalid default workspace '${defaultWs}' for admin repo-map.`)
    }
    const matchedDefault = exactRegistryKey(defaultWs, registry)
    if (matchedDefault !== undefined && registry !== undefined) {
        const entry = registry[matchedDefault]
        if (entry?.path === undefined || entry.path.trim() === '') {
            throw new Error(`Registered project '${matchedDefault}' has no local 'path' configured.`)
        }
        assertMatchingDefaultProject(
            explicitDefaultProject,
            matchedDefault,
            entry.project_number,
            registry
        )
        const projectNumber =
            entry.project_number ??
            resolveOwnedDefaultProjectNumber(serverOptions, matchedDefault, registry)
        return {
            workspaceId: matchedDefault,
            ...(projectNumber !== undefined ? { projectNumber } : {}),
            repoPath: entry.path,
        }
    }
    if (
        registry !== undefined &&
        Object.keys(registry).length > 0 &&
        defaultWs.toLowerCase() !== 'default'
    ) {
        throw new Error(`Default workspace '${defaultWs}' is not registered in projectRegistry.`)
    }
    assertMatchingDefaultProject(explicitDefaultProject, defaultWs, undefined, registry)
    const ownedDefaultProj = resolveOwnedDefaultProjectNumber(serverOptions, defaultWs, registry)
    return {
        workspaceId: defaultWs,
        ...(ownedDefaultProj !== undefined ? { projectNumber: ownedDefaultProj } : {}),
        repoPath: process.cwd(),
    }
}

export function assertMatchingDefaultProject(
    defaultProject: number | undefined,
    matched: string,
    entryProjectNumber: number | undefined,
    registry:
        | Record<string, { path?: string | undefined; project_number?: number | undefined }>
        | undefined
): void {
    if (defaultProject === undefined) return
    if (entryProjectNumber !== undefined && defaultProject !== entryProjectNumber) {
        throw new Error(
            `Conflicting --default-project ${String(defaultProject)} for registered project '${matched}' (registered as project #${String(entryProjectNumber)}).`
        )
    }
    if (entryProjectNumber === undefined) {
        const owners = workspacesForProject(defaultProject, registry)
        const foreignOwner = owners.find((ws) => !sameWorkspaceScope(ws, matched, registry))
        if (foreignOwner !== undefined) {
            throw new Error(
                `Conflicting --default-project ${String(defaultProject)}: already assigned to '${foreignOwner}'.`
            )
        }
    }
}

function normalizeCliRepoAndWorkspaceOptions(options: RepoMapCliOptions): {
    repoArg: string | undefined
    wsArg: string | undefined
    requested: string | undefined
} {
    if (options.repo !== undefined && (options.repo.length > 255 || PROJECT_KEY_CONTROL_CHAR_RE.test(options.repo))) {
        throw new Error('Invalid --repo: control characters or overlong repository name.')
    }
    if (options.workspace !== undefined && (options.workspace.length > 255 || PROJECT_KEY_CONTROL_CHAR_RE.test(options.workspace))) {
        throw new Error('Invalid --workspace: control characters or overlong workspace identifier.')
    }
    const repoArg = options.repo?.trim()
    const wsArg = options.workspace?.trim()
    if (repoArg === '') throw new Error("Invalid --repo '': expected a non-empty repository name.")
    if (wsArg === '') throw new Error("Invalid --workspace '': expected a non-empty workspace identifier.")
    const requested = repoArg ?? wsArg
    for (const [label, rawVal, trimmedVal] of [
        ['repository name', options.repo, repoArg],
        ['workspace identifier', options.workspace, wsArg],
    ] as const) {
        if (
            trimmedVal === '*' ||
            (trimmedVal !== undefined &&
                rawVal !== undefined &&
                (isForbiddenProjectKey(rawVal) || hasInvalidRepoPathSegments(rawVal)))
        ) {
            throw new Error(
                trimmedVal === '*'
                    ? "Wildcard '*' is not supported for admin repo-map. Pass a concrete repository name."
                    : `Invalid ${label} '${trimmedVal}' for admin repo-map.`
            )
        }
    }
    return { repoArg, wsArg, requested }
}

// [INVARIANT] Precedence: `--repo` vs `--workspace` (conflicting targets fail closed), exact registry key before unique `#<num>` lookup, `'default'`/empty-registry CWD fallback, and `assertMatchingDefaultProject` conflict rejection.
export function resolveCliRepoTarget(
    options: RepoMapCliOptions,
    serverOptions: Awaited<ReturnType<typeof getDb>>['serverOptions']
): { workspaceId: string; projectNumber?: number | undefined; repoPath: string } {
    const { repoArg, wsArg, requested } = normalizeCliRepoAndWorkspaceOptions(options)
    const registry = serverOptions.projectRegistry
    if (repoArg !== undefined && wsArg !== undefined && !sameWorkspaceScope(repoArg, wsArg, registry)) {
        throw new Error(`Conflicting --repo '${repoArg}' and --workspace '${wsArg}' options.`)
    }

    if (requested !== undefined && requested !== '') {
        const numMatch = /^#?(\d+)$/.exec(requested)
        const parsedNum =
            numMatch?.[1] !== undefined ? parseCanonicalPositiveInt(numMatch[1]) : undefined
        const matched =
            exactRegistryKey(requested, registry) ??
            (parsedNum !== undefined ? uniqueWorkspaceForProject(parsedNum, registry) : undefined)
        if (matched !== undefined && registry !== undefined) {
            const entry = registry[matched]
            if (entry?.path === undefined || entry.path.trim() === '') {
                throw new Error(`Registered project '${matched}' has no local 'path' configured.`)
            }
            assertMatchingDefaultProject(options.defaultProject, matched, entry.project_number, registry)
            const projectNumber =
                entry.project_number ??
                resolveOwnedDefaultProjectNumber(serverOptions, matched, registry)
            return {
                workspaceId: matched,
                ...(projectNumber !== undefined ? { projectNumber } : {}),
                repoPath: entry.path,
            }
        }
        if (requested.toLowerCase() === 'default') {
            assertMatchingDefaultProject(options.defaultProject, 'default', undefined, registry)
            const projectNumber = resolveOwnedDefaultProjectNumber(serverOptions, 'default', registry)
            return {
                workspaceId: 'default',
                ...(projectNumber !== undefined ? { projectNumber } : {}),
                repoPath: process.cwd(),
            }
        }
        if (registry !== undefined && Object.keys(registry).length > 0) {
            throw new Error(`Project '${requested}' is not registered in projectRegistry.`)
        }
        assertMatchingDefaultProject(options.defaultProject, requested, undefined, registry)
        const projectNumber = resolveOwnedDefaultProjectNumber(serverOptions, requested, registry)
        return {
            workspaceId: requested,
            ...(projectNumber !== undefined ? { projectNumber } : {}),
            repoPath: process.cwd(),
        }
    }

    return resolveDefaultCliRepoTarget(serverOptions, options.defaultProject)
}

function validateCliRepoMapBounds(options: RepoMapCliOptions): {
    depth: number
    maxEntries: number
    subpath: string | undefined
} {
    let subpath: string | undefined
    if (options.path !== undefined) {
        assertRawCliPathBounds(options.path, '--path')
        if (options.path.trim() === '') {
            throw new Error("Invalid --path '': expected a non-empty relative subpath.")
        }
        const pathCheck = validateRelativeSegments(options.path)
        if (pathCheck.kind === 'error') {
            throw new Error(formatCliError(pathCheck.error))
        }
        subpath = pathCheck.kind === 'segments' ? pathCheck.normalized : undefined
    }
    const depth = options.depth ?? DEFAULT_REPO_MAP_DEPTH
    if (!Number.isSafeInteger(depth) || depth < MIN_REPO_MAP_DEPTH || depth > MAX_REPO_MAP_DEPTH) {
        throw new Error(
            `Invalid --depth '${String(depth)}'. Expected integer between ${String(MIN_REPO_MAP_DEPTH)} and ${String(MAX_REPO_MAP_DEPTH)}.`
        )
    }
    const maxEntries = options.maxEntries ?? DEFAULT_REPO_MAP_MAX_ENTRIES
    if (!Number.isSafeInteger(maxEntries) || maxEntries < MIN_REPO_MAP_MAX_ENTRIES || maxEntries > MAX_REPO_MAP_MAX_ENTRIES) {
        throw new Error(
            `Invalid --max-entries '${String(maxEntries)}'. Expected integer between ${String(MIN_REPO_MAP_MAX_ENTRIES)} and ${String(MAX_REPO_MAP_MAX_ENTRIES)}.`
        )
    }
    return { depth, maxEntries, subpath }
}

export async function repoMapAction(options: RepoMapCliOptions, command: Command): Promise<void> {
    const { serverOptions, dumpConfigPayload, teamDb } = resolveCliServerOptions(options, command)
    if (options.dumpConfig === true) {
        const { dumpConfigAndExit } = await import('../dump-config.js')
        await dumpConfigAndExit(dumpConfigPayload ?? serverOptions)
        return
    }

    const includeGit = options.git !== false
    const includeAnchors = options.anchors !== false
    let db: Awaited<ReturnType<typeof getDb>>['db'] | undefined
    let exitCode = 0
    try {
        const { depth, maxEntries, subpath } = validateCliRepoMapBounds(options)
        const target = resolveCliRepoTarget(options, serverOptions)
        if (includeAnchors) {
            const opened = await getDb(options, command, { preResolved: { serverOptions, teamDb } })
            db = opened.db
        }
        const anchors =
            includeAnchors && db !== undefined && typeof db.getRepoMapAnchors === 'function'
                ? db.getRepoMapAnchors(target.workspaceId, target.projectNumber)
                : null

        const markdown = await generateRepoMapMarkdown({
            workspaceId: target.workspaceId,
            repoPath: target.repoPath,
            options: {
                subpath,
                depth,
                maxEntries,
                includeGit,
                includeAnchors,
            },
            anchors,
            skipCache: true,
            ...(serverOptions.allowedIoRoots !== undefined
                ? { allowedIoRoots: serverOptions.allowedIoRoots }
                : {}),
        })

        const jsonOutput =
            options.json === true ||
            (options.json === undefined &&
                command.optsWithGlobals<Record<string, unknown>>()['json'] === true)
        if (jsonOutput) {
            process.stdout.write(
                JSON.stringify({
                    workspaceId: target.workspaceId,
                    markdown,
                }) + '\n'
            )
        } else {
            process.stdout.write(markdown + '\n')
        }
    } catch (e) {
        process.stderr.write(`Repo map failed: ${formatCliError(e)}\n`)
        exitCode = 1
    } finally {
        db?.close()
    }
    if (exitCode !== 0) {
        process.exitCode = exitCode
    }
}
