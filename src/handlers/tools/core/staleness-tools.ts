import { z } from 'zod'
import type { ToolDefinition, ToolContext } from '../../../types/index.js'
import { formatHandlerError } from '../../../utils/error-helpers.js'
import { ErrorFieldsMixin } from '../error-fields-mixin.js'
import { coerceIntString, MAX_QUERY_LIMIT, relaxedNumber, StrictProjectNumberSchema, StrictWorkspaceIdSchema } from '../schemas.js'
import { coerceAnchorStatusAlias } from '../schemas/hallucination-healer-fields.js'
import { activeProjectRegistry, alignedProjectFilter } from '../../../utils/write-scope.js'
import { isRecord } from '../../../utils/type-guards.js'
import { getRequestContext } from '../../../utils/request-context.js'
import { resolveWriteWorkspaceId } from '../write-workspace.js'

export { prefetchBatchCommitFiles, resolveEntryAnchors } from './entry-anchors.js'

function parsePositiveAnchorId(rawVal: unknown): number | undefined {
    if (typeof rawVal === 'number') {
        return Number.isSafeInteger(rawVal) && rawVal > 0 ? rawVal : undefined
    }
    if (typeof rawVal === 'string') {
        const trimmed = rawVal.trim()
        if (/^[1-9]\d*$/.test(trimmed)) {
            const parsed = Number(trimmed)
            return Number.isSafeInteger(parsed) && String(parsed) === trimmed ? parsed : undefined
        }
    }
    return undefined
}

const CANONICAL_ANCHOR_STATUSES = new Set([
    'pending',
    'valid',
    'stale',
    'invalidated',
    'unresolvable',
])

function isCanonicalAnchorUpdateItem(rawItem: unknown): boolean {
    if (!isRecord(rawItem)) return true
    if (rawItem['anchor_id'] !== undefined || rawItem['anchorId'] !== undefined) return false
    const idVal = rawItem['id']
    if (typeof idVal !== 'number' || !Number.isSafeInteger(idVal) || idVal <= 0) return false
    const statusVal = rawItem['status']
    return typeof statusVal === 'string' && CANONICAL_ANCHOR_STATUSES.has(statusVal)
}

function normalizeAnchorUpdateItem(rawItem: unknown): unknown {
    if (!isRecord(rawItem)) {
        return rawItem
    }
    const item: Record<string, unknown> = { ...rawItem }
    // [INVARIANT] Only anchor-ID aliases map to entry_anchors.id. entry_id/entryId are
    // journal entry IDs and are left unmapped so the schema rejects them (missing `id`).
    const idKeys = ['id', 'anchor_id', 'anchorId'] as const
    let defCount = 0
    let firstKey: (typeof idKeys)[number] | undefined
    let firstNum: number | undefined
    let allValidAndEqual = true
    for (const k of idKeys) {
        const rawVal = item[k]
        if (rawVal === undefined) continue
        defCount++
        firstKey ??= k
        const parsedNum = parsePositiveAnchorId(rawVal)
        if (parsedNum === undefined) {
            allValidAndEqual = false
        } else if (firstNum === undefined) {
            firstNum = parsedNum
        } else if (parsedNum !== firstNum) {
            allValidAndEqual = false
        }
    }
    if (defCount > 0 && allValidAndEqual && firstNum !== undefined) {
        item['id'] = firstNum
        delete item['anchor_id']
        delete item['anchorId']
    } else if (item['id'] === undefined && defCount === 1 && firstKey !== undefined && firstKey !== 'id') {
        item['id'] = item[firstKey]
        delete item['anchor_id']
        delete item['anchorId']
    }
    const mappedStatus = coerceAnchorStatusAlias(item['status'])
    if (mappedStatus !== undefined) {
        item['status'] = mappedStatus
    }
    return item
}

function preprocessMarkAnchorsStale(val: unknown): unknown {
    if (getRequestContext()?.agentHealing === false) return val
    if (!isRecord(val)) return val
    const needsAnchorsAlias = val['updates'] === undefined && Array.isArray(val['anchors'])
    if (!needsAnchorsAlias && Array.isArray(val['updates'])) {
        let allCanonical = true
        for (const item of val['updates']) {
            if (!isCanonicalAnchorUpdateItem(item)) {
                allCanonical = false
                break
            }
        }
        if (allCanonical) return val
    }
    const obj: Record<string, unknown> = { ...val }
    if (needsAnchorsAlias) {
        obj['updates'] = obj['anchors']
        delete obj['anchors']
    }
    if (Array.isArray(obj['updates'])) {
        obj['updates'] = obj['updates'].map(normalizeAnchorUpdateItem)
    }
    return obj
}

export const MarkAnchorsStaleSchema = z.preprocess(
    preprocessMarkAnchorsStale,
    z
        .object({
            updates: z
                .array(
                    z.object({
                        id: z.preprocess(coerceIntString, z.number().int().positive()),
                        status: z.enum(['pending', 'valid', 'stale', 'invalidated', 'unresolvable']),
                    }).strict()
                )
                .min(1)
                .max(MAX_QUERY_LIMIT),
            workspace_id: StrictWorkspaceIdSchema.optional(),
            project_number: StrictProjectNumberSchema.optional(),
        })
        .strict()
)

export const MarkAnchorsStaleSchemaMcp = z.preprocess(
    preprocessMarkAnchorsStale,
    z.object({
        updates: z
            .array(
                z
                    .object({
                        id: relaxedNumber()
                            .optional()
                            .describe('Numeric entry_anchors.id (not entry_id)'),
                        status: z
                            .string()
                            .optional()
                            .describe(
                                'New anchor status: "pending", "valid", "stale", "invalidated", or "unresolvable"'
                            ),
                    })
                    .loose()
            )
            .optional()
            .describe('Array of anchor updates ({ id, status }). Must contain 1 to 500 items.'),
        workspace_id: z
            .string()
            .optional()
            .describe(
                'Optional workspace isolation identifier (e.g. "alpha"). Do not use numeric project IDs or "workspace" as the key.'
            ),
        project_number: relaxedNumber()
            .optional()
            .describe('Optional numeric project ID to scope the anchor update'),
    })
)

const DownstreamImpactItemSchema = z.object({
    entry_id: z.number(),
    relationship_type: z.string(),
    source_entry_id: z.number(),
})

export const MarkAnchorsStaleOutputSchema = z
    .object({
        success: z.boolean().optional(),
        updated_count: z.number().optional(),
        not_found_ids: z.array(z.number()).optional(),
        impacted_entries: z.array(DownstreamImpactItemSchema).optional(),
    })
    .extend(ErrorFieldsMixin.shape)

export function getStalenessTools(context: ToolContext): ToolDefinition[] {
    const { db } = context

    return [
        {
            name: 'mark_anchors_stale',
            title: 'Mark Anchors Stale',
            description:
                'Update the status of multiple anchors (e.g. to valid, stale, or invalidated; setting status to "valid" stamps reviewed_at as the baseline for future staleness checks).',
            group: 'core',
            inputSchema: MarkAnchorsStaleSchemaMcp,
            outputSchema: MarkAnchorsStaleOutputSchema,
            annotations: {
                readOnlyHint: false,
                destructiveHint: false,
                idempotentHint: true,
                openWorldHint: false,
            },
            handler: (params: unknown) => {
                try {
                    const input = MarkAnchorsStaleSchema.parse(params ?? {})
                    const wsId = resolveWriteWorkspaceId(
                        input.workspace_id,
                        input.project_number,
                        context.config
                    )
                    const scopedProject = alignedProjectFilter(
                        wsId,
                        input.project_number,
                        activeProjectRegistry(context.config?.projectRegistry, context.config)
                    )

                    let updatedCount = 0
                    const missingIds: number[] = []
                    const invalidatedAnchorIds: number[] = []
                    db.executeInTransaction(() => {
                        for (const update of input.updates) {
                            if (db.updateAnchorStatus(update.id, update.status, wsId, scopedProject)) {
                                updatedCount++
                                if (update.status === 'invalidated') {
                                    invalidatedAnchorIds.push(update.id)
                                }
                            } else {
                                missingIds.push(update.id)
                            }
                        }
                    })

                    if (updatedCount === 0) {
                        return {
                            success: false,
                            error: 'No anchors were updated',
                            code: 'RESOURCE_NOT_FOUND',
                            category: 'resource',
                            suggestion: 'Verify the entry IDs and workspace_id/project_number, then retry.',
                            recoverable: true,
                            updated_count: 0,
                            ...(missingIds.length > 0 ? { not_found_ids: missingIds } : {}),
                        }
                    }

                    const sourceEntryIds =
                        invalidatedAnchorIds.length > 0 &&
                        typeof db.getEntryIdsByAnchorIds === 'function'
                            ? db.getEntryIdsByAnchorIds(invalidatedAnchorIds, wsId)
                            : []
                    const impactedEntries =
                        sourceEntryIds.length > 0 && typeof db.getDownstreamImpact === 'function'
                            ? db.getDownstreamImpact(sourceEntryIds, wsId, 10)
                            : []

                    return {
                        success: true,
                        updated_count: updatedCount,
                        ...(missingIds.length > 0 ? { not_found_ids: missingIds } : {}),
                        ...(impactedEntries.length > 0 ? { impacted_entries: impactedEntries } : {}),
                    }
                } catch (err) {
                    return formatHandlerError(err)
                }
            },
        }
    ]
}
