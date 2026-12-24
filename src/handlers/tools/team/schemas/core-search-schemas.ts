import { z } from 'zod'
import { preprocessTeamSortByOnly } from './search-preprocessors.js'
import {
    ENTRY_TYPES,
    SIGNIFICANCE_TYPES,
    MAX_CONTENT_LENGTH,
    MAX_QUERY_LIMIT,
    coerceFiniteNumberString,
    coerceIntString,
    relaxedNumber,
    StrictProjectNumberSchema,
    StrictTagNameSchema,
    StrictWorkspaceIdSchema,
    healAgentHallucinations,
    preprocessRelationshipItem,
    rejectConflictingCursorOffset,
    rejectRelationshipSourceOnlyKey,
    relationshipTypeEnumError,
} from '../../schemas.js'
import { countSessionSummaryHeaders } from '../../core/schemas.js'
import {
    TeamEntryOutputSchema,
    TeamCreateOutputSchema,
    TeamEntriesListOutputSchema,
    TeamEntryDetailOutputSchema,
    TeamTagsListOutputSchema,
} from './core-search-output-schemas.js'
import { isRecord } from '../../../../utils/type-guards.js'
import { getRequestContext } from '../../../../utils/request-context.js'
import { SDK_PREPROCESSED_ARGS } from '../../../../server/mcp-server/tool-registration/healed-args-marker.js'
import { healIncludeRelationshipsField } from '../../schemas/hallucination-healer-fields.js'

export {
    TeamSearchByDateRangeSchema,
    TeamSearchByDateRangeSchemaMcp,
    TeamSearchSchema,
    TeamSearchSchemaMcp,
} from './team-search-query-schemas.js'

export {
    TeamEntryOutputSchema,
    TeamCreateOutputSchema,
    TeamEntriesListOutputSchema,
    TeamEntryDetailOutputSchema,
    TeamTagsListOutputSchema,
}

const WORKSPACE_DESC =
    'Optional workspace isolation identifier (e.g. "alpha"). Do not use numeric project IDs or "workspace" as the key.'
const SORT_BY_DESC = 'Sort results by timestamp (default) or importance score'
const TEAM_RELATION_TYPES = [
    'evolves_from', 'references', 'implements', 'clarifies', 'response_to',
    'blocked_by', 'resolved', 'caused', 'resolves', 'relates_to', 'related_to',
    'duplicates', 'depends_on', 'builds_on', 'continues', 'evolves', 'supersedes',
] as const

/** team_create_entry — strict */
export const TeamCreateEntrySchema = z.preprocess(
    (val: unknown) => healAgentHallucinations(val),
    z
        .object({
            content: z
                .string()
                .min(1)
                .max(MAX_CONTENT_LENGTH)
                .refine((val) => val.trim().length > 0, {
                    error: 'content cannot be empty or whitespace.',
                }),
            entry_type: z.enum(ENTRY_TYPES).optional().default('personal_reflection'),
            tags: z.array(StrictTagNameSchema).max(100).optional().default([]),
            significance_type: z.enum(SIGNIFICANCE_TYPES).optional(),
            project_number: z.preprocess(coerceIntString, StrictProjectNumberSchema).optional(),
            workspace_id: StrictWorkspaceIdSchema.optional(),
            project_owner: z.string().max(255).optional(),
            issue_number: z.preprocess(coerceIntString, z.number().int().positive()).optional(),
            issue_url: z.string().max(1000).optional(),
            pr_number: z.preprocess(coerceIntString, z.number().int().positive()).optional(),
            pr_url: z.string().max(1000).optional(),
            pr_status: z.enum(['draft', 'open', 'merged', 'closed']).optional(),
            workflow_run_id: z.preprocess(coerceIntString, z.number().int().positive()).optional(),
            workflow_name: z.string().max(255).optional(),
            workflow_status: z.enum(['queued', 'in_progress', 'completed']).optional(),
            author: z.string().max(100).optional(),
            auto_link: z.boolean().optional(),
            auto_index: z.boolean().optional(),
            auto_context: z.string().max(100_000).optional(),
            impact_score: z.preprocess(coerceFiniteNumberString, z.number().min(0).max(1)).optional(),
            trust_score: z.preprocess(coerceFiniteNumberString, z.number().min(0).max(1)).optional(),
            validation_status: z.enum(['passed', 'none', 'failed']).optional(),
            session_id: z.string().max(255).optional(),
            anchors: z
                .array(
                    z
                        .object({
                            anchor_path: z.string().max(500),
                            anchor_type: z.string().max(64),
                            status: z
                                .enum(['pending', 'valid', 'stale', 'invalidated', 'unresolvable'])
                                .optional()
                                .default('pending'),
                        })
                        .strict()
                )
                .max(100)
                .optional(),
            relationships: z
                .array(
                    z.preprocess(
                        preprocessRelationshipItem,
                        z.unknown().superRefine(rejectRelationshipSourceOnlyKey).pipe(
                            z.object({
                                targetId: z.number().int().positive(),
                                relationType: z
                                    .enum(TEAM_RELATION_TYPES, { error: relationshipTypeEnumError })
                                    .optional()
                                    .default('references'),
                                description: z.string().max(2000).optional(),
                            }).strict()
                        )
                    )
                )
                .max(100)
                .optional(),
        })
        .strict()
        .superRefine((data, ctx) => {
            if (data.tags?.includes('session-summary')) {
                const { missing, duplicate } = countSessionSummaryHeaders(data.content ?? '')
                if (missing) {
                    ctx.addIssue({
                        code: 'custom',
                        path: ['content'],
                        message:
                            '[ANTI-HALLUCINATION] Session summaries MUST contain exactly these 4 exact headers: ## Accomplished, ## Unfinished / Blocked, ## Context for Next Session, ## Commits. Please correct the structure. Do not add or remove any top-level headers. You must rewrite the entire content field conforming to this exact structure.',
                    })
                }
                if (duplicate) {
                    ctx.addIssue({
                        code: 'custom',
                        path: ['content'],
                        message:
                            '[ANTI-HALLUCINATION] Session summaries must NOT contain duplicate section headers. Each of the 4 required headers must appear EXACTLY ONCE.',
                    })
                }
            }
            if (
                data.tags?.includes('commit-narrative') ||
                (data.tags?.includes('session-summary') && data.auto_context)
            ) {
                try {
                    const ac: unknown = JSON.parse(data.auto_context !== '' ? (data.auto_context ?? '{}') : '{}')
                    const commits = isRecord(ac) ? ac['commits'] : undefined
                    if (!Array.isArray(commits) || commits.length === 0) {
                        ctx.addIssue({
                            code: 'custom',
                            path: ['auto_context'],
                            message: [
                                "[ANTI-HALLUCINATION] Entries tagged 'commit-narrative' or 'session-summary' (when providing auto_context) MUST include an auto_context with a non-empty 'commits' array.",
                                'In Code Mode, pass it as a plain object: { "commits": ["<sha>"] }',
                                'or as a pre-stringified JSON string: JSON.stringify({ "commits": ["<sha>"] }).',
                                'Example: await mj.team.team_create_entry({ ..., auto_context: { "commits": ["abc1234"] } })',
                            ].join(' '),
                        })
                    }
                } catch {
                    ctx.addIssue({
                        code: 'custom',
                        path: ['auto_context'],
                        message:
                            '[ANTI-HALLUCINATION] auto_context must be a valid JSON string or plain object for commit narratives. Example: { "commits": ["<sha>"] }',
                    })
                }
            }
        })
)

/** team_create_entry — relaxed for MCP SDK */
export const TeamCreateEntrySchemaMcp = z.preprocess(
    (val: unknown) => healAgentHallucinations(val),
    z
        .object({
            content: z
                .string()
                .optional()
                .describe(
                    'Markdown-formatted entry content. Use ## section headers to organize content. ' +
                        'Note: The primary text is stored in the `content` property (not `entry`, `title`, `message`, `name`, `description`, or `text`). ' +
                        'For session summaries (entry_type: "retrospective", tagged "session-summary"), ' +
                        'MUST use EXACTLY: ## Accomplished, ## Unfinished / Blocked, ## Context for Next Session, ## Commits. ' +
                        'Do NOT invent extra top-level sections for session summaries.'
                ),
            entry_type: z
                .string()
                .optional()
                .default('personal_reflection')
                .describe(
                    'Entry type. Use "retrospective" for session summaries, "bug_fix" for bugs, ' +
                        '"feature_implementation" for features, "planning" for roadmaps, ' +
                        '"technical_note" for implementation notes. Do NOT default to "personal_reflection" ' +
                        'unless the entry is genuinely a personal note.'
                ),
            tags: z
                .array(z.string())
                .optional()
                .default([])
                .describe(
                    'Tags for categorization (kebab-case). Session summaries MUST include "session-summary". DO NOT hallucinate fake tags. Only use tags that genuinely match the content or existing repository vocabulary, domain tags (e.g., "security", "performance") and activity tags (e.g., "refactor", "audit"). ' +
                        '[ANTI-HALLUCINATION] MUST be an array of strings, e.g. ["tag1", "tag2"]. NEVER pass a single string.'
                ),
            significance_type: z
                .string()
                .optional()
                .describe('Significance type (e.g., decision, breakthrough, lesson_learned)'),
            project_number: relaxedNumber()
                .optional()
                .describe(
                    'Numeric project ID (e.g., 1, 14). Auto-resolved when workspace_id is a registered project; REQUIRED for unregistered workspaces.'
                ),
            workspace_id: z
                .string()
                .optional()
                .describe(
                    'REQUIRED. The repository name (e.g. "my-repo"). Do not use numeric project IDs or "workspace" as the key.'
                ),
            project_owner: z.string().optional().describe('Owner of the project/task.'),
            issue_number: relaxedNumber().optional().describe('Linked GitHub issue number'),
            issue_url: z.string().optional().describe('Linked GitHub issue URL'),
            pr_number: relaxedNumber().optional().describe('Linked GitHub pull request number'),
            pr_url: z.string().optional().describe('Linked GitHub pull request URL'),
            pr_status: z.string().optional().describe('Pull request status (draft, open, merged, closed)'),
            workflow_run_id: relaxedNumber().optional().describe('GitHub Actions workflow run ID'),
            workflow_name: z.string().optional().describe('GitHub Actions workflow name'),
            workflow_status: z.string().optional().describe('Workflow run status (queued, in_progress, completed)'),
            author: z.string().optional().describe('Override author name (default: auto-detected)'),
            auto_link: z
                .boolean()
                .optional()
                .describe('Compatibility option accepted for parity with create_entry / CLI --auto-link.'),
            auto_index: z
                .boolean()
                .optional()
                .describe('Automatically index team entry for semantic search (default: true). Pass false to skip vector indexing.'),
            auto_context: z.string().optional().describe('JSON string with structured metadata (e.g., commits)'),
            impact_score: relaxedNumber()
                .optional()
                .describe(
                    'Heuristic score (0.0-1.0) indicating blast radius (0.9+ for core architecture, 0.1 for simple docs).'
                ),
            trust_score: relaxedNumber()
                .optional()
                .describe(
                    'Audit-driven trust score (0.0-1.0) grounded in get_audit_trust (0.25 unaudited baseline, 0.0 on failed validation/open Critical, 0.85-1.0 for converged Big Four + audit_profile).'
                ),
            validation_status: z
                .string()
                .optional()
                .describe('Current validation status of the entry (passed, none, failed).'),
            session_id: z
                .string()
                .optional()
                .describe('Agent session ID for thread isolation (usually conversation ID).'),
            anchors: z
                .array(
                    z.object({
                        anchor_path: z.string(),
                        anchor_type: z.string(),
                        status: z.string().optional().default('pending'),
                    }).strict()
                )
                .optional()
                .describe('Files or lines of code that this entry is anchored to.'),
            relationships: z
                .array(
                    z.preprocess(
                        preprocessRelationshipItem,
                        z.unknown().superRefine(rejectRelationshipSourceOnlyKey).pipe(
                            z.object({
                                targetId: relaxedNumber(),
                                relationType: z.string().optional().default('references'),
                                description: z.string().max(2000).optional(),
                            }).strict()
                        )
                    )
                )
                .optional()
                .describe(
                    'Optional array of `{ targetId, relationType, description? }` links to previous entries. Canonical types: "evolves_from", "references", "implements", "clarifies", "response_to", "blocked_by", "resolved", "caused"'
                ),
        })
        .strict()
)

/** team_get_recent — strict */
export const TeamGetRecentSchema = z.preprocess(
    preprocessTeamSortByOnly,
    z
        .object({
            limit: z.preprocess(coerceIntString, z.number().int().min(1).max(500)).optional().default(10),
            cursor: z.string().max(500).optional().describe('Cursor for pagination'),
            offset: z.preprocess(coerceIntString, z.number().int().min(0)).optional().default(0),
            project_number: z.preprocess(coerceIntString, StrictProjectNumberSchema).optional(),
            workspace_id: StrictWorkspaceIdSchema.optional(),
            sort_by: z.enum(['timestamp', 'importance', 'blended']).optional().default('timestamp').describe(SORT_BY_DESC),
            include_archived: z.boolean().optional().default(false),
            exclude_tags: z.array(z.string().max(100)).max(50).optional(),
        })
        .strict()
        .superRefine(rejectConflictingCursorOffset)
)

/** team_get_recent — relaxed */
export const TeamGetRecentSchemaMcp = z.preprocess(
    preprocessTeamSortByOnly,
    z
        .object({
            limit: relaxedNumber().optional().default(10).describe('Maximum entries to return (1-500, default: 10)'),
            cursor: z.string().optional().describe('Cursor for pagination'),
            offset: relaxedNumber().optional().default(0).describe('Zero-based offset for pagination (used when cursor is not provided)'),
            project_number: relaxedNumber().optional().describe('REQUIRED: project number to scope the query to.'),
            workspace_id: z.string().optional().describe(WORKSPACE_DESC),
            sort_by: z.string().optional().default('timestamp').describe(SORT_BY_DESC),
            include_archived: z.boolean().optional().default(false).describe('Include archived entries in results'),
            exclude_tags: z.array(z.string().max(100)).max(50).optional().describe('Exclude entries having any of these tags'),
        })
        .strict()
)

/** team_list_deleted_entries — strict */
export const TeamListDeletedEntriesSchema = z
    .object({
        limit: z.preprocess(coerceIntString, z.number().int().min(1).max(MAX_QUERY_LIMIT)).optional().default(50),
        offset: z.preprocess(coerceIntString, z.number().int().min(0)).optional().default(0),
        project_number: z.preprocess(coerceIntString, StrictProjectNumberSchema).optional(),
        workspace_id: StrictWorkspaceIdSchema.optional(),
    })
    .strict()

/** team_list_deleted_entries — relaxed */
export const TeamListDeletedEntriesSchemaMcp = z
    .object({
        limit: relaxedNumber()
            .optional()
            .default(50)
            .describe(`Maximum deleted entries to return (1-${String(MAX_QUERY_LIMIT)}, default: 50)`),
        offset: relaxedNumber().optional().default(0).describe('Pagination offset (min: 0, default: 0)'),
        project_number: relaxedNumber().optional().describe('REQUIRED: project number to scope the query to.'),
        workspace_id: z.string().optional().describe(WORKSPACE_DESC),
    })
    .strict()

function preprocessTeamGetEntryById(val: unknown): unknown {
    if (getRequestContext()?.agentHealing === false) return val
    if (!isRecord(val)) return val
    if (SDK_PREPROCESSED_ARGS.has(val)) return val
    if (
        !Object.hasOwn(val, 'include_relations') &&
        !Object.hasOwn(val, 'includeRelations') &&
        !Object.hasOwn(val, 'includeRelationships')
    ) {
        return val
    }
    const obj: Record<string, unknown> = { ...val }
    return healIncludeRelationshipsField(obj) ? obj : val
}

/** team_get_entry_by_id — strict */
export const TeamGetEntryByIdSchema = z.preprocess(
    preprocessTeamGetEntryById,
    z
        .object({
            entry_id: z.preprocess(coerceIntString, z.number().int().positive()),
            include_relationships: z.boolean().optional().default(true),
            project_number: z.preprocess(coerceIntString, StrictProjectNumberSchema).optional(),
            session_id: z.string().max(255).optional(),
            workspace_id: StrictWorkspaceIdSchema.optional(),
        })
        .strict()
)

/** team_get_entry_by_id — relaxed */
export const TeamGetEntryByIdSchemaMcp = z.preprocess(
    preprocessTeamGetEntryById,
    z
        .object({
            entry_id: relaxedNumber().optional().describe('Team entry ID to retrieve'),
            // [INVARIANT] Omit .default(true) in relaxed MCP schema so SDK parsing does not inject a canonical default before preprocessTeamGetEntryById promotes include_relations* aliases.
            include_relationships: z.boolean().optional().describe('Include linked relationships in response (default: true)'),
            project_number: relaxedNumber().optional().describe('REQUIRED: project number to scope the query to.'),
            session_id: z.string().optional().describe('Optional session identifier for silent team fallback parity'),
            workspace_id: z.string().optional().describe(WORKSPACE_DESC),
        })
        .strict()
)
