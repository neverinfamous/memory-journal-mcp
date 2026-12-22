/**
 * Output Zod schemas for `record_audit_run`, `get_audit_trust`, and `list_audit_runs`.
 * Extracted from `audit-trust-schemas.ts` to keep schema modules below the 470-line watch list.
 */

import { z } from 'zod'
import { ErrorFieldsMixin } from './error-fields-mixin.js'

export const AuditRunOutputRecordSchema = z.object({
    id: z.number(),
    workspace_id: z.string(),
    project_number: z.number().nullable(),
    audit_kind: z.string(),
    tier: z.enum(['core', 'supplementary', 'domain']),
    scope_paths: z.array(z.string()),
    head_sha: z.string(),
    pass_count: z.number(),
    outcome: z.enum(['converged', 'passed', 'findings_open']),
    open_counts: z.object({ critical: z.number(), high: z.number(), moderate: z.number(), low: z.number() }),
    fixed_counts: z
        .object({ critical: z.number(), high: z.number(), moderate: z.number(), low: z.number() })
        .nullable(),
    entry_id: z.number().nullable(),
    model: z.string().nullable(),
    audited_at: z.string(),
})

export const RecordAuditRunOutputSchema = z
    .object({
        success: z.boolean().optional(),
        run: AuditRunOutputRecordSchema.optional(),
        error: z.string().optional(),
    })
    .extend(ErrorFieldsMixin.shape)

export const GetAuditTrustOutputSchema = z
    .object({
        success: z.boolean().optional(),
        workspace_id: z.string().optional(),
        project_number: z.number().nullable().optional(),
        mode: z.enum(['git', 'db_only']).optional(),
        git_available: z.boolean().optional(),
        head_sha: z.string().nullable().optional(),
        trust_score: z.number().optional(),
        baseline_score: z.number().optional(),
        core_score: z.number().optional(),
        supplementary_score: z.number().optional(),
        critical_blocker: z.boolean().optional(),
        audit_profile: z.array(z.string()).optional(),
        evaluated_files_count: z.number().optional(),
        drifted_files_count: z.number().optional(),
        drifted_files: z.array(z.string()).optional(),
        by_audit_kind: z.record(z.string(), z.unknown()).optional(),
        file_scores: z
            .array(z.object({ path: z.string(), trust_score: z.number(), critical_blocker: z.boolean() }))
            .optional(),
        error: z.string().optional(),
    })
    .extend(ErrorFieldsMixin.shape)

export const ListAuditRunsOutputSchema = z
    .object({
        success: z.boolean().optional(),
        workspace_id: z.string().optional(),
        runs: z.array(AuditRunOutputRecordSchema).optional(),
        total: z.number().optional(),
        limit: z.number().optional(),
        offset: z.number().optional(),
        error: z.string().optional(),
    })
    .extend(ErrorFieldsMixin.shape)
