import { z } from 'zod'
import {
    RelationshipOutputSchema,
    relaxedNumber,
    coerceIntString,
    StrictProjectNumberSchema,
    StrictTagNameSchema,
    StrictWorkspaceIdSchema,
    relationshipTypeEnumError,
} from '../../schemas.js'
import { ErrorFieldsMixin } from '../../error-fields-mixin.js'
import {
    normalizeTeamLinkRelationshipType,
    preprocessTeamLinkEntries,
    preprocessTeamUnlinkEntries,
    preprocessTeamVisualizeRelationships,
} from './search-preprocessors.js'

const CANONICAL_REL_ENUM = [
    'evolves_from',
    'references',
    'implements',
    'clarifies',
    'response_to',
    'blocked_by',
    'resolved',
    'caused',
] as const

/** team_link_entries — strict */
export const TeamLinkEntriesSchema = z.preprocess(
    preprocessTeamLinkEntries,
    z
        .object({
            from_entry_id: z.preprocess(coerceIntString, z.number().int().positive()),
            to_entry_id: z.preprocess(coerceIntString, z.number().int().positive()),
            relationship_type: z.preprocess(
                normalizeTeamLinkRelationshipType,
                z
                    .enum(CANONICAL_REL_ENUM, { error: relationshipTypeEnumError })
                    .optional()
                    .default('references')
            ),
            description: z.string().max(2000).optional(),
            project_number: z.preprocess(coerceIntString, StrictProjectNumberSchema).optional(),
            workspace_id: StrictWorkspaceIdSchema.optional(),
            session_id: z.string().max(255).optional(),
        })
        .strict()
)

/** team_link_entries — relaxed */
export const TeamLinkEntriesSchemaMcp = z.preprocess(
    preprocessTeamLinkEntries,
    z.object({
        from_entry_id: relaxedNumber().optional().describe('Source entry ID'),
        to_entry_id: relaxedNumber().optional().describe('Target entry ID'),
        from: relaxedNumber().optional().describe('Alias for from_entry_id'),
        to: relaxedNumber().optional().describe('Alias for to_entry_id'),
        from_id: relaxedNumber().optional().describe('Alias for from_entry_id'),
        to_id: relaxedNumber().optional().describe('Alias for to_entry_id'),
        source_id: relaxedNumber().optional().describe('Alias for from_entry_id'),
        target_id: relaxedNumber().optional().describe('Alias for to_entry_id'),
        relationship_type: z
            .string()
            .optional()
            .describe(
                'Type of relationship (evolves_from, references, implements, clarifies, response_to, blocked_by, resolved, caused)'
            ),
        type: z.string().optional().describe('Alias for relationship_type'),
        rel: z.string().optional().describe('Alias for relationship_type'),
        description: z.string().optional().describe('Optional context describing the relationship'),
        message: z.string().optional().describe('Alias for description'),
        text: z.string().optional().describe('Alias for description'),
        project_number: relaxedNumber().optional().describe('Numeric project ID'),
        workspace_id: z
            .string()
            .optional()
            .describe(
                'Optional workspace isolation identifier (e.g. "alpha"). Do not use numeric project IDs or "workspace" as the key.'
            ),
        session_id: z
            .string()
            .optional()
            .describe('Optional agent session ID accepted for schema/interceptor parity (does not isolate operations)'),
    // [INVARIANT] Preserve unknown/conflicting alias keys so strict handler parsing fails closed.
    }).loose()
)

/** team_unlink_entries — strict */
export const TeamUnlinkEntriesSchema = z.preprocess(
    preprocessTeamUnlinkEntries,
    z
        .object({
            from_entry_id: z.preprocess(coerceIntString, z.number().int().positive()),
            to_entry_id: z.preprocess(coerceIntString, z.number().int().positive()),
            relationship_type: z.preprocess(
                normalizeTeamLinkRelationshipType,
                z.enum(CANONICAL_REL_ENUM, { error: relationshipTypeEnumError }).optional()
            ),
            project_number: z.preprocess(coerceIntString, StrictProjectNumberSchema).optional(),
            workspace_id: StrictWorkspaceIdSchema.optional(),
            session_id: z.string().max(255).optional(),
        })
        .strict()
)

/** team_unlink_entries — relaxed */
export const TeamUnlinkEntriesSchemaMcp = z.preprocess(
    preprocessTeamUnlinkEntries,
    z.object({
        from_entry_id: relaxedNumber().optional().describe('Source entry ID'),
        to_entry_id: relaxedNumber().optional().describe('Target entry ID'),
        from: relaxedNumber().optional().describe('Alias for from_entry_id'),
        to: relaxedNumber().optional().describe('Alias for to_entry_id'),
        from_id: relaxedNumber().optional().describe('Alias for from_entry_id'),
        to_id: relaxedNumber().optional().describe('Alias for to_entry_id'),
        source_id: relaxedNumber().optional().describe('Alias for from_entry_id'),
        target_id: relaxedNumber().optional().describe('Alias for to_entry_id'),
        relationship_type: z
            .string()
            .optional()
            .describe(
                'Optional relationship type to remove (evolves_from, references, implements, clarifies, response_to, blocked_by, resolved, caused). When omitted, removes all directed edges from from_entry_id to to_entry_id.'
            ),
        type: z.string().optional().describe('Alias for relationship_type'),
        rel: z.string().optional().describe('Alias for relationship_type'),
        project_number: relaxedNumber().optional().describe('Numeric project ID'),
        workspace_id: z
            .string()
            .optional()
            .describe(
                'Optional workspace isolation identifier (e.g. "alpha"). Do not use numeric project IDs or "workspace" as the key.'
            ),
        session_id: z
            .string()
            .optional()
            .describe('Optional agent session ID accepted for schema/interceptor parity (does not isolate operations)'),
    // [INVARIANT] Preserve unknown/conflicting alias keys so strict handler parsing fails closed.
    }).loose()
)

/** team_visualize_relationships — strict */
export const TeamVisualizeRelationshipsSchema = z.preprocess(
    preprocessTeamVisualizeRelationships,
    z
        .object({
            entry_id: z.preprocess(coerceIntString, z.number().int().positive()).optional(),
            tag: StrictTagNameSchema.optional(),
            relationship_type: z.preprocess(
                normalizeTeamLinkRelationshipType,
                z.enum(CANONICAL_REL_ENUM, { error: relationshipTypeEnumError }).optional()
            ),
            depth: z.preprocess(coerceIntString, z.number().int().min(1).max(5)).optional().default(2),
            limit: z.preprocess(coerceIntString, z.number().int().min(1).max(500)).optional(),
            include_content: z.boolean().optional().default(true),
            format: z.enum(['mermaid', 'edges', 'both']).optional().default('both'),
            project_number: z.preprocess(coerceIntString, StrictProjectNumberSchema).optional(),
            workspace_id: StrictWorkspaceIdSchema.optional().describe(
                'Optional workspace isolation identifier (e.g. "alpha"). Do not use numeric project IDs or "workspace" as the key.'
            ),
            session_id: z.string().max(255).optional(),
        })
        .strict()
)

/** team_visualize_relationships — relaxed */
export const TeamVisualizeRelationshipsSchemaMcp = z.object({
    entry_id: relaxedNumber().optional().describe('Root entry ID to traverse relationships from'),
    tag: z.string().optional().describe('Filter visualization to entries containing this tag'),
    relationship_type: z
        .string()
        .optional()
        .describe('Filter to show/traverse only this relationship type (e.g., blocked_by, implements)'),
    type: z.string().optional().describe('Alias for relationship_type'),
    rel: z.string().optional().describe('Alias for relationship_type'),
    depth: relaxedNumber().optional().describe('Traversal depth when entry_id is provided (1-5, default: 2)'),
    limit: relaxedNumber()
        .optional()
        .describe(
            'Maximum entries to include (1-500). Defaults when omitted: 20 for entry_id traversal or recent entries, 50 for tag. Values > 500 are clamped to 500.'
        ),
    include_content: z
        .boolean()
        .optional()
        .describe('Include entry content preview in node labels (default true; pass false for compact #id labels)'),
    format: z
        .string()
        .optional()
        .describe("Output shape: 'mermaid' (diagram only), 'edges' (nodes + edges arrays, no diagram), or 'both' (default)"),
    project_number: relaxedNumber().optional().describe('Project number to scope the team query to'),
    workspace_id: z
        .string()
        .optional()
        .describe(
            'Optional workspace isolation identifier (e.g. "alpha"). Do not use numeric project IDs or "workspace" as the key.'
        ),
    session_id: z
        .string()
        .optional()
        .describe('Optional agent session ID accepted for schema/interceptor parity (does not isolate operations)'),
})

export const TeamLinkEntriesOutputSchema = z
    .object({
        success: z.boolean().optional(),
        relationship: RelationshipOutputSchema.optional(),
        duplicate: z.boolean().optional().describe('True if relationship already existed'),
        message: z.string().optional(),
        error: z.string().optional(),
    })
    .extend(ErrorFieldsMixin.shape)

export const TeamUnlinkEntriesOutputSchema = z
    .object({
        success: z.boolean().optional(),
        deleted: z.boolean().optional().describe('True if at least one relationship edge was deleted'),
        deleted_count: z.number().optional().describe('Number of relationship edges removed'),
        message: z.string().optional(),
        error: z.string().optional(),
    })
    .extend(ErrorFieldsMixin.shape)

const TeamVisualizeNodeSchema = z.object({
    id: z.union([z.number(), z.string()]),
    label: z.string(),
})

const TeamVisualizeEdgeSchema = z.object({
    from: z.union([z.number(), z.string()]),
    to: z.union([z.number(), z.string()]),
    type: z.string(),
})

export const TeamVisualizeOutputSchema = z
    .object({
        success: z.boolean().optional(),
        mermaid: z.string().optional(),
        nodeCount: z.number().optional(),
        edgeCount: z.number().optional(),
        nodes: z.array(TeamVisualizeNodeSchema).optional(),
        edges: z.array(TeamVisualizeEdgeSchema).optional(),
        error: z.string().optional(),
    })
    .extend(ErrorFieldsMixin.shape)
