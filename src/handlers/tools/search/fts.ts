/**
 * Search Group — FTS5 Full-Text Search
 *
 * Contains the FTS5-based search_entries handler logic.
 */

import type { IDatabaseAdapter } from '../../../database/core/interfaces.js'
import type { MatchStrategy } from '../../../database/sqlite-adapter/entries/search/cursor.js'
import type { EntryType, ToolHandlerConfig } from '../../../types/index.js'
import { logger } from '../../../utils/logger.js'
import { sanitizeAuthor } from '../../../utils/security-utils.js'
import { isRecord } from '../../../utils/type-guards.js'
import {
    calcPerDbLimit,
    canAccessTeamSilently,
    isTeamDbReady,
    mergeAndDedup,
    type EntryWithSource,
} from './helpers.js'
import { computeMergedCompoundCursor } from './merge-cursors.js'
import { sanitizeHighlightSnippet, type SearchHighlight } from './result-enrichment.js'
import { Buffer } from 'node:buffer'

export function encodeCompoundCursor(personalCursor?: string, teamCursor?: string): string {
    return Buffer.from(JSON.stringify({ p: personalCursor, t: teamCursor })).toString('base64')
}

interface FtsSearchOptions {
    limit: number
    cursor?: string | undefined
    isPersonal?: boolean | undefined
    projectNumber?: number | undefined
    issueNumber?: number | undefined
    prNumber?: number | undefined
    prStatus?: string | undefined
    workflowRunId?: number | undefined
    tags?: string[] | undefined
    excludeTags?: string[] | undefined
    entryType?: EntryType | undefined
    startDate?: string | undefined
    endDate?: string | undefined
    sortBy?: 'timestamp' | 'importance' | 'blended' | undefined
    includeTeam?: boolean | undefined
    teamAccessAuthorized?: boolean | undefined
    includeArchived?: boolean | undefined
    includeHighlights?: boolean | undefined
    fuzzy_match?: boolean | undefined
    auto_correct?: boolean | undefined
    exactMatch?: boolean | undefined
    anchorPath?: string | undefined
    excludeInvalidatedAnchors?: boolean | undefined
    minTrustScore?: number | undefined
    validationStatus?: 'passed' | 'none' | 'failed' | undefined
    sessionId?: string | undefined
    workspaceId?: string | undefined
    config?: ToolHandlerConfig | undefined
}

export interface FtsSearchResponse {
    entries: EntryWithSource[]
    count: number
    degraded?: boolean | undefined
    matchStrategy?: MatchStrategy | undefined
    nextCursor?: string | undefined
    highlights?: SearchHighlight[] | undefined
    suggestions?: string[] | undefined
    correctedQuery?: string | undefined
}

export function decodeCompoundCursor(cursor: string): { p?: string; t?: string } | null {
    if (cursor.length > 1024) return null
    try {
        const decoded = Buffer.from(cursor, 'base64').toString('utf8')
        const parsed: unknown = JSON.parse(decoded)
        if (!isRecord(parsed)) {
            return null
        }
        const keys = Object.keys(parsed)
        // [INVARIANT] Reject extra keys (e.g. single-store keyset { t, id }) so single-DB cursors never misroute into compound pagination.
        if (keys.length === 0 || keys.some((k) => k !== 'p' && k !== 't')) {
            return null
        }
        const p = parsed['p']
        const t = parsed['t']
        if (
            (p !== undefined && typeof p !== 'string') ||
            (t !== undefined && typeof t !== 'string') ||
            (p === undefined && t === undefined)
        ) {
            return null
        }
        return {
            ...(p !== undefined ? { p } : {}),
            ...(t !== undefined ? { t } : {}),
        }
    } catch (err: unknown) {
        logger.debug('Compound cursor decode failed; treating as single-store cursor', {
            module: 'FtsSearch',
            error: err instanceof Error ? err.message : String(err),
        })
        return null
    }
}

function hasFtsSearchFilters(options: FtsSearchOptions): boolean {
    return (
        (options.workspaceId !== undefined &&
            options.workspaceId.trim() !== '' &&
            options.workspaceId.trim() !== 'default') ||
        options.projectNumber !== undefined ||
        options.issueNumber !== undefined ||
        options.prNumber !== undefined ||
        options.prStatus !== undefined ||
        options.workflowRunId !== undefined ||
        options.isPersonal !== undefined ||
        options.tags !== undefined ||
        (options.excludeTags !== undefined && options.excludeTags.length > 0) ||
        options.entryType !== undefined ||
        options.startDate !== undefined ||
        options.endDate !== undefined ||
        options.anchorPath !== undefined ||
        options.excludeInvalidatedAnchors === true ||
        options.minTrustScore !== undefined ||
        options.validationStatus !== undefined ||
        options.sessionId !== undefined
    )
}

function resolveFtsCursors(
    cursor: string | undefined,
    canIncludeTeam: boolean
): {
    personalCursor?: string
    teamCursor?: string
    personalExhausted: boolean
    teamExhausted: boolean
} {
    if (!cursor) {
        return { personalExhausted: false, teamExhausted: false }
    }
    if (!canIncludeTeam) {
        return { personalCursor: cursor, personalExhausted: false, teamExhausted: false }
    }
    const compound = decodeCompoundCursor(cursor)
    if (!compound) {
        return { personalCursor: cursor, personalExhausted: false, teamExhausted: false }
    }
    return {
        ...(compound.p !== undefined ? { personalCursor: compound.p } : {}),
        ...(compound.t !== undefined ? { teamCursor: compound.t } : {}),
        personalExhausted: compound.p === undefined,
        teamExhausted: compound.t === undefined,
    }
}

function querySingleFtsStore(
    store: IDatabaseAdapter,
    query: string | undefined,
    perDbLimit: number,
    cursor: string | undefined,
    exhausted: boolean,
    isPersonalFilter: boolean | undefined,
    hasFilters: boolean,
    options: FtsSearchOptions
): ReturnType<IDatabaseAdapter['searchEntries']> {
    if (exhausted) {
        return { entries: [] }
    }
    const recentSortBy = options.sortBy === 'blended' ? 'importance' : options.sortBy
    if (!query && !hasFilters) {
        return store.getRecentEntries(
            perDbLimit,
            isPersonalFilter,
            recentSortBy,
            cursor,
            options.includeArchived,
            options.workspaceId,
            options.projectNumber
        )
    }
    return store.searchEntries(query ?? '', {
        limit: perDbLimit,
        cursor,
        ...(isPersonalFilter !== undefined ? { isPersonal: isPersonalFilter } : {}),
        projectNumber: options.projectNumber,
        issueNumber: options.issueNumber,
        prNumber: options.prNumber,
        prStatus: options.prStatus,
        workflowRunId: options.workflowRunId,
        tags: options.tags,
        excludeTags: options.excludeTags,
        entryType: options.entryType,
        startDate: options.startDate,
        endDate: options.endDate,
        sortBy: options.sortBy,
        includeHighlights: options.includeHighlights,
        fuzzy_match: options.fuzzy_match,
        auto_correct: options.auto_correct,
        exactMatch: options.exactMatch,
        anchorPath: options.anchorPath,
        excludeInvalidatedAnchors: options.excludeInvalidatedAnchors,
        minTrustScore: options.minTrustScore,
        validationStatus: options.validationStatus,
        sessionId: options.sessionId,
        includeArchived: options.includeArchived,
        workspaceId: options.workspaceId,
    })
}

/** Align FTS highlight snippets to the deduplicated, limit-capped merged entries in display order. */
function alignMergedHighlights(
    merged: readonly EntryWithSource[],
    personalHighlights: { id: number; snippet: string }[] | undefined,
    teamHighlights: { id: number; snippet: string }[] | undefined
): SearchHighlight[] | undefined {
    if (personalHighlights === undefined && teamHighlights === undefined) {
        return undefined
    }
    const pById = new Map<number, SearchHighlight>()
    for (const h of personalHighlights ?? []) {
        pById.set(h.id, { id: h.id, snippet: sanitizeHighlightSnippet(h.snippet), source: 'personal' })
    }
    const tById = new Map<number, SearchHighlight>()
    for (const h of teamHighlights ?? []) {
        tById.set(h.id, { id: h.id, snippet: sanitizeHighlightSnippet(h.snippet), source: 'team' })
    }
    const aligned: SearchHighlight[] = []
    for (const entry of merged) {
        const entryId = entry['id']
        if (typeof entryId !== 'number') continue
        const highlight = entry.source === 'team' ? tById.get(entryId) : pById.get(entryId)
        if (highlight !== undefined) {
            aligned.push(highlight)
        }
    }
    return aligned
}

function mergeFtsStoreResults(
    personalResult: ReturnType<IDatabaseAdapter['searchEntries']>,
    teamResult: ReturnType<IDatabaseAdapter['searchEntries']>,
    options: FtsSearchOptions,
    cursors: { personalCursor?: string; teamCursor?: string },
    query: string | undefined,
    teamDb?: IDatabaseAdapter
): FtsSearchResponse {
    const isTeamDegraded = 'degraded' in teamResult && teamResult.degraded === true
    const isPersonalDegraded = 'degraded' in personalResult && personalResult.degraded === true
    const hasTextQuery = typeof query === 'string' && query.trim().length > 0
    // [INVARIANT] SQL sorts by `fts.rank` (`'timestamp'`) or `fts.rank` + `importanceScore` (`'blended'`)
    // only when FTS5 is active (`hasTextQuery && (!isPersonalDegraded || !isTeamDegraded)`).
    // Preserving SQL rank order across personal+team merge keeps OFFSET cursor pagination aligned;
    // filter-only or dual-degraded `'blended'` queries merge-sort by `importanceScore`.
    const preserveFtsRankOrder =
        hasTextQuery &&
        options.sortBy !== 'importance' &&
        (!isPersonalDegraded || !isTeamDegraded)
    const mergeSortBy: 'timestamp' | 'importance' | 'preserve' | undefined =
        preserveFtsRankOrder ? 'preserve' : options.sortBy === 'blended' ? 'importance' : options.sortBy
    const merged = mergeAndDedup(
        personalResult.entries.map((e) => ({ ...e, source: 'personal' as const })),
        teamResult.entries.map((e) => ({
            ...e,
            ...('author' in e && typeof e.author === 'string'
                ? { author: sanitizeAuthor(e.author) }
                : {}),
            source: 'team' as const,
        })),
        options.limit,
        mergeSortBy,
        teamDb
    )
    const useKeyset =
        !hasTextQuery && options.sortBy !== 'importance' && options.sortBy !== 'blended'
    const personalStrategy = 'matchStrategy' in personalResult ? personalResult.matchStrategy : undefined
    const teamStrategy = 'matchStrategy' in teamResult ? teamResult.matchStrategy : undefined
    const compoundNextCursor = computeMergedCompoundCursor({
        merged,
        personalEntries: personalResult.entries,
        teamEntries: teamResult.entries,
        personalRawNextCursor: personalResult.nextCursor,
        teamRawNextCursor: teamResult.nextCursor,
        prevPersonalCursor: cursors.personalCursor,
        prevTeamCursor: cursors.teamCursor,
        useKeyset,
        personalDegraded: isPersonalDegraded && hasTextQuery,
        teamDegraded: isTeamDegraded && hasTextQuery,
        personalStrategy,
        teamStrategy,
        encodeCompound: encodeCompoundCursor,
    })

    const mergedHighlights =
        options.includeHighlights === true
            ? alignMergedHighlights(merged, personalResult.highlights, teamResult.highlights)
            : undefined

    const resolvedMatchStrategy = personalStrategy ?? teamStrategy
    return {
        entries: merged,
        count: merged.length,
        degraded: isPersonalDegraded || isTeamDegraded,
        ...(resolvedMatchStrategy !== undefined ? { matchStrategy: resolvedMatchStrategy } : {}),
        nextCursor: compoundNextCursor,
        highlights: mergedHighlights,
        suggestions: personalResult.suggestions ?? teamResult.suggestions,
        correctedQuery: personalResult.correctedQuery ?? teamResult.correctedQuery,
    }
}

/**
 * Execute an FTS5-based search across personal + optional team DB.
 */
export function ftsSearch(
    query: string | undefined,
    db: IDatabaseAdapter,
    teamDb: IDatabaseAdapter | undefined,
    options: FtsSearchOptions
): FtsSearchResponse {
    const hasFilters = hasFtsSearchFilters(options)
    const canIncludeTeam =
        isTeamDbReady(teamDb) &&
        options.includeTeam === true &&
        options.isPersonal !== true &&
        (options.teamAccessAuthorized === true ||
            canAccessTeamSilently('search_entries', { teamDb, config: options.config }, options.workspaceId))
    const cursors = resolveFtsCursors(options.cursor, canIncludeTeam)
    const perDbLimit = calcPerDbLimit(options.limit, canIncludeTeam)

    const personalResult = querySingleFtsStore(
        db,
        query,
        perDbLimit,
        cursors.personalCursor,
        cursors.personalExhausted,
        options.isPersonal,
        hasFilters,
        options
    )

    if (canIncludeTeam && teamDb !== undefined) {
        const teamResult = querySingleFtsStore(
            teamDb,
            query,
            perDbLimit,
            cursors.teamCursor,
            cursors.teamExhausted,
            undefined,
            hasFilters,
            options
        )
        return mergeFtsStoreResults(personalResult, teamResult, options, cursors, query, teamDb)
    }

    const isPersonalDegraded = 'degraded' in personalResult && personalResult.degraded
    const personalStrategy = 'matchStrategy' in personalResult ? personalResult.matchStrategy : undefined
    return {
        entries: personalResult.entries.map((e) => ({ ...e, source: 'personal' as const })),
        count: personalResult.entries.length,
        degraded: isPersonalDegraded,
        ...(personalStrategy !== undefined ? { matchStrategy: personalStrategy } : {}),
        nextCursor: personalResult.nextCursor,
        highlights: personalResult.highlights?.map((h) => ({
            id: h.id,
            snippet: sanitizeHighlightSnippet(h.snippet),
            source: 'personal' as const,
        })),
        suggestions: personalResult.suggestions,
        correctedQuery: personalResult.correctedQuery,
    }
}
