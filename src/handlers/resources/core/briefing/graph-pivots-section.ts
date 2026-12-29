/**
 * Briefing — Graph Pivots Section
 * [BOUNDARY] Degrades core-vs-optional pivot subqueries independently and gates tool hints on active filter visibility.
 *
 * Token-cheap cross-source pivots between journal entries, git commits and the
 * relationship graph (~50-80 tokens total):
 * - per-entry link degree (`↔N`, or `⚪` when unlinked)
 * - commit → entry refs (`→#id`) resolved from `auto_context.commits`
 * - recency-scoped "active threads" replacing all-time hubs
 * - 14-day unlinked rate replacing the all-time orphan ratio alert
 *
 * Disable with `--no-briefing-graph`, `BRIEFING_GRAPH=false`, config
 * `briefingGraph: false`, or `update_configuration({ briefing_graph: false })`.
 */

import {
    isoDaysAgo,
    type DecisionConflictPair,
    type OpenBlockerEdge,
    type StaleAnchorSummary,
} from '../../../../database/sqlite-adapter/graph-pivots.js'
import {
    isToolVisibleForFilter,
    type ToolFilterConfig,
} from '../../../../filtering/tool-filter.js'
import { logger } from '../../../../utils/logger.js'
import { createNullProtoRecord } from '../../../../utils/type-guards.js'
import { sliceUntrustedInline } from '../../fencing-helpers.js'
import type { ResourceContext } from '../../shared.js'
import {
    ACTIVE_THREAD_LIMIT,
    normalizeActiveThreadDedupKey,
    selectActiveThreads,
    stripTrailingProvenanceParens,
    THREAD_PREVIEW_LENGTH,
} from './active-thread-selection.js'
import { extractPreview } from './preview-helpers.js'

export {
    normalizeActiveThreadDedupKey,
    selectActiveThreads,
    stripTrailingProvenanceParens,
}

/** Recency window (days) for active threads and the unlinked rate. */
export const GRAPH_PIVOT_WINDOW_DAYS = 14
const OPEN_BLOCKER_LIMIT = 2
const DECISION_CONFLICT_LIMIT = 3
const STALE_ANCHOR_ID_LIMIT = 3
const DIRTY_DECISION_LIMIT = 3

export interface BriefingActiveThread {
    id: number
    type: string
    preview: string
    links: number
}

export interface BriefingGraphPivots {
    windowDays: number
    /** Live link degree per briefing entry id (0 = unlinked). */
    degrees: Record<number, number>
    /** Abbreviated commit hash → earliest entry id carrying it in `auto_context.commits`. */
    commitRefs: Record<string, number>
    activeThreads: BriefingActiveThread[]
    recentEntries: number
    unlinkedEntries: number
    openBlockers?: OpenBlockerEdge[] | undefined
    decisionConflicts?: DecisionConflictPair[] | undefined
    staleAnchors?: StaleAnchorSummary | undefined
    dirtyTouchedDecisions?: number[] | undefined
}

/** How hint strings should name operations for the active tool surface. */
export type BriefingToolNaming = 'codemode' | 'direct'

/**
 * Codemode-only surfaces cannot call direct tool names, so hints must use `mj.*` APIs.
 */
export function resolveBriefingToolNaming(filterConfig: ToolFilterConfig | null | undefined): BriefingToolNaming {
    if (!filterConfig) return 'direct'
    const enabled = filterConfig.enabledTools
    if (enabled.has('visualize_relationships') || enabled.has('get_entry_by_id')) return 'direct'
    return enabled.has('mj_execute_code') ? 'codemode' : 'direct'
}

const READONLY_DIRECT_HINT_TOOLS = new Set<string>([
    'visualize_relationships',
    'get_entry_by_id',
    'team_get_entry_by_id',
    'list_projects',
])

/**
 * Resolve a single tool hint accurately across mixed presets (`starter`, `essential`, `readonly`,
 * `codemode`, `full`): prefers direct tool name when that specific tool is enabled and visible,
 * otherwise `mj.*` when Code Mode (`mj_execute_code`) is enabled and `codemodeFullAccess` is true (or `''` when a mutating tool is
 * blocked by an active partial-readonly filter such as `readonly,+create_entry`).
 */
export function resolveToolHintName(
    filterConfig: ToolFilterConfig | null | undefined,
    directToolName: string,
    codemodeHint: string,
    directHint: string = directToolName,
    codemodeFullAccess = true
): string {
    if (!filterConfig) return directHint
    const isReadOnlyTool = READONLY_DIRECT_HINT_TOOLS.has(directToolName)
    const visible = isToolVisibleForFilter(directToolName, isReadOnlyTool, filterConfig.raw)
    if (!visible) return ''
    const enabled = filterConfig.enabledTools
    if (enabled.has(directToolName)) return directHint
    return codemodeFullAccess && enabled.has('mj_execute_code') ? codemodeHint : ''
}

/** Unfenced first meaningful line of an entry, clipped for labels (shared preview rules). */
export function previewLabelText(content: string): string {
    return extractPreview(content, THREAD_PREVIEW_LENGTH, { firstLineOnly: true })
}

/** First meaningful line of an entry, clipped to a short fenced label. */
export function previewLabel(content: string): string {
    return sliceUntrustedInline(previewLabelText(content), THREAD_PREVIEW_LENGTH + 1)
}

function logPivotSubqueryError(operation: string, error: unknown): void {
    logger.warning(`Briefing graph pivot subquery '${operation}' failed (non-critical)`, {
        module: 'BRIEFING',
        operation,
        error: error instanceof Error ? error.message : String(error),
    })
}

function safeLoadDegrees(
    db: NonNullable<ResourceContext['db']>,
    entryIds: readonly number[],
    ws: string
): { degrees: Record<number, number>; ok: boolean; attempted: boolean } {
    if (entryIds.length === 0) {
        return { degrees: createNullProtoRecord<number>(), ok: false, attempted: false }
    }
    if (typeof db.getRelationshipDegrees !== 'function') {
        return { degrees: createNullProtoRecord<number>(), ok: false, attempted: true }
    }
    try {
        const degreeMap = db.getRelationshipDegrees(entryIds, ws)
        const degrees = createNullProtoRecord<number>()
        for (const [id, degree] of degreeMap) degrees[id] = degree
        return { degrees, ok: true, attempted: true }
    } catch (error) {
        logPivotSubqueryError('graph-pivots-degrees', error)
        return { degrees: createNullProtoRecord<number>(), ok: false, attempted: true }
    }
}

function safeLoadCommitRefs(
    db: NonNullable<ResourceContext['db']>,
    commitHashes: readonly string[],
    ws: string
): Record<string, number> {
    const commitRefs = createNullProtoRecord<number>()
    if (commitHashes.length === 0 || typeof db.getEntryIdsByCommitShas !== 'function') {
        return commitRefs
    }
    try {
        const refMap = db.getEntryIdsByCommitShas(commitHashes, ws)
        for (const hash of commitHashes) {
            const id = refMap.get(hash.trim().toLowerCase())
            if (id !== undefined) commitRefs[hash] = id
        }
    } catch (error) {
        logPivotSubqueryError('graph-pivots-commits', error)
    }
    return commitRefs
}

function safeLoadOpenBlockers(
    db: NonNullable<ResourceContext['db']>,
    ws: string
): OpenBlockerEdge[] | undefined {
    if (typeof db.getOpenBlockers !== 'function') return undefined
    try {
        const blockers = db.getOpenBlockers(OPEN_BLOCKER_LIMIT, ws)
        return blockers.length > 0 ? blockers : undefined
    } catch (error) {
        logPivotSubqueryError('graph-pivots-blockers', error)
        return undefined
    }
}

function safeLoadDecisionConflicts(
    db: NonNullable<ResourceContext['db']>,
    ws: string,
    now: number
): DecisionConflictPair[] | undefined {
    if (typeof db.getDecisionConflicts !== 'function') return undefined
    try {
        const conflicts = db.getDecisionConflicts(DECISION_CONFLICT_LIMIT, ws, now)
        return conflicts.length > 0 ? conflicts : undefined
    } catch (error) {
        logPivotSubqueryError('graph-pivots-decision-conflicts', error)
        return undefined
    }
}

/**
 * Load stale-anchor summary counts and sample IDs, preferring entries not already shown in
 * `Latest:`, `Summary:`, or `Active threads` (`excludeIds`).
 */
function safeLoadStaleAnchors(
    db: NonNullable<ResourceContext['db']>,
    ws: string,
    excludeIds: ReadonlySet<number>,
    now?: number
): StaleAnchorSummary | undefined {
    if (typeof db.getStaleAnchorSummary !== 'function') return undefined
    try {
        const limit = STALE_ANCHOR_ID_LIMIT + excludeIds.size
        const stale =
            now !== undefined
                ? db.getStaleAnchorSummary(limit, ws, now)
                : db.getStaleAnchorSummary(limit, ws)
        if (stale.totalStaleEntries <= 0) return undefined
        const distinct = stale.entryIds.filter((id) => !excludeIds.has(id))
        const entryIds =
            distinct.length >= STALE_ANCHOR_ID_LIMIT
                ? distinct.slice(0, STALE_ANCHOR_ID_LIMIT)
                : [...distinct, ...stale.entryIds.filter((id) => excludeIds.has(id))].slice(
                      0,
                      STALE_ANCHOR_ID_LIMIT
                  )
        return { totalStaleEntries: stale.totalStaleEntries, entryIds }
    } catch (error) {
        logPivotSubqueryError('graph-pivots-stale-anchors', error)
        return undefined
    }
}

function safeLoadDirtyTouchedDecisions(
    db: NonNullable<ResourceContext['db']>,
    dirtyPaths: readonly string[] | undefined,
    ws: string
): number[] | undefined {
    if (
        !dirtyPaths ||
        dirtyPaths.length === 0 ||
        typeof db.getAnchoredEntriesForPaths !== 'function'
    ) {
        return undefined
    }
    try {
        const ids = db.getAnchoredEntriesForPaths(dirtyPaths, DIRTY_DECISION_LIMIT, ws)
        return ids.length > 0 ? ids : undefined
    } catch (error) {
        logPivotSubqueryError('graph-pivots-dirty-anchors', error)
        return undefined
    }
}

function safeLoadActiveThreads(
    db: NonNullable<ResourceContext['db']>,
    since: string,
    ws: string,
    entryIds: readonly number[],
    shownIds: Set<number>,
    shownUnfencedTexts: readonly string[] | undefined,
    now?: number
): { activeThreads: BriefingActiveThread[]; ok: boolean } {
    if (typeof db.getActiveThreads !== 'function') {
        return { activeThreads: [], ok: false }
    }
    try {
        let supersededIds: Set<number> | undefined
        if (entryIds.length > 0 && typeof db.getSupersededTargets === 'function') {
            try {
                supersededIds = db.getSupersededTargets(entryIds, ws)
            } catch (supersededErr: unknown) {
                logPivotSubqueryError('graph-pivots-superseded', supersededErr)
                supersededIds = undefined
            }
        }
        const fetchLimit =
            ACTIVE_THREAD_LIMIT * 3 + shownIds.size + (supersededIds?.size ?? 0)
        const rawThreads =
            now !== undefined
                ? db.getActiveThreads(since, fetchLimit, ws, new Date(now).toISOString())
                : db.getActiveThreads(since, fetchLimit, ws)
        const selected = selectActiveThreads(
            rawThreads,
            shownIds,
            ws,
            shownUnfencedTexts,
            supersededIds
        )
        return {
            activeThreads: selected.map((t) => ({
                id: t.entryId,
                type: t.entryType,
                preview: previewLabel(t.content),
                links: t.recentLinks,
            })),
            ok: true,
        }
    } catch (error) {
        logPivotSubqueryError('graph-pivots-threads', error)
        return { activeThreads: [], ok: false }
    }
}

/**
 * Compute graph pivots for the briefing. Returns undefined when the adapter lacks the
 * pivot queries (e.g. test mocks) or every core pivot query fails, so the briefing
 * degrades to the legacy Graph row.
 */
export function buildGraphPivots(
    context: ResourceContext,
    workspaceId: string | undefined,
    entryIds: readonly number[],
    commitHashes: readonly string[],
    now?: number,
    dirtyPaths?: readonly string[],
    shownUnfencedTexts?: readonly string[]
): BriefingGraphPivots | undefined {
    const ctx: Partial<ResourceContext> | undefined = context
    const db = ctx?.db
    if (
        db === undefined ||
        db === null ||
        typeof db.getRelationshipDegrees !== 'function' ||
        typeof db.getActiveThreads !== 'function' ||
        typeof db.getRecentLinkageStats !== 'function'
    ) {
        return undefined
    }
    const effectiveNow = now ?? Date.now()
    const ws = workspaceId ?? 'default'
    const since = isoDaysAgo(GRAPH_PIVOT_WINDOW_DAYS, effectiveNow)
    const { degrees, ok: degreesOk, attempted: degreesAttempted } = safeLoadDegrees(db, entryIds, ws)
    const commitRefs = safeLoadCommitRefs(db, commitHashes, ws)
    const shownIds = new Set(entryIds)
    const { activeThreads, ok: threadsOk } = safeLoadActiveThreads(
        db,
        since,
        ws,
        entryIds,
        shownIds,
        shownUnfencedTexts,
        now
    )

    let stats = { recentEntries: 0, unlinkedEntries: 0 }
    let statsOk = false
    try {
        stats = db.getRecentLinkageStats(since, ws)
        statsOk = true
    } catch (error) {
        logPivotSubqueryError('graph-pivots-linkage', error)
    }

    if ((!degreesAttempted || !degreesOk) && !threadsOk && !statsOk) return undefined
    const openBlockers = safeLoadOpenBlockers(db, ws)
    const decisionConflicts = safeLoadDecisionConflicts(db, ws, effectiveNow)
    const staleExcludeIds = new Set([...shownIds, ...activeThreads.map((t) => t.id)])
    const staleAnchors = safeLoadStaleAnchors(db, ws, staleExcludeIds, now)
    const dirtyTouchedDecisions = safeLoadDirtyTouchedDecisions(db, dirtyPaths, ws)
    return {
        windowDays: GRAPH_PIVOT_WINDOW_DAYS,
        degrees,
        commitRefs,
        activeThreads,
        recentEntries: stats.recentEntries,
        unlinkedEntries: stats.unlinkedEntries,
        ...(openBlockers !== undefined ? { openBlockers } : {}),
        ...(decisionConflicts !== undefined ? { decisionConflicts } : {}),
        ...(staleAnchors !== undefined ? { staleAnchors } : {}),
        ...(dirtyTouchedDecisions !== undefined ? { dirtyTouchedDecisions } : {}),
    }
}

/** ` ↔N` for linked entries, ` ⚪` for unlinked; empty when the degree is unknown. */
export function degreeSuffix(pivots: BriefingGraphPivots | undefined, entryId: number): string {
    if (!pivots || !Object.hasOwn(pivots.degrees, entryId)) return ''
    const degree = pivots.degrees[entryId]
    if (degree === undefined) return ''
    return degree > 0 ? ` ↔${String(degree)}` : ' ⚪'
}

/** Unlinked ratio worth surfacing as a health alert (enough samples, > 30% unlinked). */
export function isRecentUnlinkedAlert(pivots: BriefingGraphPivots | undefined): boolean {
    if (!pivots || pivots.recentEntries < 5) return false
    return pivots.unlinkedEntries / pivots.recentEntries > 0.3
}
