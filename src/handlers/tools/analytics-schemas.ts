/**
 * Input and output Zod schemas for `get_statistics` and `get_cross_project_insights`.
 */

import { z } from 'zod'
import {
    DATE_FORMAT_MESSAGE,
    FeedbackSummaryOutputSchema,
    isValidCalendarDate,
    TagOutputSchema,
    coerceIntString,
    relaxedNumber,
    StrictWorkspaceIdSchema,
} from './schemas.js'
import { ErrorFieldsMixin } from './error-fields-mixin.js'

export const StatisticsOutputSchema = z
    .object({
        groupBy: z.string().optional(),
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
                    .describe(
                        'Mean directed relationships per active entry (totalRelationships / totalEntries)'
                    ),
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
        dateRange: z
            .object({
                startDate: z.string(),
                endDate: z.string(),
            })
            .optional(),
        projectBreakdown: z
            .array(
                z.object({
                    project_number: z.number(),
                    projectName: z.string().optional(),
                    name: z.string().optional(),
                    entry_count: z.number(),
                })
            )
            .optional(),
        success: z.boolean().optional(),
        error: z.string().optional(),
    })
    .extend(ErrorFieldsMixin.shape)

const ProjectSummaryOutputSchema = z
    .object({
        project_number: z.number(),
        projectName: z.string().optional(),
        entry_count: z.number(),
        first_entry: z.string(),
        last_entry: z.string(),
        active_days: z.number(),
        top_tags: z.array(TagOutputSchema),
    })
    .extend(ErrorFieldsMixin.shape)

const CrossProjectBridgeSampleEdgeSchema = z.object({
    from_entry_id: z.number(),
    from_workspace: z.string(),
    to_entry_id: z.number(),
    to_workspace: z.string(),
    relationship_type: z.string(),
    created_at: z.string(),
})

const CrossProjectBridgeOutputSchema = z.object({
    from_workspace: z.string(),
    to_workspace: z.string(),
    edge_count: z.number(),
    relationship_types: z.record(z.string(), z.number()),
    sample_edges: z.array(CrossProjectBridgeSampleEdgeSchema),
})

const CrossSessionBridgeOutputSchema = z.object({
    from_workspace: z.string(),
    to_workspace: z.string(),
    shared_session_count: z.number(),
    entry_count: z.number(),
    last_shared_date: z.string(),
})

const SharedCrossProjectTagOutputSchema = z.object({
    name: z.string(),
    project_count: z.number(),
    total_entries: z.number(),
    projects: z.array(z.number()),
})

export const CrossProjectInsightsOutputSchema = z
    .object({
        project_count: z.number().optional(),
        total_entries: z.number().optional(),
        projects: z.array(ProjectSummaryOutputSchema).optional(),
        inactive_projects: z
            .array(
                z.object({
                    project_number: z.number(),
                    projectName: z.string().optional(),
                    last_entry_date: z.string(),
                })
            )
            .optional(),
        inactiveThresholdDays: z.number().optional(),
        time_distribution: z
            .array(
                z.object({
                    project_number: z.number(),
                    projectName: z.string().optional(),
                    percentage: z.string(),
                })
            )
            .optional(),
        cross_project_bridges: z.array(CrossProjectBridgeOutputSchema).optional(),
        cross_session_bridges: z.array(CrossSessionBridgeOutputSchema).optional(),
        shared_tags: z.array(SharedCrossProjectTagOutputSchema).optional(),
        message: z.string().optional(),
        success: z.boolean().optional(),
        error: z.string().optional(),
    })
    .extend(ErrorFieldsMixin.shape)

// [BOUNDARY] `project_number` remains `z.unknown()` so `coerceAnalyticsProjectNumber()` in `analytics.ts`
// enforces uniform positive safe-integer validation; `*SchemaMcp` anti-hallucination keys
// (`timeframe`/`period`/`time`, `query`/`limit`) are promoted or stripped before `.strict()` parsing.
export const GetStatisticsSchema = z
    .object({
        group_by: z.enum(['day', 'week', 'month']).optional().default('week'),
        start_date: z.string().refine(isValidCalendarDate, DATE_FORMAT_MESSAGE).optional(),
        end_date: z.string().refine(isValidCalendarDate, DATE_FORMAT_MESSAGE).optional(),
        project_breakdown: z.boolean().optional().default(false),
        workspace_id: StrictWorkspaceIdSchema.optional(),
        project_number: z.unknown().optional(),
    })
    .strict()

export const GetStatisticsSchemaMcp = z.object({
    group_by: z
        .string()
        .optional()
        .describe(
            'Time-bucket granularity: "day", "week" (default), or "month". Anti-Hallucination Hint: entriesByType is always included automatically; do not pass "type" or "entry_type" as group_by.'
        ),
    start_date: z
        .string()
        .optional()
        .describe('Filter statistics on or after this date (YYYY-MM-DD)'),
    end_date: z
        .string()
        .optional()
        .describe('Filter statistics on or before this date (YYYY-MM-DD)'),
    project_breakdown: z
        .boolean()
        .optional()
        .default(false)
        .describe(
            'Set to true to return multi-project entry breakdown across all registered projects (workspace_id: "*").'
        ),
    workspace_id: z
        .string()
        .optional()
        .describe(
            'Optional workspace isolation identifier (e.g. "alpha"). Do not use numeric project IDs or "workspace" as the key.'
        ),
    project_number: z
        .unknown()
        .optional()
        .describe(
            'Numeric project ID (or registered project name) used to resolve the workspace and filter statistics to that project. Use project_breakdown: true for a per-project breakdown.'
        ),
    timeframe: z
        .unknown()
        .optional()
        .describe('Anti-Hallucination Hint: Use group_by instead of timeframe or period.'),
    period: z
        .unknown()
        .optional()
        .describe('Anti-Hallucination Hint: Use group_by instead of timeframe or period.'),
    time: z
        .unknown()
        .optional()
        .describe('Anti-Hallucination Hint: Use group_by instead of timeframe or time.'),
}).loose()

export const CrossProjectInsightsInputSchema = z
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
        workspace_id: StrictWorkspaceIdSchema.optional(),
        project_number: z.unknown().optional(),
    })
    .strict()

export const CrossProjectInsightsInputSchemaMcp = z.object({
    start_date: z.string().optional().describe('Start date (YYYY-MM-DD)'),
    end_date: z.string().optional().describe('End date (YYYY-MM-DD)'),
    min_entries: relaxedNumber()
        .optional()
        .default(3)
        .describe('Minimum entries to include project'),
    workspace_id: z
        .string()
        .optional()
        .describe(
            'Optional workspace isolation identifier (e.g. "alpha"). Do not use numeric project IDs or "workspace" as the key.'
        ),
    project_number: z
        .unknown()
        .optional()
        .describe(
            'Optional GitHub project number to resolve workspace or narrow insights to a specific project.'
        ),
    query: z
        .unknown()
        .optional()
        .describe(
            'Anti-Hallucination Hint: get_cross_project_insights does not take a query. It analyzes all entries.'
        ),
    limit: z
        .unknown()
        .optional()
        .describe('Anti-Hallucination Hint: get_cross_project_insights does not take a limit.'),
}).loose()
