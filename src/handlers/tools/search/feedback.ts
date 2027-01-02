import { z } from 'zod'
import type { ToolContext, ToolDefinition } from '../../../types/index.js'
import { PermissionError, ResourceNotFoundError, ValidationError } from '../../../types/errors.js'
import { WRITE } from '../../../utils/annotations.js'
import { formatHandlerError } from '../../../utils/error-helpers.js'
import { logger } from '../../../utils/logger.js'
import { getRequestContext } from '../../../utils/request-context.js'
import { sanitizeErrorForLogging } from '../../../utils/security-utils.js'
import { isRecord } from '../../../utils/type-guards.js'
import {
    findCanonicalRegistryKey,
    resolveEffectiveProjectRegistry,
    resolveProjectContext,
} from '../../../utils/workspace-resolver.js'
import { pairStoredScope } from '../../../utils/write-scope.js'
import { SDK_PREPROCESSED_ARGS } from '../../../server/mcp-server/tool-registration/healed-args-marker.js'
import { ErrorFieldsMixin } from '../error-fields-mixin.js'
import {
    coerceIntString,
    relaxedNumber,
    StrictProjectNumberSchema,
    StrictWorkspaceIdSchema,
} from '../schemas.js'
import { probeMatchingTeamEntries } from './helpers.js'

const QUERY_ID_HEX_RE = /^[a-f0-9]{16}$/
const CONTROL_CHAR_RE = /[\p{Cc}\u2028\u2029]/u
const MAX_FEEDBACK_BATCH_IDS = 50
const MAX_FEEDBACK_REASON_CHARS = 500

/**
 * [INTENT] Compute a deterministic, zero-memory 16-hex recall correlation ID (dual 32-bit
 * FNV-1a-style hash over UTF-16 code units: standard `h1` plus position-mixed `h2`) from
 * `(workspaceId, normalizedQuery, effectiveMode)` for stateless HTTP (`--stateless`) feedback.
 * [INVARIANT] Intentionally non-cryptographic (recall correlation only — never use for auth,
 * passwords, or integrity). Avoids `node:crypto` and `BigInt` to prevent CodeQL false positives.
 */
export function computeStatelessQueryId(wsId: string, query: string, mode: string): string {
    const input = `${wsId}\0${query.trim().replace(/\s+/g, ' ').toLowerCase()}\0${mode}`
    let h1 = 0x811c9dc5
    let h2 = 0x050c5d1f
    for (let i = 0; i < input.length; i++) {
        const code = input.charCodeAt(i)
        h1 = Math.imul(h1 ^ code, 0x01000193) >>> 0
        h2 = Math.imul(h2 ^ (code + i), 0x01000193) >>> 0
    }
    return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0')
}

function preprocessRecordSearchFeedback(val: unknown): unknown {
    if (!isRecord(val)) return val
    if (SDK_PREPROCESSED_ARGS.has(val)) return val

    const healingEnabled = getRequestContext()?.agentHealing !== false
    const hasEntryIds = Object.hasOwn(val, 'entry_ids') && val['entry_ids'] !== undefined
    const hasEntryId = Object.hasOwn(val, 'entry_id') && val['entry_id'] !== undefined
    const rawSource = Object.hasOwn(val, 'source') ? val['source'] : undefined
    const normSource =
        healingEnabled && typeof rawSource === 'string'
            ? rawSource.trim().toLowerCase()
            : undefined
    const needsSourceNorm = normSource !== undefined && normSource !== rawSource
    // [INVARIANT] Promote documented scalar `entry_id` -> `entry_ids: [entry_id]` unconditionally
    // when `entry_ids` is absent; preserve conflicting `{ entry_id, entry_ids }` so strict Zod fails closed.
    const canPromoteSingleEntryId = !hasEntryIds && hasEntryId && !Array.isArray(val['entry_id'])
    const canWrapScalarEntryIds =
        healingEnabled && hasEntryIds && !hasEntryId && !Array.isArray(val['entry_ids'])

    if (!canPromoteSingleEntryId && !canWrapScalarEntryIds && !needsSourceNorm) return val

    if (canPromoteSingleEntryId) {
        const { entry_id: singleId, ...rest } = val
        return {
            ...rest,
            entry_ids: [singleId],
            ...(needsSourceNorm ? { source: normSource } : {}),
        }
    }
    return {
        ...val,
        ...(canWrapScalarEntryIds ? { entry_ids: [val['entry_ids']] } : {}),
        ...(needsSourceNorm ? { source: normSource } : {}),
    }
}

export const RecordSearchFeedbackSchema = z.preprocess(
    preprocessRecordSearchFeedback,
    z
        .object({
            entry_ids: z
                .array(z.preprocess(coerceIntString, z.number().int().positive()))
                .min(1, 'entry_ids must contain at least 1 entry ID.')
                .max(
                    MAX_FEEDBACK_BATCH_IDS,
                    `entry_ids cannot exceed ${String(MAX_FEEDBACK_BATCH_IDS)} entry IDs per call.`
                ),
            useful: z.boolean().optional(),
            reset: z.boolean().optional(),
            query_id: z
                .string()
                .max(128, 'query_id cannot exceed 128 characters.')
                .trim()
                .regex(QUERY_ID_HEX_RE, {
                    error: 'query_id must be a 16-character lowercase hex string returned by search_entries or semantic_search.',
                })
                .optional(),
            // [INTENT] `reason` is validated at ingress for `AuditInterceptor` JSONL write-audit telemetry
            // and structured debug diagnostics; intentionally omitted from SQLite `entry_feedback` storage.
            reason: z
                .string()
                .max(
                    MAX_FEEDBACK_REASON_CHARS,
                    `reason cannot exceed ${String(MAX_FEEDBACK_REASON_CHARS)} characters.`
                )
                .refine((s) => !CONTROL_CHAR_RE.test(s), {
                    error: 'reason must not contain control characters.',
                })
                .trim()
                .min(1, 'reason cannot be blank when provided.')
                .optional(),
            source: z.enum(['personal', 'team']).optional(),
            workspace_id: StrictWorkspaceIdSchema.optional(),
            project_number: z.preprocess(coerceIntString, StrictProjectNumberSchema).optional(),
        })
        .strict()
        .superRefine((data, ctx) => {
            if (data.reset === true && data.useful !== undefined) {
                ctx.addIssue({
                    code: 'custom',
                    path: ['reset'],
                    message: "Cannot combine 'reset: true' with 'useful'. Pass either boolean 'useful' or 'reset: true'.",
                })
            } else if (data.reset === false && data.useful === undefined) {
                ctx.addIssue({
                    code: 'custom',
                    path: ['useful'],
                    message: "Provide boolean 'useful' when recording recall feedback, or 'reset: true' to clear feedback.",
                })
            } else if (data.reset === undefined && data.useful === undefined) {
                ctx.addIssue({
                    code: 'custom',
                    path: ['useful'],
                    message: "Either boolean 'useful' (true/false) or 'reset: true' is required.",
                })
            }
        })
)

// [BOUNDARY] Relaxed MCP SDK schema omits `.default()` on canonical keys and promotes aliases pre-parse in `preprocessRecordSearchFeedback` so defaults never clobber explicit arguments.
export const RecordSearchFeedbackSchemaMcp = z.preprocess(
    preprocessRecordSearchFeedback,
    z
        .object({
            entry_ids: z
                .array(relaxedNumber())
                .optional()
                .describe(
                    '1-50 Personal DB entry IDs to rate or reset (filter out hits where entry.source === "team" before calling).'
                ),
            entry_id: relaxedNumber()
                .optional()
                .describe('Optional single-entry convenience alias promoted to entry_ids when entry_ids is omitted.'),
            useful: z
                .boolean()
                .optional()
                .describe(
                    'Whether the recalled entries were useful (true) or noise/not useful (false). Mutually exclusive with reset: true.'
                ),
            reset: z
                .boolean()
                .optional()
                .describe(
                    'Set to true to clear accumulated recall feedback for entry_ids. Mutually exclusive with useful.'
                ),
            query_id: z
                .string()
                .optional()
                .describe(
                    'Optional 16-hex query_id returned by search_entries or semantic_search for recall correlation.'
                ),
            reason: z
                .string()
                .optional()
                .describe('Optional short audit note (<= 500 chars) explaining why results helped or missed.'),
            source: z
                .string()
                .optional()
                .describe(
                    "Target store ('personal' only; passing 'team' fails closed to prevent cross-store ID collisions)."
                ),
            workspace_id: z
                .string()
                .optional()
                .describe(
                    'Concrete workspace isolation identifier (e.g. "my-repo"). Wildcard "*" is not permitted.'
                ),
            project_number: relaxedNumber()
                .optional()
                .describe('Optional numeric project ID paired with workspace_id.'),
        })
        .strict()
)

const EntryFeedbackResultItemOutputSchema = z.object({
    entryId: z.number().optional(),
    usefulCount: z.number(),
    notUsefulCount: z.number(),
    netScore: z.number(),
    multiplier: z.number(),
    lastQueryId: z.string().nullable().optional(),
    lastFeedbackAt: z.string().optional(),
})

export const RecordSearchFeedbackOutputSchema = z
    .object({
        success: z.boolean().optional(),
        workspace_id: z.string().optional(),
        project_number: z.number().optional(),
        action: z.enum(['recorded', 'reset']).optional(),
        useful: z.boolean().optional(),
        recorded_count: z.number().optional(),
        reset_count: z.number().optional(),
        query_id: z.string().optional(),
        reason_recorded: z.boolean().optional(),
        entries: z.array(EntryFeedbackResultItemOutputSchema).optional(),
        error: z.string().optional(),
    })
    .extend(ErrorFieldsMixin.shape)

function resolveFeedbackWriteScope(
    input: z.infer<typeof RecordSearchFeedbackSchema>,
    context: ToolContext
): { workspaceId: string; projectNumber: number | undefined } {
    const rawWs = input.workspace_id?.trim()
    if (rawWs === '*') {
        throw new ValidationError(
            "record_search_feedback requires a concrete workspace_id ('*' is not permitted).",
            {
                suggestion: 'Pass the concrete workspace_id of the Personal DB entries being rated.',
            }
        )
    }
    const registry = resolveEffectiveProjectRegistry(
        context.config?.projectRegistry,
        context.config?.runtime,
        context.config?.allowedIoRoots
    )
    const resolved = resolveProjectContext(
        {
            ...(rawWs !== undefined && rawWs !== '' ? { workspace_id: rawWs } : {}),
            ...(input.project_number !== undefined ? { project_number: input.project_number } : {}),
        },
        context.config
    )
    const paired = pairStoredScope(
        resolved.workspaceId,
        input.project_number ?? resolved.projectNumber,
        registry
    )
    const finalWs = paired.workspaceId ?? resolved.workspaceId
    if (finalWs === '*' || finalWs.trim() === '') {
        throw new ValidationError(
            "record_search_feedback requires a concrete workspace_id ('*' is not permitted)."
        )
    }
    const canonicalKey =
        registry !== undefined ? findCanonicalRegistryKey(finalWs, registry) : undefined
    return {
        workspaceId: canonicalKey ?? finalWs,
        projectNumber: paired.projectNumber ?? undefined,
    }
}

export function executeRecordSearchFeedback(
    context: ToolContext,
    params: unknown
): Record<string, unknown> | ReturnType<typeof formatHandlerError> {
    let resolvedScope: { workspaceId: string; projectNumber: number | undefined } | undefined
    let parsedEntryIds: number[] | undefined
    try {
        const input = RecordSearchFeedbackSchema.parse(params ?? {})
        parsedEntryIds = input.entry_ids
        if (input.source === 'team') {
            throw new ValidationError(
                "record_search_feedback targets the Personal DB only (source: 'personal').",
                {
                    suggestion:
                        "Filter out team search results (`hits.filter((e) => e.source !== 'team')`) before recording recall feedback.",
                }
            )
        }
        if (typeof context.db.recordEntryFeedback !== 'function') {
            throw new ValidationError('Database adapter does not support recordEntryFeedback.')
        }

        resolvedScope = resolveFeedbackWriteScope(input, context)
        const outcome = context.db.recordEntryFeedback({
            entryIds: input.entry_ids,
            useful: input.useful,
            reset: input.reset,
            workspaceId: resolvedScope.workspaceId,
            projectNumber: resolvedScope.projectNumber,
            queryId: input.query_id,
        })
        if (input.reason !== undefined) {
            logger.debug('Recall feedback reason recorded', {
                module: 'SearchFeedback',
                workspaceId: resolvedScope.workspaceId,
                action: outcome.action,
                reason: sanitizeErrorForLogging(input.reason),
            })
        }

        return {
            success: true,
            workspace_id: resolvedScope.workspaceId,
            ...(resolvedScope.projectNumber !== undefined
                ? { project_number: resolvedScope.projectNumber }
                : {}),
            action: outcome.action,
            ...(input.useful !== undefined ? { useful: input.useful } : {}),
            recorded_count: outcome.recordedCount,
            reset_count: outcome.resetCount,
            ...(input.query_id !== undefined ? { query_id: input.query_id } : {}),
            ...(input.reason !== undefined ? { reason_recorded: true } : {}),
            entries: outcome.entries,
        }
    } catch (err) {
        if (err instanceof PermissionError) throw err
        if (
            err instanceof ResourceNotFoundError &&
            resolvedScope !== undefined &&
            parsedEntryIds !== undefined
        ) {
            const teamHits = probeMatchingTeamEntries(
                context,
                parsedEntryIds,
                resolvedScope.workspaceId,
                resolvedScope.projectNumber
            )
            if (teamHits.length > 0) {
                const hitLabel = teamHits.map((id) => `#${String(id)}`).join(', ')
                return formatHandlerError(
                    new ResourceNotFoundError(
                        'Personal journal entry',
                        hitLabel,
                        `No personal entry (${hitLabel}) was found in workspace '${resolvedScope.workspaceId}', but matching entry ID(s) exist in the Team DB (source: 'team'). Filter recall hits with hits.filter((e) => e.source !== 'team') before calling record_search_feedback.`
                    )
                )
            }
        }
        return formatHandlerError(err)
    }
}

export function getSearchFeedbackTools(context: ToolContext): ToolDefinition[] {
    return [
        {
            name: 'record_search_feedback',
            title: 'Record Search Feedback',
            description:
                'Record recall usefulness feedback (useful: true/false) or clear feedback (reset: true) for 1-50 Personal DB entries returned by search_entries or semantic_search, calibrating bounded [0.85, 1.15] importance modifiers.',
            group: 'search',
            inputSchema: RecordSearchFeedbackSchemaMcp,
            outputSchema: RecordSearchFeedbackOutputSchema,
            annotations: WRITE,
            handler: (params: unknown) => executeRecordSearchFeedback(context, params),
        },
    ]
}
