import { z } from 'zod'
import {
    ENTRY_TYPES,
    DATE_FORMAT_MESSAGE,
    isValidCalendarDate,
    EntryOutputSchema,
    coerceFiniteNumberString,
    coerceIntString,
    relaxedNumber,
    MAX_QUERY_LIMIT,
    healSearchPayload,
    StrictProjectNumberSchema,
    StrictWorkspaceIdSchema,
} from '../schemas.js'
import { ErrorFieldsMixin } from '../error-fields-mixin.js'
import { normalizeSearchAnchorPath } from '../../../database/sqlite-adapter/entries/search/filter-clauses.js'

const SESSION_ID_CONTROL_RE = /[\p{Cc}\u2028\u2029]/u

export const StrictSearchAnchorPathSchema = z
    .string()
    .trim()
    .min(1)
    .max(500)
    .superRefine((val, ctx) => {
        try {
            normalizeSearchAnchorPath(val)
        } catch (err: unknown) {
            ctx.addIssue({
                code: 'custom',
                message: err instanceof Error ? err.message : 'Invalid anchor_path.',
            })
        }
    })
    .transform((val) => normalizeSearchAnchorPath(val))

export const StrictSearchSessionIdSchema = z
    .string()
    .trim()
    .min(1)
    .max(255)
    .refine((val) => !SESSION_ID_CONTROL_RE.test(val), {
        error: 'session_id must not contain control characters.',
    })

function preprocessSearchPayload(val: unknown): unknown {
    return healSearchPayload(val)
}

/** Strict schema — used inside handler for structured Zod errors */
export const SearchEntriesSchema = z.preprocess(
    preprocessSearchPayload,
    z.object({
    query: z.string().max(250).optional().describe('The search query string (use `query`, not `q`)'),
    cursor: z.string().max(500).optional().describe('Cursor for pagination'),
    mode: z
        .enum(['auto', 'fts', 'semantic', 'hybrid'])
        .optional()
        .default('auto')
        .describe(
            'Search strategy: auto (default, heuristic-based), fts (FTS5 keyword), semantic (vector), hybrid (RRF fusion of FTS5+vector)'
        ),
    limit: z.preprocess(coerceIntString, z.number().int().min(1).max(MAX_QUERY_LIMIT)).optional().default(10),
    workspace_id: StrictWorkspaceIdSchema.optional(),
    is_personal: z.boolean().optional(),
    project_number: z.preprocess(coerceIntString, StrictProjectNumberSchema).optional(),
    issue_number: z.preprocess(coerceIntString, z.number().int().positive()).optional(),
    pr_number: z.preprocess(coerceIntString, z.number().int().positive()).optional(),
    pr_status: z.enum(['draft', 'open', 'merged', 'closed']).optional(),
    workflow_run_id: z.preprocess(coerceIntString, z.number().int().positive()).optional(),
    tags: z.array(z.string().max(100)).max(100).optional(),
    exclude_tags: z
        .array(z.string().max(100))
        .max(100)
        .optional()
        .describe('Exclude entries having any of these tags'),
    entry_type: z.enum(ENTRY_TYPES).optional(),
    start_date: z.string().refine(isValidCalendarDate, DATE_FORMAT_MESSAGE).optional(),
    end_date: z.string().refine(isValidCalendarDate, DATE_FORMAT_MESSAGE).optional(),
    sort_by: z
        .enum(['timestamp', 'importance', 'blended'])
        .optional()
        .default('timestamp')
        .describe('Sort results by timestamp (default), importance score, or blended score'),
    include_team: z
        .boolean()
        .optional()
        .default(true)
        .describe('Include team entries in the search results'),
    include_archived: z.boolean().optional().default(false),
    include_facets: z.boolean().optional().default(false).describe('Include facet distributions (tags, entry types) for the search results'),
    include_highlights: z.boolean().optional().default(false).describe('Include snippets with matched terms highlighted (supports fts, trigram, semantic, and hybrid modes)'),
    anchor_path: StrictSearchAnchorPathSchema.optional().describe('Filter by code anchor file, directory prefix, or file#symbol'),
    exclude_invalidated_anchors: z.boolean().optional().default(false).describe('Exclude entries that have any invalidated code anchor'),
    min_trust_score: z.preprocess(coerceFiniteNumberString, z.number().min(0).max(1)).optional().describe('Minimum trust_score (0.0-1.0; omit for no filter; NULL trust_score rows default to 0.5 when filtered)'),
    validation_status: z.enum(['passed', 'none', 'failed']).optional().describe('Filter by validation_status (passed, none, failed)'),
    session_id: StrictSearchSessionIdSchema.optional().describe('Filter by originating agent session_id'),
    compact: z.boolean().optional().default(false).describe('Strip null metadata fields and truncate content (default 300 chars unless max_content_chars is set)'),
    max_content_chars: z.preprocess(coerceIntString, z.number().int().min(50).max(50_000)).optional().describe('Surrogate-safe maximum content characters per entry (50-50000)'),
    max_content_bytes: z.preprocess(coerceIntString, z.number().int().min(50).max(150_000)).optional().describe('Code-point-safe maximum UTF-8 content bytes per entry (50-150000)'),
    include_neighbors: z.boolean().optional().default(false).describe('Attach up to 5 store-isolated 1-hop causal relationship neighbors per returned entry'),
    fts_weight: z
        .preprocess(coerceFiniteNumberString, z.number().min(0).max(100))
        .optional()
        .default(1.0)
        .describe('Weight multiplier for FTS5 results in hybrid search (default: 1.0)'),
    semantic_weight: z
        .preprocess(coerceFiniteNumberString, z.number().min(0).max(100))
        .optional()
        .default(1.0)
        .describe('Weight multiplier for semantic results in hybrid search (default: 1.0)'),
    fuzzy_match: z.boolean().optional().default(false).describe('If true and no exact FTS5 results found, returns typo-tolerant suggestions (fts mode only)'),
    auto_correct: z.boolean().optional().default(false).describe('If true and fuzzy_match=true, automatically runs a new search with the best suggestion if distance <= 1'),
    exact_match: z.boolean().optional().describe('Legacy hallucinated alias. Maps exact_match: false to fuzzy_match: true and auto_correct: true; exact_match: true disables the fts_relaxed OR fallback cascade'),
}).strict())

/** Relaxed schema — passed to SDK inputSchema so Zod enum errors reach the handler */
export const SearchEntriesSchemaMcp = z.preprocess(
    preprocessSearchPayload,
    z.object({
    query: z.string().optional().describe('The search query string (use `query`, not `q`)'),
    cursor: z.string().optional().describe('Cursor for pagination'),
    mode: z
        .string()
        .optional()
        .default('auto')
        .describe(
            'Search strategy: auto (default, heuristic-based), fts (FTS5 keyword), semantic (vector), hybrid (RRF fusion of FTS5+vector)'
        ),
    limit: relaxedNumber().optional().default(10).describe(`Maximum entries to return (1-${String(MAX_QUERY_LIMIT)}, default: 10)`),
    workspace_id: z.string().optional().describe('Optional workspace isolation identifier (e.g. "alpha"). Do not use numeric project IDs or "workspace" as the key. [ANTI-HALLUCINATION] If an entry is missing, it might belong to another workspace. Set workspace_id: "*" to search globally.'),
    is_personal: z.boolean().optional().describe('Filter by personal (true) vs non-personal (false) entries'),
    project_number: relaxedNumber().optional().describe('Optional numeric project ID to filter results'),
    issue_number: relaxedNumber().optional().describe('Filter results by GitHub issue number'),
    pr_number: relaxedNumber().optional().describe('Filter results by GitHub pull request number'),
    pr_status: z.string().optional().describe('Filter results by pull request status (draft, open, merged, closed)'),
    workflow_run_id: relaxedNumber().optional().describe('Filter results by GitHub Actions workflow run ID'),
    tags: z.array(z.string()).optional().describe('Filter results by tags (matches entries with any of the listed tags)'),
    exclude_tags: z
        .array(z.string())
        .optional()
        .describe('Exclude entries having any of these tags'),
    entry_type: z.string().optional().describe('Filter results by entry type'),
    start_date: z.string().optional().describe('Filter results on or after this date (YYYY-MM-DD)'),
    end_date: z.string().optional().describe('Filter results on or before this date (YYYY-MM-DD)'),
    sort_by: z
        .string()
        .optional()
        .default('timestamp')
        .describe('Sort results by timestamp (default), importance score, or blended score'),
    // [INVARIANT] Omit `.default(true)` so MCP SDK validation does not materialize `include_team: true`
    // onto raw `params` and defeat `hasExplicitIncludeTeam()` silent degradation in `resolveAuthorizedIncludeTeam()`.
    include_team: z
        .boolean()
        .optional()
        .describe('Include team entries in the search results (default: true)'),
    include_archived: z.boolean().optional().default(false).describe('Include archived entries in results (default: false)'),
    include_facets: z.boolean().optional().default(false).describe('Include facet distributions (tags, entry types) for the search results'),
    include_highlights: z.boolean().optional().default(false).describe('Include snippets with matched terms highlighted (supports fts, trigram, semantic, and hybrid modes)'),
    anchor_path: z.string().optional().describe('Filter by relative code anchor file, directory prefix, or file#symbol'),
    exclude_invalidated_anchors: z.boolean().optional().describe('Exclude entries that have any invalidated code anchor (default: false)'),
    min_trust_score: relaxedNumber().optional().describe('Minimum trust_score (0.0-1.0; omit for no filter; NULL trust_score rows default to 0.5 when filtered)'),
    validation_status: z.string().optional().describe('Filter by validation_status (passed, none, failed)'),
    session_id: z.string().optional().describe('Filter by originating agent session_id'),
    compact: z.boolean().optional().describe('Strip null metadata fields and truncate content for token efficiency (default: false)'),
    max_content_chars: relaxedNumber().optional().describe('Maximum content characters per entry (50-50000)'),
    max_content_bytes: relaxedNumber().optional().describe('Code-point-safe maximum UTF-8 content bytes per entry (50-150000)'),
    include_neighbors: z.boolean().optional().describe('Attach up to 5 store-isolated 1-hop causal relationship neighbors per entry (default: false)'),
    fts_weight: relaxedNumber().optional().default(1.0).describe('Weight multiplier for FTS5 results in hybrid search (default: 1.0)'),
    semantic_weight: relaxedNumber().optional().default(1.0).describe('Weight multiplier for semantic results in hybrid search (default: 1.0)'),
    fuzzy_match: z.boolean().optional().default(false).describe('If true and no exact FTS5 results found, returns typo-tolerant suggestions (fts mode only)'),
    auto_correct: z.boolean().optional().default(false).describe('If true and fuzzy_match=true, automatically runs a new search with the best suggestion if distance <= 1'),
    exact_match: z.boolean().optional().describe('Legacy hallucinated alias. Maps exact_match: false to fuzzy_match: true and auto_correct: true; exact_match: true disables the fts_relaxed OR fallback cascade'),
}).strict())

/** Strict schema — used inside handler for structured Zod errors */
export const SearchByDateRangeSchema = z.preprocess(
    preprocessSearchPayload,
    z.object({
    start_date: z
        .string({
            error: (issue) =>
                issue.input === undefined
                    ? "🛠️ AUTONOMOUS HEALING: search_by_date_range requires 'start_date' and 'end_date' (YYYY-MM-DD). Pass start_date: '1970-01-01' for open-ended queries, or use search_entries / get_recent_entries."
                    : undefined,
        })
        .refine(isValidCalendarDate, DATE_FORMAT_MESSAGE)
        .describe('Start date (use `start_date`, not `start`)'),
    end_date: z
        .string({
            error: (issue) =>
                issue.input === undefined
                    ? "🛠️ AUTONOMOUS HEALING: search_by_date_range requires 'start_date' and 'end_date' (YYYY-MM-DD). Pass start_date: '1970-01-01' for open-ended queries, or use search_entries / get_recent_entries."
                    : undefined,
        })
        .refine(isValidCalendarDate, DATE_FORMAT_MESSAGE)
        .describe('End date (use `end_date`, not `end`)'),
    cursor: z.string().max(500).optional().describe('Cursor for pagination'),
    entry_type: z.enum(ENTRY_TYPES).optional(),
    tags: z.array(z.string().max(100)).max(100).optional(),
    exclude_tags: z
        .array(z.string().max(100))
        .max(100)
        .optional()
        .describe('Exclude entries having any of these tags'),
    workspace_id: StrictWorkspaceIdSchema.optional(),
    is_personal: z.boolean().optional(),
    project_number: z.preprocess(coerceIntString, StrictProjectNumberSchema).optional(),
    issue_number: z.preprocess(coerceIntString, z.number().int().positive()).optional(),
    pr_number: z.preprocess(coerceIntString, z.number().int().positive()).optional(),
    workflow_run_id: z.preprocess(coerceIntString, z.number().int().positive()).optional(),
    limit: z.preprocess(coerceIntString, z.number().int().min(1).max(MAX_QUERY_LIMIT)).optional().default(500),
    sort_by: z
        .enum(['timestamp', 'importance'])
        .optional()
        .default('timestamp')
        .describe('Sort results by timestamp (default) or importance score'),
    include_team: z
        .boolean()
        .optional()
        .default(true)
        .describe('Include team entries in the search results'),
    include_archived: z.boolean().optional().default(false),
    compact: z.boolean().optional().default(false).describe('Strip null metadata fields and truncate content (default 300 chars unless max_content_chars is set)'),
    max_content_chars: z.preprocess(coerceIntString, z.number().int().min(50).max(50_000)).optional().describe('Surrogate-safe maximum content characters per entry (50-50000)'),
    max_content_bytes: z.preprocess(coerceIntString, z.number().int().min(50).max(150_000)).optional().describe('Code-point-safe maximum UTF-8 content bytes per entry (50-150000)'),
}).strict())

/** Relaxed schema — passed to SDK inputSchema so Zod errors reach the handler */
export const SearchByDateRangeSchemaMcp = z.preprocess(
    preprocessSearchPayload,
    z.object({
    start_date: z.string().optional().refine(
        (val): val is string => val !== undefined,
        { error: "🛠️ AUTONOMOUS HEALING: search_by_date_range requires 'start_date' and 'end_date' (YYYY-MM-DD). To get all recent entries without a date range, use the 'search_entries' or 'get_recent_entries' tool instead." }
    ).describe('[REQUIRED] Start date (use `start_date`, not `start`). Must provide an ISO-8601 date string (e.g. YYYY-MM-DD).'),
    end_date: z.string().optional().refine(
        (val): val is string => val !== undefined,
        { error: "🛠️ AUTONOMOUS HEALING: search_by_date_range requires 'start_date' and 'end_date' (YYYY-MM-DD). To get all recent entries without a date range, use the 'search_entries' or 'get_recent_entries' tool instead." }
    ).describe('[REQUIRED] End date (use `end_date`, not `end`). Must provide an ISO-8601 date string (e.g. YYYY-MM-DD).'),
    cursor: z.string().optional().describe('Cursor for pagination'),
    entry_type: z.string().optional().describe('Filter results by entry type'),
    tags: z.array(z.string()).optional().describe('Filter results by tags (matches entries with any of the listed tags)'),
    exclude_tags: z
        .array(z.string())
        .optional()
        .describe('Exclude entries having any of these tags'),
    workspace_id: z.string().optional().describe('Optional workspace isolation identifier (e.g. "alpha"). Do not use numeric project IDs or "workspace" as the key.'),
    is_personal: z.boolean().optional().describe('Filter by personal (true) vs non-personal (false) entries'),
    project_number: relaxedNumber().optional().describe('Optional numeric project ID to filter results'),
    issue_number: relaxedNumber().optional().describe('Filter results by GitHub issue number'),
    pr_number: relaxedNumber().optional().describe('Filter results by GitHub pull request number'),
    workflow_run_id: relaxedNumber().optional().describe('Filter results by GitHub Actions workflow run ID'),
    limit: relaxedNumber().optional().default(500).describe(`Maximum entries to return (1-${String(MAX_QUERY_LIMIT)}, default: 500)`),
    sort_by: z
        .string()
        .optional()
        .default('timestamp')
        .describe('Sort results by timestamp (default) or importance score'),
    // [INVARIANT] Omit `.default(true)` so MCP SDK validation does not materialize `include_team: true`
    // onto raw `params` and defeat `hasExplicitIncludeTeam()` silent degradation in `resolveAuthorizedIncludeTeam()`.
    include_team: z
        .boolean()
        .optional()
        .describe('Include team entries in the search results (default: true)'),
    include_archived: z.boolean().optional().default(false).describe('Include archived entries in results (default: false)'),
    compact: z.boolean().optional().describe('Strip null metadata fields and truncate content for token efficiency (default: false)'),
    max_content_chars: relaxedNumber().optional().describe('Maximum content characters per entry (50-50000)'),
    max_content_bytes: relaxedNumber().optional().describe('Code-point-safe maximum UTF-8 content bytes per entry (50-150000)'),
}).strict())

/** Strict schema — used inside handler for structured Zod errors */
export const SemanticSearchSchema = z.preprocess(
    preprocessSearchPayload,
    z.object({
    query: z.string().max(250).optional().describe('The search query string (use `query`, not `q`)'),
    entry_id: z
        .preprocess(coerceIntString, z.number().int().positive())
        .optional()
        .describe(
            'Find entries related to this entry ID (uses existing embedding, skips re-embedding)'
        ),
    limit: z.preprocess(coerceIntString, z.number().int().min(1).max(MAX_QUERY_LIMIT)).optional().default(10),
    similarity_threshold: z.preprocess(coerceFiniteNumberString, z.number().min(0).max(1)).optional().default(0.25),
    workspace_id: StrictWorkspaceIdSchema.optional(),
    is_personal: z.boolean().optional(),
    project_number: StrictProjectNumberSchema.optional()
        .describe('Filter results by project number'),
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
    tags: z.array(z.string().max(100)).max(100).optional().describe('Filter results by tags'),
    exclude_tags: z
        .array(z.string().max(100))
        .max(100)
        .optional()
        .describe('Exclude entries having any of these tags'),
    entry_type: z.enum(ENTRY_TYPES).optional().describe('Filter results by entry type'),
    start_date: z
        .string()
        .refine(isValidCalendarDate, DATE_FORMAT_MESSAGE)
        .optional()
        .describe('Filter results from this date (YYYY-MM-DD)'),
    end_date: z
        .string()
        .refine(isValidCalendarDate, DATE_FORMAT_MESSAGE)
        .optional()
        .describe('Filter results until this date (YYYY-MM-DD)'),
    hint_on_empty: z
        .boolean()
        .optional()
        .default(true)
        .describe('Include hint when no results found (default: true)'),
    include_team: z
        .boolean()
        .optional()
        .default(true)
        .describe('Include team entries in the search results'),
    include_archived: z.boolean().optional().default(false),
}).strict())

/** Relaxed schema — passed to SDK inputSchema so Zod min/max errors reach the handler */
export const SemanticSearchSchemaMcp = z.preprocess(
    preprocessSearchPayload,
    z.object({
    query: z.string().optional().describe('The search query string (use `query`, not `q`)'),
    entry_id: relaxedNumber()
        .optional()
        .describe(
            'Find entries related to this entry ID (uses existing embedding, skips re-embedding)'
        ),
    limit: relaxedNumber().optional().default(10).describe(`Maximum entries to return (1-${String(MAX_QUERY_LIMIT)}, default: 10)`),
    similarity_threshold: relaxedNumber().optional().default(0.25).describe('Minimum cosine similarity score (0.0-1.0, default: 0.25)'),
    workspace_id: z.string().optional().describe('Optional workspace isolation identifier (e.g. "alpha"). Do not use numeric project IDs or "workspace" as the key.'),
    is_personal: z.boolean().optional().describe('Filter by personal (true) vs non-personal (false) entries'),
    project_number: relaxedNumber().optional().describe('Filter results by project number'),
    issue_number: relaxedNumber().optional().describe('Filter results by GitHub issue number'),
    pr_number: relaxedNumber().optional().describe('Filter results by GitHub PR number'),
    workflow_run_id: relaxedNumber().optional().describe('Filter results by GitHub Actions workflow run ID'),
    tags: z.array(z.string()).optional().describe('Filter results by tags'),
    exclude_tags: z
        .array(z.string())
        .optional()
        .describe('Exclude entries having any of these tags'),
    entry_type: z.string().optional().describe('Filter results by entry type'),
    start_date: z.string().optional().describe('Filter results from this date (YYYY-MM-DD)'),
    end_date: z.string().optional().describe('Filter results until this date (YYYY-MM-DD)'),
    hint_on_empty: z
        .boolean()
        .optional()
        .default(true)
        .describe('Include hint when no results found (default: true)'),
    // [INVARIANT] Omit `.default(true)` so MCP SDK validation does not materialize `include_team: true`
    // onto raw `params` and defeat `hasExplicitIncludeTeam()` silent degradation in `resolveAuthorizedIncludeTeam()`.
    include_team: z
        .boolean()
        .optional()
        .describe('Include team entries in the search results (default: true)'),
    include_archived: z.boolean().optional().default(false).describe('Include archived entries in results (default: false)'),
}).strict())

export const SemanticEntryOutputSchema = EntryOutputSchema.extend({
    similarity: z.number(),
})

export const SemanticSearchOutputSchema = z
    .object({
        query: z.string().optional(),
        query_id: z.string().optional(),
        entryId: z.number().optional(),
        entries: z.array(SemanticEntryOutputSchema).optional(),
        count: z.number().optional(),
        hint: z.string().optional(),
        success: z.boolean().optional(),
        error: z.string().optional(),
    })
    .extend(ErrorFieldsMixin.shape)

const VectorRebuildProgressSchema = z.object({
    inProgress: z.boolean(),
    processed: z.number(),
    total: z.number(),
    indexed: z.number(),
    failed: z.number(),
    startedAt: z.string(),
})

export const VectorStatsOutputSchema = z
    .object({
        available: z.boolean().optional(),
        error: z.string().optional(),
        itemCount: z.number().nullable().optional(),
        modelName: z.string().optional(),
        dimensions: z.number().optional(),
        isReady: z.boolean().optional(),
        formatVersionStale: z.boolean().optional(),
        rebuildInProgress: z.boolean().optional(),
        rebuildProgress: VectorRebuildProgressSchema.optional(),
        success: z.boolean().optional(),
    })
    .extend(ErrorFieldsMixin.shape)
