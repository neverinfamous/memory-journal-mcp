/**
 * Team Vector Tool Helpers — `team_semantic_search` query execution and candidate hydration.
 */

import type { z } from 'zod'
import type { ToolContext } from '../../../types/index.js'
import { ValidationError } from '../../../types/errors.js'
import { formatHandlerError } from '../../../utils/error-helpers.js'
import { resolveWorkspaceId } from '../../../utils/workspace-resolver.js'
import type { SemanticSearchResult } from '../../../vector/vector-search-manager/index.js'
import { passMetadataFilters } from '../search/helpers.js'
import { prefetchAnchorsForChunk } from '../search/team-search-helpers.js'
import { progressiveSearchVectorResults } from '../search/semantic-candidate-hydration.js'
import {
    TEAM_DB_ERROR_RESPONSE,
    batchFetchAuthors,
    missingTeamProjectNumberError,
    resolveTeamProjectNumber,
} from './helpers.js'
import { TeamSemanticSearchSchema } from './schemas.js'
export {
    TeamRebuildVectorIndexSchema,
    executeTeamAddToVectorIndex,
    executeTeamRebuildVectorIndex,
} from './vector-index-helpers.js'

const QUALITY_FLOOR = 0.5

type TeamSemanticSearchInput = z.infer<typeof TeamSemanticSearchSchema>
type TeamDbInstance = NonNullable<ToolContext['teamDb']>
type TeamVectorInstance = NonNullable<ToolContext['teamVectorManager']>

async function runTeamEntryIdVectorQuery(
    teamDb: TeamDbInstance,
    teamVectorManager: TeamVectorInstance,
    input: TeamSemanticSearchInput,
    entryId: number,
    internalLimit: number,
    threshold: number,
    wsId: string,
    projectNumber: number | undefined
): Promise<{ results: SemanticSearchResult[]; alreadyFiltered: boolean } | { errorResponse: Record<string, unknown> }> {
    const seed = teamDb.getEntryById(entryId, wsId)
    if (!seed || (projectNumber !== undefined && seed.projectNumber !== projectNumber)) {
        return {
            errorResponse: {
                success: false,
                error: `Entry ${String(entryId)} not found`,
                code: 'RESOURCE_NOT_FOUND',
                category: 'resource',
                suggestion: 'Verify the team entry_id, workspace_id, and project_number, then retry.',
                recoverable: true,
                ...(input.query !== undefined ? { query: input.query } : {}),
            },
        }
    }
    const results = await teamVectorManager.searchByEntryId(
        entryId,
        internalLimit,
        threshold,
        wsId,
        projectNumber,
        seed
    )
    return { results, alreadyFiltered: false }
}

async function runTeamVectorQuery(
    teamDb: TeamDbInstance,
    teamVectorManager: TeamVectorInstance,
    input: TeamSemanticSearchInput,
    wsId: string,
    projectNumber: number | undefined
): Promise<{ results: SemanticSearchResult[]; alreadyFiltered: boolean } | { errorResponse: Record<string, unknown> }> {
    const hasFilters =
        input.tags !== undefined ||
        (input.exclude_tags !== undefined && input.exclude_tags.length > 0) ||
        input.entry_type !== undefined ||
        input.start_date !== undefined ||
        input.end_date !== undefined ||
        input.issue_number !== undefined ||
        input.pr_number !== undefined ||
        input.workflow_run_id !== undefined ||
        input.session_id !== undefined
    const internalLimit = hasFilters
        ? Math.min(Math.max(input.limit * 10, 100), 1000)
        : input.limit * 2
    const threshold = input.similarity_threshold ?? 0.25

    if (input.entry_id !== undefined) {
        return runTeamEntryIdVectorQuery(
            teamDb,
            teamVectorManager,
            input,
            input.entry_id,
            internalLimit,
            threshold,
            wsId,
            projectNumber
        )
    }

    const query = input.query ?? ''
    const hasTagFilters =
        (input.tags !== undefined && input.tags.length > 0) ||
        (input.exclude_tags !== undefined && input.exclude_tags.length > 0)
    const progressive = await progressiveSearchVectorResults({
        db: teamDb,
        vectorManager: teamVectorManager,
        query,
        candidateLimit: internalLimit,
        targetCount: input.limit,
        threshold,
        wsId,
        projectNumber,
        filterOptions: {
            tags: input.tags,
            excludeTags: input.exclude_tags,
            entryType: input.entry_type,
            startDate: input.start_date,
            endDate: input.end_date,
            issueNumber: input.issue_number,
            prNumber: input.pr_number,
            workflowRunId: input.workflow_run_id,
            includeArchived: input.include_archived,
            ...(input.session_id !== undefined ? { sessionId: input.session_id } : {}),
        },
        hasTagFilters,
        hasPostFilters: hasFilters,
        enforceStrictWorkspace: true,
    })
    if (progressive !== null) return { results: progressive, alreadyFiltered: true }
    return {
        results: await teamVectorManager.search(query, internalLimit, threshold, wsId, projectNumber),
        alreadyFiltered: false,
    }
}

function resolveTeamSemanticEntries(
    teamDb: TeamDbInstance,
    results: SemanticSearchResult[],
    wsId: string
): Map<number, NonNullable<SemanticSearchResult['entry']>> {
    const missingIds: number[] = []
    for (const r of results) {
        if (r.entry === undefined) missingIds.push(r.entryId)
    }
    const entriesMap =
        missingIds.length > 0
            ? teamDb.getEntriesByIds(missingIds, wsId)
            : new Map<number, NonNullable<SemanticSearchResult['entry']>>()
    const resolvedEntries = new Map<number, NonNullable<SemanticSearchResult['entry']>>()
    const missingTagIds: number[] = []
    for (const r of results) {
        const entry = r.entry ?? entriesMap.get(r.entryId)
        if (entry === undefined) continue
        resolvedEntries.set(r.entryId, entry)
        if (!Array.isArray(entry.tags)) missingTagIds.push(entry.id)
    }
    if (missingTagIds.length > 0) {
        const tagsMap = teamDb.getTagsForEntries(missingTagIds)
        for (const id of missingTagIds) {
            const entry = resolvedEntries.get(id)
            if (entry) entry.tags = tagsMap.get(entry.id) ?? []
        }
    }
    return resolvedEntries
}

function hydrateAndFilterTeamSemanticHits(
    teamDb: TeamDbInstance,
    teamVectorManager: TeamVectorInstance,
    results: SemanticSearchResult[],
    alreadyFiltered: boolean,
    input: TeamSemanticSearchInput,
    wsId: string,
    projectNumber: number | undefined
): Record<string, unknown> {
    const resolvedEntries = resolveTeamSemanticEntries(teamDb, results, wsId)

    const filterOpts = {
        tags: input.tags,
        excludeTags: input.exclude_tags,
        entryType: input.entry_type,
        startDate: input.start_date,
        endDate: input.end_date,
        issueNumber: input.issue_number,
        prNumber: input.pr_number,
        workflowRunId: input.workflow_run_id,
        includeArchived: input.include_archived,
        ...(input.session_id !== undefined ? { sessionId: input.session_id } : {}),
    }
    const prefetchedAnchors = alreadyFiltered
        ? undefined
        : prefetchAnchorsForChunk(teamDb, Array.from(resolvedEntries.keys()), wsId, filterOpts)
    const filtered: { entry: NonNullable<SemanticSearchResult['entry']>; similarity: number }[] = []
    for (const r of results) {
        const entry = resolvedEntries.get(r.entryId)
        if (!entry) continue
        if (input.entry_id !== undefined && entry.id === input.entry_id) continue
        if (projectNumber !== undefined && entry.projectNumber !== projectNumber) continue
        if (wsId !== '*' && entry.workspaceId !== wsId) continue
        if (!alreadyFiltered && !passMetadataFilters(entry, filterOpts, teamDb, prefetchedAnchors)) continue
        filtered.push({ entry, similarity: Math.round(r.score * 100) / 100 })
        if (filtered.length >= input.limit) break
    }

    const filteredIds = filtered.map((item) => item.entry.id)
    const authorMap =
        filteredIds.length > 0 ? batchFetchAuthors(teamDb, filteredIds) : new Map<number, string | null>()
    const entries = filtered.map(({ entry, similarity }) => ({
        ...entry,
        author: authorMap.get(entry.id) ?? null,
        similarity,
        source: 'team' as const,
    }))

    const includeHint = input.hint_on_empty ?? true
    const bestSimilarity = entries[0]?.similarity ?? 0
    const hint =
        entries.length === 0 && includeHint
            ? teamVectorManager.getStats().itemCount === 0
                ? 'No entries in team vector index. Use team_rebuild_vector_index to index existing entries.'
                : `No entries matched your query above the similarity threshold (${String(input.similarity_threshold ?? 0.25)}). Try lowering similarity_threshold (e.g., 0.15) for broader matches.`
            : entries.length > 0 && bestSimilarity < QUALITY_FLOOR
              ? `Results may be noise — best similarity (${String(bestSimilarity)}) is below quality floor (${String(QUALITY_FLOOR)}). Try a more specific query or raise similarity_threshold to filter weak matches.`
              : undefined

    return {
        success: true,
        query: input.query,
        ...(input.entry_id !== undefined ? { entryId: input.entry_id } : {}),
        entries,
        count: entries.length,
        ...(hint !== undefined ? { hint } : {}),
    }
}

function parseTeamSemanticSearchInput(params: unknown): z.infer<typeof TeamSemanticSearchSchema> {
    const rawInput = TeamSemanticSearchSchema.parse(params ?? {})
    const trimmedQuery = rawInput.query?.trim()
    let input = rawInput
    if (rawInput.query !== undefined) {
        if (trimmedQuery === '') {
            input = { ...rawInput }
            Reflect.deleteProperty(input, 'query')
        } else if (trimmedQuery !== rawInput.query) {
            input = { ...rawInput, query: trimmedQuery }
        }
    }
    if (
        input.start_date !== undefined &&
        input.end_date !== undefined &&
        input.start_date > input.end_date
    ) {
        throw new ValidationError('start_date cannot be after end_date')
    }
    return input
}

export async function executeTeamSemanticSearch(
    context: ToolContext,
    params: unknown
): Promise<Record<string, unknown>> {
    try {
        const { teamDb, teamVectorManager } = context
        if (!teamDb) return { ...TEAM_DB_ERROR_RESPONSE }

        const input = parseTeamSemanticSearchInput(params)
        const wsId = resolveWorkspaceId(input.workspace_id, input.project_number, context.config)
        const projectNumber =
            resolveTeamProjectNumber(context, wsId, input.project_number, input.workspace_id) ??
            undefined
        if (projectNumber === undefined) {
            return missingTeamProjectNumberError(
                wsId === '*'
                    ? 'Missing project_number. Cross-tenant searches without project_number are not allowed.'
                    : undefined
            )
        }
        if ((input.query === undefined || input.query === '') && input.entry_id === undefined) {
            return {
                success: false,
                error: 'Either query or entry_id must be provided',
                code: 'VALIDATION_ERROR',
                category: 'validation',
                suggestion:
                    'Provide a text query for semantic search, or an entry_id to find related entries',
                recoverable: true,
            }
        }
        if (!teamVectorManager) {
            return {
                success: false,
                error: 'Team vector search not available. Ensure TEAM_DB_PATH is configured and semantic search is enabled.',
                code: 'CONFIGURATION_ERROR',
                category: 'configuration',
                suggestion: 'Enable semantic search with --auto-rebuild-index or set up the vector manager',
                recoverable: true,
                query: input.query,
            }
        }

        const queryResult = await runTeamVectorQuery(
            teamDb,
            teamVectorManager,
            input,
            wsId,
            projectNumber
        )
        if ('errorResponse' in queryResult) return queryResult.errorResponse
        return hydrateAndFilterTeamSemanticHits(
            teamDb,
            teamVectorManager,
            queryResult.results,
            queryResult.alreadyFiltered,
            input,
            wsId,
            projectNumber
        )
    } catch (err) {
        return { ...formatHandlerError(err) }
    }
}
