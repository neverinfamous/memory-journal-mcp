/**
 * Search Group — Semantic Search Helpers
 */

import type { z } from 'zod'
import type { IDatabaseAdapter } from '../../../database/core/interfaces.js'
import type { JournalEntry, ToolContext } from '../../../types/index.js'
import { PermissionError, ValidationError } from '../../../types/errors.js'
import { formatHandlerError } from '../../../utils/error-helpers.js'
import { resolveWorkspaceId } from '../../../utils/workspace-resolver.js'
import { activeProjectRegistry, alignedProjectFilter } from '../../../utils/write-scope.js'
import type { SemanticSearchResult } from '../../../vector/vector-search-manager/index.js'
import { progressiveSearchVectorResults } from './semantic-candidate-hydration.js'
import {
    passMetadataFilters,
    collectTeamSearchEntries,
    mergeAndDedup,
    resolveAuthorizedIncludeTeam,
    isTeamDbReady,
    type EntryWithSource,
    type ISearchFilters,
} from './helpers.js'
import { prefetchAnchorsForChunk } from './team-search-helpers.js'
import { computeStatelessQueryId } from './feedback.js'
import { SemanticSearchSchema } from './schemas.js'

const VECTOR_UNAVAILABLE_ERROR = {
    success: false,
    error: 'Vector manager unavailable',
    code: 'CONFIGURATION_ERROR',
    category: 'configuration',
    suggestion: 'Ensure vector search is enabled and initialized before calling semantic_search.',
    recoverable: true,
} as const

type SemanticSearchInput = z.infer<typeof SemanticSearchSchema>
type VectorManager = NonNullable<ToolContext['vectorManager']>

const QUALITY_FLOOR = 0.5

function extractHydratedEntry(r: { entry?: JournalEntry }): JournalEntry | undefined {
    return r.entry
}

function validateSemanticSearchPreconditions(
    input: SemanticSearchInput,
    vectorManager: ToolContext['vectorManager']
): Record<string, unknown> | undefined {
    const trimmedQuery = input.query?.trim()
    if ((trimmedQuery === undefined || trimmedQuery === '') && input.entry_id === undefined) {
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
    if (!vectorManager) {
        return {
            success: false,
            error: 'Semantic search not initialized. Vector search manager is not available.',
            code: 'CONFIGURATION_ERROR',
            category: 'configuration',
            suggestion: 'Enable semantic search with --auto-rebuild-index or set up the vector manager',
            recoverable: false,
            query: input.query,
        }
    }
    return undefined
}

function computeSemanticInternalLimit(input: SemanticSearchInput): {
    internalLimit: number
    hasPostFilters: boolean
} {
    const hasFilters =
        input.is_personal !== undefined ||
        input.tags !== undefined ||
        input.exclude_tags !== undefined ||
        input.entry_type !== undefined ||
        input.start_date !== undefined ||
        input.end_date !== undefined ||
        input.issue_number !== undefined ||
        input.pr_number !== undefined ||
        input.workflow_run_id !== undefined
    if (hasFilters) {
        return {
            internalLimit: Math.min(Math.max(input.limit * 10, 100), 1000),
            hasPostFilters: true,
        }
    }
    // Use a modest oversample when only default non-archived exclusion is active.
    const internalLimit = !input.include_archived
        ? Math.min(Math.max(input.limit * 3, 30), 300)
        : input.limit * 2
    return { internalLimit, hasPostFilters: !input.include_archived }
}

function buildPersonalSemanticSearch(
    db: IDatabaseAdapter,
    vectorManager: VectorManager,
    input: SemanticSearchInput,
    wsId: string,
    projectNumber: number | undefined,
    internalLimit: number,
    hasPostFilters: boolean,
    threshold: number,
    filterOptions: ISearchFilters
):
    | {
          personalPromise: Promise<{ results: SemanticSearchResult[]; alreadyFiltered: boolean }>
          effectiveQuery: string | undefined
      }
    | { errorResponse: Record<string, unknown> } {
    if (input.entry_id === undefined) {
        const hasTagFilters =
            (input.tags !== undefined && input.tags.length > 0) ||
            (input.exclude_tags !== undefined && input.exclude_tags.length > 0)
        const query = input.query ?? ''
        return {
            effectiveQuery: input.query,
            personalPromise: (async () => {
                const progressive = await progressiveSearchVectorResults({
                    db,
                    vectorManager,
                    query,
                    candidateLimit: internalLimit,
                    targetCount: input.limit,
                    threshold,
                    wsId,
                    projectNumber,
                    filterOptions,
                    hasTagFilters,
                    hasPostFilters,
                })
                if (progressive !== null) return { results: progressive, alreadyFiltered: true }
                return {
                    results: await vectorManager.search(query, internalLimit, threshold, wsId, projectNumber),
                    alreadyFiltered: false,
                }
            })(),
        }
    }
    const seed = db.getEntryById(input.entry_id, wsId)
    if (!seed || (projectNumber !== undefined && seed.projectNumber !== projectNumber)) {
        return {
            errorResponse: {
                success: false,
                error: `Entry ${String(input.entry_id)} not found`,
                code: 'RESOURCE_NOT_FOUND',
                category: 'resource',
                suggestion: 'Verify the entry_id, workspace_id, and project_number, then retry.',
                recoverable: true,
                ...(input.query !== undefined ? { query: input.query } : {}),
            },
        }
    }
    return {
        effectiveQuery: input.query ?? seed.content,
        personalPromise: vectorManager
            .searchByEntryId(input.entry_id, internalLimit, threshold, wsId, projectNumber, seed)
            .then((results) => ({ results, alreadyFiltered: false })),
    }
}

async function runSemanticSearchQueries(
    context: ToolContext,
    vectorManager: VectorManager,
    input: SemanticSearchInput,
    wsId: string,
    projectNumber: number | undefined,
    internalLimit: number,
    hasPostFilters: boolean,
    filterOptions: ISearchFilters,
    includeTeam: boolean
): Promise<
    | {
          results: SemanticSearchResult[]
          alreadyFiltered: boolean
          effectiveQuery: string | undefined
          teamEntries: EntryWithSource[]
      }
    | { errorResponse: Record<string, unknown> }
> {
    const { db, teamDb, teamVectorManager } = context
    const threshold = input.similarity_threshold ?? 0.25
    const canQueryTeam = includeTeam && input.is_personal !== true && isTeamDbReady(teamDb)

    const personal = buildPersonalSemanticSearch(
        db,
        vectorManager,
        input,
        wsId,
        projectNumber,
        internalLimit,
        hasPostFilters,
        threshold,
        filterOptions
    )
    if ('errorResponse' in personal) {
        return { errorResponse: personal.errorResponse }
    }

    const { effectiveQuery, personalPromise } = personal
    const teamPromise =
        canQueryTeam &&
        teamDb !== undefined &&
        effectiveQuery !== undefined &&
        effectiveQuery !== ''
            ? collectTeamSearchEntries(effectiveQuery, teamDb, teamVectorManager, {
                  ...filterOptions,
                  teamAccessAuthorized: true,
                  limit: Math.min(internalLimit, 500),
                  similarityThreshold: threshold,
                  enforceSimilarityThreshold:
                      input.similarity_threshold !== undefined && input.similarity_threshold > 0,
              })
            : Promise.resolve<EntryWithSource[]>([])

    const [{ results, alreadyFiltered }, teamEntries] = await Promise.all([personalPromise, teamPromise])
    return { results, alreadyFiltered, effectiveQuery, teamEntries }
}

function hydratePersonalSemanticEntries(
    db: IDatabaseAdapter,
    results: SemanticSearchResult[],
    alreadyFiltered: boolean,
    input: SemanticSearchInput,
    filterOptions: ISearchFilters,
    wsId: string
): EntryWithSource[] {
    const unhydratedIds: number[] = []
    for (const r of results) {
        if (extractHydratedEntry(r) === undefined) {
            unhydratedIds.push(r.entryId)
        }
    }
    const fallbackMap = unhydratedIds.length > 0 ? db.getEntriesByIds(unhydratedIds, wsId) : null

    if (!alreadyFiltered) {
        const needTags =
            (filterOptions.tags !== undefined && filterOptions.tags.length > 0) ||
            (filterOptions.excludeTags !== undefined && filterOptions.excludeTags.length > 0)
        if (needTags) {
            const missingTagEntries: JournalEntry[] = []
            for (const r of results) {
                const entry = extractHydratedEntry(r) ?? fallbackMap?.get(r.entryId)
                if (entry !== undefined && !Array.isArray(entry.tags)) {
                    missingTagEntries.push(entry)
                }
            }
            if (missingTagEntries.length > 0) {
                const tagsMap = db.getTagsForEntries(missingTagEntries.map((e) => e.id))
                for (const entry of missingTagEntries) {
                    entry.tags = tagsMap.get(entry.id) ?? []
                }
            }
        }
    }

    const resolvedIds: number[] = []
    if (!alreadyFiltered) {
        for (const r of results) {
            const entry = extractHydratedEntry(r) ?? fallbackMap?.get(r.entryId)
            if (entry !== undefined) resolvedIds.push(entry.id)
        }
    }
    const prefetchedAnchors =
        !alreadyFiltered && resolvedIds.length > 0
            ? prefetchAnchorsForChunk(db, resolvedIds, wsId, filterOptions)
            : undefined

    const entries: EntryWithSource[] = []
    for (const r of results) {
        const entry = extractHydratedEntry(r) ?? fallbackMap?.get(r.entryId)
        if (entry === undefined) continue
        if (!alreadyFiltered && !passMetadataFilters(entry, filterOptions, db, prefetchedAnchors)) continue
        if (input.entry_id !== undefined && entry.id === input.entry_id) continue
        entries.push({
            ...entry,
            similarity: Math.round(r.score * 100) / 100,
            source: 'personal' as const,
        })
    }
    return entries
}

function buildSemanticSearchHint(
    vectorManager: VectorManager,
    entries: EntryWithSource[],
    input: SemanticSearchInput
): string | undefined {
    const includeHint = input.hint_on_empty ?? true
    const topSimilarity = entries[0]?.['similarity']
    const bestSimilarity = typeof topSimilarity === 'number' ? topSimilarity : 0

    if (entries.length === 0 && includeHint) {
        if (vectorManager.getStats().itemCount === 0) {
            return 'No entries in vector index. Use rebuild_vector_index to index existing entries.'
        }
        return `No entries matched your query above the similarity threshold (${String(input.similarity_threshold ?? 0.25)}). Try lowering similarity_threshold (e.g., 0.15) for broader matches.`
    }
    if (entries.length > 0 && bestSimilarity < QUALITY_FLOOR) {
        return `Results may be noise — best similarity (${String(bestSimilarity)}) is below quality floor (${String(QUALITY_FLOOR)}). Try a more specific query or raise similarity_threshold to filter weak matches.`
    }
    return undefined
}

function buildSemanticFilterOptions(
    input: SemanticSearchInput,
    wsId: string,
    projectNumber: number | undefined,
    includeTeam: boolean,
    config?: ToolContext['config']
): ISearchFilters {
    return {
        isPersonal: input.is_personal,
        projectNumber,
        issueNumber: input.issue_number,
        prNumber: input.pr_number,
        workflowRunId: input.workflow_run_id,
        tags: input.tags,
        excludeTags: input.exclude_tags,
        entryType: input.entry_type,
        startDate: input.start_date,
        endDate: input.end_date,
        includeTeam,
        includeArchived: input.include_archived,
        workspaceId: wsId,
        ...(config !== undefined ? { config } : {}),
    }
}

function mergeAndFormatSemanticResponse(
    context: ToolContext,
    vectorManager: VectorManager,
    input: SemanticSearchInput,
    filterOptions: ISearchFilters,
    wsId: string,
    queryOutcome: {
        results: SemanticSearchResult[]
        alreadyFiltered: boolean
        effectiveQuery: string | undefined
        teamEntries: EntryWithSource[]
    }
): Record<string, unknown> {
    const personalEntries = hydratePersonalSemanticEntries(
        context.db,
        queryOutcome.results,
        queryOutcome.alreadyFiltered,
        input,
        filterOptions,
        wsId
    )
    const entries =
        queryOutcome.teamEntries.length > 0
            ? mergeAndDedup(
                  personalEntries,
                  queryOutcome.teamEntries,
                  input.limit,
                  'similarity',
                  context.teamDb
              )
            : personalEntries.slice(0, input.limit)
    const hint = buildSemanticSearchHint(vectorManager, entries, input)
    const hasTextQuery = typeof input.query === 'string' && input.query !== ''
    return {
        success: true,
        query: input.query,
        ...(hasTextQuery
            ? { query_id: computeStatelessQueryId(wsId, input.query ?? '', 'semantic_search') }
            : {}),
        ...(input.entry_id !== undefined ? { entryId: input.entry_id } : {}),
        entries,
        count: entries.length,
        ...(hint !== undefined ? { hint } : {}),
    }
}

/**
 * Execute semantic/vector search across personal entries and optional team database.
 */
export async function executeSemanticSearch(
    context: ToolContext,
    params: unknown
): Promise<Record<string, unknown> | ReturnType<typeof formatHandlerError>> {
    const { vectorManager } = context
    try {
        const rawInput = SemanticSearchSchema.parse(params ?? {})
        const { query: rawQuery, ...restInput } = rawInput
        const trimmedQuery = rawQuery?.trim()
        const input: SemanticSearchInput =
            trimmedQuery !== undefined && trimmedQuery !== ''
                ? { ...restInput, query: trimmedQuery }
                : restInput
        const wsId = resolveWorkspaceId(input.workspace_id, input.project_number, context.config)
        const projectNumber = alignedProjectFilter(
            wsId,
            input.project_number,
            activeProjectRegistry(context.config?.projectRegistry, context.config)
        )
        const includeTeam = resolveAuthorizedIncludeTeam(
            'semantic_search',
            input.include_team,
            params,
            context.config?.runtime?.auditLogger,
            context.teamDb,
            context.config,
            wsId,
            projectNumber
        )

        const preconditionError = validateSemanticSearchPreconditions(input, vectorManager)
        if (preconditionError !== undefined || !vectorManager) {
            return preconditionError ?? VECTOR_UNAVAILABLE_ERROR
        }
        if (
            input.start_date !== undefined &&
            input.end_date !== undefined &&
            input.start_date > input.end_date
        ) {
            throw new ValidationError(
                `Invalid date range: start_date (${input.start_date}) is after end_date (${input.end_date})`,
                { suggestion: 'Ensure start_date is before or equal to end_date' }
            )
        }

        const { internalLimit, hasPostFilters } = computeSemanticInternalLimit(input)
        const filterOptions = buildSemanticFilterOptions(
            input,
            wsId,
            projectNumber,
            includeTeam,
            context.config
        )
        const queryOutcome = await runSemanticSearchQueries(
            context,
            vectorManager,
            input,
            wsId,
            projectNumber,
            internalLimit,
            hasPostFilters,
            filterOptions,
            includeTeam
        )
        if ('errorResponse' in queryOutcome) return queryOutcome.errorResponse

        return mergeAndFormatSemanticResponse(
            context,
            vectorManager,
            input,
            filterOptions,
            wsId,
            queryOutcome
        )
    } catch (err) {
        // [BOUNDARY] Rethrow PermissionError instead of formatting so callers enforce authz boundaries.
        if (err instanceof PermissionError) throw err
        return formatHandlerError(err)
    }
}
