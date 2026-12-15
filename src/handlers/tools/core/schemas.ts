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
    ENTRY_TYPES,
    SIGNIFICANCE_TYPES,
    EntryOutputSchema,
    RelationshipOutputSchema,
    AnchorOutputSchema,
    ImportanceBreakdownSchema,
    MAX_CONTENT_LENGTH,
    coerceFiniteNumberString,
    coerceIntString,
    relaxedNumber,
    healAgentHallucinations,
    StrictProjectNumberSchema,
    StrictTagNameSchema,
    StrictWorkspaceIdSchema,
    preprocessRelationshipItem,
    rejectConflictingCursorOffset,
    rejectRelationshipSourceOnlyKey,
    relationshipTypeEnumError,
} from '../schemas.js'

const MAX_SEARCH_LIMIT = 500

export const CreateEntrySchema = z.preprocess(
    (val: unknown) => healAgentHallucinations(val),
    z.object({
        entry_type: z.enum(ENTRY_TYPES).optional().default('personal_reflection'),
        content: z
            .string()
            .min(1)
            .max(MAX_CONTENT_LENGTH)
            .refine((val) => val.trim().length > 0, {
                error: 'content cannot be empty or whitespace.',
            }),
        tags: z.array(StrictTagNameSchema).max(100).optional(),
        is_personal: z.boolean().optional().default(true),
        significance_type: z.enum(SIGNIFICANCE_TYPES).optional(),
        workspace_id: StrictWorkspaceIdSchema.optional(),
        project_number: z.preprocess(coerceIntString, StrictProjectNumberSchema).optional(),
        project_owner: z.string().max(255).optional(),
        issue_number: z.preprocess(coerceIntString, z.number().int().positive()).optional(),
        issue_url: z.string().max(1000).optional(),
        pr_number: z.preprocess(coerceIntString, z.number().int().positive()).optional(),
        pr_url: z.string().max(1000).optional(),
        pr_status: z.enum(['draft', 'open', 'merged', 'closed']).optional(),
        workflow_run_id: z.preprocess(coerceIntString, z.number().int().positive()).optional(),
        workflow_name: z.string().max(255).optional(),
        workflow_status: z.enum(['queued', 'in_progress', 'completed']).optional(),
        impact_score: z.preprocess(coerceFiniteNumberString, z.number().min(0).max(1)).optional(),
        trust_score: z.preprocess(coerceFiniteNumberString, z.number().min(0).max(1)).optional(),
        validation_status: z.enum(['passed', 'none', 'failed']).optional(),
        anchors: z.array(z.object({
            anchor_path: z.string().max(500),
            anchor_type: z.string().max(64),
            status: z.enum(['pending', 'valid', 'stale', 'invalidated', 'unresolvable']).optional().default('pending'),
        }).strict()).max(100).optional(),
        share_with_team: z.boolean().optional().default(false),
        auto_link: z.boolean().optional(),
        auto_context: z.string().max(100_000).optional(),
        session_id: z.string().max(255).optional(),
        relationships: z.array(
            z.preprocess(
                preprocessRelationshipItem,
                z.unknown().superRefine(rejectRelationshipSourceOnlyKey).pipe(
                    z.object({
                        targetId: z.number().int().positive(),
                        relationType: z
                            .enum(
                                [
                                    'evolves_from',
                                    'references',
                                    'implements',
                                    'clarifies',
                                    'response_to',
                                    'blocked_by',
                                    'resolved',
                                    'resolves',
                                    'caused',
                                    'relates_to',
                                    'related_to',
                                    'duplicates',
                                    'depends_on',
                                    'builds_on',
                                    'continues',
                                    'evolves',
                                    'supersedes',
                                ],
                                { error: relationshipTypeEnumError }
                            )
                            .optional()
                            .default('references'),
                        description: z.string().max(2000).optional(),
                    }).strict()
                )
            )
        ).max(100).optional(),
    }).strict().superRefine((data, ctx) => {
        if (data.tags?.includes('session-summary')) {
            const c = data.content ?? '';
            if (!/#+\s+Accomplished/i.test(c) || !/#+\s+Unfinished \/ Blocked/i.test(c) || !/#+\s+Context for Next Session/i.test(c) || !/#+\s+Commits/i.test(c)) {
                ctx.addIssue({
                    code: "custom",
                    path: ['content'],
                    message: "[ANTI-HALLUCINATION] Session summaries MUST contain exactly these 4 exact headers: ## Accomplished, ## Unfinished / Blocked, ## Context for Next Session, ## Commits. Please correct the structure. Do not add or remove any top-level headers. You must rewrite the entire content field conforming to this exact structure.",
                });
            }
            const countHeaders = (regex: RegExp): number => (c.match(regex) ?? []).length;
            if (countHeaders(/#+\s+Accomplished/gi) > 1 || countHeaders(/#+\s+Unfinished \/ Blocked/gi) > 1 || countHeaders(/#+\s+Context for Next Session/gi) > 1 || countHeaders(/#+\s+Commits/gi) > 1) {
                ctx.addIssue({
                    code: "custom",
                    path: ['content'],
                    message: "[ANTI-HALLUCINATION] Session summaries must NOT contain duplicate section headers. Each of the 4 required headers must appear EXACTLY ONCE.",
                });
            }
        }
        if (data.tags?.includes('commit-narrative') || (data.tags?.includes('session-summary') && data.auto_context)) {
            try {
                const ac: unknown = JSON.parse(data.auto_context !== '' ? (data.auto_context ?? '{}') : '{}');
                const commits = isRecord(ac) ? ac['commits'] : undefined;
                if (!Array.isArray(commits) || commits.length === 0) {
                    ctx.addIssue({
                        code: "custom",
                        path: ['auto_context'],
                        message: [
                            "[ANTI-HALLUCINATION] Entries tagged 'commit-narrative' or 'session-summary' (when providing auto_context) MUST include an auto_context with a non-empty 'commits' array.",
                            "In Code Mode, pass it as a plain object: { \"commits\": [\"<sha>\"] }",
                            "or as a pre-stringified JSON string: JSON.stringify({ \"commits\": [\"<sha>\"] }).",
                            "Example: await mj.core.createEntry({ ..., auto_context: { \"commits\": [\"abc1234\"] } })",
                        ].join(' '),
                    });
                }
            } catch {
                ctx.addIssue({
                    code: "custom",
                    path: ['auto_context'],
                    message: "[ANTI-HALLUCINATION] auto_context must be a valid JSON string or plain object for commit narratives. Example: { \"commits\": [\"<sha>\"] }",
                });
            }
        }
    })
)

// [BOUNDARY] Relaxed MCP SDK boundary schema paired with strict CreateEntrySchema inside the handler.
export const CreateEntrySchemaMcp = z.preprocess(
    (val: unknown) => healAgentHallucinations(val),
    z.object({
        entry_type: z.string().optional().default('personal_reflection').describe(
            'Entry type. Use "retrospective" for session summaries, "bug_fix" for bugs, ' +
            '"feature_implementation" for features, "planning" for roadmaps, ' +
            '"technical_note" for implementation notes. Do NOT default to "personal_reflection" ' +
            'unless the entry is genuinely a personal note.'
        ),
        content: z.string().optional().describe(
            'Markdown-formatted entry content. Use ## section headers to organize content. ' +
            'Note: The primary text is stored in the `content` property (not `entry`, `title`, `message`, `name`, `description`, or `text`). ' +
            'For session summaries (entry_type: "retrospective", tagged "session-summary"), ' +
            'MUST use EXACTLY: ## Accomplished, ## Unfinished / Blocked, ## Context for Next Session, ## Commits. ' +
            'Do NOT invent extra top-level sections for session summaries.'
        ),
        tags: z.array(z.string()).optional().describe(
            'Tags for categorization (kebab-case). Session summaries MUST include "session-summary". DO NOT hallucinate fake tags. Only use tags that genuinely match the content or existing repository vocabulary, domain tags (e.g., "security", "performance") and activity tags (e.g., "refactor", "audit"). ' +
            '[ANTI-HALLUCINATION] MUST be an array of strings, e.g. ["tag1", "tag2"]. NEVER pass a single string.'
        ),
        is_personal: z.boolean().optional().default(true),
        significance_type: z.string().optional(),
        workspace_id: z.string().min(1, 'workspace_id is required').describe('REQUIRED. Repository workspace name (e.g. "my-repo"). Do not use numeric project IDs or "workspace" as the key.'),
        project_number: relaxedNumber().optional().describe(
            'Numeric project ID (e.g., 1, 14). Auto-resolved when workspace_id is a registered project; REQUIRED for unregistered workspaces.'
        ),
        project_owner: z.string().optional(),
        issue_number: relaxedNumber().optional(),
        issue_url: z.string().optional(),
        pr_number: relaxedNumber().optional(),
        pr_url: z.string().optional(),
        pr_status: z.string().optional(),
        workflow_run_id: relaxedNumber().optional(),
        workflow_name: z.string().optional(),
        workflow_status: z.string().optional(),
        impact_score: relaxedNumber().optional().describe('Heuristic score (0.0-1.0) indicating blast radius (0.9+ for core architecture, 0.1 for simple docs).'),
        trust_score: relaxedNumber().optional().describe('Audit-driven trust score (0.0-1.0) grounded in get_audit_trust (0.25 unaudited baseline, 0.0 on failed validation/open Critical, 0.85-1.0 for converged Big Four + audit_profile).'),
        validation_status: z.string().optional().describe('Current validation status of the entry (passed, none, failed).'),
        anchors: z.array(z.object({
            anchor_path: z.string(),
            anchor_type: z.string(),
            status: z.string().optional().default('pending'),
        })).optional().describe('Files or symbols linked to this entry (`[{ anchor_path: "src/foo.ts", anchor_type: "file" }]`). Stale/invalid anchors reduce entry importance.'),
        share_with_team: z.boolean().optional().default(false).describe('If true, saves a copy of this entry to the Team database (if configured) using your team alias'),
        auto_link: z
            .boolean()
            .optional()
            .describe(
                'When true and relationships is omitted, automatically links up to 2 high-confidence same-session or shared-anchor entries (parity with CLI --auto-link).'
            ),
        auto_context: z.string().optional().describe('JSON string with structured metadata. Used for session-commits context.'),
        session_id: z.string().optional().describe('Agent session ID for thread isolation (usually conversation ID).'),
        relationships: z.array(
            z.preprocess(
                preprocessRelationshipItem,
                z.unknown().superRefine(rejectRelationshipSourceOnlyKey).pipe(
                    z.object({
                        targetId: relaxedNumber(),
                        relationType: z.string().optional().default('references'),
                        description: z.string().max(2000).optional(),
                    })
                )
            )
        ).optional().describe('Optional array of `{ targetId, relationType, description? }` links to previous entries. Canonical types: "evolves_from", "references", "implements", "clarifies", "response_to", "blocked_by", "resolved", "caused"'),
    }).strict()
)

export const CreateEntryOutputSchema = z
    .object({
        success: z.boolean().optional(),
        id: z.number().optional(),
        entry: EntryOutputSchema.optional(),
        sharedWithTeam: z.boolean().optional(),
        author: z.string().optional(),
        warning: z.string().optional(),
        error: z.string().optional(),
        relationshipWarnings: z.array(z.string()).optional(),
        suggested_links: z
            .array(
                z.object({
                    targetId: z.number().describe('Existing entry id to link to'),
                    relationType: z.string().describe('Suggested canonical relationship type'),
                    reason: z
                        .enum(['same-session', 'shared-anchor', 'semantic'])
                        .describe('Why this target was suggested'),
                    preview: z.string().describe('Short fenced preview of the target entry'),
                })
            )
            .optional()
            .describe(
                'Present only when the entry was created without relationships: candidate link targets (same session, shared file anchors, semantic neighbors). Link with mj.relationships.linkEntries / link_entries to keep the entry out of the auto-prune orphan funnel.'
            ),
    })
    .extend(ErrorFieldsMixin.shape)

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
    z.object({
        entry_id: z.preprocess(coerceIntString, z.number().int().positive()),
        include_relationships: z.boolean().optional().default(true),
        project_number: z.preprocess(coerceIntString, StrictProjectNumberSchema).optional(),
        workspace_id: StrictWorkspaceIdSchema.optional(),
        source: z.enum(['personal', 'team']).optional(),
        compact: z.boolean().optional().default(false),
        max_content_chars: z.preprocess(coerceIntString, z.number().int().min(50).max(50_000)).optional(),
    }).strict()
)

export const GetEntryByIdSchemaMcp = z.preprocess(
    preprocessGetEntryById,
    z
        .object({
            entry_id: relaxedNumber().optional().describe('The numeric ID of the entry to retrieve'),
            include_relationships: z.boolean().optional().describe('If true, includes all linked relationships (causal, related) in the response (default: true)'),
            project_number: relaxedNumber().optional().describe('Optional numeric project ID to scope the lookup'),
            workspace_id: z.string().optional().describe('Optional workspace isolation identifier (e.g. "alpha"). Do not use numeric project IDs or "workspace" as the key. [ANTI-HALLUCINATION] If an entry returns RESOURCE_NOT_FOUND, it might belong to another workspace. Set workspace_id: "*" to search globally.'),
            source: z.string().optional().describe("Store to read from: 'personal' (default) or 'team' (delegates to team_get_entry_by_id with Team RBAC)"),
            uri: z.string().optional().describe('Optional MCP resource URI alias (e.g., "memory://entries/123")'),
            compact: z.boolean().optional().describe('Strip null metadata fields and truncate content for token efficiency (default: false)'),
            max_content_chars: relaxedNumber().optional().describe('Maximum content characters for the returned entry (50-50000)'),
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
        error: z.string().optional(),
    })
    .extend(ErrorFieldsMixin.shape)

function preprocessSortByOnly(val: unknown): unknown {
    if (getRequestContext()?.agentHealing === false) return val
    if (!isRecord(val)) return val
    if (SDK_PREPROCESSED_ARGS.has(val)) return val
    const rawSortBy = val['sort_by']
    const needsSortHeal =
        val['sort'] !== undefined ||
        val['order'] !== undefined ||
        val['order_by'] !== undefined ||
        (rawSortBy !== undefined && rawSortBy !== 'timestamp' && rawSortBy !== 'importance') ||
        val['archived'] !== undefined ||
        val['is_archived'] !== undefined ||
        val['isArchived'] !== undefined ||
        val['includeArchived'] !== undefined ||
        (val['include_archived'] !== undefined && typeof val['include_archived'] !== 'boolean') ||
        typeof val['cursor'] === 'string'
    if (!needsSortHeal) return val
    const obj: Record<string, unknown> = { ...val }
    let modified = false
    if (healSortByField(obj)) modified = true
    if (healIncludeArchivedField(obj)) modified = true
    if (healCursorOffsetField(obj)) modified = true
    return modified ? obj : val
}

export const GetRecentEntriesSchema = z.preprocess(
    preprocessSortByOnly,
    z.object({
        limit: z.preprocess(coerceIntString, z.number().int().min(1).max(MAX_SEARCH_LIMIT)).optional().default(10),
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
        max_content_chars: z.preprocess(coerceIntString, z.number().int().min(50).max(50_000)).optional(),
        max_content_bytes: z.preprocess(coerceIntString, z.number().int().min(50).max(150_000)).optional(),
    })
        .strict()
        .superRefine(rejectConflictingCursorOffset)
)

export const GetRecentEntriesSchemaMcp = z.preprocess(
    preprocessSortByOnly,
    z.object({
        limit: relaxedNumber()
            .optional()
            .default(10)
            .describe(`Maximum entries to return (max ${String(MAX_SEARCH_LIMIT)})`),
        project_number: relaxedNumber().optional().describe('Optional numeric project ID to filter results'),
        workspace_id: z.string().optional().describe('Optional workspace isolation identifier (e.g. "alpha"). Do not use numeric project IDs or "workspace" as the key.'),
        is_personal: z.boolean().optional().describe('Filter by personal (true) vs non-personal (false) entries'),
        sort_by: z
            .string()
            .optional()
            .default('timestamp')
            .describe('Sort results by timestamp (default) or importance score'),
        cursor: z.string().optional().describe('Pagination cursor returned by a previous page'),
        offset: relaxedNumber().optional().default(0).describe('Zero-based offset for pagination (used when cursor is not provided)'),
        include_archived: z.boolean().optional().default(false).describe('Include archived entries in results'),
        exclude_tags: z.array(z.string()).optional().describe('Exclude entries having any of these tags'),
        compact: z.boolean().optional().describe('Strip null metadata fields and truncate content for token efficiency (default: false)'),
        max_content_chars: relaxedNumber().optional().describe('Maximum content characters per entry (50-50000)'),
        max_content_bytes: relaxedNumber().optional().describe('Code-point-safe maximum UTF-8 content bytes per entry (50-150000)'),
    })
)

export const GetEntryHistorySchema = z
    .object({
        entry_id: z.preprocess(coerceIntString, z.number().int().positive()),
        project_number: z.preprocess(coerceIntString, StrictProjectNumberSchema).optional(),
        workspace_id: StrictWorkspaceIdSchema.optional(),
    })
    .strict()

export const GetEntryHistorySchemaMcp = z.object({
    entry_id: relaxedNumber().optional().describe('The numeric ID of the entry'),
    project_number: relaxedNumber().optional().describe('Optional numeric project ID to scope the lookup'),
    workspace_id: z.string().optional().describe('Optional workspace isolation identifier (e.g. "alpha"). Do not use numeric project IDs or "workspace" as the key.'),
})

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

export const ListTagsSchemaMcp = z.object({
    project_number: relaxedNumber().optional().describe('Optional numeric project ID to filter tag usage counts'),
    workspace_id: z.string().optional().describe('Optional workspace isolation identifier (e.g. "alpha", or "*" for all workspaces).'),
    limit: relaxedNumber().optional().describe('Optional maximum number of tags to return (1-5000, ordered by usage count descending)'),
})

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
