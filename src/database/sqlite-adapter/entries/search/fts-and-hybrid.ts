import type { JournalEntry } from '../../../../types/index.js'
import { ValidationError } from '../../../../types/errors.js'
import { type EntriesSharedContext, rowsToEntries } from '../shared.js'
import { attachImportanceScoresToEntries } from '../importance.js'
import { buildVocabulary, expandFuzzyQuery } from '../fuzzy-matcher.js'
import { encodeCursor, type MatchStrategy } from './cursor.js'
import {
    buildRelaxedFtsQuery,
    buildTrigramQuery,
    isFts5QueryError,
    isPlainProseMultiWord,
    sanitizeFtsQuery,
} from './fts-sanitizer.js'
import { isMissingTableError } from '../../schema-errors.js'
import { effectiveWorkspace } from '../../../workspace-scope.js'
import { bucketInParams, chunkedInPredicate, SCOPED_IN_PARAM_BUCKETS } from '../../row-helpers.js'
import { expandTagFilterValues } from '../../tags.js'
import {
    buildSearchQuery,
    readSearchPosition,
    type FtsTable,
    type SearchPosition,
    type SearchQueryOptions,
} from './fts-query-builder.js'

export interface SearchQueryRow {
    id: number
    highlight_snippet?: string
}

interface SearchPage {
    entries: JournalEntry[]
    nextCursor?: string | undefined
    highlights?: { id: number; snippet: string }[] | undefined
    matchStrategy?: MatchStrategy | undefined
}

export interface SearchEntriesResult extends SearchPage {
    degraded?: boolean | undefined
    suggestions?: string[] | undefined
    correctedQuery?: string | undefined
}

function fetchPostLimitSnippets(
    db: EntriesSharedContext['db'],
    ftsTable: FtsTable,
    sanitizedFts: string,
    entryIds: number[]
): Map<number, string> {
    const snippetMap = new Map<number, string>()
    // [INVARIANT] `fts_trigram` uses `detail=none`, where SQLite rejects `snippet(...)` with
    // `detail!=full`; trigram highlights are hydrated in JS by `buildUniversalHighlights`.
    if (ftsTable === 'fts_trigram' || entryIds.length === 0 || sanitizedFts === '') return snippetMap
    for (const { placeholders, params } of bucketInParams(entryIds, SCOPED_IN_PARAM_BUCKETS)) {
        const rows = db
            .prepare<unknown[], { id: number; highlight_snippet: string }>(
                `SELECT rowid AS id, snippet(${ftsTable}, 0, '«', '»', '…', 64) AS highlight_snippet
                 FROM ${ftsTable}
                 WHERE ${ftsTable} MATCH ? AND rowid IN (${placeholders})`
            )
            .all(sanitizedFts, ...params)
        for (const row of rows) {
            snippetMap.set(row.id, row.highlight_snippet)
        }
    }
    return snippetMap
}

interface ExecuteQueryArgs {
    context: EntriesSharedContext
    queryStr: string
    options: SearchQueryOptions | undefined
    useFts: boolean
    position: SearchPosition
    strategy?: MatchStrategy | undefined
    preSanitizedFts?: string | undefined
    ftsTable?: FtsTable | undefined
    verifyTokens?: readonly string[] | undefined
    ftsHitsLimit?: number | undefined
}

function isSelectiveTagFilter(db: EntriesSharedContext['db'], tags: string[] | undefined): boolean {
    if (tags === undefined || tags.length === 0) return false
    const expanded = expandTagFilterValues(tags)
    if (expanded.length === 0) return false
    const pred = chunkedInPredicate(expanded, (placeholders) => `LOWER(name) IN (${placeholders})`, 'OR')
    const row = db
        .prepare<unknown[], { total: number }>(
            `SELECT COALESCE(SUM(usage_count), 0) AS total FROM tags WHERE ${pred.sql}`
        )
        .get(...pred.params)
    return (row?.total ?? 0) < 256
}

function computeNextSearchCursor(
    entries: JournalEntry[],
    hasMore: boolean,
    limit: number,
    useFts: boolean,
    needsImportance: boolean,
    queryStr: string,
    offset: number,
    strategy: MatchStrategy | undefined
): string | undefined {
    if (!hasMore || limit <= 0) return undefined
    if (!useFts && !needsImportance && queryStr.length === 0) {
        const last = entries[entries.length - 1]
        return last !== undefined ? encodeCursor({ t: last.timestamp, id: last.id }) : undefined
    }
    return encodeCursor({
        offset: offset + limit,
        ...(!useFts && queryStr.length > 0 ? { degraded: true as const } : {}),
        ...(strategy !== undefined ? { strategy } : {}),
    })
}

function hasValidSearchBounds(limit: number, offset: number, projectNumber: number | undefined): boolean {
    return (
        Number.isSafeInteger(limit) &&
        limit > 0 &&
        Number.isSafeInteger(offset) &&
        offset >= 0 &&
        (projectNumber === undefined || (Number.isSafeInteger(projectNumber) && projectNumber > 0))
    )
}

function executeSearchQuery(args: ExecuteQueryArgs): SearchPage {
    const {
        context,
        queryStr,
        options,
        useFts,
        position,
        strategy,
        preSanitizedFts,
        ftsTable = 'fts_content',
        verifyTokens,
        ftsHitsLimit,
    } = args
    const { db, tagsMgr } = context
    const limit = options?.limit ?? 10
    if (!hasValidSearchBounds(limit, position.offset, options?.projectNumber)) {
        return { entries: [], ...(strategy !== undefined ? { matchStrategy: strategy } : {}) }
    }
    const needsImportance = options?.sortBy === 'importance' || options?.sortBy === 'blended'
    const hasAnchorPath = options?.anchorPath !== undefined && options.anchorPath.trim() !== ''
    const useSelectiveTagSeed =
        !useFts && !needsImportance && !hasAnchorPath && isSelectiveTagFilter(db, options?.tags)
    const { sql, params } = buildSearchQuery(
        queryStr,
        options,
        useFts,
        position.offset,
        position.hasKeyset,
        position.keysetT,
        position.keysetId,
        preSanitizedFts,
        ftsTable,
        verifyTokens,
        ftsHitsLimit,
        useSelectiveTagSeed
    )
    const allRows = db.prepare(sql).all(params)
    const hasMore = limit > 0 && allRows.length > limit
    const entries = rowsToEntries(tagsMgr, hasMore ? allRows.slice(0, limit) : allRows)
    if (!needsImportance && options?.skipImportanceAttachment !== true && entries.length > 0) {
        attachImportanceScoresToEntries(context, entries, options?.workspaceId)
    }
    const nextCursor = computeNextSearchCursor(
        entries,
        hasMore,
        limit,
        useFts,
        needsImportance,
        queryStr,
        position.offset,
        strategy
    )

    const result: SearchPage = {
        entries,
        ...(strategy !== undefined ? { matchStrategy: strategy } : {}),
    }
    if (nextCursor !== undefined) {
        result.nextCursor = nextCursor
    }
    if (useFts && ftsTable !== 'fts_trigram' && options?.includeHighlights === true) {
        if (entries.length > 0) {
            const sanitized = preSanitizedFts ?? sanitizeFtsQuery(queryStr)
            const snippetMap = fetchPostLimitSnippets(
                db,
                ftsTable,
                sanitized,
                entries.map((e) => e.id)
            )
            result.highlights = entries.map((e) => ({
                id: e.id,
                snippet: snippetMap.get(e.id) ?? '',
            }))
        } else {
            result.highlights = []
        }
    }
    return result
}

export interface SearchCallOptions extends SearchQueryOptions {
    cursor?: string | undefined
    fuzzy_match?: boolean | undefined
    auto_correct?: boolean | undefined
    offset?: number | undefined
}

function applyFuzzyFallback(
    context: EntriesSharedContext,
    db: EntriesSharedContext['db'],
    queryStr: string,
    options: SearchCallOptions | undefined,
    result: SearchPage
): SearchEntriesResult | undefined {
    if (result.entries.length !== 0 || options?.fuzzy_match !== true) return undefined
    const vocab = buildVocabulary(db, effectiveWorkspace(options.workspaceId), options.projectNumber)
    const fuzzyRes = expandFuzzyQuery(queryStr, vocab, options.auto_correct)
    if (fuzzyRes.corrected && fuzzyRes.expanded !== queryStr && fuzzyRes.expanded.length <= 500) {
        const correctedResult = searchEntries(context, fuzzyRes.expanded, {
            ...options,
            fuzzy_match: false,
            auto_correct: false,
        })
        return { ...correctedResult, correctedQuery: fuzzyRes.expanded }
    }
    if (fuzzyRes.suggestions.length > 0) {
        return { ...result, suggestions: fuzzyRes.suggestions }
    }
    return undefined
}

function computeRelaxedHitsLimit(limit: number | undefined): number {
    return Math.min(Math.max((limit ?? 10) * 20, 250), 500)
}

function runLikePage(
    context: EntriesSharedContext,
    queryStr: string,
    options: SearchCallOptions | undefined,
    position: SearchPosition
): SearchEntriesResult {
    const res = executeSearchQuery({
        context,
        queryStr,
        options,
        useFts: false,
        position,
        strategy: 'like',
    })
    return { ...res, degraded: true, matchStrategy: 'like' }
}

function tryTrigramPage(
    context: EntriesSharedContext,
    queryStr: string,
    options: SearchCallOptions | undefined,
    position: SearchPosition,
    trigramPlan: ReturnType<typeof buildTrigramQuery>
): { ran: boolean; page: SearchPage | null } {
    if (trigramPlan === null) return { ran: false, page: null }
    try {
        const page = executeSearchQuery({
            context,
            queryStr,
            options,
            useFts: true,
            position,
            strategy: 'trigram',
            preSanitizedFts: trigramPlan.probeLikePattern,
            ftsTable: 'fts_trigram',
            verifyTokens: trigramPlan.verifyTokens,
        })
        return { ran: true, page }
    } catch (err) {
        if (!isMissingTableError(err) && !isFts5QueryError(err)) throw err
        return { ran: false, page: null }
    }
}

function tryRelaxedFtsPage(
    context: EntriesSharedContext,
    queryStr: string,
    options: SearchCallOptions | undefined,
    position: SearchPosition
): SearchPage | null {
    const relaxedExpr = buildRelaxedFtsQuery(queryStr, options?.exactMatch)
    if (relaxedExpr === '') return null
    try {
        return executeSearchQuery({
            context,
            queryStr,
            options,
            useFts: true,
            position,
            strategy: 'fts_relaxed',
            preSanitizedFts: relaxedExpr,
            ftsTable: 'fts_content',
            ftsHitsLimit: computeRelaxedHitsLimit(options?.limit),
        })
    } catch (err) {
        if (!isFts5QueryError(err)) throw err
        return null
    }
}

function runDirectStrategy(
    context: EntriesSharedContext,
    queryStr: string,
    options: SearchCallOptions | undefined,
    position: SearchPosition,
    strategy: MatchStrategy,
    preSanitizedFts: string
): SearchEntriesResult {
    if (strategy === 'like') return runLikePage(context, queryStr, options, position)
    if (strategy === 'trigram') {
        const { page } = tryTrigramPage(context, queryStr, options, position, buildTrigramQuery(queryStr))
        return page ?? runLikePage(context, queryStr, options, position)
    }
    if (strategy === 'fts_relaxed') {
        const page = tryRelaxedFtsPage(context, queryStr, options, position)
        if (page !== null) return page
    }
    if (preSanitizedFts === '') return runLikePage(context, queryStr, options, position)
    try {
        return executeSearchQuery({
            context,
            queryStr,
            options,
            useFts: true,
            position,
            strategy: 'fts',
            preSanitizedFts,
            ftsTable: 'fts_content',
        })
    } catch (err) {
        if (!isFts5QueryError(err)) throw err
        return runLikePage(context, queryStr, options, position)
    }
}

/**
 * [INTENT] Page-1 text search cascade: `fts` -> `trigram` -> `fts_relaxed` -> `like` + fuzzy.
 * [INVARIANT] `exhaustiveTrigramMiss` skips full-table `LIKE` when trigram was not truncated; page 2+ uses `runDirectStrategy`.
 */
function runPageOneTextCascade(
    context: EntriesSharedContext,
    queryStr: string,
    options: SearchCallOptions | undefined,
    position: SearchPosition,
    preSanitizedFts: string
): SearchEntriesResult {
    const { db } = context
    let ftsSyntaxFailed = false
    let emptyResult: SearchPage = { entries: [] }

    if (preSanitizedFts !== '') {
        try {
            const ftsRes = executeSearchQuery({
                context,
                queryStr,
                options,
                useFts: true,
                position,
                strategy: 'fts',
                preSanitizedFts,
                ftsTable: 'fts_content',
            })
            if (ftsRes.entries.length > 0 || position.offset > 0 || position.hasKeyset) return ftsRes
            emptyResult = ftsRes
        } catch (err) {
            if (!isFts5QueryError(err)) throw err
            ftsSyntaxFailed = true
        }
    }

    const trigramPlan = buildTrigramQuery(queryStr)
    const trigramAttempt = isPlainProseMultiWord(queryStr)
        ? { ran: false, page: null }
        : tryTrigramPage(context, queryStr, options, position, trigramPlan)
    if (trigramAttempt.page !== null && trigramAttempt.page.entries.length > 0) {
        return trigramAttempt.page
    }

    const relaxedRes = tryRelaxedFtsPage(context, queryStr, options, position)
    if (relaxedRes !== null && relaxedRes.entries.length > 0) return relaxedRes

    const exhaustiveTrigramMiss =
        trigramAttempt.ran && trigramPlan !== null && !trigramPlan.truncated
    const allowFuzzy = position.offset === 0 && !position.hasKeyset
    if (options?.skipLikeFallback !== true && !exhaustiveTrigramMiss) {
        const likeFallback = runLikePage(context, queryStr, options, position)
        if (likeFallback.entries.length > 0) return likeFallback
        if (allowFuzzy && (preSanitizedFts === '' || ftsSyntaxFailed)) {
            const fuzzy = applyFuzzyFallback(context, db, queryStr, options, likeFallback)
            return fuzzy ? { ...fuzzy, degraded: true } : likeFallback
        }
    }

    const fuzzy = allowFuzzy ? applyFuzzyFallback(context, db, queryStr, options, emptyResult) : undefined
    if (fuzzy !== undefined) return fuzzy
    return preSanitizedFts === '' || ftsSyntaxFailed
        ? { ...emptyResult, degraded: true, matchStrategy: 'like' }
        : emptyResult
}

export function searchEntries(
    context: EntriesSharedContext,
    queryStr: string,
    options?: SearchCallOptions
): SearchEntriesResult {
    if (queryStr.length > 500) {
        throw new ValidationError(
            'Search query exceeds maximum length of 500 characters. Please refine your search.'
        )
    }

    const position = readSearchPosition(options)
    if (queryStr.length === 0) {
        return executeSearchQuery({
            context,
            queryStr,
            options,
            useFts: false,
            position,
        })
    }

    const preSanitizedFts = sanitizeFtsQuery(queryStr)
    if (position.offset > 0 && (position.strategy !== undefined || position.degradedCursor)) {
        const persistedStrategy: MatchStrategy = position.strategy ?? 'like'
        return runDirectStrategy(context, queryStr, options, position, persistedStrategy, preSanitizedFts)
    }

    return runPageOneTextCascade(context, queryStr, options, position, preSanitizedFts)
}
