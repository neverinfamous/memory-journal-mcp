/**
 * Hybrid and FTS search branches of search_entries, extracted from the tool handler.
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

/** Run hybrid (FTS + vector) search, optional importance re-sort, and page the output. */
export async function runHybridSearch(params: HybridBranchParams): Promise<Record<string, unknown>> {
    const { context, input, query, wsId, isAuto, searchOptions, facets } = params
    const { db, teamDb, vectorManager, teamVectorManager } = context
    const readyTeamDb = isTeamDbReady(teamDb) ? teamDb : undefined
    if (!vectorManager) {
        // Fallback to FTS when vector search is unavailable
        const result = ftsSearch(input.query, db, readyTeamDb, searchOptions)
        return formatFtsToolResponse(result, 'fts (fallback)', true, facets)
    }
    const hybridOffset = cursorOffset(input.cursor)
    const needed = input.limit + hybridOffset + 1
    const rerankByImportance = input.sort_by === 'blended' || input.sort_by === 'importance'
    // [INVARIANT] Keep the candidate pool invariant across pages when post-ranking by importance/blended.
    const candidateLimit = rerankByImportance ? MAX_QUERY_LIMIT : needed
    const { entries: hybridEntries, fusionScores, degraded } = await hybridSearch(query, db, vectorManager, {
        ...searchOptions,
        // [INVARIANT] Over-fetch one row past the page so pageRows can emit next_cursor.
        limit: candidateLimit,
        ftsWeight: input.fts_weight,
        semanticWeight: input.semantic_weight,
        ...(readyTeamDb !== undefined ? { teamDb: readyTeamDb } : {}),
        ...(readyTeamDb !== undefined && teamVectorManager !== undefined ? { teamVectorManager } : {}),
    })
    // Post-fetch importance or blended relevance × importance re-sort for vector results
    if (rerankByImportance) {
        const scored =
            input.sort_by === 'blended'
                ? rankByBlendedScore(db, hybridEntries, wsId, fusionScores, readyTeamDb)
                : rankByImportance(db, hybridEntries, wsId, readyTeamDb)
        const scoredPage = pageRows(scored, input.cursor, input.limit)
        return {
            success: true,
            entries: scoredPage.page,
            count: scoredPage.page.length,
            searchMode: isAuto ? 'hybrid (auto)' : 'hybrid',
            degraded: degraded === true,
            facets,
            ...(scoredPage.nextCursor !== undefined ? { next_cursor: scoredPage.nextCursor } : {}),
        }
    }

    const hybridPage = pageRows(hybridEntries, input.cursor, input.limit)
    const entriesWithScores = attachImportance(db, hybridPage.page, wsId, readyTeamDb)
    return {
        success: true,
        entries: entriesWithScores,
        count: entriesWithScores.length,
        searchMode: isAuto ? 'hybrid (auto)' : 'hybrid',
        degraded: degraded === true,
        facets,
        ...(hybridPage.nextCursor !== undefined ? { next_cursor: hybridPage.nextCursor } : {}),
    }
}

/** Run FTS search and shape the response. */
export function runFtsSearch(
    context: ToolContext,
    input: SearchInput,
    isAuto: boolean,
    searchOptions: FtsSearchOptions,
    facets: Facets | undefined
): Record<string, unknown> {
    const readyTeamDb = isTeamDbReady(context.teamDb) ? context.teamDb : undefined
    const result = ftsSearch(input.query, context.db, readyTeamDb, searchOptions)
    return formatFtsToolResponse(
        result,
        isAuto ? 'fts (auto)' : 'fts',
        result.degraded ?? false,
        facets
    )
}
