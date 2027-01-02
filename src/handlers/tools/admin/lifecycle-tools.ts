
import type { ToolDefinition, ToolContext } from '../../../types/index.js'
import type { OptimizeDatabaseOptions, OptimizeDatabaseResult } from '../../../database/core/interfaces.js'
import { enforceAccessBoundary } from '../../../auth/validation.js'
import { ValidationError } from '../../../types/errors.js'
import { formatHandlerError } from '../../../utils/error-helpers.js'
import {
    resolveAutoPruneScope,
    resolveEffectiveProjectRegistry,
} from '../../../utils/workspace-resolver.js'
import { enforceTeamRbac, getCallerIdentity } from '../team/rbac.js'
import {
    RunAutoPruneSchema,
    RunAutoPruneSchemaMcp,
    RunAutoPruneOutputSchema,
    OptimizeDatabaseSchema,
    OptimizeDatabaseSchemaMcp,
    OptimizeDatabaseOutputSchema,
} from './schemas.js'
import { runAutoPrune } from '../../../server/auto-prune.js'
import { ADMIN_DESTRUCTIVE, ADMIN_IDEMPOTENT } from '../../../utils/annotations.js'


function resolveLifecyclePruneScope(
    parsed: ReturnType<typeof RunAutoPruneSchema.parse>,
    config: ToolContext['config']
): { workspaceId: string; projectNumber?: number } {
    const rawWs = parsed.workspace_id
    const explicitWs = rawWs?.trim()
    if (rawWs !== undefined && explicitWs === '') {
        throw new ValidationError('workspace_id cannot be empty or whitespace.')
    }
    const explicitProj = parsed.project_number
    if (explicitWs === '*') {
        return {
            workspaceId: '*',
            ...(explicitProj !== undefined ? { projectNumber: explicitProj } : {}),
        }
    }
    // [INVARIANT] Withhold defaultWorkspaceId/defaultProjectNumber fallbacks when the caller specifies the other scope dimension to prevent cross-pairing.
    const hasExplicitWs = explicitWs !== undefined && explicitWs !== ''
    const targetWs = hasExplicitWs
        ? explicitWs
        : explicitProj === undefined
          ? config?.defaultWorkspaceId
          : undefined
    const targetProj =
        explicitProj ?? (!hasExplicitWs ? config?.defaultProjectNumber : undefined)
    return resolveAutoPruneScope(targetWs, targetProj, config?.projectRegistry, {
        runtime: config?.runtime,
        explicitWorkspace: hasExplicitWs,
        ...(config?.allowedIoRoots !== undefined ? { allowedIoRoots: config.allowedIoRoots } : {}),
    })
}

async function runSingleDbPrune(
    targetDb: ToolContext['db'],
    parsed: ReturnType<typeof RunAutoPruneSchema.parse>,
    config: ToolContext['config'],
    pruneScope: { workspaceId: string; projectNumber?: number }
): ReturnType<typeof runAutoPrune> {
    const archiveDays = parsed.archive_older_than_days ?? config?.archiveOlderThanDays ?? 0
    const pruneDays = parsed.prune_older_than_days ?? config?.pruneOlderThanDays ?? 0
    const hardDeleteDays = parsed.hard_delete_older_than_days ?? config?.hardDeleteOlderThanDays ?? 0
    const threshold = parsed.importance_threshold ?? config?.pruneImportanceThreshold ?? 0.15
    const excludeTags = config?.pruneExcludeTags

    return runAutoPrune(targetDb, {
        archiveOlderThanDays: archiveDays,
        pruneOlderThanDays: pruneDays,
        hardDeleteOlderThanDays: hardDeleteDays,
        importanceThreshold: threshold,
        dryRun: parsed.dry_run,
        ...(excludeTags !== undefined ? { excludeTags } : {}),
        workspaceId: pruneScope.workspaceId,
        ...(pruneScope.projectNumber !== undefined ? { projectNumber: pruneScope.projectNumber } : {}),
    })
}

function buildPruneAbortResponse(
    error: string,
    dryRun: boolean,
    counts: { archivedCount: number; prunedCount: number; hardDeletedCount: number },
    backupFile?: string | null,
    conflict?: boolean
): Record<string, unknown> {
    return {
        success: false,
        error,
        code: conflict === true ? 'CONFLICT' : 'INTERNAL_ERROR',
        category: conflict === true ? 'conflict' : 'internal',
        suggestion:
            conflict === true
                ? 'Wait for the active run_auto_prune call to finish before retrying.'
                : 'Check backup directory permissions and disk space, then retry run_auto_prune.',
        recoverable: true,
        archivedCount: counts.archivedCount,
        prunedCount: counts.prunedCount,
        hardDeletedCount: counts.hardDeletedCount,
        ...(backupFile ? { backupFile } : {}),
        dryRun,
    }
}

async function resolveTeamPruneExtra(
    parsed: ReturnType<typeof RunAutoPruneSchema.parse>,
    context: ToolContext,
    pruneScope: { workspaceId: string; projectNumber?: number },
    personalResult: Awaited<ReturnType<typeof runAutoPrune>>
): Promise<{ teamExtra?: Record<string, unknown>; abortResponse?: Record<string, unknown> }> {
    if (parsed.target !== 'both') return { teamExtra: {} }
    if (!context.teamDb) return { teamExtra: { teamSkippedReason: 'team_db_not_configured' } }

    const teamRes = await runSingleDbPrune(context.teamDb, parsed, context.config, pruneScope)
    if (teamRes.aborted === true) {
        const isConflict = teamRes.alreadyInProgress === true
        return {
            abortResponse: buildPruneAbortResponse(
                isConflict
                    ? 'Team auto-prune is already in progress after personal prune.'
                    : 'Team safety backup failed after personal prune.',
                parsed.dry_run,
                personalResult,
                personalResult.backupFile,
                isConflict
            ),
        }
    }
    return {
        teamExtra: {
            teamResult: {
                archivedCount: teamRes.archivedCount,
                prunedCount: teamRes.prunedCount,
                hardDeletedCount: teamRes.hardDeletedCount,
                ...(teamRes.backupFile ? { backupFile: teamRes.backupFile } : {}),
            },
        },
    }
}

function assertTeamLifecycleAccess(toolName: string, context: ToolContext): void {
    enforceAccessBoundary(
        toolName,
        'tool',
        { requiresTeamScope: true },
        context.config?.runtime?.auditLogger
    )
    enforceTeamRbac(context, getCallerIdentity(), 'admin', '*')
}

async function executeRunAutoPrune(
    params: unknown,
    context: ToolContext
): Promise<Record<string, unknown>> {
    const { db, teamDb, config } = context
    const parsed = RunAutoPruneSchema.parse(params)
    if ((parsed.target === 'team' || parsed.target === 'both') && teamDb !== undefined) {
        assertTeamLifecycleAccess('run_auto_prune', context)
    }
    const pruneScope = resolveLifecyclePruneScope(parsed, config)

    if (parsed.target === 'team') {
        if (!teamDb) {
            return {
                success: false,
                error: 'Team database is not configured.',
                code: 'CONFIGURATION_ERROR',
                category: 'configuration',
                suggestion: 'Set TEAM_DB_PATH or --team-db before running team auto-prune.',
                recoverable: false,
            }
        }
        const teamRes = await runSingleDbPrune(teamDb, parsed, config, pruneScope)
        if (teamRes.aborted === true) {
            const isConflict = teamRes.alreadyInProgress === true
            return buildPruneAbortResponse(
                isConflict
                    ? 'Team auto-prune is already in progress and no rows were changed.'
                    : 'Team safety backup failed and no rows were changed.',
                parsed.dry_run,
                {
                    archivedCount: 0,
                    prunedCount: 0,
                    hardDeletedCount: 0,
                },
                undefined,
                isConflict
            )
        }
        return {
            success: true,
            archivedCount: teamRes.archivedCount,
            prunedCount: teamRes.prunedCount,
            hardDeletedCount: teamRes.hardDeletedCount,
            backupFile: teamRes.backupFile !== '' ? (teamRes.backupFile ?? undefined) : undefined,
            dryRun: parsed.dry_run,
        }
    }

    const pruneResult = await runSingleDbPrune(db, parsed, config, pruneScope)
    if (pruneResult.aborted === true) {
        const isConflict = pruneResult.alreadyInProgress === true
        return buildPruneAbortResponse(
            isConflict
                ? 'Auto-prune is already in progress and no rows were changed.'
                : 'Safety backup failed and no rows were changed.',
            parsed.dry_run,
            pruneResult,
            undefined,
            isConflict
        )
    }

    // [SIDE-EFFECT] For target: 'both', personal DB pruning commits before team pruning runs; a team abort returns success: false with committed personal counts and backupFile.
    const teamOutcome = await resolveTeamPruneExtra(parsed, context, pruneScope, pruneResult)
    if (teamOutcome.abortResponse !== undefined) return teamOutcome.abortResponse

    return {
        success: true,
        archivedCount: pruneResult.archivedCount,
        prunedCount: pruneResult.prunedCount,
        hardDeletedCount: pruneResult.hardDeletedCount,
        backupFile: pruneResult.backupFile !== '' ? (pruneResult.backupFile ?? undefined) : undefined,
        dryRun: parsed.dry_run,
        ...teamOutcome.teamExtra,
    }
}

function formatSingleTargetOptimizeResponse(
    target: 'personal' | 'team',
    result: OptimizeDatabaseResult
): Record<string, unknown> {
    const healthy = result.integrityOk && result.foreignKeysOk
    return {
        success: healthy,
        target,
        ...(target === 'team' ? { team: result } : { personal: result }),
        ...result,
        ...(!healthy
            ? {
                  error: 'SQLite integrity or foreign key check failed; no mutations were performed.',
                  code: 'INTERNAL_ERROR',
                  category: 'internal',
                  recoverable: false,
              }
            : {}),
    }
}

function formatDualTargetOptimizeResponse(
    personalRes: OptimizeDatabaseResult,
    teamRes: OptimizeDatabaseResult,
    dryRun: boolean
): Record<string, unknown> {
    const personalHealthy = personalRes.integrityOk && personalRes.foreignKeysOk
    const teamHealthy = teamRes.integrityOk && teamRes.foreignKeysOk
    const healthy = personalHealthy && teamHealthy
    const unhealthyError =
        !dryRun && personalHealthy && !teamHealthy
            ? 'Team SQLite integrity or foreign key check failed; personal was optimized while no team mutations were performed.'
            : !dryRun && !personalHealthy && teamHealthy
              ? 'Personal SQLite integrity or foreign key check failed; no personal mutations were performed while team was optimized.'
              : 'SQLite integrity or foreign key check failed; no mutations were performed.'
    return {
        success: healthy,
        target: 'both',
        personal: personalRes,
        team: teamRes,
        dryRun,
        ...(!healthy
            ? {
                  error: unhealthyError,
                  code: 'INTERNAL_ERROR',
                  category: 'internal',
                  recoverable: false,
              }
            : {}),
    }
}

// [SIDE-EFFECT] target: 'both' optimizes personal and team DBs independently without cross-DB rollback; includeRegistry=false skips audit_runs checks on teamDb.
function executeOptimizeDatabase(
    params: unknown,
    context: ToolContext
): Record<string, unknown> {
    const parsed = OptimizeDatabaseSchema.parse(params)
    if ((parsed.target === 'team' || parsed.target === 'both') && context.teamDb !== undefined) {
        assertTeamLifecycleAccess('optimize_database', context)
    }
    const opts: OptimizeDatabaseOptions = {
        vacuum: parsed.vacuum,
        dryRun: parsed.dry_run,
        ...(parsed.freelist_threshold !== undefined
            ? { freelistThreshold: parsed.freelist_threshold }
            : {}),
    }

    const optimizeTarget = (
        targetDb: ToolContext['db'],
        includeRegistry: boolean
    ): OptimizeDatabaseResult => {
        if (typeof targetDb.optimizeDatabase !== 'function') {
            throw new Error('optimizeDatabase is not supported by this database adapter.')
        }
        const effectiveRegistry = includeRegistry
            ? resolveEffectiveProjectRegistry(
                  context.config?.projectRegistry,
                  context.config?.runtime,
                  context.config?.allowedIoRoots
              )
            : undefined
        return targetDb.optimizeDatabase(
            effectiveRegistry !== undefined
                ? { ...opts, projectRegistry: effectiveRegistry }
                : opts
        )
    }

    if (parsed.target === 'team') {
        if (!context.teamDb) {
            return {
                success: false,
                error: 'Team database is not configured.',
                code: 'CONFIGURATION_ERROR',
                category: 'configuration',
                suggestion: 'Set TEAM_DB_PATH or --team-db before optimizing the team database.',
                recoverable: false,
            }
        }
        return formatSingleTargetOptimizeResponse('team', optimizeTarget(context.teamDb, false))
    }

    const personalRes = optimizeTarget(context.db, true)
    if (parsed.target === 'personal') {
        return formatSingleTargetOptimizeResponse('personal', personalRes)
    }

    if (!context.teamDb) {
        return {
            ...formatSingleTargetOptimizeResponse('personal', personalRes),
            target: 'both',
            teamSkippedReason: 'team_db_not_configured',
        }
    }

    const teamRes = optimizeTarget(context.teamDb, false)
    return formatDualTargetOptimizeResponse(personalRes, teamRes, parsed.dry_run)
}

export function getLifecycleTools(context: ToolContext): ToolDefinition[] {
    return [
        {
            name: 'run_auto_prune',
            title: 'Run Auto Prune',
            description: 'Manually trigger the autonomous pruning and cleanup routines. This evaluates entry importance, archives old entries, and hard-deletes stale softly-deleted ones.',
            group: 'admin',
            inputSchema: RunAutoPruneSchemaMcp,
            outputSchema: RunAutoPruneOutputSchema,
            annotations: ADMIN_DESTRUCTIVE,
            handler: async (params: unknown) => {
                try {
                    return await executeRunAutoPrune(params, context)
                } catch (err) {
                    return formatHandlerError(err)
                }
            }
        },
        {
            name: 'optimize_database',
            title: 'Optimize Database',
            description: 'Run physical SQLite integrity/foreign-key checks, prune dead zero-usage tags, clean stale vectors, compact FTS5 indexes, refresh query planner stats, checkpoint WAL, and conditionally VACUUM.',
            group: 'admin',
            inputSchema: OptimizeDatabaseSchemaMcp,
            outputSchema: OptimizeDatabaseOutputSchema,
            annotations: ADMIN_IDEMPOTENT,
            handler: (params: unknown) => {
                try {
                    return executeOptimizeDatabase(params, context)
                } catch (err) {
                    return formatHandlerError(err)
                }
            },
        },
    ]
}
