/**
 * Semantic search branch of search_entries, extracted from the tool handler.
 */

import type { z } from 'zod'
import type { JournalEntry, ToolContext } from '../../../types/index.js'
import { ValidationError } from '../../../types/errors.js'
import type { SemanticSearchResult } from '../../../vector/vector-search-manager/index.js'
import {
    passMetadataFilters,
    collectTeamSearchEntries,
    mergeAndDedup,
    isTeamDbReady,
    type EntryWithSource,
} from './helpers.js'
import { decodeCursor, encodeCursor } from '../../../database/sqlite-adapter/entries/search/cursor.js'
import { progressiveSearchVectorResults } from './semantic-candidate-hydration.js'
import { prefetchAnchorsForChunk } from './team-search-helpers.js'
import { MAX_QUERY_LIMIT } from '../schemas.js'
import type { SearchEntriesSchema } from './schemas.js'

type SearchInput = z.infer<typeof SearchEntriesSchema>
type SearchOptions = Parameters<typeof passMetadataFilters>[1]

function hasSemanticPostFilters(input: SearchInput): boolean {
    return (
        input.is_personal !== undefined ||
        input.tags !== undefined ||
        (input.exclude_tags !== undefined && input.exclude_tags.length > 0) ||
        input.entry_type !== undefined ||
        input.start_date !== undefined ||
        input.end_date !== undefined ||
        input.issue_number !== undefined ||
        input.pr_number !== undefined ||
        input.pr_status !== undefined ||
        input.workflow_run_id !== undefined ||
        input.anchor_path !== undefined ||
        input.exclude_invalidated_anchors ||
        input.min_trust_score !== undefined ||
        input.validation_status !== undefined ||
        input.session_id !== undefined
    )
}

/** Offset encoded in a pagination cursor (0 when absent). Rejects malformed or keyset cursors. */
export function cursorOffset(cursor: string | undefined): number {
    if (cursor === undefined || cursor.length === 0) return 0
    const decoded = decodeCursor(cursor)
    if (decoded === null) {
        throw new ValidationError('Invalid pagination cursor. Re-run the search without a cursor.')
    }
    if ('t' in decoded) {
        throw new ValidationError(
            'Timestamp keyset cursor cannot be used with semantic or hybrid search; omit cursor or re-run from page 1.'
        )
    }
    return decoded.offset
}

/** Slice `rows` for the page named by `cursor`, returning a cursor for the next page if any. */
export function pageRows<T>(
    rows: T[],
    cursor: string | undefined,
    limit: number
): { page: T[]; nextCursor?: string } {
    const offset = cursorOffset(cursor)
    const page = rows.slice(offset, offset + limit)
    const next = offset + page.length
    if (next < rows.length) return { page, nextCursor: encodeCursor({ offset: next }) }
    return { page }
}

interface SemanticSearchParams {
    context: ToolContext
    input: SearchInput
    query: string
    wsId: string
    hasFilters: boolean
    searchOptions: SearchOptions & { includeTeam?: boolean | undefined }
}

/** Hydrate `importanceScore` onto ranked entries via a single lightweight score lookup per DB. */
export function attachImportance(
    db: ToolContext['db'],
    ranked: EntryWithSource[],
    wsId: string,
    teamDb?: ToolContext['teamDb']
): EntryWithSource[] {
    if (ranked.length === 0) return ranked
    const personalIds: number[] = []
    const teamIds: number[] = []
    for (const entry of ranked) {
        if (typeof entry['importanceScore'] === 'number') continue
        const id = entry['id']
        if (typeof id === 'number') {
            if (entry.source === 'team') teamIds.push(id)
            else personalIds.push(id)
        }
    }
    if (personalIds.length === 0 && teamIds.length === 0) return ranked
    const fetchScores = (
        store: ToolContext['db'],
        ids: number[]
    ): Map<number, number> | undefined => {
        if (ids.length === 0) return undefined
        if (typeof store.getImportanceScoresByIds === 'function') {
            const raw = store.getImportanceScoresByIds(ids, wsId)
            const scores = new Map<number, number>()
            for (const [id, imp] of raw) scores.set(id, imp.score)
            return scores
        }
        if (typeof store.getEntriesByIdsWithImportance === 'function') {
            const full = store.getEntriesByIdsWithImportance(ids, wsId)
            const scores = new Map<number, number>()
            for (const [id, item] of full) scores.set(id, item.importance.score)
            return scores
        }
        return undefined
    }
    const personalScores = fetchScores(db, personalIds)
    const teamScores = teamDb !== undefined ? fetchScores(teamDb, teamIds) : undefined
    return ranked.map((entry) => {
        if (typeof entry['importanceScore'] === 'number') return entry
        const id = entry['id']
        const map = entry.source === 'team' ? teamScores : personalScores
        if (map === undefined) return entry
        const score = typeof id === 'number' ? (map.get(id) ?? 0) : 0
        return { ...entry, importanceScore: Math.round(score * 100) / 100 }
    })
}

/** Re-rank entries by importance score (highest first), annotating `importanceScore`. */
export function rankByImportance(
    db: ToolContext['db'],
    ranked: EntryWithSource[],
    wsId: string,
    teamDb?: ToolContext['teamDb']
): EntryWithSource[] {
    const scored = attachImportance(db, ranked, wsId, teamDb)
    scored.sort((a, b) => {
        const left = typeof a['importanceScore'] === 'number' ? a['importanceScore'] : 0
        const right = typeof b['importanceScore'] === 'number' ? b['importanceScore'] : 0
        if (right !== left) return right - left
        const aId = typeof a['id'] === 'number' ? a['id'] : -1
        const bId = typeof b['id'] === 'number' ? b['id'] : -1
        if (bId !== aId) return bId - aId
        const aSrc = a.source ?? 'personal'
        const bSrc = b.source ?? 'personal'
        return aSrc === bSrc ? 0 : aSrc < bSrc ? -1 : 1
    })
    return scored
}

/** Re-rank entries by `relevance * (1 + 0.35 * importanceScore)` (highest first). */
export function rankByBlendedScore(
    db: ToolContext['db'],
    ranked: EntryWithSource[],
    wsId: string,
    relevanceMap: ReadonlyMap<string, number>,
    teamDb?: ToolContext['teamDb']
): EntryWithSource[] {
    const scored = attachImportance(db, ranked, wsId, teamDb)
    scored.sort((a, b) => {
        const aId = typeof a['id'] === 'number' ? a['id'] : -1
        const bId = typeof b['id'] === 'number' ? b['id'] : -1
        const aKey = `${a.source ?? 'personal'}:${String(aId)}`
        const bKey = `${b.source ?? 'personal'}:${String(bId)}`
        const aRel = relevanceMap.get(aKey) ?? (typeof a['similarity'] === 'number' ? a['similarity'] : 0)
        const bRel = relevanceMap.get(bKey) ?? (typeof b['similarity'] === 'number' ? b['similarity'] : 0)
        const aImp = typeof a['importanceScore'] === 'number' ? a['importanceScore'] : 0
        const bImp = typeof b['importanceScore'] === 'number' ? b['importanceScore'] : 0
        const diff = bRel * (1.0 + 0.35 * bImp) - aRel * (1.0 + 0.35 * aImp)
        if (diff !== 0) return diff
        if (bId !== aId) return bId - aId
        const aSrc = a.source ?? 'personal'
        const bSrc = b.source ?? 'personal'
        return aSrc === bSrc ? 0 : aSrc < bSrc ? -1 : 1
    })
    return scored
}

function hydratePersonalSemanticEntries(
    semanticResults: SemanticSearchResult[],
    db: ToolContext['db'],
    input: SearchInput,
    wsId: string,
    searchOptions: SearchOptions,
    alreadyFiltered: boolean
): { entries: EntryWithSource[]; relevanceMap: Map<string, number> } {
    const relevanceMap = new Map<string, number>()
    const missingIds: number[] = []
    for (const result of semanticResults) {
        relevanceMap.set(`personal:${String(result.entryId)}`, result.score)
        if (result.entry === undefined) {
            missingIds.push(result.entryId)
        }
    }
    const entriesMap =
        missingIds.length > 0 ? db.getEntriesByIds(missingIds, wsId) : new Map<number, JournalEntry>()
    const resolvedById = new Map<number, Parameters<typeof passMetadataFilters>[0]>()
    for (const result of semanticResults) {
        const hydrated = result.entry ?? entriesMap.get(result.entryId)
        if (hydrated !== undefined) {
            resolvedById.set(result.entryId, hydrated)
        }
    }
    const hasTagFilters =
        (input.tags !== undefined && input.tags.length > 0) ||
        (input.exclude_tags !== undefined && input.exclude_tags.length > 0)
    if (hasTagFilters && !alreadyFiltered) {
        const missingTagIds: number[] = []
        for (const entry of resolvedById.values()) {
            if (!Array.isArray(entry.tags)) {
                missingTagIds.push(entry.id)
            }
        }
        if (missingTagIds.length > 0) {
            const tagsMap = db.getTagsForEntries(missingTagIds)
            for (const id of missingTagIds) {
                const entry = resolvedById.get(id)
                if (entry) entry.tags = tagsMap.get(entry.id) ?? []
            }
        }
    }
    const prefetchedAnchors = alreadyFiltered
        ? undefined
        : prefetchAnchorsForChunk(db, Array.from(resolvedById.keys()), wsId, searchOptions)
    const entries: EntryWithSource[] = []
    for (const result of semanticResults) {
        const entry = resolvedById.get(result.entryId)
        if (
            entry === undefined ||
            (!alreadyFiltered && !passMetadataFilters(entry, searchOptions, db, prefetchedAnchors))
        ) {
            continue
        }
        entries.push({
            ...entry,
            content: entry.content,
            timestamp: entry.timestamp,
            similarity: Math.round(result.score * 100) / 100,
            source: 'personal',
        })
    }
    return { entries, relevanceMap }
}

async function fetchPersonalVectorResults(options: {
    db: SemanticSearchParams['context']['db']
    vectorManager: NonNullable<SemanticSearchParams['context']['vectorManager']>
    query: string
    candidateLimit: number
    targetCount: number
    wsId: string
    searchOptions: SemanticSearchParams['searchOptions']
    hasTagFilters: boolean
    postFiltersActive: boolean
}): Promise<{ results: SemanticSearchResult[]; alreadyFiltered: boolean }> {
    const progressive = await progressiveSearchVectorResults({
        db: options.db,
        vectorManager: options.vectorManager,
        query: options.query,
        candidateLimit: options.candidateLimit,
        targetCount: options.targetCount,
        threshold: 0.25,
        wsId: options.wsId,
        projectNumber: options.searchOptions.projectNumber,
        filterOptions: options.searchOptions,
        hasTagFilters: options.hasTagFilters,
        hasPostFilters: options.postFiltersActive,
    })
    if (progressive !== null) return { results: progressive, alreadyFiltered: true }
    const results = await options.vectorManager.search(
        options.query,
        options.candidateLimit,
        0.25,
        options.wsId,
        options.searchOptions.projectNumber
    )
    return { results, alreadyFiltered: false }
}

/** Run the vector search, apply metadata filters, merge team results and page the output. */
export async function runSemanticSearch(
    params: SemanticSearchParams
): Promise<{ page: EntryWithSource[]; nextCursor?: string; degraded: boolean }> {
    const { context, input, query, wsId, searchOptions } = params
    const { db, teamDb, vectorManager, teamVectorManager } = context
    if (!vectorManager) return { page: [], degraded: true }

    const needed = input.limit + cursorOffset(input.cursor) + 1
    const postFiltersActive = hasSemanticPostFilters(input)
    const rerankByImportance = input.sort_by === 'blended' || input.sort_by === 'importance'
    // [INVARIANT] Keep the candidate pool invariant across pages when post-ranking by importance/blended.
    const targetCount = rerankByImportance ? MAX_QUERY_LIMIT : needed
    const internalLimit = postFiltersActive
        ? Math.min(Math.max(targetCount * 10, 100), 1000)
        : Math.min(targetCount * 2, 1000)
    const hasTagFilters =
        (input.tags !== undefined && input.tags.length > 0) ||
        (input.exclude_tags !== undefined && input.exclude_tags.length > 0)
    const canQueryTeam =
        searchOptions.includeTeam === true && input.is_personal !== true && isTeamDbReady(teamDb)
    const teamDiagnostics: { teamVectorFailed?: boolean } = {}

    const [personalFetch, teamEntries] = await Promise.all([
        fetchPersonalVectorResults({
            db, vectorManager, query, candidateLimit: internalLimit,
            targetCount, wsId, searchOptions, hasTagFilters, postFiltersActive,
        }),
        canQueryTeam && teamDb !== undefined
            ? collectTeamSearchEntries(query, teamDb, teamVectorManager, {
                  ...searchOptions,
                  similarityThreshold: 0.25,
                  limit: Math.min(targetCount * (postFiltersActive ? 5 : 2), 500),
              }, teamDiagnostics)
            : Promise.resolve<EntryWithSource[]>([]),
    ])
    const degraded =
        (canQueryTeam && teamVectorManager === undefined) ||
        teamDiagnostics.teamVectorFailed === true

    const { entries, relevanceMap } = hydratePersonalSemanticEntries(
        personalFetch.results,
        db,
        input,
        wsId,
        searchOptions,
        personalFetch.alreadyFiltered
    )
    let ranked = entries
    if (canQueryTeam) {
        for (const teamEntry of teamEntries) {
            const id = teamEntry['id']
            const sim = teamEntry['similarity']
            if (typeof id === 'number' && typeof sim === 'number') {
                relevanceMap.set(`team:${String(id)}`, sim)
            }
        }
        ranked = mergeAndDedup(ranked, teamEntries, undefined, 'similarity', teamDb)
    }

    if (input.sort_by === 'blended') ranked = rankByBlendedScore(db, ranked, wsId, relevanceMap, teamDb)
    else if (input.sort_by === 'importance') ranked = rankByImportance(db, ranked, wsId, teamDb)

    const paged = pageRows(ranked, input.cursor, input.limit)
    const page = rerankByImportance ? paged.page : attachImportance(db, paged.page, wsId, teamDb)
    return {
        page,
        ...(paged.nextCursor !== undefined ? { nextCursor: paged.nextCursor } : {}),
        degraded,
    }
}
