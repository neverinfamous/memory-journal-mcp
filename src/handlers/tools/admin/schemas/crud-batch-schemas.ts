import { z } from 'zod'
import {
    ENTRY_TYPES,
    SIGNIFICANCE_TYPES,
    EntryOutputSchema,
    coerceFiniteNumberString,
    coerceIntString,
    relaxedNumber,
    MAX_BATCH_SIZE,
    MAX_CONTENT_LENGTH,
    BatchResultOutputSchema,
    StrictProjectNumberSchema,
    StrictTagNameSchema,
    StrictWorkspaceIdSchema,
    healAgentHallucinations,
} from '../../schemas.js'
import { ErrorFieldsMixin } from '../../error-fields-mixin.js'
import { isRecord } from '../../../../utils/type-guards.js'
import { getRequestContext } from '../../../../utils/request-context.js'
import { CreateEntrySchema, CreateEntrySchemaMcp } from '../../core/index.js'
import {
    preprocessBatchCreateEntries,
    preprocessBatchUpdates,
    preprocessBatchDeleteIds,
} from './batch-preprocessors.js'

export { preprocessBatchCreateEntries, preprocessBatchUpdates, preprocessBatchDeleteIds }

const WORKSPACE_DESC =
    'Optional workspace isolation identifier (e.g. "alpha"). Do not use numeric project IDs or "workspace" as the key.'

function preprocessUpdateEntry(val: unknown): unknown {
    if (getRequestContext()?.agentHealing === false) return val
    const healedVal = healAgentHallucinations(val)
    if (isRecord(healedVal)) {
        const needsId = healedVal['id'] !== undefined && healedVal['entry_id'] === undefined
        const needsText = healedVal['text'] !== undefined && healedVal['content'] === undefined
        if (!needsId && !needsText) return healedVal
        const obj: Record<string, unknown> = { ...healedVal }
        if (needsId) {
            obj['entry_id'] = obj['id']
            delete obj['id']
        }
        if (needsText) {
            obj['content'] = obj['text']
            delete obj['text']
        }
        // [AGENT-HINT] title/heading/subject/name are folded (or dropped on updates) by
        // healAgentHallucinations → healTitleField; no duplicate handling here.
        return obj
    }
    return healedVal
}

/** Strict schema — used inside handler for structured Zod errors */
export const UpdateEntrySchema = z.preprocess(
    preprocessUpdateEntry,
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
                        if (val === undefined) return true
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
            is_personal: z.boolean().optional(),
            tags: z.array(StrictTagNameSchema).max(100).optional(),
            significance_type: z.enum(SIGNIFICANCE_TYPES).nullable().optional(),
            project_number: z.preprocess(coerceIntString, z.number().int().positive()).nullable().optional(),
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
            workspace_id: StrictWorkspaceIdSchema.optional(),
            target_workspace_id: z
                .string()
                .max(255)
                .optional()
                .describe('Target workspace to move entry into (e.g. "mysql-mcp")'),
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
        .refine(
            (data) =>
                data.content !== undefined ||
                data.entry_type !== undefined ||
                data.is_personal !== undefined ||
                data.tags !== undefined ||
                data.project_number !== undefined ||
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
                data.target_workspace_id !== undefined ||
                data.impact_score !== undefined ||
                data.trust_score !== undefined ||
                data.validation_status !== undefined ||
                data.session_id !== undefined ||
                data.anchors !== undefined,
            {
                error: 'At least one mutable field must be provided for update_entry',
            }
        )
)

/** Relaxed schema — passed to SDK inputSchema so Zod enum errors reach the handler */
export const UpdateEntrySchemaMcp = z.preprocess(
    preprocessUpdateEntry,
    z
        .object({
            entry_id: relaxedNumber().optional(),
            content: z
                .string()
                .optional()
                .describe(
                    'Updated markdown content. Preserve the existing ## section header structure. ' +
                        'For session summaries, keep the ## Accomplished / ## Unfinished / Blocked / ' +
                        '## Context for Next Session / ## Commits structure intact. ' +
                        'Do NOT restructure or add new top-level sections unless explicitly requested.'
                ),
            entry_type: z.string().optional(),
            is_personal: z.boolean().optional(),
            tags: z.array(z.string()).optional(),
            significance_type: z.string().nullable().optional(),
            project_number: relaxedNumber().nullable().optional(),
            project_owner: z.string().nullable().optional(),
            issue_number: relaxedNumber().nullable().optional(),
            issue_url: z.string().nullable().optional(),
            pr_number: relaxedNumber().nullable().optional(),
            pr_url: z.string().nullable().optional(),
            pr_status: z.string().nullable().optional(),
            workflow_run_id: relaxedNumber().nullable().optional(),
            workflow_name: z.string().nullable().optional(),
            workflow_status: z.string().nullable().optional(),
            is_archived: z.boolean().optional(),
            expected_version: relaxedNumber().optional(),
            auto_context: z.string().nullable().optional(),
            workspace_id: z.string().max(255).optional().describe(WORKSPACE_DESC),
            target_workspace_id: z
                .string()
                .optional()
                .describe('Target workspace to move entry into (e.g. "mysql-mcp")'),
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
            session_id: z.string().max(255).nullable().optional().describe('Agent session ID for thread isolation.'),
            auto_index: z
                .boolean()
                .optional()
                .describe('Automatically re-index the updated entry for vector search (default: true).'),
            anchors: z
                .array(
                    z.object({
                        anchor_path: z.string(),
                        anchor_type: z.string(),
                        status: z.string().optional(),
                    })
                )
                .optional()
                .describe('Replace entry code anchors (triggers vector re-embedding).'),
        })
        .strict()
)

function preprocessDeleteEntryId(val: unknown): unknown {
    if (getRequestContext()?.agentHealing === false) return val
    if (isRecord(val) && val['id'] !== undefined && val['entry_id'] === undefined) {
        const obj: Record<string, unknown> = { ...val, entry_id: val['id'] }
        delete obj['id']
        return obj
    }
    return val
}

export const DeleteEntrySchema = z.preprocess(
    preprocessDeleteEntryId,
    z
        .object({
            entry_id: z.preprocess(coerceIntString, z.number().int().positive()),
            permanent: z.boolean().optional().default(false),
            project_number: z.preprocess(coerceIntString, z.number().int().positive()).optional(),
            expected_version: z
                .preprocess(coerceIntString, z.number().int().positive())
                .optional()
                .describe('Optional (recommended for optimistic concurrency safety)'),
            workspace_id: StrictWorkspaceIdSchema.optional(),
        })
        .strict()
)

/** Relaxed schema — passed to SDK inputSchema so type coercion errors reach the handler */
export const DeleteEntrySchemaMcp = z.preprocess(
    preprocessDeleteEntryId,
    z
        .object({
            entry_id: relaxedNumber()
                .optional()
                .describe(
                    'The ID of the entry to delete. If you need to delete multiple entries, use batch_delete_entries instead.'
                ),
            permanent: z
                .boolean()
                .optional()
                .default(false)
                .describe(
                    'If true, permanently deletes the entry. If false, performs a soft delete.'
                ),
            expected_version: relaxedNumber()
                .optional()
                .describe(
                    'Optional (recommended for safe deletion to prevent optimistic concurrency gaps). Get this from get_entry_by_id.'
                ),
            project_number: relaxedNumber().optional().describe('Project whose workspace owns the entry. Resolved with workspace_id.'),
            workspace_id: z.string().max(255).optional().describe(WORKSPACE_DESC),
        })
        .strict()
)

export const BatchCreateEntriesSchema = z.preprocess(
    preprocessBatchCreateEntries,
    z
        .object({
            entries: z.array(CreateEntrySchema).min(1).max(MAX_BATCH_SIZE),
            auto_index: z.boolean().optional().default(true),
            project_number: z.preprocess(coerceIntString, StrictProjectNumberSchema).optional(),
            workspace_id: StrictWorkspaceIdSchema.optional(),
        })
        .strict()
)

export const BatchCreateEntriesSchemaMcp = z.preprocess(
    preprocessBatchCreateEntries,
    z
        .object({
            entries: z.array(CreateEntrySchemaMcp).optional(),
            auto_index: z.boolean().optional().default(true),
            project_number: relaxedNumber()
                .optional()
                .describe('Numeric project ID applied to batch entries when omitted per item.'),
            workspace_id: z.string().max(255).optional().describe(WORKSPACE_DESC),
        })
        .strict()
)

export const BatchUpdateEntriesSchema = z.preprocess(
    (val: unknown) => preprocessBatchUpdates(val, true),
    z
        .object({
            updates: z.array(UpdateEntrySchema).min(1).max(MAX_BATCH_SIZE),
            auto_index: z.boolean().optional().default(true),
            project_number: z.preprocess(coerceIntString, StrictProjectNumberSchema).optional(),
            workspace_id: StrictWorkspaceIdSchema.optional(),
        })
        .strict()
)

export const BatchUpdateEntriesSchemaMcp = z.preprocess(
    (val: unknown) => preprocessBatchUpdates(val, true),
    z
        .object({
            updates: z.array(UpdateEntrySchemaMcp).optional(),
            auto_index: z.boolean().optional().default(true),
            project_number: relaxedNumber()
                .optional()
                .describe('Numeric project ID applied to batch updates when omitted per item.'),
            workspace_id: z.string().max(255).optional().describe(WORKSPACE_DESC),
        })
        .strict()
)

export const BatchDeleteEntriesSchema = z.preprocess(
    preprocessBatchDeleteIds,
    z
        .object({
            entry_ids: z.array(z.number().int().positive()).min(1).max(MAX_BATCH_SIZE),
            permanent: z.boolean().optional().default(false),
            project_number: z.preprocess(coerceIntString, z.number().int().positive()).optional(),
            workspace_id: StrictWorkspaceIdSchema.optional(),
        })
        .strict()
)

export const BatchDeleteEntriesSchemaMcp = z.preprocess(
    preprocessBatchDeleteIds,
    z
        .object({
            entry_ids: z.array(relaxedNumber().optional()).optional(),
            permanent: z.boolean().optional().default(false),
            project_number: relaxedNumber()
                .optional()
                .describe('Optional project number for workspace resolution.'),
            workspace_id: z.string().max(255).optional().describe(WORKSPACE_DESC),
        })
        .strict()
)

export const BatchCreateEntriesOutputSchema = BatchResultOutputSchema.extend({
    entries: z.array(EntryOutputSchema).optional(),
    indexStatuses: z.array(z.string()).optional(),
    sharedWithTeamCount: z.number().optional(),
    relationshipWarnings: z.array(z.string()).optional(),
    warning: z.string().optional(),
})

export const BatchUpdateEntriesOutputSchema = BatchResultOutputSchema.extend({
    updated: z.array(EntryOutputSchema).optional(),
    notFound: z.array(z.number()).optional(),
    indexStatuses: z.array(z.string()).optional(),
    warning: z.string().optional(),
})

export const BatchDeleteEntriesOutputSchema = BatchResultOutputSchema.extend({
    deleted: z.array(z.number()).optional(),
    notFound: z.array(z.number()).optional(),
    permanent: z.boolean().optional(),
    warning: z.string().optional(),
})

export const UpdateEntryOutputSchema = z
    .object({
        success: z.boolean().optional(),
        entry: EntryOutputSchema.optional(),
        indexStatus: z.string().optional(),
        warning: z.string().optional(),
        error: z.string().optional(),
    })
    .extend(ErrorFieldsMixin.shape)

export const DeleteEntryOutputSchema = z
    .object({
        success: z.boolean().optional(),
        entryId: z.number().optional(),
        permanent: z.boolean().optional(),
        error: z.string().optional(),
        warning: z.string().optional(),
    })
    .extend(ErrorFieldsMixin.shape)

export const MergeTagsOutputSchema = z
    .object({
        success: z.boolean().optional(),
        sourceTag: z.string().optional(),
        targetTag: z.string().optional(),
        entriesUpdated: z.number().optional(),
        sourceDeleted: z.boolean().optional(),
        message: z.string().optional(),
        error: z.string().optional(),
    })
    .extend(ErrorFieldsMixin.shape)
