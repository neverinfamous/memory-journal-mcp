/**
 * Team Search & Date-Range Query Schemas (`team_search`, `team_search_by_date_range`)
 */

import { z } from 'zod'
import {
    preprocessTeamSearchQuery,
    preprocessDateRange,
} from './search-preprocessors.js'
import {
    ENTRY_TYPES,
    coerceFiniteNumberString,
    coerceIntString,
    relaxedNumber,
    DATE_FORMAT_MESSAGE,
    isValidCalendarDate,
    StrictProjectNumberSchema,
    StrictTagNameSchema,
    StrictWorkspaceIdSchema,
} from '../../schemas.js'
import {
    StrictSearchAnchorPathSchema,
    StrictSearchSessionIdSchema,
} from '../../search/schemas.js'

const WORKSPACE_DESC =
    'Optional workspace isolation identifier (e.g. "alpha"). Do not use numeric project IDs or "workspace" as the key.'
const SORT_BY_DESC = 'Sort results by timestamp (default), importance score, or blended score'

/** team_search — strict */
export const TeamSearchSchema = z.preprocess(
    preprocessTeamSearchQuery,
    z
        .object({
            query: z.string().max(500).optional(),
            cursor: z.string().max(500).optional().describe('Cursor for pagination'),
            tags: z.array(StrictTagNameSchema).max(100).optional(),
            exclude_tags: z.array(StrictTagNameSchema).max(100).optional().describe('Exclude entries having any of these tags'),
            entry_type: z.enum(ENTRY_TYPES).optional(),
            project_number: StrictProjectNumberSchema,
            workspace_id: StrictWorkspaceIdSchema.optional(),
            limit: z.preprocess(coerceIntString, z.number().int().min(1).max(500)).optional().default(10),
            sort_by: z.enum(['timestamp', 'importance', 'blended']).optional().default('timestamp').describe(SORT_BY_DESC),
            include_archived: z.boolean().optional().default(false),
            fuzzy_match: z.boolean().optional().default(false),
            auto_correct: z.boolean().optional().default(false),
            anchor_path: StrictSearchAnchorPathSchema.optional(),
            exclude_invalidated_anchors: z.boolean().optional().default(false),
            min_trust_score: z.preprocess(coerceFiniteNumberString, z.number().min(0).max(1)).optional(),
            validation_status: z.enum(['passed', 'none', 'failed']).optional(),
            session_id: StrictSearchSessionIdSchema.optional(),
            compact: z.boolean().optional().default(false),
            max_content_chars: z.preprocess(coerceIntString, z.number().int().min(50).max(50_000)).optional(),
            max_content_bytes: z.preprocess(coerceIntString, z.number().int().min(50).max(150_000)).optional(),
            include_neighbors: z.boolean().optional().default(false),
        })
        .strict()
)

/** team_search — relaxed */
export const TeamSearchSchemaMcp = z.preprocess(
    preprocessTeamSearchQuery,
    z.object({
        query: z.string().optional().describe('Search text query (use `query`, not `q`)'),
        cursor: z.string().optional().describe('Cursor for pagination'),
        tags: z.array(z.string()).optional().describe('Filter entries having any of these tags'),
        exclude_tags: z.array(z.string()).optional().describe('Exclude entries having any of these tags'),
        entry_type: z.string().optional().describe('Filter results by entry type'),
        project_number: relaxedNumber().optional().describe('REQUIRED: project number to scope the query to.'),
        workspace_id: z.string().optional().describe(WORKSPACE_DESC),
        limit: relaxedNumber().optional().default(10).describe('Maximum entries to return (1-500, default: 10)'),
        sort_by: z.string().optional().default('timestamp').describe(SORT_BY_DESC),
        include_archived: z.boolean().optional().default(false).describe('Include archived entries in results'),
        fuzzy_match: z.boolean().optional().default(false).describe('Return typo-tolerant suggestions when no exact matches are found'),
        auto_correct: z.boolean().optional().default(false).describe('Automatically re-run search with top suggestion when distance <= 1'),
        anchor_path: z.string().optional().describe('Filter by relative code anchor file, directory prefix, or file#symbol'),
        exclude_invalidated_anchors: z.boolean().optional().describe('Exclude entries with invalidated code anchors (default: false)'),
        min_trust_score: relaxedNumber().optional().describe('Minimum trust_score (0.0-1.0; omit for no filter; NULL trust_score rows default to 0.5 when filtered)'),
        validation_status: z.string().optional().describe('Filter by validation_status (passed, none, failed)'),
        session_id: z.string().optional().describe('Filter by originating agent session_id'),
        compact: z.boolean().optional().describe('Strip null metadata fields and truncate content for token efficiency (default: false)'),
        max_content_chars: relaxedNumber().optional().describe('Maximum content characters per entry (50-50000)'),
        max_content_bytes: relaxedNumber().optional().describe('Code-point-safe maximum UTF-8 content bytes per entry (50-150000)'),
        include_neighbors: z.boolean().optional().describe('Attach up to 5 project-scoped 1-hop causal neighbors per entry (default: false)'),
    // [INVARIANT] Preserve unknown/conflicting alias keys so strict handler parsing fails closed.
    }).loose()
)

/** team_search_by_date_range — strict */
export const TeamSearchByDateRangeSchema = z.preprocess(
    preprocessDateRange,
    z
        .object({
            start_date: z.string().refine(isValidCalendarDate, DATE_FORMAT_MESSAGE),
            end_date: z.string().refine(isValidCalendarDate, DATE_FORMAT_MESSAGE),
            cursor: z.string().max(500).optional().describe('Cursor for pagination'),
            entry_type: z.enum(ENTRY_TYPES).optional(),
            tags: z.array(StrictTagNameSchema).max(100).optional(),
            exclude_tags: z.array(StrictTagNameSchema).max(100).optional().describe('Exclude entries having any of these tags'),
            project_number: StrictProjectNumberSchema,
            workspace_id: StrictWorkspaceIdSchema.optional(),
            limit: z.preprocess(coerceIntString, z.number().int().min(1).max(500)).optional().default(50),
            sort_by: z.enum(['timestamp', 'importance', 'blended']).optional().default('timestamp').describe(SORT_BY_DESC),
            include_archived: z.boolean().optional().default(false),
        })
        .strict()
)

/** team_search_by_date_range — relaxed */
export const TeamSearchByDateRangeSchemaMcp = z.preprocess(
    preprocessDateRange,
    z
        .object({
            start_date: z.string().optional().describe('Start date (YYYY-MM-DD)'),
            end_date: z.string().optional().describe('End date (YYYY-MM-DD)'),
            cursor: z.string().optional().describe('Cursor for pagination'),
            entry_type: z.string().optional().describe('Filter results by entry type'),
            tags: z.array(z.string()).optional().describe('Filter entries having any of these tags'),
            exclude_tags: z.array(z.string()).optional().describe('Exclude entries having any of these tags'),
            project_number: relaxedNumber().optional().describe('REQUIRED: project number to scope the query to.'),
            workspace_id: z.string().optional().describe(WORKSPACE_DESC),
            limit: relaxedNumber().optional().default(50).describe('Maximum entries to return (1-500, default: 50)'),
            sort_by: z.string().optional().default('timestamp').describe(SORT_BY_DESC),
            include_archived: z.boolean().optional().default(false).describe('Include archived entries in results'),
        })
        // [INVARIANT] Preserve unknown/conflicting alias keys so strict handler parsing fails closed.
        .loose()
)
