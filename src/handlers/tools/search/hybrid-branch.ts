/**
 * Hybrid and FTS search branches of search_entries.
 */

import type { z } from 'zod'
import type { ToolContext } from '../../../types/index.js'
import { ftsSearch, type FtsSearchResponse } from './fts.js'
import { hybridSearch } from './hybrid.js'
import { isTeamDbReady } from './helpers.js'
import {
    attachImportance,
    cursorOffset,
    pageRows,
    rankByImportance,
    rankByBlendedScore,
} from './semantic-branch.js'
import { MAX_QUERY_LIMIT } from '../schemas.js'
import type { SearchEntriesSchema } from './schemas.js'
import type { EntryWithSource } from './helpers.js'
import {
    applyCompactAndTruncation,
    attachOneHopNeighbors,
    buildUniversalHighlights,
    type SearchHighlight,
} from './result-enrichment.js'

type SearchInput = z.infer<typeof SearchEntriesSchema>
type FtsSearchOptions = Parameters<typeof ftsSearch>[3]
export interface Facets {
    tags: { name: string; count: number }[]
    entryTypes: { name: string; count: number }[]
    degraded?: boolean
}

/** Format an FTS search result for MCP output without leaking internal `nextCursor`. */
export function formatFtsToolResponse(
    result: FtsSearchResponse,
    searchMode: string,
    degraded: boolean,
    facets: Facets | undefined
): Record<string, unknown> {
    const { nextCursor, ...rest } = result
    return {
        ...rest,
        success: true,
        entries: rest.entries,
        count: rest.entries.length,
        searchMode,
        degraded,
        facets,
        ...(nextCursor !== undefined ? { next_cursor: nextCursor } : {}),
    }
}

interface HybridBranchParams {
    context: ToolContext
    input: SearchInput
    query: string
    wsId: string
    isAuto: boolean
    searchOptions: FtsSearchOptions
    facets: Facets | undefined
}

export function enrichPagedSearchEntries(
    entries: EntryWithSource[],
    params: {
        context: ToolContext
        input: SearchInput
        query: string
        wsId: string
        projectNumber: number | undefined
        includeTeam: boolean
        existingHighlights?: readonly SearchHighlight[] | undefined
    }
): { entries: EntryWithSource[]; highlights?: SearchHighlight[] | undefined } {
    const { context, input, query, wsId, projectNumber, includeTeam, existingHighlights } = params
    // [INVARIANT] buildUniversalHighlights must run before applyCompactAndTruncation so excerpts scan full untruncated entry.content.
    const highlights = input.include_highlights
        ? buildUniversalHighlights(entries, query, existingHighlights)
        : undefined
    const readyTeamDb = includeTeam && isTeamDbReady(context.teamDb) ? context.teamDb : undefined
    let enriched = entries
    if (input.include_neighbors) {
        enriched = attachOneHopNeighbors(
            enriched,
            { personalDb: context.db, teamDb: readyTeamDb },
            {
                workspaceId: wsId,
                projectNumber,
                includeArchived: input.include_archived,
            }
        )
    }
    enriched = applyCompactAndTruncation(enriched, {
        compact: input.compact,
        maxContentChars: input.max_content_chars,
        maxContentBytes: input.max_content_bytes,
    })
    return { entries: enriched, ...(highlights !== undefined ? { highlights } : {}) }
}

/** Run hybrid (FTS + vector) search, optional importance re-sort, and page the output. */
export async function runHybridSearch(params: HybridBranchParams): Promise<Record<string, unknown>> {
    const { context, input, query, wsId, isAuto, searchOptions, facets } = params
    const { db, teamDb, vectorManager, teamVectorManager } = context
    const readyTeamDb = isTeamDbReady(teamDb) ? teamDb : undefined
    if (!vectorManager) {
        const result = ftsSearch(input.query, db, readyTeamDb, searchOptions)
        const { entries, highlights } = enrichPagedSearchEntries(result.entries, {
            context,
            input,
            query,
            wsId,
            projectNumber: searchOptions.projectNumber,
            includeTeam: searchOptions.includeTeam === true,
            existingHighlights: result.highlights,
        })
        return formatFtsToolResponse(
            { ...result, entries, ...(highlights !== undefined ? { highlights } : {}) },
            'fts (fallback)',
            true,
            facets
        )
    }
    const hybridOffset = cursorOffset(input.cursor)
    // [INVARIANT] Over-fetch one row past the page so pageRows can emit next_cursor.
    const needed = input.limit + hybridOffset + 1
    const rerankByImportance = input.sort_by === 'blended' || input.sort_by === 'importance'
    // [INVARIANT] Keep the candidate pool invariant across pages when post-ranking by importance/blended.
    const candidateLimit = rerankByImportance ? MAX_QUERY_LIMIT : needed
    const { entries: hybridEntries, fusionScores, degraded, ftsHighlights } = await hybridSearch(
        query,
        db,
        vectorManager,
        {
            ...searchOptions,
            limit: candidateLimit,
            ftsWeight: input.fts_weight,
            semanticWeight: input.semantic_weight,
            includeHighlights: input.include_highlights,
            exactMatch: input.exact_match,
            ...(readyTeamDb !== undefined ? { teamDb: readyTeamDb } : {}),
            ...(readyTeamDb !== undefined && teamVectorManager !== undefined ? { teamVectorManager } : {}),
        }
    )

    const paged = rerankByImportance
        ? pageRows(
              input.sort_by === 'blended'
                  ? rankByBlendedScore(db, hybridEntries, wsId, fusionScores, readyTeamDb)
                  : rankByImportance(db, hybridEntries, wsId, readyTeamDb),
              input.cursor,
              input.limit
          )
        : pageRows(hybridEntries, input.cursor, input.limit)
    const scoredEntries = rerankByImportance
        ? paged.page
        : attachImportance(db, paged.page, wsId, readyTeamDb)
    const { entries, highlights } = enrichPagedSearchEntries(scoredEntries, {
        context,
        input,
        query,
        wsId,
        projectNumber: searchOptions.projectNumber,
        includeTeam: searchOptions.includeTeam === true,
        existingHighlights: ftsHighlights,
    })
    return {
        success: true,
        entries,
        count: entries.length,
        searchMode: isAuto ? 'hybrid (auto)' : 'hybrid',
        degraded: degraded === true,
        facets,
        ...(highlights !== undefined ? { highlights } : {}),
        ...(paged.nextCursor !== undefined ? { next_cursor: paged.nextCursor } : {}),
    }
}

/** Run FTS search and shape the response. */
export function runFtsSearch(
    context: ToolContext,
    input: SearchInput,
    isAuto: boolean,
    searchOptions: FtsSearchOptions,
    facets: Facets | undefined,
    wsId: string,
    query: string
): Record<string, unknown> {
    const readyTeamDb = isTeamDbReady(context.teamDb) ? context.teamDb : undefined
    const result = ftsSearch(input.query, context.db, readyTeamDb, searchOptions)
    const { entries, highlights } = enrichPagedSearchEntries(result.entries, {
        context,
        input,
        query,
        wsId,
        projectNumber: searchOptions.projectNumber,
        includeTeam: searchOptions.includeTeam === true,
        existingHighlights: result.highlights,
    })
    return formatFtsToolResponse(
        { ...result, entries, ...(highlights !== undefined ? { highlights } : {}) },
        isAuto ? 'fts (auto)' : 'fts',
        result.degraded ?? false,
        facets
    )
}
