/**
 * CLI `admin repo-map` subcommand — renders the live repository map using the
 * exact same engine as `memory://repo-map` / `memory://repo-map/{+repo}`.
 */

import type { Command } from 'commander'
import type { z } from 'zod'

import {
    generateRepoMapMarkdown,
} from '../../handlers/resources/repo-map/index.js'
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
    exactRegistryKey,
    isForbiddenProjectKey,
    uniqueWorkspaceForProject,
} from '../../utils/write-scope.js'
import type { adminRepoMapOptionsSchema } from '../schemas.js'
import { formatCliError } from './cli-output.js'
import { getCliCommandDb as getDb } from './db-helper.js'

type RepoMapCliOptions = z.infer<typeof adminRepoMapOptionsSchema>

export function resolveCliRepoTarget(
    options: RepoMapCliOptions,
    serverOptions: Awaited<ReturnType<typeof getDb>>['serverOptions']
): { workspaceId: string; projectNumber?: number | undefined; repoPath: string } {
    if (options.repo?.trim() === '') {
        throw new Error("Invalid --repo '': expected a non-empty repository name.")
    }
    if (options.workspace?.trim() === '') {
        throw new Error("Invalid --workspace '': expected a non-empty workspace identifier.")
    }
    const requested = options.repo?.trim() ?? options.workspace?.trim()
    if (requested === '*' || (requested !== undefined && isForbiddenProjectKey(requested))) {
        throw new Error(
            requested === '*'
                ? "Wildcard '*' is not supported for admin repo-map. Pass a concrete repository name."
                : `Invalid repository name '${requested}' for admin repo-map.`
        )
    }

    const registry = serverOptions.projectRegistry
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
            return {
                workspaceId: matched,
                ...(entry.project_number !== undefined ? { projectNumber: entry.project_number } : {}),
                repoPath: entry.path,
            }
        }
        if (requested.toLowerCase() === 'default') {
            return { workspaceId: 'default', repoPath: process.cwd() }
        }
        if (registry !== undefined && Object.keys(registry).length > 0) {
            throw new Error(`Project '${requested}' is not registered in projectRegistry.`)
        }
        return { workspaceId: requested, repoPath: process.cwd() }
    }

    const defaultWs = serverOptions.defaultWorkspaceId?.trim() || 'default'
    if (defaultWs === '*' || isForbiddenProjectKey(defaultWs)) {
        throw new Error(`Invalid default workspace '${defaultWs}' for admin repo-map.`)
    }
    const matchedDefault = exactRegistryKey(defaultWs, registry)
    if (matchedDefault !== undefined && registry !== undefined) {
        const entry = registry[matchedDefault]
        if (entry?.path === undefined || entry.path.trim() === '') {
            throw new Error(`Registered project '${matchedDefault}' has no local 'path' configured.`)
        }
        return {
            workspaceId: matchedDefault,
            ...(entry.project_number !== undefined ? { projectNumber: entry.project_number } : {}),
            repoPath: entry.path,
        }
    }
    return {
        workspaceId: defaultWs,
        ...(serverOptions.defaultProjectNumber !== undefined
            ? { projectNumber: serverOptions.defaultProjectNumber }
            : {}),
        repoPath: process.cwd(),
    }
}

export async function repoMapAction(options: RepoMapCliOptions, command: Command): Promise<void> {
    if (options.path?.trim() === '') {
        process.stderr.write("Repo map failed: Invalid --path '': expected a non-empty relative subpath.\n")
        process.exit(1)
    }
    const depth = options.depth ?? DEFAULT_REPO_MAP_DEPTH
    if (depth < MIN_REPO_MAP_DEPTH || depth > MAX_REPO_MAP_DEPTH) {
        process.stderr.write(
            `Repo map failed: Invalid --depth '${String(depth)}'. Expected integer between ${String(MIN_REPO_MAP_DEPTH)} and ${String(MAX_REPO_MAP_DEPTH)}.\n`
        )
        process.exit(1)
    }
    const maxEntries = options.maxEntries ?? DEFAULT_REPO_MAP_MAX_ENTRIES
    if (maxEntries < MIN_REPO_MAP_MAX_ENTRIES || maxEntries > MAX_REPO_MAP_MAX_ENTRIES) {
        process.stderr.write(
            `Repo map failed: Invalid --max-entries '${String(maxEntries)}'. Expected integer between ${String(MIN_REPO_MAP_MAX_ENTRIES)} and ${String(MAX_REPO_MAP_MAX_ENTRIES)}.\n`
        )
        process.exit(1)
    }

    const { db, serverOptions } = await getDb(options, command)
    let exitCode = 0
    try {
        const target = resolveCliRepoTarget(options, serverOptions)
        const includeGit = options.git !== false
        const includeAnchors = options.anchors !== false
        const anchors =
            includeAnchors && typeof db.getRepoMapAnchors === 'function'
                ? db.getRepoMapAnchors(target.workspaceId, target.projectNumber)
                : null

        const markdown = await generateRepoMapMarkdown({
            workspaceId: target.workspaceId,
            repoPath: target.repoPath,
            options: {
                subpath: options.path?.trim(),
                depth,
                maxEntries,
                includeGit,
                includeAnchors,
            },
            anchors,
            skipCache: true,
        })

        if (options.json === true) {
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
        db.close()
    }
    if (exitCode !== 0) {
        process.exit(exitCode)
    }
}
