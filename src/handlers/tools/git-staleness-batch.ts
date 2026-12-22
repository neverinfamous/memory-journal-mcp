/**
 * Batch target resolution and anchor status filtering helpers for `check_entry_staleness`.
 * Extracted to keep `git-staleness.ts` well below the 470-line watch-list ceiling.
 */

import type { AnchorStatus, ToolHandlerConfig } from '../../types/index.js'
import type { IDatabaseAdapter } from '../../database/core/interfaces.js'
import { ResourceNotFoundError } from '../../types/errors.js'
import { resolveWorkspaceId } from '../../utils/workspace-resolver.js'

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

/** Filter pre-built anchor jobs by requested `status_filter` (`'pending'` or `'stale'`). */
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
