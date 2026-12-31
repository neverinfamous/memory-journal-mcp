/**
 * Input and output schemas for `unlink_entries`.
 * [AGENT-HINT] Keep UnlinkEntriesSchemaMcp alias lists, conflict checks, and coercions
 * in lockstep with normalizeUnlinkEntriesInput in src/handlers/tools/relationship-normalizers.ts.
 */

import { z } from 'zod'
import {
    coerceIntString,
    relaxedNumber,
    strictNonBlankString,
    StrictProjectNumberSchema,
    StrictWorkspaceIdSchema,
    relationshipTypeEnumError,
} from './schemas.js'
import { ErrorFieldsMixin } from './error-fields-mixin.js'
import { getRequestContext } from '../../utils/request-context.js'
import { parsePositiveProjectNumber } from '../../utils/safe-positive-int.js'
import { normalizeRelationshipTypeInput } from './schemas/entry-constants.js'

export const StrictTargetWorkspaceIdSchema = strictNonBlankString('target_workspace_id', 255)
export const StrictTargetProjectNumberSchema = z
    .preprocess(
        coerceIntString,
        z
            .number({
                error: 'Invalid target_project_number. Expected a positive integer (e.g., 1).',
            })
            .int({
                error: 'Invalid target_project_number. Expected a positive integer (e.g., 1).',
            })
            .positive({
                error: 'Invalid target_project_number. Expected a positive integer (e.g., 1).',
            })
    )
    .optional()

export function normalizeLinkRelationship(raw: string): string {
    return normalizeRelationshipTypeInput(raw)
}

function coerceUnlinkId(v: number | string | undefined): number | undefined {
    if (v === undefined) return undefined
    if (typeof v === 'string' && v.trim() === '') return Number.NaN
    return parsePositiveProjectNumber(v) ?? Number.NaN
}

function addUnlinkConflictIfDifferent(
    values: readonly unknown[],
    path: string[],
    message: string,
    ctx: z.RefinementCtx
): void {
    const defined = values.filter((v) => v !== undefined)
    if (defined.length > 1 && defined.some((v) => !Object.is(v, defined[0]))) {
        ctx.addIssue({ code: 'custom', path, message })
    }
}

/** Strict schema for `unlink_entries` */
export const UnlinkEntriesSchema = z
    .object({
        from_entry_id: z.number().int().positive(),
        to_entry_id: z.number().int().positive(),
        relationship_type: z
            .enum(
                [
                    'evolves_from',
                    'references',
                    'implements',
                    'clarifies',
                    'response_to',
                    'blocked_by',
                    'resolved',
                    'caused',
                ],
                { error: relationshipTypeEnumError }
            )
            .optional(),
        project_number: StrictProjectNumberSchema.optional(),
        workspace_id: StrictWorkspaceIdSchema.optional(),
        target_workspace_id: StrictTargetWorkspaceIdSchema.optional(),
        target_project_number: StrictTargetProjectNumberSchema,
    })
    .strict()

export const UnlinkEntriesSchemaMcp = z
    .object({
        from_entry_id: relaxedNumber().optional().describe('ID of the source entry. Anti-Hallucination Hint: use from_entry_id, not sourceId'),
        to_entry_id: relaxedNumber().optional().describe('ID of the target entry. Anti-Hallucination Hint: use to_entry_id, not targetId'),
        from: relaxedNumber().optional().describe('Alias for from_entry_id (source entry ID)'),
        to: relaxedNumber().optional().describe('Alias for to_entry_id (target entry ID)'),
        from_id: relaxedNumber().optional().describe('Alias for from_entry_id (source entry ID)'),
        to_id: relaxedNumber().optional().describe('Alias for to_entry_id (target entry ID)'),
        source_id: relaxedNumber().optional().describe('Alias for from_entry_id (source entry ID)'),
        target_id: relaxedNumber().optional().describe('Alias for to_entry_id (target entry ID)'),
        project_number: relaxedNumber().optional().describe('Optional numeric project ID to scope the source entry'),
        workspace_id: z
            .string()
            .optional()
            .describe('Optional source workspace isolation identifier (e.g. "alpha"). Do not use blank strings or "*".'),
        target_workspace_id: z
            .string()
            .optional()
            .describe(
                'Optional explicit target workspace identifier when unlinking a cross-workspace relationship (Personal DB only; "*" rejected).'
            ),
        target_project_number: relaxedNumber()
            .optional()
            .describe('Optional numeric project ID for target_workspace_id (requires target_workspace_id).'),
        relationship_type: z
            .string()
            .optional()
            .describe(
                'Optional relationship type to remove (evolves_from, references, implements, clarifies, response_to, blocked_by, resolved, caused). When omitted, removes all directed edges from from_entry_id to to_entry_id.'
            ),
        type: z.string().optional().describe('Alias for relationship_type'),
        rel: z.string().optional().describe('Alias for relationship_type'),
    })
    .strict()
    .superRefine((data, ctx) => {
        // [BOUNDARY] Preserve alias/noise keys intact for strict rejection when agent healing is disabled.
        if (getRequestContext()?.agentHealing === false) return
        if (data.from_id !== undefined || data.from !== undefined || data.source_id !== undefined) {
            addUnlinkConflictIfDifferent(
                [data.from_entry_id, data.from_id, data.from, data.source_id].map(coerceUnlinkId),
                ['from_entry_id'],
                "Conflicting values provided for 'from_entry_id' and its aliases.",
                ctx
            )
        }
        if (data.to_id !== undefined || data.to !== undefined || data.target_id !== undefined) {
            addUnlinkConflictIfDifferent(
                [data.to_entry_id, data.to_id, data.to, data.target_id].map(coerceUnlinkId),
                ['to_entry_id'],
                "Conflicting values provided for 'to_entry_id' and its aliases.",
                ctx
            )
        }
        if (data.type !== undefined || data.rel !== undefined) {
            addUnlinkConflictIfDifferent(
                [data.relationship_type, data.type, data.rel].map((v) =>
                    v !== undefined ? normalizeLinkRelationship(v) : undefined
                ),
                ['relationship_type'],
                "Conflicting values provided for 'relationship_type' and its aliases.",
                ctx
            )
        }
    })
    .transform((raw) => {
        if (getRequestContext()?.agentHealing === false) return raw
        const { from, to, from_id, to_id, source_id, target_id, type, rel, ...data } = raw
        const rawRel = data.relationship_type ?? type ?? rel
        return {
            ...data,
            from_entry_id: coerceUnlinkId(data.from_entry_id ?? from_id ?? from ?? source_id),
            to_entry_id: coerceUnlinkId(data.to_entry_id ?? to_id ?? to ?? target_id),
            ...(rawRel !== undefined ? { relationship_type: normalizeLinkRelationship(rawRel) } : {}),
            project_number: coerceUnlinkId(data.project_number),
            ...(data.target_project_number !== undefined
                ? { target_project_number: coerceUnlinkId(data.target_project_number) }
                : {}),
            workspace_id: data.workspace_id,
        }
    })

export const UnlinkEntriesOutputSchema = z
    .object({
        success: z.boolean().optional(),
        deleted: z.boolean().optional().describe('True if at least one relationship edge was deleted'),
        deleted_count: z.number().optional().describe('Number of relationship edges removed'),
        message: z.string().optional(),
        error: z.string().optional(),
    })
    .extend(ErrorFieldsMixin.shape)
