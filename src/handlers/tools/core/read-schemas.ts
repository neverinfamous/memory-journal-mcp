/**
 * [BOUNDARY] Pairs strict handler schemas with relaxed `*SchemaMcp` equivalents for core read tools and `test_simple`.
 * [INVARIANT] `preprocessGetEntryById` promotes `uri` to `entry_id` and deletes `uri`; `preprocessSortByOnly` strips `include_team`/`includeTeam` only when explicitly `false`; preprocessors short-circuit on `agentHealing === false` or `SDK_PREPROCESSED_ARGS`.
 */
import { z } from 'zod'
import { ErrorFieldsMixin } from '../error-fields-mixin.js'
import { isRecord } from '../../../utils/type-guards.js'
import { getRequestContext } from '../../../utils/request-context.js'
import { SDK_PREPROCESSED_ARGS } from '../../../server/mcp-server/tool-registration/healed-args-marker.js'
import {
    healSortByField,
    healIncludeArchivedField,
    healIncludeRelationshipsField,
    healCursorOffsetField,
} from '../schemas/hallucination-healer-fields.js'
import {
    EntryOutputSchema,
    RelationshipOutputSchema,
    AnchorOutputSchema,
    ImportanceBreakdownSchema,
    EntryFeedbackDetailOutputSchema,
    MAX_CONTENT_LENGTH,
    coerceIntString,
    relaxedNumber,
    StrictProjectNumberSchema,
    StrictWorkspaceIdSchema,
    rejectConflictingCursorOffset,
} from '../schemas.js'

const MAX_SEARCH_LIMIT = 500

function preprocessGetEntryById(val: unknown): unknown {
    if (getRequestContext()?.agentHealing === false) return val
    if (!isRecord(val)) return val
    if (SDK_PREPROCESSED_ARGS.has(val)) return val
    const rawSource = Object.hasOwn(val, 'source') ? val['source'] : undefined
    const normalizedSource =
        typeof rawSource === 'string' ? rawSource.trim().toLowerCase() : undefined
    const needsSourceNorm = normalizedSource !== undefined && normalizedSource !== rawSource
    let parsedUriId: number | undefined
    const hasEntryId = Object.hasOwn(val, 'entry_id') && val['entry_id'] !== undefined
    if (!hasEntryId && Object.hasOwn(val, 'uri') && typeof val['uri'] === 'string') {
        const match = /^memory:\/\/(?:entries|entry)\/([1-9]\d*)$/i.exec(val['uri'].trim())
        if (match?.[1] !== undefined) {
            const parsed = Number(match[1])
            if (Number.isSafeInteger(parsed) && String(parsed) === match[1]) {
                parsedUriId = parsed
            }
        }
    }
    const hasIncludeRelAlias =
        Object.hasOwn(val, 'include_relations') ||
        Object.hasOwn(val, 'includeRelations') ||
        Object.hasOwn(val, 'includeRelationships')
    if (!needsSourceNorm && parsedUriId === undefined && !hasIncludeRelAlias) return val
    const obj: Record<string, unknown> = { ...val }
    if (needsSourceNorm) obj['source'] = normalizedSource
    if (parsedUriId !== undefined) {
        obj['entry_id'] = parsedUriId
        delete obj['uri']
    }
    if (hasIncludeRelAlias) healIncludeRelationshipsField(obj)
    return obj
}

export const GetEntryByIdSchema = z.preprocess(
    preprocessGetEntryById,
    z
        .object({
            entry_id: z.preprocess(coerceIntString, z.number().int().positive()),
            include_relationships: z.boolean().optional().default(true),
            project_number: z.preprocess(coerceIntString, StrictProjectNumberSchema).optional(),
            workspace_id: StrictWorkspaceIdSchema.optional(),
            source: z.enum(['personal', 'team']).optional(),
            compact: z.boolean().optional().default(false),
            max_content_chars: z
                .preprocess(coerceIntString, z.number().int().min(50).max(50_000))
                .optional(),
        })
        .strict()
)

export const GetEntryByIdSchemaMcp = z.preprocess(
    preprocessGetEntryById,
    z
        .object({
            entry_id: relaxedNumber().optional().describe('The numeric ID of the entry to retrieve'),
            include_relationships: z
                .boolean()
                .optional()
                .describe(
                    'If true, includes all linked relationships (causal, related) in the response (default: true)'
                ),
            project_number: relaxedNumber()
                .optional()
                .describe('Optional numeric project ID to scope the lookup'),
            workspace_id: z
                .string()
                .optional()
                .describe(
                    'Optional workspace isolation identifier (e.g. "alpha"). Do not use numeric project IDs or "workspace" as the key. [ANTI-HALLUCINATION] If an entry returns RESOURCE_NOT_FOUND, it might belong to another workspace. Set workspace_id: "*" to search globally.'
                ),
            source: z
                .string()
                .optional()
                .describe(
                    "Store to read from: 'personal' (default) or 'team' (delegates to team_get_entry_by_id with Team RBAC)"
                ),
            uri: z
                .string()
                .optional()
                .describe('Optional MCP resource URI alias (e.g., "memory://entries/123")'),
            compact: z
                .boolean()
                .optional()
                .describe(
                    'Strip null metadata fields and truncate content for token efficiency (default: false)'
                ),
            max_content_chars: relaxedNumber()
                .optional()
                .describe('Maximum content characters for the returned entry (50-50000)'),
        })
        .strict()
)

export const EntryByIdOutputSchema = z
    .object({
        success: z.boolean().optional(),
        entry: EntryOutputSchema.optional(),
        relationships: z.array(RelationshipOutputSchema).optional(),
        anchors: z.array(AnchorOutputSchema).optional(),
        importance: z.number().optional(),
        importanceBreakdown: ImportanceBreakdownSchema.optional(),
        feedback: EntryFeedbackDetailOutputSchema.optional(),
        error: z.string().optional(),
    })
    .extend(ErrorFieldsMixin.shape)

export function preprocessSortByOnly(val: unknown): unknown {
    if (getRequestContext()?.agentHealing === false) return val
    if (!isRecord(val)) return val
    if (SDK_PREPROCESSED_ARGS.has(val)) return val
    const rawSortBy = val['sort_by']
    const hasIncludeTeamSnake = Object.hasOwn(val, 'include_team')
    const hasIncludeTeamCamel = Object.hasOwn(val, 'includeTeam')
    const canStripIncludeTeam =
        (hasIncludeTeamSnake || hasIncludeTeamCamel) &&
        (!hasIncludeTeamSnake || val['include_team'] === false) &&
        (!hasIncludeTeamCamel || val['includeTeam'] === false)
    const needsSortHeal =
        val['sort'] !== undefined ||
        val['order'] !== undefined ||
        val['order_by'] !== undefined ||
        val['sortBy'] !== undefined ||
        (rawSortBy !== undefined && rawSortBy !== 'timestamp' && rawSortBy !== 'importance') ||
        val['archived'] !== undefined ||
        val['is_archived'] !== undefined ||
        val['isArchived'] !== undefined ||
        val['includeArchived'] !== undefined ||
        (val['include_archived'] !== undefined && typeof val['include_archived'] !== 'boolean') ||
        typeof val['cursor'] === 'string' ||
        canStripIncludeTeam
    if (!needsSortHeal) return val
    const obj: Record<string, unknown> = { ...val }
    let modified = false
    if (canStripIncludeTeam) {
        if (hasIncludeTeamSnake) Reflect.deleteProperty(obj, 'include_team')
        if (hasIncludeTeamCamel) Reflect.deleteProperty(obj, 'includeTeam')
        modified = true
    }
    if (healSortByField(obj)) modified = true
    if (healIncludeArchivedField(obj)) modified = true
    if (healCursorOffsetField(obj)) modified = true
    return modified ? obj : val
}

export const GetRecentEntriesSchema = z.preprocess(
    preprocessSortByOnly,
    z
        .object({
            limit: z
                .preprocess(coerceIntString, z.number().int().min(1).max(MAX_SEARCH_LIMIT))
                .optional()
                .default(10),
            project_number: z.preprocess(coerceIntString, StrictProjectNumberSchema).optional(),
            workspace_id: StrictWorkspaceIdSchema.optional(),
            is_personal: z.boolean().optional(),
            sort_by: z
                .enum(['timestamp', 'importance'])
                .optional()
                .default('timestamp')
                .describe('Sort results by timestamp (default) or importance score'),
            cursor: z.string().max(500).optional(),
            offset: z.preprocess(coerceIntString, z.number().int().min(0)).optional().default(0),
            include_archived: z.boolean().optional().default(false),
            exclude_tags: z.array(z.string().max(100)).max(50).optional(),
            compact: z.boolean().optional().default(false),
            max_content_chars: z
                .preprocess(coerceIntString, z.number().int().min(50).max(50_000))
                .optional(),
            max_content_bytes: z
                .preprocess(coerceIntString, z.number().int().min(50).max(150_000))
                .optional(),
        })
        .strict()
        .superRefine(rejectConflictingCursorOffset)
)

export const GetRecentEntriesSchemaMcp = z.preprocess(
    preprocessSortByOnly,
    z
        .object({
        limit: relaxedNumber()
            .optional()
            .default(10)
            .describe(`Maximum entries to return (max ${String(MAX_SEARCH_LIMIT)})`),
        project_number: relaxedNumber().optional().describe('Optional numeric project ID to filter results'),
        workspace_id: z
            .string()
            .optional()
            .describe(
                'Optional workspace isolation identifier (e.g. "alpha"). Do not use numeric project IDs or "workspace" as the key.'
            ),
        is_personal: z
            .boolean()
            .optional()
            .describe('Filter by personal (true) vs non-personal (false) entries'),
        sort_by: z
            .string()
            .optional()
            .default('timestamp')
            .describe('Sort results by timestamp (default) or importance score'),
        cursor: z.string().optional().describe('Pagination cursor returned by a previous page'),
        offset: relaxedNumber()
            .optional()
            .default(0)
            .describe('Zero-based offset for pagination (used when cursor is not provided)'),
        include_archived: z
            .boolean()
            .optional()
            .default(false)
            .describe('Include archived entries in results'),
        exclude_tags: z.array(z.string()).optional().describe('Exclude entries having any of these tags'),
        compact: z
            .boolean()
            .optional()
            .describe(
                'Strip null metadata fields and truncate content for token efficiency (default: false)'
            ),
        max_content_chars: relaxedNumber()
            .optional()
            .describe('Maximum content characters per entry (50-50000)'),
        max_content_bytes: relaxedNumber()
            .optional()
            .describe('Code-point-safe maximum UTF-8 content bytes per entry (50-150000)'),
    }).loose()
)

export const GetEntryHistorySchema = z
    .object({
        entry_id: z.preprocess(coerceIntString, z.number().int().positive()),
        project_number: z.preprocess(coerceIntString, StrictProjectNumberSchema).optional(),
        workspace_id: StrictWorkspaceIdSchema.optional(),
    })
    .strict()

export const GetEntryHistorySchemaMcp = z
    .object({
        entry_id: relaxedNumber().optional().describe('The numeric ID of the entry'),
        project_number: relaxedNumber().optional().describe('Optional numeric project ID to scope the lookup'),
        workspace_id: z
            .string()
            .optional()
            .describe(
                'Optional workspace isolation identifier (e.g. "alpha"). Do not use numeric project IDs or "workspace" as the key.'
            ),
    })
    .loose()

export const GetEntryHistoryOutputSchema = z
    .object({
        success: z.boolean().optional(),
        id: z.number().optional(),
        current: EntryOutputSchema.optional(),
        history: z
            .array(
                z.object({
                    revisionId: z.number(),
                    entryId: z.number(),
                    content: z.string(),
                    tags: z.array(z.string()).optional(),
                    createdAt: z.string(),
                    isArchive: z.boolean().optional(),
                })
            )
            .optional(),
        error: z.string().optional(),
    })
    .extend(ErrorFieldsMixin.shape)

export const TagsListOutputSchema = z
    .object({
        tags: z.array(z.object({ name: z.string(), count: z.number().optional() })).optional(),
        count: z.number().optional(),
        success: z.boolean().optional(),
        error: z.string().optional(),
    })
    .extend(ErrorFieldsMixin.shape)

export const GetRecentEntriesOutputSchema = z
    .object({
        success: z.boolean().optional(),
        entries: z.array(EntryOutputSchema).optional(),
        count: z.number().optional(),
        next_cursor: z.string().optional(),
        hasMore: z.boolean().optional(),
    })
    .extend(ErrorFieldsMixin.shape)

export const ListTagsSchema = z
    .object({
        project_number: z.preprocess(coerceIntString, StrictProjectNumberSchema).optional(),
        workspace_id: StrictWorkspaceIdSchema.optional(),
        limit: z.preprocess(coerceIntString, z.number().int().min(1).max(5000)).optional(),
    })
    .strict()

export const ListTagsSchemaMcp = z
    .object({
        project_number: relaxedNumber()
            .optional()
            .describe('Optional numeric project ID to filter tag usage counts'),
        workspace_id: z
            .string()
            .optional()
            .describe('Optional workspace isolation identifier (e.g. "alpha", or "*" for all workspaces).'),
        limit: relaxedNumber()
            .optional()
            .describe('Optional maximum number of tags to return (1-5000, ordered by usage count descending)'),
    })
    .loose()

export const TestSimpleSchema = z
    .object({
        message: z
            .string()
            .max(MAX_CONTENT_LENGTH)
            .optional()
            .default('Hello')
            .describe('Optional message to echo back'),
    })
    .strict()

export const TestSimpleOutputSchema = z
    .object({
        message: z.string().optional(),
        timestamp: z.string().optional(),
        success: z.boolean().optional(),
        error: z.string().optional(),
    })
    .extend(ErrorFieldsMixin.shape)
