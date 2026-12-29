/**
 * Team Admin Batch Prefetch & Memoization Helpers
 *
 * Shared prefetching and per-workspace RBAC / author resolution caches used by
 * `team_batch_create_entries` and `team_batch_update_entries` / `team_batch_delete_entries`.
 */

import type { JournalEntry, ToolContext } from '../../../../types/index.js'
import type { TeamRole } from '../../../../database/core/interfaces.js'
import { canonicalizeTeamAuthor, resolveScopedTeamRole } from '../rbac.js'
import type { TeamDbInstance } from './batch-delete-helpers.js'

/** Prefetch entries in one batched query when the adapter supports it, otherwise return null for mocks. */
export function prefetchTeamEntriesMap(
    teamDb: TeamDbInstance,
    ids: readonly number[],
    wsId: string,
    includeDeleted = false
): Map<number, JournalEntry> | null {
    if (ids.length === 0) return new Map<number, JournalEntry>()
    if (includeDeleted && typeof teamDb.getEntriesByIdsIncludeDeleted === 'function') {
        return teamDb.getEntriesByIdsIncludeDeleted([...ids], wsId)
    }
    if (!includeDeleted && typeof teamDb.getEntriesByIds === 'function') {
        return teamDb.getEntriesByIds([...ids], wsId)
    }
    return null
}

/** [BOUNDARY] Enforce concrete workspace isolation on wildcard (`'*'`) prefetches (`workspaceId === undefined` allowed for legacy/mock rows). */
export function validateTeamEntryWorkspaceScope(
    rawExisting: JournalEntry | null | undefined,
    wsId: string
): JournalEntry | null {
    if (rawExisting === null || rawExisting === undefined) return null
    return wsId === '*' || rawExisting.workspaceId === undefined || rawExisting.workspaceId === wsId
        ? rawExisting
        : null
}

/** Memoize per-workspace RBAC role lookups within a single batch operation. */
export function createScopedTeamRoleLookup(
    teamDb: TeamDbInstance,
    currentUser: string,
    defaultRole: 'admin' | 'member' | 'viewer' | 'denied',
    rbacActive: boolean
): (workspaceId: string | undefined) => TeamRole | null {
    const cache = new Map<string | undefined, TeamRole | null>()
    return (workspaceId: string | undefined): TeamRole | null => {
        if (!rbacActive) return null
        if (cache.has(workspaceId)) return cache.get(workspaceId) ?? null
        const role = resolveScopedTeamRole(teamDb, currentUser, defaultRole, workspaceId, true)
        cache.set(workspaceId, role)
        return role
    }
}

/** Build a standardized `PERMISSION_DENIED` payload for team ownership checks. */
export function buildTeamPermissionDeniedError(
    err: unknown,
    author: string | null,
    action: string,
    targetLabel: string,
    suggestionVerb: string
): Record<string, unknown> {
    return {
        success: false,
        error:
            err instanceof Error
                ? err.message
                : `Permission Denied: Only the original author ("${author ?? 'none recorded'}") or a team admin can ${action} ${targetLabel}.`,
        code: 'PERMISSION_DENIED',
        category: 'auth',
        suggestion: `You can only ${suggestionVerb} entries that you authored.`,
        recoverable: false,
    }
}

/** Execute `fn` inside a team database transaction when the adapter supports it. */
export function runTeamBatchTx<T>(teamDb: Pick<TeamDbInstance, 'executeInTransaction'> | ToolContext['teamDb'], fn: () => T): T {
    if (teamDb !== undefined && typeof teamDb.executeInTransaction === 'function') {
        return teamDb.executeInTransaction(fn)
    }
    return fn()
}

/**
 * Batch-resolve unique `(author, workspaceId)` pairs via `teamDb.resolveAuthors` when available,
 * falling back to per-batch memoized `canonicalizeTeamAuthor` for mocks.
 */
export function createScopedAuthorCanonicalizer(
    teamDb: TeamDbInstance,
    pairs: Iterable<{ author: string | null | undefined; workspaceId?: string | undefined }>
): (author: string, workspaceId?: string) => string {
    const byWs = new Map<string, Set<string>>()
    for (const pair of pairs) {
        const ws = pair.workspaceId?.trim()
        const rawAuthor = pair.author
        if (
            ws === undefined ||
            ws === '' ||
            ws === '*' ||
            rawAuthor === null ||
            rawAuthor === undefined ||
            rawAuthor === ''
        ) {
            continue
        }
        let authors = byWs.get(ws)
        if (authors === undefined) {
            authors = new Set<string>()
            byWs.set(ws, authors)
        }
        authors.add(rawAuthor)
    }

    const resolvedCache = new Map<string, Map<string, string>>()
    if (typeof teamDb.resolveAuthors === 'function') {
        for (const [ws, authors] of byWs) {
            const batchMap = teamDb.resolveAuthors([...authors], ws)
            const wsCache = new Map<string, string>()
            for (const author of authors) {
                wsCache.set(author, batchMap.get(author) ?? author)
            }
            resolvedCache.set(ws, wsCache)
        }
    }

    return (author: string, workspaceId?: string): string => {
        const trimmedWs = workspaceId?.trim()
        if (trimmedWs === undefined || trimmedWs === '' || trimmedWs === '*') {
            return author
        }
        let wsCache = resolvedCache.get(trimmedWs)
        const cached = wsCache?.get(author)
        if (cached !== undefined) return cached
        const canonical = canonicalizeTeamAuthor(teamDb, author, trimmedWs)
        if (wsCache === undefined) {
            wsCache = new Map<string, string>()
            resolvedCache.set(trimmedWs, wsCache)
        }
        wsCache.set(author, canonical)
        return canonical
    }
}
