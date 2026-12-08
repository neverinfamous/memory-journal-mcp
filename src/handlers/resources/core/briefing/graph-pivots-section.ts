/**
 * Briefing — Graph Pivots Section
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
    type ActiveThreadRow,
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
import { clipPreview, extractPreview } from './preview-helpers.js'

/** Recency window (days) for active threads and the unlinked rate. */
export const GRAPH_PIVOT_WINDOW_DAYS = 14
/** Maximum active threads rendered in the Graph row. */
const ACTIVE_THREAD_LIMIT = 3
/** Preview length for active-thread labels. */
const THREAD_PREVIEW_LENGTH = 60
const OPEN_BLOCKER_LIMIT = 2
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
 * otherwise `mj.*` when Code Mode (`mj_execute_code`) is enabled (or `''` when a mutating tool is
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

/** Maximum raw first-line length inspected before active-thread dedup normalization. */
const ACTIVE_THREAD_DEDUP_SCAN_LENGTH = 240
const BACKTICK_HEX_SHA_RE = /`([0-9a-f]{4,40})(…?)`/g
const WORD_HEX_TOKEN_RE = /\b[0-9a-f]{7,40}\b/g
const ASCII_DIGIT_RE = /\d/
const PROVENANCE_SEGMENT_SET = new Set<string>([
    '#',
    '##',
    'commit #',
    'commits #',
    'sha #',
    'entry ##',
    'journal ##',
    'linked to ##',
    '#-#-#',
])

function isProvenanceParenSegment(rawSegment: string, workspaceLower: string): boolean {
    const cleaned = rawSegment
        .replaceAll('`', '')
        .replace(/…+$/, '')
        .replace(/\s+/g, ' ')
        .trim()
    if (cleaned === '') return false
    if (PROVENANCE_SEGMENT_SET.has(cleaned)) return true
    if (cleaned === '#-#-#-audit-pass#') return true
    return workspaceLower !== '' && workspaceLower !== 'default' && cleaned === workspaceLower
}

/**
 * Strip a trailing `(...)` parenthetical in linear `O(N)` time only when every delimited segment
 * is provenance metadata (commit SHA, entry ref, date, or active workspace name), preserving
 * semantic qualifiers such as `(oauth #.#)` vs `(session cookies)`.
 */
function stripTrailingProvenanceParens(text: string, workspaceLower: string): string {
    const trimmed = text.replace(/:+$/, '').trimEnd()
    if (!trimmed.endsWith(')')) return trimmed
    let openIdx = -1
    for (let i = trimmed.length - 2; i >= 0; i--) {
        const ch = trimmed[i]
        if (ch === ')') return trimmed
        if (ch === '(') {
            openIdx = i
            break
        }
    }
    if (openIdx <= 0) return trimmed
    const prefix = trimmed.slice(0, openIdx).trimEnd()
    if (prefix.length === 0) return trimmed
    const segments = trimmed.slice(openIdx + 1, -1).split(/[,;/]/)
    for (const seg of segments) {
        if (!isProvenanceParenSegment(seg, workspaceLower)) return trimmed
    }
    return prefix
}

function stripClippedTrailingEllipsis(clipped: string): string {
    if (clipped.endsWith('…')) return clipped.slice(0, -1).trimEnd()
    let tickEnd = clipped.length
    while (tickEnd > 0 && clipped.charCodeAt(tickEnd - 1) === 96) tickEnd--
    if (tickEnd < clipped.length && tickEnd > 0 && clipped[tickEnd - 1] === '…') {
        return `${clipped.slice(0, tickEnd - 1)}${clipped.slice(tickEnd)}`
    }
    return clipped
}

function normalizeActiveThreadDedupKey(content: string, workspaceId?: string): string {
    const rawFirstLine = extractPreview(content, ACTIVE_THREAD_DEDUP_SCAN_LENGTH, {
        firstLineOnly: true,
    })
    if (rawFirstLine === '') return ''
    const masked = rawFirstLine
        .toLowerCase()
        .replace(BACKTICK_HEX_SHA_RE, (full, hex: string, ellipsis: string) =>
            hex.length >= 7 || (ellipsis === '…' && ASCII_DIGIT_RE.test(hex))
                ? `\`#${ellipsis}\``
                : full
        )
        .replace(WORD_HEX_TOKEN_RE, (token) => (ASCII_DIGIT_RE.test(token) ? '#' : token))
        .replace(/\d+/g, '#')
        .replace(/\s+/g, ' ')
        .trim()
    const wsLower = (workspaceId ?? '').trim().toLowerCase()
    const stripped = stripTrailingProvenanceParens(masked, wsLower)
    return stripClippedTrailingEllipsis(clipPreview(stripped, THREAD_PREVIEW_LENGTH))
}

/** Minimum normalized preview key length before cross-section `Latest:`/`Summary:` seeding suppresses active threads. */
const ACTIVE_THREAD_CROSS_SECTION_MIN_KEY_LEN = 12

/**
 * Pick up to `ACTIVE_THREAD_LIMIT` active threads, preferring hubs neither shown in
 * `Latest:`/`Summary:` nor superseded (`evolves_from` / `resolved`) by a shown entry, and
 * collapsing hubs whose normalized pre-clip previews match (`seenPreviews`, pre-seeded from
 * unfenced `Latest:`/`Summary:` lines when `key.length >= 12`).
 */
export function selectActiveThreads(
    rawThreads: readonly ActiveThreadRow[],
    shownIds: ReadonlySet<number>,
    workspaceId?: string,
    shownUnfencedTexts?: readonly string[],
    supersededIds?: ReadonlySet<number>
): ActiveThreadRow[] {
    const tier0: ActiveThreadRow[] = []
    const tier1Superseded: ActiveThreadRow[] = []
    const tier2Shown: ActiveThreadRow[] = []
    for (const t of rawThreads) {
        if (shownIds.has(t.entryId)) {
            tier2Shown.push(t)
        } else if (supersededIds?.has(t.entryId) === true) {
            tier1Superseded.push(t)
        } else {
            tier0.push(t)
        }
    }
    const ordered = [...tier0, ...tier1Superseded, ...tier2Shown]
    const shownPreviewSeeds = new Set<string>()
    if (shownUnfencedTexts !== undefined) {
        for (const rawText of shownUnfencedTexts) {
            const seedKey = normalizeActiveThreadDedupKey(rawText, workspaceId)
            if (seedKey.length >= ACTIVE_THREAD_CROSS_SECTION_MIN_KEY_LEN) {
                shownPreviewSeeds.add(seedKey)
            }
        }
    }
    const seenActivePreviews = new Set<string>()
    const selected: ActiveThreadRow[] = []
    for (const thread of ordered) {
        const key = normalizeActiveThreadDedupKey(thread.content, workspaceId)
        if (key.length > 0) {
            const isShownFallback = shownIds.has(thread.entryId)
            if (seenActivePreviews.has(key) || (!isShownFallback && shownPreviewSeeds.has(key))) {
                continue
            }
            seenActivePreviews.add(key)
        }
        selected.push(thread)
        if (selected.length >= ACTIVE_THREAD_LIMIT) break
    }
    return selected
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

/**
 * Load stale-anchor summary counts and sample IDs, preferring entries not already shown in
 * `Latest:`, `Summary:`, or `Active threads` (`excludeIds`).
 */
function safeLoadStaleAnchors(
    db: NonNullable<ResourceContext['db']>,
    ws: string,
    excludeIds: ReadonlySet<number>
): StaleAnchorSummary | undefined {
    if (typeof db.getStaleAnchorSummary !== 'function') return undefined
    try {
        const stale = db.getStaleAnchorSummary(STALE_ANCHOR_ID_LIMIT + excludeIds.size, ws)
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
    now: number = Date.now(),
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
    const ws = workspaceId ?? 'default'
    const since = isoDaysAgo(GRAPH_PIVOT_WINDOW_DAYS, now)
    const { degrees, ok: degreesOk, attempted: degreesAttempted } = safeLoadDegrees(db, entryIds, ws)
    const commitRefs = safeLoadCommitRefs(db, commitHashes, ws)
    const shownIds = new Set(entryIds)

    let activeThreads: BriefingActiveThread[] = []
    let threadsOk = false
    try {
        const supersededIds =
            entryIds.length > 0 && typeof db.getSupersededTargets === 'function'
                ? db.getSupersededTargets(entryIds, ws)
                : undefined
        const fetchLimit =
            ACTIVE_THREAD_LIMIT * 3 + shownIds.size + (supersededIds?.size ?? 0)
        const rawThreads = db.getActiveThreads(since, fetchLimit, ws)
        const selected = selectActiveThreads(
            rawThreads,
            shownIds,
            ws,
            shownUnfencedTexts,
            supersededIds
        )
        activeThreads = selected.map((t) => ({
            id: t.entryId,
            type: t.entryType,
            preview: previewLabel(t.content),
            links: t.recentLinks,
        }))
        threadsOk = true
    } catch (error) {
        logPivotSubqueryError('graph-pivots-threads', error)
    }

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
    const staleExcludeIds = new Set([...shownIds, ...activeThreads.map((t) => t.id)])
    const staleAnchors = safeLoadStaleAnchors(db, ws, staleExcludeIds)
    const dirtyTouchedDecisions = safeLoadDirtyTouchedDecisions(db, dirtyPaths, ws)
    return {
        windowDays: GRAPH_PIVOT_WINDOW_DAYS,
        degrees,
        commitRefs,
        activeThreads,
        recentEntries: stats.recentEntries,
        unlinkedEntries: stats.unlinkedEntries,
        ...(openBlockers !== undefined ? { openBlockers } : {}),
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
