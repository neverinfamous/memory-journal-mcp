import { z } from 'zod'
import {
    ENTRY_TYPES,
    FeedbackSummaryOutputSchema,
    relaxedNumber,
    coerceFiniteNumberString,
    coerceIntString,
    DATE_FORMAT_MESSAGE,
    isValidCalendarDate,
    StrictProjectNumberSchema,
    StrictTagNameSchema,
    StrictWorkspaceIdSchema,
} from '../../schemas.js'
import { StrictSearchSessionIdSchema } from '../../search/schemas.js'
import { ErrorFieldsMixin } from '../../error-fields-mixin.js'
import { TeamEntryOutputSchema } from './core-search-schemas.js'
import { preprocessSemanticSearchQuery } from './search-preprocessors.js'
export {
    TeamLinkEntriesSchema,
    TeamLinkEntriesSchemaMcp,
    TeamUnlinkEntriesSchema,
    TeamUnlinkEntriesSchemaMcp,
    TeamVisualizeRelationshipsSchema,
    TeamVisualizeRelationshipsSchemaMcp,
    TeamLinkEntriesOutputSchema,
    TeamUnlinkEntriesOutputSchema,
    TeamVisualizeOutputSchema,
} from './relationship-schemas.js'

/** team_get_statistics — strict */
export const TeamGetStatisticsSchema = z
    .object({
        group_by: z.enum(['day', 'week', 'month']).optional().default('week'),
        project_number: z.preprocess(coerceIntString, StrictProjectNumberSchema).optional(),
        workspace_id: StrictWorkspaceIdSchema.optional().describe(
            'Optional workspace isolation identifier (e.g. "alpha"). Do not use numeric project IDs or "workspace" as the key.'
        ),
        session_id: z.string().max(255).optional(),
    })
    .strict()

/** team_get_statistics — relaxed */
export const TeamGetStatisticsSchemaMcp = z
    .object({
        group_by: z.string().optional().describe('Time grouping interval: day, week, or month'),
        project_number: relaxedNumber().optional().describe('Project number to scope statistics to'),
        workspace_id: z
            .string()
            .optional()
            .describe(
                'Optional workspace isolation identifier (e.g. "alpha"). Do not use numeric project IDs or "workspace" as the key.'
            ),
        session_id: z
        .string()
        .optional()
        .describe('Optional agent session ID accepted for schema/interceptor parity (does not filter results)'),
    })
    .loose()

export const TeamStatisticsOutputSchema = z
    .object({
        success: z.boolean().optional(),
        totalEntries: z.number().optional(),
        entriesByType: z.record(z.string(), z.number()).optional(),
        entriesByPeriod: z
            .array(
                z.object({
                    period: z.string(),
                    count: z.number(),
                })
            )
            .optional(),
        decisionDensity: z
            .array(
                z.object({
                    period: z.string(),
                    significantCount: z.number(),
                })
            )
            .optional(),
        relationshipComplexity: z
            .object({
                totalRelationships: z.number(),
                avgPerEntry: z
                    .number()
                    .describe('Mean directed relationships per active entry (totalRelationships / totalEntries)'),
                density: z
                    .number()
                    .optional()
                    .describe('Linkage ratio in [0, 1] (linkedEntries / totalEntries)'),
            })
            .optional(),
        activityTrend: z
            .object({
                currentPeriod: z.string(),
                previousPeriod: z.string(),
                growthPercent: z.number().nullable(),
            })
            .optional(),
        causalMetrics: z
            .object({
                blocked_by: z.number(),
                resolved: z.number(),
                caused: z.number(),
            })
            .optional(),
        relationshipBreakdown: z.record(z.string(), z.number()).optional(),
        feedbackSummary: FeedbackSummaryOutputSchema.optional(),
        authors: z.array(z.object({ author: z.string(), count: z.number() })).optional(),
        warning: z.string().optional(),
        error: z.string().optional(),
    })
    .extend(ErrorFieldsMixin.shape)
    // [INTENT] getStatistics emits group-dependent keys (periods, breakdowns); keep them instead of stripping.
    .catchall(z.unknown())

/** team_semantic_search — strict */
export const TeamSemanticSearchSchema = z.preprocess(
    preprocessSemanticSearchQuery,
    z
        .object({
            query: z.string().max(500).optional(),
            entry_id: z
                .preprocess(coerceIntString, z.number().int().positive())
                .optional()
                .describe('Find entries related to this entry ID'),
            limit: z.preprocess(coerceIntString, z.number().int().min(1).max(500)).optional().default(10),
            similarity_threshold: z.preprocess(coerceFiniteNumberString, z.number().min(0).max(1)).optional().default(0.25),
            tags: z.array(StrictTagNameSchema).max(100).optional(),
            exclude_tags: z.array(StrictTagNameSchema).max(100).optional(),
            entry_type: z.enum(ENTRY_TYPES).optional(),
            start_date: z.string().refine(isValidCalendarDate, DATE_FORMAT_MESSAGE).optional(),
            end_date: z.string().refine(isValidCalendarDate, DATE_FORMAT_MESSAGE).optional(),
            hint_on_empty: z
                .boolean()
                .optional()
                .default(true)
                .describe('Include hint when no results found (default: true)'),
            project_number: z.preprocess(coerceIntString, StrictProjectNumberSchema).optional(),
            workspace_id: StrictWorkspaceIdSchema.optional(),
            issue_number: z
                .preprocess(coerceIntString, z.number().int().positive())
                .optional()
                .describe('Filter results by GitHub issue number'),
            pr_number: z
                .preprocess(coerceIntString, z.number().int().positive())
                .optional()
                .describe('Filter results by GitHub PR number'),
            workflow_run_id: z
                .preprocess(coerceIntString, z.number().int().positive())
                .optional()
                .describe('Filter results by GitHub Actions workflow run ID'),
            include_archived: z.boolean().optional().default(false),
            session_id: StrictSearchSessionIdSchema.optional(),
        })
        .strict()
)

/** team_semantic_search — relaxed */
export const TeamSemanticSearchSchemaMcp = z.preprocess(
    preprocessSemanticSearchQuery,
    z.object({
        query: z.string().optional().describe('Search text for semantic vector similarity'),
        entry_id: relaxedNumber().optional().describe('Find entries related to this entry ID'),
        limit: relaxedNumber().optional().default(10).describe('Maximum entries to return (1-500, default: 10)'),
        similarity_threshold: relaxedNumber().optional().default(0.25).describe('Minimum cosine similarity score (0.0-1.0)'),
        tags: z.array(z.string()).optional().describe('Filter results by tags'),
        exclude_tags: z.array(z.string()).optional().describe('Exclude entries having any of these tags'),
        entry_type: z.string().optional().describe('Filter results by entry type'),
        start_date: z.string().optional().describe('Start date filter (YYYY-MM-DD)'),
        end_date: z.string().optional().describe('End date filter (YYYY-MM-DD)'),
        hint_on_empty: z
            .boolean()
            .optional()
            .default(true)
            .describe('Include hint when no results found (default: true)'),
        project_number: relaxedNumber().optional().describe('REQUIRED: project number to scope the query to.'),
        workspace_id: z
            .string()
            .optional()
            .describe(
                'Optional workspace isolation identifier (e.g. "alpha"). Do not use numeric project IDs or "workspace" as the key.'
            ),
        issue_number: relaxedNumber().optional().describe('Filter results by GitHub issue number'),
        pr_number: relaxedNumber().optional().describe('Filter results by GitHub PR number'),
        workflow_run_id: relaxedNumber()
            .optional()
            .describe('Filter results by GitHub Actions workflow run ID'),
        include_archived: z.boolean().optional().default(false).describe('Include archived entries in results'),
        session_id: z
            .string()
            .optional()
            .describe('Filter results by originating agent session_id'),
    // [INVARIANT] Preserve unknown/conflicting alias keys so strict handler parsing fails closed.
    }).loose()
)

/** team_add_to_vector_index — strict */
export const TeamAddToVectorIndexSchema = z
    .object({
        entry_id: z.preprocess(coerceIntString, z.number().int().positive()),
        project_number: z.preprocess(coerceIntString, StrictProjectNumberSchema).optional(),
        workspace_id: StrictWorkspaceIdSchema.optional(),
        session_id: z.string().max(255).optional(),
    })
    .strict()

/** team_add_to_vector_index — relaxed */
export const TeamAddToVectorIndexSchemaMcp = z.object({
    entry_id: relaxedNumber()
        .optional()
        .describe('ID of the existing team entry to add to the vector index'),
    project_number: relaxedNumber()
        .optional()
        .describe('Project number to scope the team entry lookup'),
    workspace_id: z
        .string()
        .optional()
        .describe(
            'Optional workspace isolation identifier (e.g. "alpha"). Do not use numeric project IDs or "workspace" as the key.'
        ),
    session_id: z
        .string()
        .optional()
        .describe('Optional agent session ID accepted for schema/interceptor parity (does not filter results)'),
})

const TeamSemanticEntryOutputSchema = TeamEntryOutputSchema.extend({
    similarity: z.number(),
})

export const TeamSemanticSearchOutputSchema = z
    .object({
        query: z.string().optional(),
        entryId: z.number().optional(),
        entries: z.array(TeamSemanticEntryOutputSchema).optional(),
        count: z.number().optional(),
        hint: z.string().optional(),
        success: z.boolean().optional(),
        error: z.string().optional(),
    })
    .extend(ErrorFieldsMixin.shape)

const TeamVectorRebuildProgressSchema = z.object({
    inProgress: z.boolean(),
    processed: z.number(),
    total: z.number(),
    indexed: z.number(),
    failed: z.number(),
    startedAt: z.string(),
})

export const TeamVectorStatsOutputSchema = z
    .object({
        available: z.boolean(),
        error: z.string().optional(),
        itemCount: z.number().nullable().optional(),
        modelName: z.string().optional(),
        dimensions: z.number().optional(),
        isReady: z.boolean().optional(),
        formatVersionStale: z.boolean().optional(),
        rebuildInProgress: z.boolean().optional(),
        rebuildProgress: TeamVectorRebuildProgressSchema.optional(),
        scopeNote: z.string().optional(),
        success: z.boolean().optional(),
    })
    .extend(ErrorFieldsMixin.shape)

export const TeamRebuildVectorIndexOutputSchema = z
    .object({
        success: z.boolean().optional(),
        partial: z.boolean().optional(),
        started: z.boolean().optional(),
        alreadyRunning: z.boolean().optional(),
        totalEntries: z.number().optional(),
        entriesIndexed: z.number().optional(),
        failedEntries: z.number().optional(),
        rebuildInProgress: z.boolean().optional(),
        rebuildProgress: TeamVectorRebuildProgressSchema.optional(),
        warning: z.string().optional(),
        error: z.string().optional(),
    })
    .extend(ErrorFieldsMixin.shape)

export const TeamAddToVectorIndexOutputSchema = z
    .object({
        success: z.boolean().optional(),
        entryId: z.number().optional(),
        error: z.string().optional(),
    })
    .extend(ErrorFieldsMixin.shape)

/** team_get_cross_project_insights — strict */
export const TeamCrossProjectInsightsSchema = z
    .object({
        start_date: z
            .string()
            .refine(isValidCalendarDate, DATE_FORMAT_MESSAGE)
            .optional()
            .describe('Start date (YYYY-MM-DD)'),
        end_date: z
            .string()
            .refine(isValidCalendarDate, DATE_FORMAT_MESSAGE)
            .optional()
            .describe('End date (YYYY-MM-DD)'),
        min_entries: z
            .preprocess(coerceIntString, z.number().int().min(1))
            .optional()
            .default(3)
            .describe('Minimum entries to include project'),
        limit: z
            .preprocess(coerceIntString, z.number().int().min(1).max(500))
            .optional()
            .default(100)
            .describe('Max projects to return'),
        project_number: z.preprocess(coerceIntString, StrictProjectNumberSchema).optional(),
        workspace_id: StrictWorkspaceIdSchema.optional().describe(
            'Optional workspace isolation identifier (e.g. "alpha"). Do not use numeric project IDs or "workspace" as the key.'
        ),
        session_id: z.string().max(255).optional(),
    })
    .strict()

/** team_get_cross_project_insights — relaxed */
export const TeamCrossProjectInsightsSchemaMcp = z.object({
    start_date: z.string().optional().describe('Start date (YYYY-MM-DD)'),
    end_date: z.string().optional().describe('End date (YYYY-MM-DD)'),
    min_entries: relaxedNumber().optional().describe('Minimum entries to include project'),
    limit: relaxedNumber().optional().describe('Max projects to return'),
    project_number: relaxedNumber().optional().describe('Optional project number to scope insights to'),
    workspace_id: z
        .string()
        .optional()
        .describe(
            'Optional workspace isolation identifier (e.g. "alpha"). Do not use numeric project IDs or "workspace" as the key.'
        ),
    session_id: z
        .string()
        .optional()
        .describe('Optional agent session ID accepted for schema/interceptor parity (does not filter results)'),
})

export {
    TeamProjectSummaryOutputSchema,
    TeamCrossProjectInsightsOutputSchema,
    TeamCollaborationMatrixSchema,
    TeamCollaborationMatrixSchemaMcp,
    TeamCollaborationMatrixOutputSchema,
} from './collaboration-schemas.js'
