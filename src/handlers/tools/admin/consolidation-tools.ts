/**
 * Admin read-only NREM consolidation planner tool (`get_consolidation_plan`).
 */

import { z } from 'zod'
import type { ToolDefinition, ToolContext } from '../../../types/index.js'
import type { ConsolidationPlanResult } from '../../../database/sqlite-adapter/consolidation-plan.js'
import { QueryError, ValidationError } from '../../../types/errors.js'
import { formatHandlerError } from '../../../utils/error-helpers.js'
import { READ_ONLY_SENSITIVE } from '../../../utils/annotations.js'
import { parseCanonicalPositiveInt } from '../../../utils/safe-positive-int.js'
import { fenceNonCanonicalRefOrKey } from '../../../utils/security-utils.js'
import { createNullProtoRecord } from '../../../utils/type-guards.js'
import { resolveEffectiveProjectRegistry } from '../../../utils/workspace-resolver.js'
import { relaxedNumber } from '../schemas/constants-and-primitives.js'
import { ErrorFieldsMixin } from '../error-fields-mixin.js'
import { AuditLedgerHealthSchema } from './schemas/project-and-ops-schemas.js'

const coercedBoundedInt = (max: number): z.ZodType<number> =>
    z.preprocess(
        (v) => (typeof v === 'string' ? (parseCanonicalPositiveInt(v) ?? v) : v),
        z.number().int().positive().max(max)
    )

export const GetConsolidationPlanSchemaMcp = z
    .object({
        workspace_id: z
            .string()
            .max(255)
            .optional()
            .describe("Target workspace identifier (default: '*' for all workspaces)."),
        older_than_days: relaxedNumber()
            .optional()
            .describe('Minimum age in days for episodic compaction candidates (1..365, default: 14).'),
        orphan_window_days: relaxedNumber()
            .optional()
            .describe('Lookback window in days for unlinked recent orphans (1..90, default: 14).'),
        sample_limit: relaxedNumber()
            .optional()
            .describe('Maximum sample IDs returned per category/workspace (1..50, default: 20).'),
    })
    .partial()
    .loose()

export const GetConsolidationPlanSchema = z
    .object({
        workspace_id: z
            .string()
            .min(1)
            .max(255)
            .refine((v) => v.trim() !== '', { error: 'workspace_id cannot be empty or whitespace.' })
            .optional(),
        older_than_days: coercedBoundedInt(365).optional(),
        orphan_window_days: coercedBoundedInt(90).optional(),
        sample_limit: coercedBoundedInt(50).optional(),
    })
    .strict()

const WorkspaceBacklogSchema = z.object({
    workspaceId: z.string(),
    count: z.number(),
    sampleIds: z.array(z.number()),
})

export const GetConsolidationPlanOutputSchema = z
    .object({
        success: z.boolean().optional(),
        workspaceId: z.string().optional(),
        activeEntryCount: z.number().optional(),
        scopeMismatches: z
            .object({
                count: z.number(),
                sample: z.array(
                    z.object({
                        id: z.number(),
                        workspaceId: z.string(),
                        projectNumber: z.number().nullable(),
                        expectedProjectNumber: z.number().nullable(),
                    })
                ),
            })
            .optional(),
        nonPrimaryTypes: z
            .object({
                count: z.number(),
                byType: z.record(z.string(), z.number()),
                sample: z.array(
                    z.object({
                        id: z.number(),
                        workspaceId: z.string(),
                        entryType: z.string(),
                    })
                ),
            })
            .optional(),
        failedNonZeroTrust: z
            .object({
                count: z.number(),
                sample: z.array(
                    z.object({
                        id: z.number(),
                        workspaceId: z.string(),
                        trustScore: z.number(),
                    })
                ),
            })
            .optional(),
        compactionBacklog: z
            .object({
                olderThanDays: z.number(),
                totalCandidates: z.number(),
                eligibleWorkspaces: z.number(),
                byWorkspace: z.array(WorkspaceBacklogSchema),
            })
            .optional(),
        recentOrphans: z
            .object({
                windowDays: z.number(),
                totalOrphans: z.number(),
                byWorkspace: z.array(WorkspaceBacklogSchema),
            })
            .optional(),
        synonymTagGroups: z
            .object({
                totalGroups: z.number(),
                groups: z.array(
                    z.object({
                        normalized: z.string(),
                        tags: z.array(z.object({ name: z.string(), usageCount: z.number() })),
                    })
                ),
            })
            .optional(),
        anchorBacklog: z
            .object({
                totalPending: z.number(),
                totalStale: z.number(),
                byWorkspace: z.array(
                    z.object({
                        workspaceId: z.string(),
                        pendingCount: z.number(),
                        staleCount: z.number(),
                    })
                ),
            })
            .optional(),
        auditLedgerHealth: AuditLedgerHealthSchema.optional(),
        error: z.string().optional(),
    })
    .extend(ErrorFieldsMixin.shape)

// [BOUNDARY] Nonce-fences all DB-derived strings before egress; `nonPrimaryTypes.byType` uses a null-prototype map summing counts if keys collapse.
function fenceConsolidationPlan(plan: ConsolidationPlanResult): ConsolidationPlanResult {
    const fencedByType = createNullProtoRecord<number>()
    for (const [entryType, count] of Object.entries(plan.nonPrimaryTypes.byType)) {
        const fencedKey = fenceNonCanonicalRefOrKey(entryType, true)
        fencedByType[fencedKey] = (fencedByType[fencedKey] ?? 0) + count
    }
    return {
        ...plan,
        workspaceId: plan.workspaceId === '*' ? '*' : fenceNonCanonicalRefOrKey(plan.workspaceId),
        scopeMismatches: {
            count: plan.scopeMismatches.count,
            sample: plan.scopeMismatches.sample.map((s) => ({
                ...s,
                workspaceId: fenceNonCanonicalRefOrKey(s.workspaceId),
            })),
        },
        nonPrimaryTypes: {
            count: plan.nonPrimaryTypes.count,
            byType: fencedByType,
            sample: plan.nonPrimaryTypes.sample.map((s) => ({
                ...s,
                workspaceId: fenceNonCanonicalRefOrKey(s.workspaceId),
                entryType: fenceNonCanonicalRefOrKey(s.entryType, true),
            })),
        },
        failedNonZeroTrust: {
            count: plan.failedNonZeroTrust.count,
            sample: plan.failedNonZeroTrust.sample.map((s) => ({
                ...s,
                workspaceId: fenceNonCanonicalRefOrKey(s.workspaceId),
            })),
        },
        compactionBacklog: {
            ...plan.compactionBacklog,
            byWorkspace: plan.compactionBacklog.byWorkspace.map((w) => ({
                ...w,
                workspaceId: fenceNonCanonicalRefOrKey(w.workspaceId),
            })),
        },
        recentOrphans: {
            ...plan.recentOrphans,
            byWorkspace: plan.recentOrphans.byWorkspace.map((w) => ({
                ...w,
                workspaceId: fenceNonCanonicalRefOrKey(w.workspaceId),
            })),
        },
        synonymTagGroups: {
            totalGroups: plan.synonymTagGroups.totalGroups,
            groups: plan.synonymTagGroups.groups.map((g) => ({
                normalized: fenceNonCanonicalRefOrKey(g.normalized, true),
                tags: g.tags.map((t) => ({
                    name: fenceNonCanonicalRefOrKey(t.name, true),
                    usageCount: t.usageCount,
                })),
            })),
        },
        anchorBacklog: {
            ...plan.anchorBacklog,
            byWorkspace: plan.anchorBacklog.byWorkspace.map((w) => ({
                ...w,
                workspaceId: fenceNonCanonicalRefOrKey(w.workspaceId),
            })),
        },
    }
}

function executeGetConsolidationPlan(
    params: unknown,
    context: ToolContext
): Record<string, unknown> {
    const parsed = GetConsolidationPlanSchema.parse(params ?? {})
    const rawWs = parsed.workspace_id?.trim()
    if (parsed.workspace_id !== undefined && rawWs === '') {
        throw new ValidationError('workspace_id cannot be empty or whitespace.')
    }
    if (typeof context.db.getConsolidationPlan !== 'function') {
        throw new QueryError('getConsolidationPlan is not supported by this database adapter.')
    }
    const effectiveRegistry = resolveEffectiveProjectRegistry(
        context.config?.projectRegistry,
        context.config?.runtime,
        context.config?.allowedIoRoots
    )
    const plan = context.db.getConsolidationPlan({
        workspaceId: rawWs ?? '*',
        ...(parsed.older_than_days !== undefined ? { olderThanDays: parsed.older_than_days } : {}),
        ...(parsed.orphan_window_days !== undefined ? { orphanWindowDays: parsed.orphan_window_days } : {}),
        ...(parsed.sample_limit !== undefined ? { sampleLimit: parsed.sample_limit } : {}),
        ...(effectiveRegistry !== undefined ? { projectRegistry: effectiveRegistry } : {}),
    })
    return {
        success: true,
        ...fenceConsolidationPlan(plan),
    }
}

export function getConsolidationTools(context: ToolContext): ToolDefinition[] {
    return [
        {
            name: 'get_consolidation_plan',
            title: 'Get Consolidation Plan',
            description:
                'Run a deterministic, read-only SQLite scan returning scope mismatches, non-primary entry types, failed non-zero trust rows, >14d compaction backlogs (compactionBacklog.byWorkspace[].sampleIds), recent 14d orphans, synonym tag clusters, pending/stale anchor backlogs by workspace, and audit_runs ledger anomalies.',
            group: 'admin',
            inputSchema: GetConsolidationPlanSchemaMcp,
            outputSchema: GetConsolidationPlanOutputSchema,
            annotations: READ_ONLY_SENSITIVE,
            handler: (params?: unknown) => {
                try {
                    return executeGetConsolidationPlan(params, context)
                } catch (err) {
                    return formatHandlerError(err)
                }
            },
        },
    ]
}
