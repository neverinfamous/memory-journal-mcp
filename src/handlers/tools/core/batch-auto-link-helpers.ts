/**
 * Batch & Deterministic Auto-Link Helpers
 *
 * [INTENT] Prefetches both same-session entries and shared-anchor peers in O(1) queries
 * per batch scope and forwards resolved target `projectNumber`s into `linkRequestedRelationships`
 * so auto-linking inside `batch_create_entries`, `team_batch_create_entries`, and `create_entry`
 * never triggers N+1 `getEntriesSharingAnchors` or `getEntryById` lookups.
 */

import type { IDatabaseAdapter } from '../../../database/core/interfaces.js'
import { isoDaysAgo } from '../../../database/sqlite-adapter/graph-pivots.js'
import type { JournalEntry } from '../../../types/index.js'
import type { VectorSearchManager } from '../../../vector/vector-search-manager/index.js'
import { linkRequestedRelationships } from '../relationship-linking.js'
import {
    computeDeterministicSuggestedLinks,
    type PrefetchedAnchorPeer,
    type PrefetchedAnchorPeersMap,
    type SuggestedLink,
    type TargetProjectsMap,
} from './link-suggestions.js'

const BATCH_ANCHOR_LOOKBACK_DAYS = 30
const BATCH_DETERMINISTIC_LIMIT = 2

export function applyDeterministicAutoLinkCandidates(params: {
    db: IDatabaseAdapter
    createdEntryId: number
    candidateSuggestions: readonly SuggestedLink[]
    wsId: string
    projectNumber: number | undefined
    relationshipWarnings: string[]
    prefetchedTargets?: TargetProjectsMap | undefined
}): number {
    const {
        db,
        createdEntryId,
        candidateSuggestions,
        wsId,
        projectNumber,
        relationshipWarnings,
        prefetchedTargets,
    } = params
    const autoTargets = candidateSuggestions
        .filter((s) => s.reason === 'same-session' || s.reason === 'shared-anchor')
        .slice(0, BATCH_DETERMINISTIC_LIMIT)
    if (autoTargets.length > 0) {
        relationshipWarnings.push(
            ...linkRequestedRelationships(
                db,
                createdEntryId,
                autoTargets.map((t) => ({ targetId: t.targetId, relationType: t.relationType })),
                wsId,
                projectNumber,
                prefetchedTargets !== undefined && prefetchedTargets.size > 0
                    ? prefetchedTargets
                    : undefined
            )
        )
    }
    return autoTargets.length
}

export interface ApplyAutoLinksParams {
    db: IDatabaseAdapter
    vectorManager?: VectorSearchManager | undefined
    createdEntry: JournalEntry
    wsId: string
    projectNumber: number | undefined
    sessionId: string | undefined
    relationshipWarnings: string[]
    tags?: readonly string[] | undefined
    hasExplicitRelationships?: boolean
    hasAnchors?: boolean | undefined
    prefetchedSessionEntries?: ReadonlyMap<string, readonly JournalEntry[]> | undefined
    prefetchedAnchorPeers?: PrefetchedAnchorPeersMap | undefined
}

export function prefetchBatchAutoLinkSessions(
    db: IDatabaseAdapter,
    requests: readonly { wsId: string; sessionId: string | undefined }[]
): ReadonlyMap<string, readonly JournalEntry[]> | undefined {
    if (typeof db.getEntriesBySession !== 'function' || requests.length === 0) return undefined
    const countsByKey = new Map<string, { wsId: string; sessionId: string; count: number }>()
    for (const req of requests) {
        const trimmed = req.sessionId?.trim() ?? ''
        if (trimmed === '') continue
        const key = `${req.wsId}\0${trimmed}`
        const existing = countsByKey.get(key)
        if (existing !== undefined) existing.count += 1
        else countsByKey.set(key, { wsId: req.wsId, sessionId: trimmed, count: 1 })
    }
    if (countsByKey.size === 0) return undefined
    const prefetched = new Map<string, readonly JournalEntry[]>()
    for (const [key, item] of countsByKey) {
        prefetched.set(
            key,
            db.getEntriesBySession(item.sessionId, Math.max(5, item.count + 5), item.wsId)
        )
    }
    return prefetched
}

function countEligibleSessionMatches(
    entryId: number,
    wsId: string,
    projectNumber: number | undefined,
    sessionId: string | undefined,
    prefetchedSessionEntries: ReadonlyMap<string, readonly JournalEntry[]> | undefined
): number {
    const trimmed = sessionId?.trim() ?? ''
    if (trimmed === '' || prefetchedSessionEntries === undefined) return 0
    const entries = prefetchedSessionEntries.get(`${wsId}\0${trimmed}`)
    if (entries === undefined) return 0
    let matched = 0
    for (const candidate of entries) {
        if (candidate.id === entryId) continue
        if (candidate.deletedAt !== undefined && candidate.deletedAt !== null) continue
        if (projectNumber !== undefined && candidate.projectNumber !== projectNumber) continue
        if (++matched >= BATCH_DETERMINISTIC_LIMIT) break
    }
    return matched
}

/**
 * Prefetch shared-anchor peers for anchored batch `auto_link` items whose session pool did not
 * already saturate the 2-link cap, avoiding N+1 `getEntriesSharingAnchors` calls inside transactions.
 */
export function prefetchBatchAutoLinkAnchorPeers(
    db: IDatabaseAdapter,
    requests: readonly {
        entryId: number
        wsId: string
        projectNumber: number | undefined
        sessionId: string | undefined
    }[],
    prefetchedSessionEntries?: ReadonlyMap<string, readonly JournalEntry[]>
): PrefetchedAnchorPeersMap | undefined {
    if (typeof db.getEntriesSharingAnchorsBatch !== 'function' || requests.length === 0) {
        return undefined
    }
    const groups = new Map<
        string,
        { wsId: string; projectNumber: number | undefined; ids: number[] }
    >()
    for (const req of requests) {
        if (
            countEligibleSessionMatches(
                req.entryId,
                req.wsId,
                req.projectNumber,
                req.sessionId,
                prefetchedSessionEntries
            ) >= BATCH_DETERMINISTIC_LIMIT
        ) {
            continue
        }
        const key = `${req.wsId}\0${req.projectNumber !== undefined ? String(req.projectNumber) : ''}`
        let group = groups.get(key)
        if (group === undefined) {
            group = { wsId: req.wsId, projectNumber: req.projectNumber, ids: [] }
            groups.set(key, group)
        }
        group.ids.push(req.entryId)
    }
    if (groups.size === 0) return undefined
    const sinceIso = isoDaysAgo(BATCH_ANCHOR_LOOKBACK_DAYS)
    const combined = new Map<number, readonly PrefetchedAnchorPeer[]>()
    for (const group of groups.values()) {
        const batchMap = db.getEntriesSharingAnchorsBatch(
            group.ids,
            sinceIso,
            5,
            group.wsId,
            group.projectNumber
        )
        for (const [entryId, peers] of batchMap) {
            combined.set(entryId, peers)
        }
    }
    return combined.size > 0 ? combined : undefined
}

export function applyDeterministicAutoLinksForEntry(params: ApplyAutoLinksParams): number {
    const {
        db,
        createdEntry,
        wsId,
        projectNumber,
        sessionId,
        relationshipWarnings,
        tags,
        hasExplicitRelationships = false,
        hasAnchors,
        prefetchedSessionEntries,
        prefetchedAnchorPeers,
    } = params
    if (hasExplicitRelationships || tags?.includes('commit-narrative') === true) {
        return 0
    }
    const targetProjects: TargetProjectsMap = new Map()
    const candidates = computeDeterministicSuggestedLinks({
        db,
        entryId: createdEntry.id,
        workspaceId: wsId,
        projectNumber,
        sessionId,
        hasAnchors,
        limit: BATCH_DETERMINISTIC_LIMIT,
        prefetchedSessionEntries,
        prefetchedAnchorPeers,
        targetProjectsOut: targetProjects,
    })
    return applyDeterministicAutoLinkCandidates({
        db,
        createdEntryId: createdEntry.id,
        candidateSuggestions: candidates,
        wsId,
        projectNumber,
        relationshipWarnings,
        prefetchedTargets: targetProjects,
    })
}

export function applyAutoLinksForEntry(params: ApplyAutoLinksParams): Promise<number> {
    return Promise.resolve(applyDeterministicAutoLinksForEntry(params))
}
