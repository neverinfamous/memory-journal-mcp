import { z } from 'zod'
import { healSearchPayload } from '../schemas/hallucination-healer.js'
import {
    ENTRY_TYPES,
    DATE_FORMAT_MESSAGE,
    isValidCalendarDate,
    EntryOutputSchema,
    MAX_QUERY_LIMIT,
    coerceFiniteNumberString,
    coerceIntString,
    relaxedNumber,
    StrictProjectNumberSchema,
    StrictWorkspaceIdSchema,
} from '../schemas.js'
import { ErrorFieldsMixin } from '../error-fields-mixin.js'
import { StrictSearchAnchorPathSchema, StrictSearchSessionIdSchema } from './schemas.js'

export const CrossTeamSearchSchema = z.preprocess(
    healSearchPayload,
    z.object({
        query: z.string().min(1).max(250).refine((v) => v.trim().length > 0, {
            error: 'query cannot be empty or whitespace.',
        }),
        team_dbs: z.array(z.string().max(100)).max(50).optional().describe(
            'Specific team DB labels to search. Omit to search all configured DBs.'
        ),
        tags: z.array(z.string().max(100)).max(100).optional(),
        exclude_tags: z.array(z.string().max(100)).max(100).optional(),
        project_number: StrictProjectNumberSchema,
        workspace_id: StrictWorkspaceIdSchema.optional().describe(
            'Optional workspace isolation identifier (e.g. "alpha"). Do not use numeric project IDs or "workspace" as the key.'
        ),
        entry_type: z.enum(ENTRY_TYPES).optional(),
        start_date: z.string().refine(isValidCalendarDate, DATE_FORMAT_MESSAGE).optional(),
        end_date: z.string().refine(isValidCalendarDate, DATE_FORMAT_MESSAGE).optional(),
        limit: z.preprocess(coerceIntString, z.number().int().min(1).max(MAX_QUERY_LIMIT)).optional().default(20),
        sort_by: z.enum(['timestamp', 'importance']).optional().default('timestamp').describe(
            'Sort results by timestamp (default) or importance score'
        ),
        include_archived: z.boolean().optional().default(false),
        fuzzy_match: z.boolean().optional().default(false),
        anchor_path: StrictSearchAnchorPathSchema.optional(),
        exclude_invalidated_anchors: z.boolean().optional().default(false),
        min_trust_score: z.preprocess(coerceFiniteNumberString, z.number().min(0).max(1)).optional(),
        validation_status: z.enum(['passed', 'none', 'failed']).optional(),
        session_id: StrictSearchSessionIdSchema.optional(),
        compact: z.boolean().optional().default(false),
        max_content_chars: z.preprocess(coerceIntString, z.number().int().min(50).max(50_000)).optional(),
        max_content_bytes: z.preprocess(coerceIntString, z.number().int().min(50).max(150_000)).optional(),
        include_neighbors: z.boolean().optional().default(false),
    }).strict()
)

export const CrossTeamSearchSchemaMcp = z.preprocess(
    healSearchPayload,
    z.object({
        query: z.string().optional().describe('The search query string (use `query`, not `q`)'),
        team_dbs: z.array(z.string()).optional().describe(
            'Specific team DB labels to search. Omit to search all configured DBs.'
        ),
        tags: z.array(z.string()).optional().describe(
            'Filter results by tags (matches entries with any of the listed tags)'
        ),
        exclude_tags: z.array(z.string()).optional().describe(
            'Exclude entries having any of these tags'
        ),
        project_number: relaxedNumber().optional().describe('Optional numeric project ID to filter results'),
        workspace_id: z.string().optional().describe(
            'Optional workspace isolation identifier (e.g. "alpha"). Do not use numeric project IDs or "workspace" as the key.'
        ),
        entry_type: z.string().optional().describe('Filter results by entry type'),
        start_date: z.string().optional().describe('Filter results on or after this date (YYYY-MM-DD)'),
        end_date: z.string().optional().describe('Filter results on or before this date (YYYY-MM-DD)'),
        limit: relaxedNumber().optional().default(20).describe(
            `Maximum entries to return (1-${String(MAX_QUERY_LIMIT)}, default: 20)`
        ),
        sort_by: z.string().optional().default('timestamp').describe(
            'Sort results by timestamp (default) or importance score'
        ),
        include_archived: z.boolean().optional().default(false).describe(
            'Include archived entries in results (default: false)'
        ),
        fuzzy_match: z.boolean().optional().default(false).describe(
            'If true and no exact FTS5 results found, returns typo-tolerant suggestions'
        ),
        anchor_path: z.string().optional().describe('Filter by relative code anchor file, directory prefix, or file#symbol'),
        exclude_invalidated_anchors: z.boolean().optional().describe('Exclude entries with invalidated code anchors (default: false)'),
        min_trust_score: relaxedNumber().optional().describe('Minimum trust_score (0.0-1.0; omit for no filter; NULL trust_score rows default to 0.5 when filtered)'),
        validation_status: z.string().optional().describe('Filter by validation_status (passed, none, failed)'),
        session_id: z.string().optional().describe('Filter by originating agent session_id'),
        compact: z.boolean().optional().describe('Strip null metadata fields and truncate content for token efficiency (default: false)'),
        max_content_chars: relaxedNumber().optional().describe('Maximum content characters per entry (50-50000)'),
        max_content_bytes: relaxedNumber().optional().describe('Code-point-safe maximum UTF-8 content bytes per entry (50-150000)'),
        include_neighbors: z.boolean().optional().describe('Attach up to 5 store-isolated 1-hop causal neighbors per entry (default: false)'),
    }).strict()
)

export const CrossTeamSearchOutputSchema = z
    .object({
        success: z.boolean().optional(),
        entries: z
            .array(
                EntryOutputSchema.extend({
                    team_db: z.string(),
                    author: z.string().nullable().optional(),
                })
            )
            .optional(),
        count: z.number().optional(),
        searched_dbs: z.array(z.string()).optional(),
        degraded: z.boolean().optional(),
        matchStrategy: z.enum(['fts', 'trigram', 'fts_relaxed', 'like']).optional(),
        suggestions: z.array(z.string()).optional(),
        errors: z
            .array(
                z.object({
                    team_db: z.string(),
                    error: z.string(),
                })
            )
            .optional(),
        error: z.string().optional(),
    })
    .extend(ErrorFieldsMixin.shape)
