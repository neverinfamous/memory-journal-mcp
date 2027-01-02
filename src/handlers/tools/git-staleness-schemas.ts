/**
 * Entry Staleness Check Schemas & Alias Conflict Guard (`check_entry_staleness`)
 * [BOUNDARY] Enforces mutually exclusive `entry_id`/`entry_ids`/`status_filter` and rejects conflicting aliases.
 */

import { z } from 'zod'
import { ValidationError } from '../../types/errors.js'
import { relaxedNumber, StrictWorkspaceIdSchema } from './schemas/constants-and-primitives.js'
import { getRequestContext } from '../../utils/request-context.js'
import { parseCanonicalPositiveInt } from '../../utils/safe-positive-int.js'
import { sameWorkspaceScope, type RegistryEntry } from '../../utils/workspace-registry-match.js'

const strictNonBlankString = (fieldName: string, maxLen: number): z.ZodString =>
    z
        .string()
        .min(1, `${fieldName} cannot be empty or whitespace.`)
        .max(maxLen)
        .refine((v) => v.trim().length > 0, {
            error: `${fieldName} cannot be empty or whitespace.`,
        })

const coercedPositiveInt = z.preprocess(
    (v) => (typeof v === 'string' ? (parseCanonicalPositiveInt(v) ?? v) : v),
    z.number().int().positive()
)

export const CheckEntryStalenessInputSchemaMcp = z
    .object({
        entry_id: relaxedNumber().optional().describe('The ID of the journal entry to check'),
        entryId: relaxedNumber()
            .optional()
            .describe('The ID of the journal entry to check (alias for entry_id)'),
        entry_ids: z
            .array(relaxedNumber())
            .max(25)
            .optional()
            .describe('Explicit batch of entry IDs to check (1-25; mutually exclusive with entry_id and status_filter).'),
        entryIds: z
            .array(relaxedNumber())
            .max(25)
            .optional()
            .describe('Alias for entry_ids (explicit batch of 1-25 entry IDs to check).'),
        status_filter: z
            .enum(['pending', 'stale', 'all'])
            .optional()
            .describe("Filter anchor statuses during workspace scans when entry_id/entry_ids are omitted ('pending' | 'stale' | 'all', default: 'all')."),
        statusFilter: z
            .enum(['pending', 'stale', 'all'])
            .optional()
            .describe('Alias for status_filter.'),
        workspace_id: z
            .string()
            .optional()
            .describe(
                'Workspace identifier (defaults to current project). Anti-Hallucination Hint: use workspace_id rather than repo.'
            ),
        workspaceId: z.string().optional().describe('Workspace identifier alias'),
        project_number: relaxedNumber().optional().describe('Numeric project identifier'),
        projectNumber: relaxedNumber().optional().describe('Numeric project identifier alias'),
        limit: relaxedNumber()
            .optional()
            .describe(
                'Maximum anchored entries per workspace to scan when entry_id/entry_ids are omitted (1-50; defaults to 20 single-workspace, 8 multi-workspace, capped at 20 per workspace on multi-workspace scans).'
            ),
        session_id: z
            .string()
            .optional()
            .describe(
                'Optional session filter (when explicitly passed without entry_id/entry_ids, limits recent-entry staleness scan to that session; not auto-inherited from top-level mj_execute_code session_id).'
            ),
        include_invalidated: z
            .boolean()
            .optional()
            .describe("Include anchors already marked 'invalidated' in the check (default: false)."),
        includeInvalidated: z
            .boolean()
            .optional()
            .describe(
                "Include anchors already marked 'invalidated' in the check (alias for include_invalidated)."
            ),
        include_downstream_impact: z
            .boolean()
            .optional()
            .describe(
                'Attach 1-hop active dependent entries (impacted_entries) when stale or invalidated entries are found (default: false).'
            ),
        includeDownstreamImpact: z
            .boolean()
            .optional()
            .describe(
                'Alias for include_downstream_impact (attach 1-hop active dependent entries when stale/invalidated entries are found).'
            ),
        transitions_only: z
            .boolean()
            .optional()
            .describe(
                'When true, omit unchanged anchor rows from results (always retaining status transitions and error rows) while still returning full summary counts (default: false).'
            ),
        transitionsOnly: z
            .boolean()
            .optional()
            .describe('Alias for transitions_only.'),
    })
    .strict()

const STALENESS_CAMEL_ALIASES = [
    'entryId',
    'entryIds',
    'statusFilter',
    'workspaceId',
    'projectNumber',
    'includeInvalidated',
    'includeDownstreamImpact',
    'transitionsOnly',
] as const

export const CheckEntryStalenessParseSchema = z
    .object({
        entry_id: coercedPositiveInt.optional(),
        entryId: coercedPositiveInt.optional(),
        entry_ids: z.array(coercedPositiveInt).min(1).max(25).optional(),
        entryIds: z.array(coercedPositiveInt).min(1).max(25).optional(),
        status_filter: z.enum(['pending', 'stale', 'all']).optional(),
        statusFilter: z.enum(['pending', 'stale', 'all']).optional(),
        workspace_id: StrictWorkspaceIdSchema.optional(),
        workspaceId: StrictWorkspaceIdSchema.optional(),
        project_number: coercedPositiveInt.optional(),
        projectNumber: coercedPositiveInt.optional(),
        session_id: strictNonBlankString('session_id', 255).optional(),
        include_invalidated: z.boolean().optional(),
        includeInvalidated: z.boolean().optional(),
        include_downstream_impact: z.boolean().optional(),
        includeDownstreamImpact: z.boolean().optional(),
        transitions_only: z.boolean().optional(),
        transitionsOnly: z.boolean().optional(),
        limit: z
            .preprocess(
                (v) => (typeof v === 'string' ? (parseCanonicalPositiveInt(v) ?? v) : v),
                z.number().int().positive().max(50)
            )
            .optional(),
    })
    .strict()
    .superRefine((d, ctx) => {
        if (getRequestContext()?.agentHealing !== false) return
        for (const key of STALENESS_CAMEL_ALIASES) {
            if (d[key] !== undefined) {
                ctx.addIssue({
                    code: 'custom',
                    path: [key],
                    message: `Alias '${key}' is disabled under --no-agent-healing.`,
                })
            }
        }
    })

function assertEqualIfBothDefined<T>(
    snakeVal: T | undefined,
    camelVal: T | undefined,
    snakeName: string,
    camelName: string
): void {
    if (snakeVal !== undefined && camelVal !== undefined && snakeVal !== camelVal) {
        throw new ValidationError(
            `Conflicting values provided for '${snakeName}' and '${camelName}'.`
        )
    }
}

export function assertNoStalenessAliasConflicts(
    parsed: z.infer<typeof CheckEntryStalenessParseSchema>,
    registry?: Record<string, RegistryEntry | undefined>
): void {
    assertEqualIfBothDefined(parsed.entry_id, parsed.entryId, 'entry_id', 'entryId')
    if (
        parsed.entry_ids !== undefined &&
        parsed.entryIds !== undefined &&
        (parsed.entry_ids.length !== parsed.entryIds.length ||
            parsed.entry_ids.some((id, idx) => id !== parsed.entryIds?.[idx]))
    ) {
        throw new ValidationError("Conflicting values provided for 'entry_ids' and 'entryIds'.")
    }
    const hasSingleId = parsed.entry_id !== undefined || parsed.entryId !== undefined
    const hasBatchIds = parsed.entry_ids !== undefined || parsed.entryIds !== undefined
    if (hasSingleId && hasBatchIds) {
        throw new ValidationError("Cannot specify both 'entry_id' and 'entry_ids' in the same call.")
    }
    assertEqualIfBothDefined(parsed.status_filter, parsed.statusFilter, 'status_filter', 'statusFilter')
    const resolvedStatusFilter = parsed.status_filter ?? parsed.statusFilter
    if (resolvedStatusFilter !== undefined && (hasSingleId || hasBatchIds)) {
        throw new ValidationError(
            "'status_filter' applies only to workspace scans when 'entry_id' and 'entry_ids' are omitted."
        )
    }
    assertEqualIfBothDefined(parsed.project_number, parsed.projectNumber, 'project_number', 'projectNumber')
    assertEqualIfBothDefined(parsed.include_invalidated, parsed.includeInvalidated, 'include_invalidated', 'includeInvalidated')
    assertEqualIfBothDefined(
        parsed.include_downstream_impact,
        parsed.includeDownstreamImpact,
        'include_downstream_impact',
        'includeDownstreamImpact'
    )
    assertEqualIfBothDefined(parsed.transitions_only, parsed.transitionsOnly, 'transitions_only', 'transitionsOnly')
    const wsA = parsed.workspace_id?.trim()
    const wsB = parsed.workspaceId?.trim()
    if (
        wsA !== undefined &&
        wsB !== undefined &&
        !(wsA === '*' && wsB === '*') &&
        (wsA === '*' || wsB === '*' || !sameWorkspaceScope(wsA, wsB, registry))
    ) {
        throw new ValidationError("Conflicting values provided for 'workspace_id' and 'workspaceId'.")
    }
}
