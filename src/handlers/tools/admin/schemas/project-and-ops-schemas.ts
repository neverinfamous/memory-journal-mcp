import { z } from 'zod'
import { PROJECT_KEY_CONTROL_CHAR_RE } from '../../../../utils/project-registry-guards.js'
import { coerceIntString, relaxedNumber, StrictWorkspaceIdSchema } from '../../schemas.js'
import { ErrorFieldsMixin } from '../../error-fields-mixin.js'
import { isRecord } from '../../../../utils/type-guards.js'
import { getRequestContext } from '../../../../utils/request-context.js'

function preprocessSearchAuditLog(val: unknown): unknown {
    if (getRequestContext()?.agentHealing === false) return val
    if (!isRecord(val)) return val
    const needsDateRange =
        val['date_range'] === undefined &&
        (val['start_date'] !== undefined || val['end_date'] !== undefined)
    const needsToolName =
        val['tool_name'] === undefined &&
        (typeof val['action'] === 'string' ||
            typeof val['query'] === 'string' ||
            typeof val['q'] === 'string' ||
            typeof val['tool'] === 'string')
    const needsStatus = typeof val['success'] === 'boolean' && val['status'] === undefined
    const needsUser = typeof val['target_user'] === 'string' && val['user'] === undefined
    if (!needsDateRange && !needsToolName && !needsStatus && !needsUser) return val

    const obj: Record<string, unknown> = { ...val }
    if (needsDateRange) {
        obj['date_range'] = {
            start: obj['start_date'],
            end: obj['end_date'],
        }
        delete obj['start_date']
        delete obj['end_date']
    }
    if (typeof obj['action'] === 'string' && obj['tool_name'] === undefined) {
        obj['tool_name'] = obj['action']
        delete obj['action']
    }
    if (typeof obj['query'] === 'string' && obj['tool_name'] === undefined) {
        obj['tool_name'] = obj['query']
        delete obj['query']
    }
    if (typeof obj['q'] === 'string' && obj['tool_name'] === undefined) {
        obj['tool_name'] = obj['q']
        delete obj['q']
    }
    if (typeof obj['tool'] === 'string' && obj['tool_name'] === undefined) {
        obj['tool_name'] = obj['tool']
        delete obj['tool']
    }
    if (needsStatus) {
        obj['status'] = obj['success']
        delete obj['success']
    }
    if (needsUser) {
        obj['user'] = obj['target_user']
        delete obj['target_user']
    }
    return obj
}

export const SearchAuditLogSchema = z.preprocess(
    preprocessSearchAuditLog,
    z
        .object({
            tool_name: z.string().max(255).optional(),
            user: z.string().max(255).optional(),
            date_range: z
                .object({
                    start: z.string().max(64).optional(),
                    end: z.string().max(64).optional(),
                })
                .strict()
                .optional(),
            status: z.boolean().optional(),
            category: z.enum(['read', 'write', 'admin', 'team', 'audit']).optional(),
            limit: z.preprocess(coerceIntString, z.number().int().min(1).max(1000)).optional().default(100),
            project_number: z.preprocess(coerceIntString, z.number().int().positive()).optional(),
            workspace_id: StrictWorkspaceIdSchema.optional(),
        })
        .strict()
)

export const SearchAuditLogSchemaMcp = z.preprocess(
    preprocessSearchAuditLog,
    z
        .object({
            tool_name: z.string().max(255).optional(),
            user: z.string().max(255).optional(),
            date_range: z
                .object({
                    start: z.string().max(64).optional(),
                    end: z.string().max(64).optional(),
                })
                .strict()
                .optional(),
            status: z.boolean().optional(),
            category: z.enum(['read', 'write', 'admin', 'team', 'audit']).optional(),
            limit: relaxedNumber().optional(),
            project_number: relaxedNumber().optional(),
            workspace_id: z.string().max(255).optional(),
        })
        .strict()
)

function coerceNonNegativeDecimal(v: unknown): unknown {
    if (typeof v !== 'string') return v
    const trimmed = v.trim()
    if (!/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(trimmed)) return v
    const parsed = Number(trimmed)
    return Number.isFinite(parsed) ? parsed : v
}

export const RunAutoPruneSchema = z
    .object({
        dry_run: z.boolean().optional().default(false),
        archive_older_than_days: z.preprocess(coerceNonNegativeDecimal, z.number().min(0)).optional(),
        prune_older_than_days: z.preprocess(coerceNonNegativeDecimal, z.number().min(0)).optional(),
        hard_delete_older_than_days: z.preprocess(coerceNonNegativeDecimal, z.number().min(0)).optional(),
        importance_threshold: z.preprocess(coerceNonNegativeDecimal, z.number().min(0).max(1)).optional(),
        workspace_id: z.string().max(255).optional(),
        project_number: z
            .preprocess((v) => {
                if (typeof v !== 'string') return v
                const trimmed = v.trim()
                if (!/^[1-9]\d*$/.test(trimmed)) return v
                const parsed = Number(trimmed)
                return Number.isSafeInteger(parsed) && String(parsed) === trimmed ? parsed : v
            }, z.number().int().positive())
            .optional(),
        target: z.enum(['personal', 'team', 'both']).optional().default('personal'),
    })
    .strict()

export const RunAutoPruneSchemaMcp = z
    .object({
        dry_run: z
            .boolean()
            .optional()
            .describe(
                'If true, simulates the pruning process and returns the counts without making actual changes.'
            ),
        archive_older_than_days: relaxedNumber()
            .optional()
            .describe('Override the number of days before active entries are archived.'),
        prune_older_than_days: relaxedNumber()
            .optional()
            .describe('Override the number of days before archived entries are soft-deleted.'),
        hard_delete_older_than_days: relaxedNumber()
            .optional()
            .describe('Override the number of days before soft-deleted entries are permanently removed.'),
        importance_threshold: relaxedNumber()
            .optional()
            .describe(
                'Override the importance score threshold (0.0 - 1.0) below which entries are eligible for pruning.'
            ),
        workspace_id: z
            .string()
            .optional()
            .describe(
                "Optional workspace ID to scope pruning (defaults to active/configured workspace; pass '*' to prune all workspaces)."
            ),
        project_number: relaxedNumber()
            .optional()
            .describe('Optional project number to scope pruning.'),
        target: z
            .enum(['personal', 'team', 'both'])
            .optional()
            .describe("Which database to prune: 'personal' (default), 'team', or 'both'."),
    })
    .strict()

const DatabaseOptimizeMetricsSchema = z.object({
    integrityOk: z.boolean(),
    integrityErrors: z.array(z.string()).optional(),
    foreignKeysOk: z.boolean(),
    foreignKeyViolations: z.number(),
    deadTagsPruned: z.number(),
    tagCountsReconciled: z.number(),
    staleVectorsCleaned: z.number(),
    ftsOptimized: z.boolean(),
    plannerOptimized: z.boolean(),
    walCheckpointed: z.boolean(),
    walBusy: z.number(),
    walLogPages: z.number(),
    walCheckpointedPages: z.number(),
    vacuumed: z.boolean(),
    vacuumSkippedReason: z.string().optional(),
    sizeBytesBefore: z.number(),
    sizeBytesAfter: z.number(),
    pageCountBefore: z.number(),
    pageCountAfter: z.number(),
    freelistCountBefore: z.number(),
    freelistCountAfter: z.number(),
    dryRun: z.boolean(),
})

export const OptimizeDatabaseSchema = z
    .object({
        target: z.enum(['personal', 'team', 'both']).optional().default('personal'),
        vacuum: z.enum(['auto', 'always', 'never']).optional().default('auto'),
        freelist_threshold: z.preprocess(coerceNonNegativeDecimal, z.number().min(0).max(1)).optional(),
        dry_run: z.boolean().optional().default(false),
    })
    .strict()

export const OptimizeDatabaseSchemaMcp = z
    .object({
        target: z
            .enum(['personal', 'team', 'both'])
            .optional()
            .describe("Which database to optimize: 'personal' (default), 'team', or 'both'."),
        vacuum: z
            .enum(['auto', 'always', 'never'])
            .optional()
            .describe("VACUUM policy: 'auto' (freelist >= threshold, default), 'always', or 'never'."),
        freelist_threshold: relaxedNumber()
            .optional()
            .describe('Freelist-to-total page ratio threshold for auto VACUUM (0.0 - 1.0, default: 0.10).'),
        dry_run: z
            .boolean()
            .optional()
            .describe('If true, checks integrity/FKs and reports candidate counts without mutating.'),
    })
    .strict()

export const OptimizeDatabaseOutputSchema = z
    .object({
        success: z.boolean().optional(),
        target: z.enum(['personal', 'team', 'both']).optional(),
        personal: DatabaseOptimizeMetricsSchema.optional(),
        team: DatabaseOptimizeMetricsSchema.optional(),
        teamSkippedReason: z.string().optional(),
        integrityOk: z.boolean().optional(),
        integrityErrors: z.array(z.string()).optional(),
        foreignKeysOk: z.boolean().optional(),
        foreignKeyViolations: z.number().optional(),
        deadTagsPruned: z.number().optional(),
        tagCountsReconciled: z.number().optional(),
        staleVectorsCleaned: z.number().optional(),
        ftsOptimized: z.boolean().optional(),
        plannerOptimized: z.boolean().optional(),
        walCheckpointed: z.boolean().optional(),
        walBusy: z.number().optional(),
        walLogPages: z.number().optional(),
        walCheckpointedPages: z.number().optional(),
        vacuumed: z.boolean().optional(),
        vacuumSkippedReason: z.string().optional(),
        sizeBytesBefore: z.number().optional(),
        sizeBytesAfter: z.number().optional(),
        pageCountBefore: z.number().optional(),
        pageCountAfter: z.number().optional(),
        freelistCountBefore: z.number().optional(),
        freelistCountAfter: z.number().optional(),
        dryRun: z.boolean().optional(),
        error: z.string().optional(),
    })
    .extend(ErrorFieldsMixin.shape)

const VectorRebuildProgressOutputSchema = z.object({
    inProgress: z.boolean(),
    processed: z.number(),
    total: z.number(),
    indexed: z.number(),
    failed: z.number(),
    startedAt: z.string(),
})

export const RebuildVectorIndexOutputSchema = z
    .object({
        success: z.boolean().optional(),
        partial: z.boolean().optional(),
        started: z.boolean().optional(),
        alreadyRunning: z.boolean().optional(),
        totalEntries: z.number().optional(),
        entriesIndexed: z.number().optional(),
        failedEntries: z.number().optional(),
        rebuildInProgress: z.boolean().optional(),
        rebuildProgress: VectorRebuildProgressOutputSchema.optional(),
        warning: z.string().optional(),
        error: z.string().optional(),
    })
    .extend(ErrorFieldsMixin.shape)

export const AddToVectorIndexOutputSchema = z
    .object({
        success: z.boolean().optional(),
        entryId: z.number().optional(),
        error: z.string().optional(),
    })
    .extend(ErrorFieldsMixin.shape)

export const SearchAuditLogOutputSchema = z
    .object({
        success: z.boolean().optional(),
        results: z.array(z.record(z.string(), z.unknown())).optional(),
        count: z.number().optional(),
        warning: z.string().optional(),
        error: z.string().optional(),
    })
    .extend(ErrorFieldsMixin.shape)

export const RunAutoPruneOutputSchema = z
    .object({
        success: z.boolean().optional(),
        archivedCount: z.number().optional(),
        prunedCount: z.number().optional(),
        hardDeletedCount: z.number().optional(),
        backupFile: z.string().optional(),
        dryRun: z.boolean().optional(),
        teamResult: z
            .object({
                archivedCount: z.number(),
                prunedCount: z.number(),
                hardDeletedCount: z.number(),
                backupFile: z.string().optional(),
            })
            .optional(),
        teamSkippedReason: z.string().optional(),
        error: z.string().optional(),
    })
    .extend(ErrorFieldsMixin.shape)

export const RegisterProjectSchemaMcp = z
    .object({
        name: z.string().max(255).describe('The key/name of the project in the registry.'),
        absolute_path: z.string().max(500).describe('The absolute path to the local repository.'),
        project_number: relaxedNumber()
            .optional()
            .describe('The GitHub Project number, if applicable.'),
        audit_profile: z
            .array(z.string().max(64))
            .max(32)
            .optional()
            .describe(
                'Optional supplementary/domain audit slugs (1..32 lowercase slugs matching /^[a-z][a-z0-9-]{1,63}$/, e.g. ["doc-audit", "briefing-audit"]).'
            ),
    })
    .strict()

export const UpdateProjectSchemaMcp = z
    .object({
        name: z.string().max(255).describe('The current key/name of the project.'),
        new_name: z.string().max(255).optional().describe('The new key/name for the project (if renaming).'),
        absolute_path: z
            .string()
            .max(500)
            .optional()
            .describe('The new absolute path to the local repository.'),
        project_number: relaxedNumber().optional().describe('The new GitHub Project number.'),
        audit_profile: z
            .array(z.string().max(64))
            .max(32)
            .optional()
            .describe(
                'Optional supplementary/domain audit slugs (1..32 lowercase slugs matching /^[a-z][a-z0-9-]{1,63}$/). When omitted, existing audit_profile is preserved.'
            ),
    })
    .strict()

export const DeleteProjectSchemaMcp = z
    .object({
        name: z.string().max(255).describe('The key/name of the project to delete.'),
    })
    .strict()

export const GetProjectSchemaMcp = z.preprocess(
    (val: unknown) => {
        if (getRequestContext()?.agentHealing === false) return val
        if (typeof val === 'object' && val !== null) {
            if (
                !Array.isArray(val) &&
                typeof Reflect.get(val, 'name') === 'string' &&
                !Object.hasOwn(val, 'project_name') &&
                !Object.hasOwn(val, 'project') &&
                !Object.hasOwn(val, 'repo') &&
                !Object.hasOwn(val, 'repo_name') &&
                !Object.hasOwn(val, 'id')
            ) {
                return val
            }
            const obj: Record<string, unknown> = { ...val }
            if (obj['name'] === undefined) {
                if ('project_name' in obj && typeof obj['project_name'] === 'string') {
                    obj['name'] = obj['project_name']
                } else if ('project' in obj && typeof obj['project'] === 'string') {
                    obj['name'] = obj['project']
                } else if ('repo' in obj && typeof obj['repo'] === 'string') {
                    obj['name'] = obj['repo']
                } else if ('repo_name' in obj && typeof obj['repo_name'] === 'string') {
                    obj['name'] = obj['repo_name']
                } else if (
                    'project_number' in obj &&
                    (typeof obj['project_number'] === 'string' ||
                        typeof obj['project_number'] === 'number')
                ) {
                    obj['name'] = String(obj['project_number'])
                } else if (
                    'id' in obj &&
                    (typeof obj['id'] === 'string' || typeof obj['id'] === 'number')
                ) {
                    obj['name'] = String(obj['id'])
                }
            }
            // [INVARIANT] Preserve conflicting or tainted aliases so .strict() fails closed instead of dropping them.
            if (
                typeof obj['name'] === 'string' &&
                obj['name'].length <= 255 &&
                !PROJECT_KEY_CONTROL_CHAR_RE.test(obj['name'])
            ) {
                const canonicalNorm = obj['name'].trim().toLowerCase()
                for (const aliasKey of ['project_name', 'project', 'repo', 'repo_name', 'id'] as const) {
                    const aliasVal = obj[aliasKey]
                    const isUntaintedAlias =
                        typeof aliasVal === 'number' ||
                        (typeof aliasVal === 'string' &&
                            aliasVal.length <= 255 &&
                            !PROJECT_KEY_CONTROL_CHAR_RE.test(aliasVal))
                    if (
                        aliasVal === undefined ||
                        (isUntaintedAlias &&
                            String(aliasVal).trim().toLowerCase() === canonicalNorm)
                    ) {
                        Reflect.deleteProperty(obj, aliasKey)
                    }
                }
            }
            return obj
        }
        return val
    },
    z
        .object({
            name: z
                .string()
                .max(255)
                .describe('The key/name or project number of the project to retrieve.'),
            project_number: relaxedNumber().optional(),
        })
        .strict()
)

export const ListProjectsSchemaMcp = z.object({}).strict()

export const ProjectOutputSchema = z
    .object({
        success: z.boolean().optional(),
        project: z
            .object({
                name: z.string(),
                path: z.string(),
                project_number: z.number().optional(),
                audit_profile: z.array(z.string()).optional(),
            })
            .optional(),
        projects: z
            .record(
                z.string(),
                z.object({
                    path: z.string(),
                    project_number: z.number().optional(),
                    audit_profile: z.array(z.string()).optional(),
                })
            )
            .optional(),
        items: z.array(z.record(z.string(), z.unknown())).optional(),
        data: z.array(z.record(z.string(), z.unknown())).optional(),
        message: z.string().optional(),
        error: z.string().optional(),
    })
    .extend(ErrorFieldsMixin.shape)
