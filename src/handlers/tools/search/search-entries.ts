import type { z } from 'zod'
import type { ToolDefinition, ToolContext } from '../../../types/index.js'
import { resolveWorkspaceId } from '../../../utils/workspace-resolver.js'
import { activeProjectRegistry, alignedProjectFilter } from '../../../utils/write-scope.js'
import { formatHandlerError } from '../../../utils/error-helpers.js'
import { PermissionError, ValidationError } from '../../../types/errors.js'
import { resolveSearchMode } from './auto.js'
import { ftsSearch } from './fts.js'
import { resolveAuthorizedIncludeTeam } from './helpers.js'
import {
    runHybridSearch,
    runFtsSearch,
    formatFtsToolResponse,
    enrichPagedSearchEntries,
    type Facets,
} from './hybrid-branch.js'
import { SearchEntriesSchema, SearchEntriesSchemaMcp } from './schemas.js'
import { EntriesListOutputSchema } from '../schemas.js'
import { computeStatelessQueryId } from './feedback.js'
import { runSemanticSearch } from './semantic-branch.js'
import { READ_ONLY } from '../../../utils/annotations.js'

type SearchEntriesInput = z.infer<typeof SearchEntriesSchema>
type FtsSearchOptions = Parameters<typeof ftsSearch>[3]

const FACET_NAME_COLLATOR = new Intl.Collator('en')

function mergeFacetBuckets(
    personal: { name: string; count: number }[],
    team: { name: string; count: number }[],
    maxItems?: number
): { name: string; count: number }[] {
    const counts = new Map<string, number>()
    for (const item of personal) {
        counts.set(item.name, (counts.get(item.name) ?? 0) + item.count)
    }
    for (const item of team) {
        counts.set(item.name, (counts.get(item.name) ?? 0) + item.count)
    }
    const merged = Array.from(counts.entries())
        .map(([name, count]) => ({ name, count }))
        .sort((a, b) => b.count - a.count || FACET_NAME_COLLATOR.compare(a.name, b.name))
    return maxItems !== undefined ? merged.slice(0, maxItems) : merged
}

function mergeSearchFacets(personal: Facets, team: Facets): Facets {
    return {
        tags: mergeFacetBuckets(personal.tags, team.tags, 20),
        entryTypes: mergeFacetBuckets(personal.entryTypes, team.entryTypes),
        ...(personal.degraded === true || team.degraded === true ? { degraded: true } : {}),
    }
}

interface PreparedSearchEntries {
    wsId: string
    query: string
    hasFilters: boolean
    isAuto: boolean
    effectiveMode: ReturnType<typeof resolveSearchMode>['resolvedMode']
    searchOptions: FtsSearchOptions
    facets: Facets | undefined
}

function hasSearchEntriesFilter(input: SearchEntriesInput): boolean {
    return (
        (input.workspace_id !== undefined &&
            input.workspace_id.trim() !== '' &&
            input.workspace_id.trim() !== 'default') ||
        (input.project_number !== undefined && input.project_number > 0) ||
        input.issue_number !== undefined ||
        input.pr_number !== undefined ||
        input.pr_status !== undefined ||
        input.workflow_run_id !== undefined ||
        input.is_personal !== undefined ||
        (input.tags !== undefined && input.tags.length > 0) ||
        (input.exclude_tags !== undefined && input.exclude_tags.length > 0) ||
        input.entry_type !== undefined ||
        input.start_date !== undefined ||
        input.end_date !== undefined ||
        input.anchor_path !== undefined ||
        input.exclude_invalidated_anchors ||
        input.min_trust_score !== undefined ||
        input.validation_status !== undefined ||
        input.session_id !== undefined
    )
}

function computeSearchEntriesFacets(
    context: ToolContext,
    input: SearchEntriesInput,
    query: string,
    wsId: string,
    projectNumber: number | undefined,
    includeTeam: boolean
): Facets | undefined {
    if (!input.include_facets) return undefined
    const facetOptions = {
        isPersonal: input.is_personal,
        projectNumber,
        issueNumber: input.issue_number,
        prNumber: input.pr_number,
        prStatus: input.pr_status,
        workflowRunId: input.workflow_run_id,
        tags: input.tags,
        ...(input.exclude_tags !== undefined ? { excludeTags: input.exclude_tags } : {}),
        entryType: input.entry_type,
        startDate: input.start_date,
        endDate: input.end_date,
        includeArchived: input.include_archived,
        exactMatch: input.exact_match,
        anchorPath: input.anchor_path,
        excludeInvalidatedAnchors: input.exclude_invalidated_anchors,
        minTrustScore: input.min_trust_score,
        validationStatus: input.validation_status,
        sessionId: input.session_id,
        workspaceId: wsId,
    }
    const personalFacets = context.db.getSearchFacets(query, facetOptions)
    const teamFacets =
        includeTeam &&
        input.is_personal !== true &&
        context.teamDb !== undefined &&
        typeof context.teamDb.getSearchFacets === 'function'
            ? context.teamDb.getSearchFacets(query, facetOptions)
            : undefined
    return personalFacets !== undefined && teamFacets !== undefined
        ? mergeSearchFacets(personalFacets, teamFacets)
        : personalFacets
}

function buildFtsSearchOptions(
    context: ToolContext,
    input: SearchEntriesInput,
    wsId: string,
    projectNumber: number | undefined,
    includeTeam: boolean
): FtsSearchOptions {
    const effectiveFuzzyMatch = input.exact_match !== undefined ? !input.exact_match : input.fuzzy_match
    const effectiveAutoCorrect =
        input.exact_match !== undefined && !input.exact_match ? true : input.auto_correct
    return {
        limit: input.limit,
        cursor: input.cursor,
        isPersonal: input.is_personal,
        projectNumber,
        issueNumber: input.issue_number,
        prNumber: input.pr_number,
        prStatus: input.pr_status,
        workflowRunId: input.workflow_run_id,
        tags: input.tags,
        excludeTags: input.exclude_tags,
        entryType: input.entry_type,
        startDate: input.start_date,
        endDate: input.end_date,
        sortBy: input.sort_by,
        includeTeam,
        ...(includeTeam ? { teamAccessAuthorized: true } : {}),
        includeArchived: input.include_archived,
        includeHighlights: input.include_highlights,
        fuzzy_match: effectiveFuzzyMatch,
        auto_correct: effectiveAutoCorrect,
        exactMatch: input.exact_match,
        anchorPath: input.anchor_path,
        excludeInvalidatedAnchors: input.exclude_invalidated_anchors,
        minTrustScore: input.min_trust_score,
        validationStatus: input.validation_status,
        sessionId: input.session_id,
        workspaceId: wsId,
        ...(context.config !== undefined ? { config: context.config } : {}),
    }
}

function buildSearchEntriesContext(
    context: ToolContext,
    input: SearchEntriesInput,
    params: unknown
): PreparedSearchEntries {
    const wsId = resolveWorkspaceId(input.workspace_id, input.project_number, context.config)
    const projectNumber = alignedProjectFilter(
        wsId,
        input.project_number,
        activeProjectRegistry(context.config?.projectRegistry, context.config)
    )
    const includeTeam = resolveAuthorizedIncludeTeam(
        'search_entries',
        input.include_team,
        params,
        context.config?.runtime?.auditLogger,
        context.teamDb,
        context.config,
        wsId,
        projectNumber
    )
    const query = input.query?.trim() ?? ''
    const hasFilters = hasSearchEntriesFilter(input)
    if (query === '' && !hasFilters) {
        throw new ValidationError('Search requires either a query string or at least one filter', {
            suggestion:
                '🛠️ AUTONOMOUS HEALING: Provide a search query or filter, or use get_recent_entries (mj.core.getRecentEntries) to list recent entries for a workspace without a query.',
        })
    }
    if (query === '' && input.mode === 'semantic') {
        throw new ValidationError('Semantic search requires a non-empty query string', {
            suggestion:
                'Provide a text query for semantic search, or omit mode / use mode: "auto" when filtering without a query.',
        })
    }
    const { resolvedMode, isAuto } =
        query === '' && input.mode === 'hybrid'
            ? { resolvedMode: 'fts' as const, isAuto: false }
            : resolveSearchMode(input.mode, query)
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
    const searchOptions = buildFtsSearchOptions(context, input, wsId, projectNumber, includeTeam)
    const facets = computeSearchEntriesFacets(context, input, query, wsId, projectNumber, includeTeam)
    return { wsId, query, hasFilters, isAuto, effectiveMode: resolvedMode, searchOptions, facets }
}

async function dispatchSearchStrategy(
    context: ToolContext,
    input: SearchEntriesInput,
    prepared: PreparedSearchEntries
): Promise<Record<string, unknown>> {
    const { wsId, query, hasFilters, isAuto, effectiveMode, searchOptions, facets } = prepared
    if (effectiveMode === 'semantic') {
        if (!context.vectorManager) {
            const result = ftsSearch(input.query, context.db, context.teamDb, searchOptions)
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
        const semanticPage = await runSemanticSearch({
            context,
            input,
            query,
            wsId,
            hasFilters,
            searchOptions,
        })
        const { entries, highlights } = enrichPagedSearchEntries(semanticPage.page, {
            context,
            input,
            query,
            wsId,
            projectNumber: searchOptions.projectNumber,
            includeTeam: searchOptions.includeTeam === true,
        })
        return {
            success: true,
            entries,
            count: entries.length,
            searchMode: isAuto ? 'semantic (auto)' : 'semantic',
            degraded: semanticPage.degraded,
            facets,
            ...(highlights !== undefined ? { highlights } : {}),
            ...(semanticPage.nextCursor !== undefined ? { next_cursor: semanticPage.nextCursor } : {}),
        }
    }
    if (effectiveMode === 'hybrid') {
        return await runHybridSearch({
            context,
            input,
            query,
            wsId,
            isAuto,
            searchOptions,
            facets,
        })
    }
    return runFtsSearch(context, input, isAuto, searchOptions, facets, wsId, query)
}

export function getSearchEntriesTool(context: ToolContext): ToolDefinition[] {
    return [
        {
            name: 'search_entries',
            title: 'Search Entries',
            description:
                'Search journal entries. Use sort_by: "blended" (or "importance") to surface structurally significant entries before major decisions. Supports modes: auto (default), fts, semantic, hybrid. Optional filters for GitHub Projects, Issues, PRs, and Actions. ' +
                'FTS5 syntax: "exact phrase", prefix*, OR/NOT/AND. Word-boundary matched. Automatically merges team DB results when TEAM_DB_PATH is configured.',
            group: 'search',
            inputSchema: SearchEntriesSchemaMcp,
            outputSchema: EntriesListOutputSchema,
            annotations: READ_ONLY,
            handler: async (params: unknown): Promise<Record<string, unknown>> => {
                try {
                    const input = SearchEntriesSchema.parse(params ?? {})
                    const prepared = buildSearchEntriesContext(context, input, params ?? {})
                    const res = await dispatchSearchStrategy(context, input, prepared)
                    // [INVARIANT] Stamp query_id only on successful non-empty searches.
                    if (prepared.query !== '' && res['success'] === true) {
                        const modeLabel =
                            typeof res['searchMode'] === 'string'
                                ? res['searchMode']
                                : prepared.effectiveMode
                        res['query_id'] = computeStatelessQueryId(
                            prepared.wsId,
                            prepared.query,
                            modeLabel
                        )
                    }
                    return res
                } catch (err) {
                    // [BOUNDARY] Rethrow PermissionError instead of formatting so callers enforce authz boundaries.
                    if (err instanceof PermissionError) throw err
                    const formatted = formatHandlerError(err)
                    return err instanceof ValidationError ? { ...formatted, degraded: false } : { ...formatted }
                }
            },
        },
    ]
}
