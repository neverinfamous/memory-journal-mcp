/**
 * Relationship tool input/output schemas (link_entries, unlink_entries, visualize_relationships).
 * [AGENT-HINT] Keep LinkEntriesSchemaMcp and VisualizeInputSchemaMcp alias lists, conflict checks,
 * coercions, and limit clamping in lockstep with src/handlers/tools/relationship-normalizers.ts.
 */

import { z } from 'zod'
import {
    RelationshipOutputSchema,
    relaxedNumber,
    StrictProjectNumberSchema,
    StrictTagNameSchema,
    StrictWorkspaceIdSchema,
    relationshipTypeEnumError,
} from './schemas.js'
import { ErrorFieldsMixin } from './error-fields-mixin.js'
import { getRequestContext } from '../../utils/request-context.js'
import { parsePositiveProjectNumber } from '../../utils/safe-positive-int.js'
import {
    normalizeLinkRelationship,
    StrictTargetProjectNumberSchema,
    StrictTargetWorkspaceIdSchema,
    UnlinkEntriesSchema,
    UnlinkEntriesSchemaMcp,
    UnlinkEntriesOutputSchema,
} from './relationship-unlink-schemas.js'

export {
    normalizeLinkRelationship,
    UnlinkEntriesSchema,
    UnlinkEntriesSchemaMcp,
    UnlinkEntriesOutputSchema,
}

/** Coerce relaxedNumber string input to number; empty/whitespace-only/malformed/unsafe strings -> NaN (rejected downstream). */
function coerceRelaxed(v: number | string | undefined): number | undefined {
    if (v === undefined || typeof v === 'number') return v
    const trimmed = v.trim()
    if (trimmed === '') return Number.NaN
    if (!/^-?(?:0|[1-9]\d*)$/.test(trimmed)) return Number.NaN
    const parsed = Number(trimmed)
    return Number.isSafeInteger(parsed) && String(parsed) === trimmed ? parsed : Number.NaN
}

function coerceCanonicalId(v: number | string | undefined): number | undefined {
    if (v === undefined) return undefined
    if (typeof v === 'string' && v.trim() === '') return Number.NaN
    return parsePositiveProjectNumber(v) ?? Number.NaN
}

// Input Schemas

function addConflictIfDifferent(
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

/** Strict schema — used inside handler for structured Zod errors */
export const LinkEntriesSchema = z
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
            .optional()
            .default('references'),
        description: z.string().max(2000).optional(),
        project_number: StrictProjectNumberSchema.optional(),
        workspace_id: StrictWorkspaceIdSchema.optional(),
        target_workspace_id: StrictTargetWorkspaceIdSchema.optional(),
        target_project_number: StrictTargetProjectNumberSchema,
    })
    .strict()

export const LinkEntriesSchemaMcp = z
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
                'Optional explicit target workspace identifier for cross-workspace linking (Personal DB only; "*" rejected).'
            ),
        target_project_number: relaxedNumber()
            .optional()
            .describe('Optional numeric project ID for target_workspace_id (requires target_workspace_id).'),
        relationship_type: z
            .string()
            .optional()
            .describe(
                'Relationship type: evolves_from, references (default), implements, clarifies, response_to, blocked_by, resolved, or caused'
            ),
        type: z.string().optional().describe('Alias for relationship_type'),
        rel: z.string().optional().describe('Alias for relationship_type'),
        description: z
            .string()
            .max(2000)
            .optional()
            .describe('Optional description explaining the relationship (max 2000 chars)'),
        message: z.string().optional().describe('Alias for description'),
        text: z.string().optional().describe('Alias for description'),
    })
    .strict()
    .superRefine((data, ctx) => {
        // [BOUNDARY] Preserve alias/noise keys intact for strict rejection when agent healing is disabled.
        if (getRequestContext()?.agentHealing === false) return
        if (data.from_id !== undefined || data.from !== undefined || data.source_id !== undefined) {
            addConflictIfDifferent(
                [data.from_entry_id, data.from_id, data.from, data.source_id].map(coerceCanonicalId),
                ['from_entry_id'],
                "Conflicting values provided for 'from_entry_id' and its aliases.",
                ctx
            )
        }
        if (data.to_id !== undefined || data.to !== undefined || data.target_id !== undefined) {
            addConflictIfDifferent(
                [data.to_entry_id, data.to_id, data.to, data.target_id].map(coerceCanonicalId),
                ['to_entry_id'],
                "Conflicting values provided for 'to_entry_id' and its aliases.",
                ctx
            )
        }
        if (data.type !== undefined || data.rel !== undefined) {
            addConflictIfDifferent(
                [data.relationship_type, data.type, data.rel].map((v) =>
                    v !== undefined ? normalizeLinkRelationship(v) : undefined
                ),
                ['relationship_type'],
                "Conflicting values provided for 'relationship_type' and its aliases.",
                ctx
            )
        }
        if (data.message !== undefined || data.text !== undefined) {
            addConflictIfDifferent(
                [data.description, data.message, data.text],
                ['description'],
                "Conflicting values provided for 'description', 'message', or 'text'.",
                ctx
            )
        }
    })
    .transform((raw) => {
        if (getRequestContext()?.agentHealing === false) return raw
        const { from, to, from_id, to_id, source_id, target_id, type, rel, message, text, ...data } = raw
        const rawRel = data.relationship_type ?? type ?? rel ?? 'references'
        return {
            ...data,
            from_entry_id: coerceCanonicalId(data.from_entry_id ?? from_id ?? from ?? source_id),
            to_entry_id: coerceCanonicalId(data.to_entry_id ?? to_id ?? to ?? target_id),
            relationship_type: normalizeLinkRelationship(rawRel),
            description: data.description ?? message ?? text,
            project_number: coerceCanonicalId(data.project_number),
            ...(data.target_project_number !== undefined
                ? { target_project_number: coerceCanonicalId(data.target_project_number) }
                : {}),
            workspace_id: data.workspace_id,
        }
    })

export const VisualizeInputSchema = z
    .object({
        entry_id: z
            .number()
            .int()
            .positive()
            .optional()
            .describe('Specific entry ID to visualize (shows connected entries)'),
        tags: z
            .array(StrictTagNameSchema)
            .min(1, 'tags cannot be empty.')
            .max(100)
            .optional()
            .describe('Filter entries by tags'),
        relationship_type: z
            .enum([
                'evolves_from',
                'references',
                'implements',
                'clarifies',
                'response_to',
                'blocked_by',
                'resolved',
                'caused',
            ])
            .optional()
            .describe('Filter to show only this relationship type'),
        depth: z.number().int().min(1).max(3).optional().default(2).describe('Relationship traversal depth'),
        limit: z.number().int().min(1).max(500).optional().default(20).describe('Maximum entries to include'),
        include_content: z
            .boolean()
            .optional()
            .default(false)
            .describe('Include full entry content in node metadata (default false: 120-char preview only, saves tokens)'),
        format: z
            .enum(['mermaid', 'edges', 'both'])
            .optional()
            .default('both')
            .describe("Output shape: 'mermaid' (diagram only), 'edges' (nodes + edges arrays, no diagram), or 'both' (default)"),
        project_number: StrictProjectNumberSchema.optional(),
        workspace_id: StrictWorkspaceIdSchema.optional(),
        source: z.enum(['personal', 'team']).optional(),
        cross_workspace_only: z
            .boolean()
            .optional()
            .describe(
                'When true (requires workspace_id: "*" on Personal DB), include only cross-workspace bridge edges and their endpoint nodes.'
            ),
    })
    .strict()

/** Relaxed schema — passed to SDK inputSchema so Zod min/max errors reach the handler */
export const VisualizeInputSchemaMcp = z
    .object({
        entry_id: relaxedNumber()
            .optional()
            .describe('Specific entry ID to visualize (shows connected entries)'),
        id: relaxedNumber().optional().describe('Alias for entry_id'),
        tags: z.array(z.string().max(100)).max(100).optional().describe('Filter entries by tags'),
        q: z.string().max(500).optional().describe('Tag query alias (maps to single-tag filter)'),
        text: z.string().max(500).optional().describe('Tag query alias (maps to single-tag filter)'),
        message: z.string().max(500).optional().describe('Tag query alias (maps to single-tag filter)'),
        description: z.string().max(2000).optional().describe('Tag query alias (maps to single-tag filter)'),
        relationship_type: z
            .string()
            .optional()
            .describe('Filter to show only this relationship type (e.g., blocked_by, implements)'),
        type: z.string().optional().describe('Alias for relationship_type'),
        rel: z.string().optional().describe('Alias for relationship_type'),
        depth: relaxedNumber().optional().describe('Relationship traversal depth (1-3, default: 2)'),
        path: relaxedNumber().optional().describe('Alias for depth'),
        limit: relaxedNumber()
            .optional()
            .describe(
                'Maximum entries to include (1-500, default: 20). Anti-Hallucination Hint: Values > 500 will be auto-clamped to 500.'
            ),
        keep: relaxedNumber().optional().describe('Alias for limit'),
        include_content: z
            .boolean()
            .optional()
            .describe('Include full entry content in node metadata (default false: 120-char preview only, saves tokens)'),
        format: z
            .string()
            .optional()
            .describe("Output shape: 'mermaid' (diagram only), 'edges' (nodes + edges arrays, no diagram), or 'both' (default)"),
        project_number: relaxedNumber().optional().describe('Optional numeric project ID to scope visualization'),
        workspace_id: z
            .string()
            .optional()
            .describe('Optional workspace isolation identifier (e.g. "alpha", or "*" for all workspaces). Do not use blank strings.'),
        source: z.string().optional().describe("Store to visualize: 'personal' (default) or 'team'"),
        cross_workspace_only: z
            .boolean()
            .optional()
            .describe(
                'When true (requires workspace_id: "*" on Personal DB), include only cross-workspace bridge edges and their endpoint nodes.'
            ),
    })
    .strict()
    .superRefine((data, ctx) => {
        // [BOUNDARY] Preserve alias/noise keys and unclamped limits when agent healing is disabled.
        if (getRequestContext()?.agentHealing === false) return
        if (data.id !== undefined) {
            addConflictIfDifferent(
                [coerceCanonicalId(data.entry_id), coerceCanonicalId(data.id)],
                ['entry_id'],
                "Conflicting values provided for 'entry_id' and 'id'.",
                ctx
            )
        }
        if (data.type !== undefined || data.rel !== undefined) {
            addConflictIfDifferent(
                [data.relationship_type, data.type, data.rel].map((v) =>
                    v !== undefined ? normalizeLinkRelationship(v) : undefined
                ),
                ['relationship_type'],
                "Conflicting values provided for 'relationship_type', 'type', or 'rel'.",
                ctx
            )
        }
        if (data.path !== undefined) {
            addConflictIfDifferent(
                [coerceRelaxed(data.depth), coerceRelaxed(data.path)],
                ['depth'],
                "Conflicting values provided for 'depth' and 'path'.",
                ctx
            )
        }
        if (data.keep !== undefined) {
            addConflictIfDifferent(
                [coerceRelaxed(data.limit), coerceRelaxed(data.keep)],
                ['limit'],
                "Conflicting values provided for 'limit' and 'keep'.",
                ctx
            )
        }
        if (
            data.q !== undefined ||
            data.text !== undefined ||
            data.message !== undefined ||
            data.description !== undefined
        ) {
            const definedQueries = [data.q, data.text, data.message, data.description].filter(
                (v): v is string => v !== undefined
            )
            addConflictIfDifferent(definedQueries, ['tags'], 'Conflicting tag filter query aliases.', ctx)
            if (
                data.tags !== undefined &&
                definedQueries[0] !== undefined &&
                (data.tags.length !== 1 || data.tags[0] !== definedQueries[0])
            ) {
                ctx.addIssue({
                    code: 'custom',
                    path: ['tags'],
                    message: "Conflicting values provided for 'tags' and tag query alias.",
                })
            }
        }
    })
    .transform((raw) => {
        if (getRequestContext()?.agentHealing === false) return raw
        const { id, q, text, message, description, type, rel, path, keep, ...data } = raw
        let extractedTags = data.tags
        if (!extractedTags) {
            const queryVal = [q, text, message, description].find(
                (v): v is string => v !== undefined
            )
            if (queryVal !== undefined) extractedTags = [queryVal]
        }
        const rawLimit = data.limit ?? keep
        const numLimit = coerceRelaxed(rawLimit)
        const clampedLimit =
            numLimit === undefined
                ? 20
                : Number.isSafeInteger(numLimit) && numLimit >= 1
                  ? Math.min(numLimit, 500)
                  : numLimit
        const rawRel = data.relationship_type ?? type ?? rel
        return {
            ...data,
            entry_id: coerceCanonicalId(data.entry_id ?? id),
            relationship_type: rawRel !== undefined ? normalizeLinkRelationship(rawRel) : undefined,
            depth: coerceRelaxed(data.depth ?? path) ?? 2,
            project_number: coerceCanonicalId(data.project_number),
            limit: clampedLimit,
            tags: extractedTags,
            format: data.format?.trim().toLowerCase(),
            ...(data.source !== undefined ? { source: data.source.trim().toLowerCase() } : {}),
        }
    })

// Output Schemas

export const LinkEntriesOutputSchema = z
    .object({
        success: z.boolean().optional(),
        relationship: RelationshipOutputSchema.optional(),
        duplicate: z.boolean().optional().describe('True if relationship already existed'),
        message: z.string().optional().describe('Additional context about the operation'),
        error: z.string().optional(),
    })
    .extend(ErrorFieldsMixin.shape)

const VisualizationNodeSchema = z.object({
    id: z.union([z.number(), z.string()]),
    label: z.string(),
    group: z.string().optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
})

const VisualizationEdgeSchema = z.object({
    from: z.union([z.number(), z.string()]),
    to: z.union([z.number(), z.string()]),
    type: z.string(),
    label: z.string().optional(),
})

export const VisualizationOutputSchema = z
    .object({
        entry_count: z.number().optional(),
        relationship_count: z.number().optional(),
        root_entry: z.number().nullable().optional(),
        depth: z.number().optional(),
        mermaid: z.string().nullable().optional(),
        message: z.string().optional(),
        nodes: z.array(VisualizationNodeSchema).optional(),
        edges: z.array(VisualizationEdgeSchema).optional(),
        legend: z
            .object({
                blue: z.string(),
                orange: z.string(),
                arrows: z.record(z.string(), z.string()),
            })
            .optional(),
        success: z.boolean().optional(),
        error: z.string().optional(),
    })
    .extend(ErrorFieldsMixin.shape)
