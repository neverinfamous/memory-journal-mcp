import { z } from 'zod'
import {
    ENTRY_TYPES,
    SIGNIFICANCE_TYPES,
    MAX_CONTENT_LENGTH,
    coerceFiniteNumberString,
    coerceIntString,
    relaxedNumber,
    StrictProjectNumberSchema,
    StrictTagNameSchema,
    StrictWorkspaceIdSchema,
    MAX_BATCH_SIZE,
    BatchResultOutputSchema,
    healAgentHallucinations,
} from '../../schemas.js'
import { ErrorFieldsMixin } from '../../error-fields-mixin.js'
import {
    TeamEntryOutputSchema,
    TeamCreateEntrySchema,
    TeamCreateEntrySchemaMcp,
} from './core-search-schemas.js'
import {
    preprocessBatchCreateEntries,
    preprocessBatchUpdates,
    preprocessBatchDeleteIds,
} from '../../admin/schemas/batch-preprocessors.js'

export function hasNonProjectTeamUpdateFields(data: {
    content?: unknown
    entry_type?: unknown
    tags?: unknown
    significance_type?: unknown
    project_owner?: unknown
    issue_number?: unknown
    issue_url?: unknown
    pr_number?: unknown
    pr_url?: unknown
    pr_status?: unknown
    workflow_run_id?: unknown
    workflow_name?: unknown
    workflow_status?: unknown
    is_archived?: unknown
    auto_context?: unknown
    impact_score?: unknown
    trust_score?: unknown
    validation_status?: unknown
    session_id?: unknown
    anchors?: unknown
}): boolean {
    return (
        data.content !== undefined ||
        data.entry_type !== undefined ||
        data.tags !== undefined ||
        data.significance_type !== undefined ||
        data.project_owner !== undefined ||
        data.issue_number !== undefined ||
        data.issue_url !== undefined ||
        data.pr_number !== undefined ||
        data.pr_url !== undefined ||
        data.pr_status !== undefined ||
        data.workflow_run_id !== undefined ||
        data.workflow_name !== undefined ||
        data.workflow_status !== undefined ||
        data.is_archived !== undefined ||
        data.auto_context !== undefined ||
        data.impact_score !== undefined ||
        data.trust_score !== undefined ||
        data.validation_status !== undefined ||
        data.session_id !== undefined ||
        data.anchors !== undefined
    )
}

/** team_update_entry — strict */
export const TeamUpdateEntrySchema = z.preprocess(
    (val: unknown) => healAgentHallucinations(val),
    z
        .object({
            entry_id: z.preprocess(coerceIntString, z.number().int().positive()),
            content: z
                .string()
                .min(1)
                .max(MAX_CONTENT_LENGTH)
                .refine((val) => val.trim().length > 0, {
                    error: 'content cannot be empty or whitespace.',
                })
                .optional()
                .refine(
                    (val) => {
                        if (!val) return true
                        const trimmed = val.trim()
                        const startsWithSection =
                            /^##\s+(Context for Next Session|Unfinished \/ Blocked|Accomplished|Commits)/i.test(
                                trimmed
                            )
                        const hasAccomplished = /#+\s+Accomplished/i.test(val)
                        return !(startsWithSection && !hasAccomplished)
                    },
                    {
                        error:
                            '[ANTI-HALLUCINATION] Do not send partial updates. The `content` field fully overwrites the existing entry. You must retrieve the entry first, append your changes, and send the full Markdown content back.',
                    }
                ),
            entry_type: z.enum(ENTRY_TYPES).optional(),
            tags: z.array(StrictTagNameSchema).max(100).optional(),
            project_number: StrictProjectNumberSchema.optional(),
            workspace_id: StrictWorkspaceIdSchema.optional(),
            significance_type: z.enum(SIGNIFICANCE_TYPES).nullable().optional(),
            project_owner: z.string().max(255).nullable().optional(),
            issue_number: z.preprocess(coerceIntString, z.number().int().positive()).nullable().optional(),
            issue_url: z.string().max(1000).nullable().optional(),
            pr_number: z.preprocess(coerceIntString, z.number().int().positive()).nullable().optional(),
            pr_url: z.string().max(1000).nullable().optional(),
            pr_status: z.enum(['draft', 'open', 'merged', 'closed']).nullable().optional(),
            workflow_run_id: z.preprocess(coerceIntString, z.number().int().positive()).nullable().optional(),
            workflow_name: z.string().max(255).nullable().optional(),
            workflow_status: z.enum(['queued', 'in_progress', 'completed']).nullable().optional(),
            is_archived: z.boolean().optional(),
            expected_version: z.preprocess(coerceIntString, z.number().int().positive()).optional(),
            auto_context: z.string().max(100_000).nullable().optional(),
            impact_score: z.preprocess(coerceFiniteNumberString, z.number().min(0).max(1)).optional(),
            trust_score: z.preprocess(coerceFiniteNumberString, z.number().min(0).max(1)).optional(),
            validation_status: z.enum(['passed', 'none', 'failed']).optional(),
            session_id: z.string().max(255).nullable().optional(),
            auto_index: z.boolean().optional(),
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
        })
        .strict()
        .refine((data) => data.project_number !== undefined || hasNonProjectTeamUpdateFields(data), {
            error:
                'At least one updatable field must be specified in team_update_entry (empty metadata-only updates are rejected).',
        })
)

/** team_update_entry — relaxed */
export const TeamUpdateEntrySchemaMcp = z.preprocess(
    (val: unknown) => healAgentHallucinations(val),
    z
        .object({
            entry_id: relaxedNumber().optional().describe('ID of the team entry to update'),
            content: z
                .string()
                .optional()
                .describe(
                    'Updated markdown content. Preserve the existing ## section header structure. ' +
                        'For session summaries, keep the ## Accomplished / ## Unfinished / Blocked / ' +
                        '## Context for Next Session / ## Commits structure intact. ' +
                        'Do NOT restructure or add new top-level sections unless explicitly requested.'
                ),
            entry_type: z.string().optional().describe('Updated entry type'),
            tags: z.array(z.string()).optional().describe('Replacement list of tags'),
            project_number: relaxedNumber().optional().describe('Numeric project ID'),
            workspace_id: z
                .string()
                .optional()
                .describe(
                    'Optional workspace isolation identifier (e.g. "alpha"). Do not use numeric project IDs or "workspace" as the key.'
                ),
            significance_type: z.string().nullable().optional().describe('Significance type (or null to clear)'),
            project_owner: z.string().nullable().optional().describe('Owner of the project/task (or null to clear)'),
            issue_number: relaxedNumber().nullable().optional().describe('Linked GitHub issue number (or null to clear)'),
            issue_url: z.string().nullable().optional().describe('Linked GitHub issue URL (or null to clear)'),
            pr_number: relaxedNumber().nullable().optional().describe('Linked GitHub PR number (or null to clear)'),
            pr_url: z.string().nullable().optional().describe('Linked GitHub PR URL (or null to clear)'),
            pr_status: z.string().nullable().optional().describe('PR status (or null to clear)'),
            workflow_run_id: relaxedNumber().nullable().optional().describe('GitHub Actions workflow run ID (or null to clear)'),
            workflow_name: z.string().nullable().optional().describe('GitHub Actions workflow name (or null to clear)'),
            workflow_status: z.string().nullable().optional().describe('Workflow run status (or null to clear)'),
            is_archived: z.boolean().optional().describe('Archive or unarchive the team entry'),
            expected_version: relaxedNumber().optional().describe('Expected entry version for optimistic locking'),
            auto_context: z.string().nullable().optional().describe('Structured JSON context string (or null to clear)'),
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
                .nullable()
                .optional()
                .describe('Agent session ID for thread isolation (usually conversation ID).'),
            auto_index: z
                .boolean()
                .optional()
                .describe('Automatically re-index the updated team entry for vector search (default: true).'),
            anchors: z
                .array(
                    z.object({
                        anchor_path: z.string(),
                        anchor_type: z.string(),
                        status: z.string().optional(),
                    })
                )
                .optional()
                .describe('Replace team entry code anchors (triggers vector re-embedding).'),
        })
        .strict()
)

/** team_delete_entry — strict */
export const TeamDeleteEntrySchema = z.preprocess(
    (val: unknown) => healAgentHallucinations(val),
    z
        .object({
            entry_id: z.preprocess(coerceIntString, z.number().int().positive()),
            project_number: StrictProjectNumberSchema.optional(),
            workspace_id: StrictWorkspaceIdSchema.optional(),
            expected_version: z
                .preprocess(coerceIntString, z.number().int().positive())
                .optional()
                .describe('Optional (recommended for optimistic concurrency safety)'),
        })
        .strict()
)

/** team_delete_entry — relaxed */
export const TeamDeleteEntrySchemaMcp = z.preprocess(
    (val: unknown) => healAgentHallucinations(val),
    z
        .object({
            entry_id: relaxedNumber().optional().describe('ID of the team entry to delete'),
            project_number: relaxedNumber().optional().describe('Numeric project ID'),
            workspace_id: z
                .string()
                .optional()
                .describe(
                    'Optional workspace isolation identifier (e.g. "alpha"). Do not use numeric project IDs or "workspace" as the key.'
                ),
            expected_version: relaxedNumber()
                .optional()
                .describe(
                    'Optional (recommended for safe deletion to prevent optimistic concurrency gaps). Get this from team_get_entry_by_id.'
                ),
        })
        .strict()
)

/** team_restore_entry — strict */
export const TeamRestoreEntrySchema = z.preprocess(
    (val: unknown) => healAgentHallucinations(val),
    z
        .object({
            entry_id: z.preprocess(coerceIntString, z.number().int().positive()),
            project_number: StrictProjectNumberSchema.optional(),
            workspace_id: StrictWorkspaceIdSchema.optional(),
        })
        .strict()
)

/** team_restore_entry — relaxed */
export const TeamRestoreEntrySchemaMcp = z.preprocess(
    (val: unknown) => healAgentHallucinations(val),
    z
        .object({
            entry_id: relaxedNumber().optional().describe('ID of the soft-deleted team entry to restore'),
            project_number: relaxedNumber().optional().describe('Numeric project ID'),
            workspace_id: z
                .string()
                .optional()
                .describe(
                    'Optional workspace isolation identifier (e.g. "alpha"). Do not use numeric project IDs or "workspace" as the key.'
                ),
        })
        .strict()
)

/** team_merge_tags — strict */
export const TeamMergeTagsSchema = z
    .object({
        source_tag: StrictTagNameSchema,
        target_tag: StrictTagNameSchema,
        project_number: StrictProjectNumberSchema.optional(),
        workspace_id: StrictWorkspaceIdSchema.optional(),
    })
    .strict()

/** team_merge_tags — relaxed */
export const TeamMergeTagsSchemaMcp = z
    .object({
        source_tag: z.string().optional().describe('Tag to merge from (will be deleted).'),
        target_tag: z.string().optional().describe('Tag to merge into (will be created if not exists).'),
        project_number: relaxedNumber().optional().describe('Numeric project ID to scope tag merge.'),
        workspace_id: z
            .string()
            .optional()
            .describe(
                'Optional workspace isolation identifier (e.g. "alpha"). Do not use numeric project IDs or "workspace" as the key.'
            ),
    })
    .strict()

export const TeamBatchCreateEntriesSchema = z.preprocess(
    preprocessBatchCreateEntries,
    z
        .object({
            entries: z.array(TeamCreateEntrySchema).min(1).max(MAX_BATCH_SIZE),
            auto_index: z.boolean().optional().default(true),
            project_number: StrictProjectNumberSchema.optional(),
            workspace_id: StrictWorkspaceIdSchema.optional(),
        })
        .strict()
)

export const TeamBatchCreateEntriesSchemaMcp = z.preprocess(
    preprocessBatchCreateEntries,
    z
        .object({
            entries: z.array(TeamCreateEntrySchemaMcp).optional().describe('Array of 1-50 team entries to create'),
            auto_index: z.boolean().optional().default(true).describe('Automatically index created entries for vector search'),
            project_number: relaxedNumber().optional().describe('Default numeric project ID for batch entries'),
            workspace_id: z
                .string()
                .optional()
                .describe(
                    'Optional workspace isolation identifier (e.g. "alpha"). Do not use numeric project IDs or "workspace" as the key.'
                ),
        })
        .strict()
)

// [INVARIANT] Keep propagateRootProject=false so root project_number is inherited post-parse via inheritBatchProjectNumber instead of bypassing TeamUpdateEntrySchema's empty-update refine.
export const TeamBatchUpdateEntriesSchema = z.preprocess(
    (val: unknown) => preprocessBatchUpdates(val, false),
    z
        .object({
            updates: z.array(TeamUpdateEntrySchema).min(1).max(MAX_BATCH_SIZE),
            auto_index: z.boolean().optional().default(true),
            project_number: StrictProjectNumberSchema.optional(),
            workspace_id: StrictWorkspaceIdSchema.optional(),
        })
        .strict()
)

export const TeamBatchUpdateEntriesSchemaMcp = z.preprocess(
    (val: unknown) => preprocessBatchUpdates(val, false),
    z
        .object({
            updates: z
                .array(TeamUpdateEntrySchemaMcp)
                .optional()
                .describe('Array of 1-50 team entry updates'),
            auto_index: z
                .boolean()
                .optional()
                .default(true)
                .describe('Automatically re-index updated entries for vector search'),
            project_number: relaxedNumber().optional().describe('Default numeric project ID for batch updates'),
            workspace_id: z
                .string()
                .optional()
                .describe(
                    'Optional workspace isolation identifier (e.g. "alpha"). Do not use numeric project IDs or "workspace" as the key.'
                ),
        })
        .strict()
)

export const TeamBatchDeleteEntriesSchema = z.preprocess(
    (val: unknown) => healAgentHallucinations(preprocessBatchDeleteIds(val)),
    z
        .object({
            entry_ids: z.array(z.number().int().positive()).min(1).max(MAX_BATCH_SIZE),
            project_number: StrictProjectNumberSchema.optional(),
            workspace_id: StrictWorkspaceIdSchema.optional(),
            permanent: z.boolean().optional().default(false),
        })
        .strict()
)

export const TeamBatchDeleteEntriesSchemaMcp = z.preprocess(
    (val: unknown) => healAgentHallucinations(preprocessBatchDeleteIds(val)),
    z
        .object({
            entry_ids: z
                .array(relaxedNumber().optional())
                .optional()
                .describe('Array of 1-50 team entry IDs to delete'),
            project_number: relaxedNumber().optional().describe('Numeric project ID'),
            workspace_id: z
                .string()
                .optional()
                .describe(
                    'Optional workspace isolation identifier (e.g. "alpha"). Do not use numeric project IDs or "workspace" as the key.'
                ),
            permanent: z
                .boolean()
                .optional()
                .default(false)
                .describe('If true, permanently delete entries; otherwise soft-delete'),
        })
        .strict()
)

export const TeamUpdateOutputSchema = z
    .object({
        success: z.boolean().optional(),
        entry: TeamEntryOutputSchema.optional(),
        indexError: z.string().optional(),
        vectorIndex: z.string().optional(),
        warning: z.string().optional(),
        error: z.string().optional(),
    })
    .extend(ErrorFieldsMixin.shape)

export const TeamDeleteOutputSchema = z
    .object({
        success: z.boolean().optional(),
        message: z.string().optional(),
        warning: z.string().optional(),
        error: z.string().optional(),
    })
    .extend(ErrorFieldsMixin.shape)

export const TeamRestoreOutputSchema = z
    .object({
        success: z.boolean().optional(),
        entryId: z.number().optional(),
        indexStatus: z.string().optional(),
        warning: z.string().optional(),
        error: z.string().optional(),
    })
    .extend(ErrorFieldsMixin.shape)

export const TeamMergeTagsOutputSchema = z
    .object({
        success: z.boolean().optional(),
        message: z.string().optional(),
        entriesUpdated: z.number().optional(),
        sourceDeleted: z.boolean().optional(),
        error: z.string().optional(),
    })
    .extend(ErrorFieldsMixin.shape)

export const TeamBatchCreateEntriesOutputSchema = BatchResultOutputSchema.extend({
    entries: z.array(TeamEntryOutputSchema).optional(),
    indexStatuses: z.array(z.string()).optional(),
    relationshipWarnings: z.array(z.string()).optional(),
    relationshipsLinked: z.number().optional(),
    vectorsIndexed: z.number().optional(),
    warning: z.string().optional(),
})

export const TeamBatchUpdateEntriesOutputSchema = BatchResultOutputSchema.extend({
    updated: z.array(TeamEntryOutputSchema).optional(),
    notFound: z.array(z.number()).optional(),
    indexStatuses: z.array(z.string()).optional(),
    vectorsIndexed: z.number().optional(),
    warning: z.string().optional(),
})

export const TeamBatchDeleteEntriesOutputSchema = BatchResultOutputSchema.extend({
    deleted: z.array(z.number()).optional(),
    notFound: z.array(z.number()).optional(),
    permanent: z.boolean().optional(),
    warning: z.string().optional(),
})
