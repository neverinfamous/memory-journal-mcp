/** Batch target resolution, chunked execution, and git/path helpers for `check_entry_staleness`. */

import { execFile } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { promisify } from 'node:util'
import type { AnchorStatus, ToolHandlerConfig } from '../../types/index.js'
import type { IDatabaseAdapter } from '../../database/core/interfaces.js'
import { ResourceNotFoundError, ValidationError } from '../../types/errors.js'
import { isEffectiveNetworkTransport, resolveWorkspaceId } from '../../utils/workspace-resolver.js'
import { getSanitizedGitEnv } from './git-workdir.js'
import {
    assertAnchorWithinRealWorkspaceRoot,
    isOutsideRoot,
    type CompanionWikiFallback,
} from './git-staleness-prefetch.js'

const execFileAsync = promisify(execFile)

export type StalenessStatusFilter = 'pending' | 'stale' | 'all'

export function deduplicatePositiveIds(ids: readonly number[]): number[] {
    const seen = new Set<number>()
    const out: number[] = []
    for (const id of ids) {
        if (!seen.has(id)) {
            seen.add(id)
            out.push(id)
        }
    }
    return out
}

/**
 * Resolve explicit `entry_ids` into workspace-grouped `{ id, timestamp }` batches.
 * Fails closed (`ResourceNotFoundError`) if any requested ID is missing or violates scope.
 */
export function resolveBatchTargetsByWorkspace(
    db: Pick<IDatabaseAdapter, 'getEntryByIdIncludeDeleted' | 'getEntriesByIdsIncludeDeleted'>,
    entryIds: readonly number[],
    rawWs: string | undefined,
    rawProj: number | undefined,
    config: ToolHandlerConfig | undefined
): { workspaces: string[]; targetsByWorkspace: Map<string, { id: number; timestamp: string }[]> } {
    const uniqueIds = deduplicatePositiveIds(entryIds)
    const isWildcard = rawWs?.trim() === '*'
    const defaultWs = resolveWorkspaceId(undefined, undefined, config)
    const concreteWs = isWildcard ? undefined : resolveWorkspaceId(rawWs, rawProj, config)
    const scopeWs = isWildcard ? '*' : concreteWs
    const prefetched =
        typeof db.getEntriesByIdsIncludeDeleted === 'function'
            ? db.getEntriesByIdsIncludeDeleted(uniqueIds, scopeWs)
            : undefined
    const targetsByWorkspace = new Map<string, { id: number; timestamp: string }[]>()

    for (const id of uniqueIds) {
        const entry =
            prefetched !== undefined ? prefetched.get(id) : db.getEntryByIdIncludeDeleted(id, scopeWs)
        if (!entry || (typeof rawProj === 'number' && entry.projectNumber !== rawProj)) {
            throw new ResourceNotFoundError('entry', String(id))
        }
        const entryWs = isWildcard ? (entry.workspaceId ?? defaultWs) : (concreteWs ?? defaultWs)
        if (!isWildcard && concreteWs !== undefined && entry.workspaceId !== concreteWs) {
            throw new ResourceNotFoundError('entry', String(id))
        }
        let bucket = targetsByWorkspace.get(entryWs)
        if (bucket === undefined) {
            bucket = []
            targetsByWorkspace.set(entryWs, bucket)
        }
        bucket.push({ id: entry.id, timestamp: entry.timestamp })
    }

    return {
        workspaces: Array.from(targetsByWorkspace.keys()),
        targetsByWorkspace,
    }
}

/** Filter pre-built anchor jobs by `status_filter` (`'pending'`, `'stale'`, or `'all'`/`undefined` for an unfiltered copy). */
export function filterAnchorJobsByStatus<
    T extends { anchor: { status: AnchorStatus } },
>(jobs: readonly T[], statusFilter: StalenessStatusFilter | undefined): T[] {
    if (statusFilter === undefined || statusFilter === 'all') return [...jobs]
    return jobs.filter((job) => job.anchor.status === statusFilter)
}

export async function awaitAllSettledOrThrow<T>(tasks: readonly Promise<T>[]): Promise<T[]> {
    const settled = await Promise.allSettled(tasks)
    const values: T[] = []
    for (const outcome of settled) {
        if (outcome.status === 'rejected') {
            throw outcome.reason instanceof Error
                ? outcome.reason
                : new Error(String(outcome.reason))
        }
        values.push(outcome.value)
    }
    return values
}

export async function runAnchorChunksSequentially<TJob, TRow>(
    anchorJobs: readonly TJob[],
    evaluateOne: (job: TJob) => Promise<TRow>,
    concurrency = 8
): Promise<TRow[]> {
    const step = Number.isSafeInteger(concurrency) && concurrency >= 1 ? concurrency : 8
    const chunks: (readonly TJob[])[] = []
    for (let i = 0; i < anchorJobs.length; i += step) {
        chunks.push(anchorJobs.slice(i, i + step))
    }
    const rows: TRow[] = []
    await chunks.reduce(async (prev, chunk) => {
        await prev
        rows.push(...(await awaitAllSettledOrThrow(chunk.map((job) => evaluateOne(job)))))
    }, Promise.resolve())
    return rows
}

function stderrText(err: unknown): string {
    if (typeof err !== 'object' || err === null || !('stderr' in err)) return ''
    const stderr = err.stderr
    if (typeof stderr === 'string') return stderr
    if (stderr instanceof Uint8Array) return new TextDecoder().decode(stderr)
    return ''
}

/** Read the latest git tag, returning `null` when no tags exist or output is empty/option-like; maps non-repo errors to `ValidationError` and propagates other errors. */
export async function readLatestGitTag(
    cwd: string,
    ceilingDir?: string,
    networkTransport?: boolean
): Promise<string | null> {
    const baseEnv = getSanitizedGitEnv()
    const env =
        ceilingDir !== undefined && ceilingDir.length > 0
            ? { ...baseEnv, GIT_CEILING_DIRECTORIES: ceilingDir }
            : baseEnv
    try {
        const { stdout } = await execFileAsync(
            'git',
            ['-c', 'core.fsmonitor=false', '--no-optional-locks', 'describe', '--tags', '--abbrev=0'],
            {
                cwd,
                encoding: 'utf-8',
                windowsHide: true,
                timeout: 5000,
                env,
            }
        )
        const described = stdout.trim()
        return described === '' || described.startsWith('-') ? null : described
    } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err)
        const combined = `${message}\n${stderrText(err)}`
        if (combined.includes('No names found')) return null
        if (/not a git repository/i.test(combined)) {
            throw new ValidationError(
                (networkTransport ?? isEffectiveNetworkTransport(undefined))
                    ? 'Git command failed because the target path is not a valid git repository. Pass a registered repo, project_number, or valid git cwd.'
                    : `Git command failed because '${cwd}' is not a valid git repository. Pass a registered repo, project_number, or valid git cwd.`
            )
        }
        throw err
    }
}

export async function tryRealpathAsync(targetPath: string): Promise<string | undefined> {
    try {
        return await fs.promises.realpath(targetPath)
    } catch {
        return undefined
    }
}

// [BOUNDARY] Companion `<repo>.wiki` fallback runs only on main-repo ENOENT, re-validates containment/symlinks, and swaps the commit counter when found.
export async function resolveAnchorExistenceWithWikiFallback(
    resolvedRoot: string,
    fullPath: string,
    relAnchorFile: string,
    rawAnchorPath: string,
    precomputedRealRoot: string | undefined,
    countCommitsSince: (anchorPath: string, since: string) => Promise<number>,
    wikiFallback: CompanionWikiFallback | undefined
): Promise<{ isDeleted: boolean; activeCountCommits: (anchorPath: string, since: string) => Promise<number> }> {
    const isDeleted = await assertAnchorWithinRealWorkspaceRoot(
        resolvedRoot,
        fullPath,
        rawAnchorPath,
        precomputedRealRoot
    )
    if (isDeleted && wikiFallback !== undefined) {
        const wikiFullPath = path.resolve(wikiFallback.wikiRoot, relAnchorFile)
        if (!isOutsideRoot(wikiFallback.wikiRoot, wikiFullPath)) {
            const wikiDeleted = await assertAnchorWithinRealWorkspaceRoot(
                wikiFallback.wikiRoot,
                wikiFullPath,
                rawAnchorPath,
                wikiFallback.wikiRealRoot
            )
            if (!wikiDeleted) {
                return { isDeleted: false, activeCountCommits: wikiFallback.countCommitsSince }
            }
        }
    }
    return { isDeleted, activeCountCommits: countCommitsSince }
}
