/**
 * Audit-trust MCP tools (`record_audit_run`, `get_audit_trust`, `list_audit_runs`).
 * [INTENT] Persists and queries SHA-ancestry audit trust with briefing cache invalidation.
 * [BOUNDARY] Gates repo paths against `allowedIoRoots` under `networkTransport`, calls
 * `clearBriefingAssuranceCache()`, and egress-fences non-canonical values via `fenceNonCanonicalRefOrKey`.
 */
import * as path from 'node:path'
import type { AuditRunRecord } from '../../database/core/audit-runs-interfaces.js'
import type { ErrorResponse } from '../../types/error-types.js'
import { QueryError, ValidationError } from '../../types/errors.js'
import type { ProjectRegistryEntry, ToolContext, ToolDefinition } from '../../types/index.js'
import { formatHandlerError } from '../../utils/error-helpers.js'
import { logger } from '../../utils/logger.js'
import { findProjectNumberConflict, isValidProjectPath } from '../../utils/project-registry-guards.js'
import { createNullProtoRecord } from '../../utils/type-guards.js'
import { fenceNonCanonicalRefOrKey } from '../../utils/security-utils.js'
import {
    findCanonicalRegistryKey,
    isEffectiveNetworkTransport,
    resolveEffectiveProjectRegistry,
    resolveProjectContext,
} from '../../utils/workspace-resolver.js'
import { pairStoredScope } from '../../utils/write-scope.js'
import {
    GetAuditTrustOutputSchema,
    GetAuditTrustSchemaMcp,
    GetAuditTrustStrictSchema,
    ListAuditRunsOutputSchema,
    ListAuditRunsSchemaMcp,
    ListAuditRunsStrictSchema,
    RecordAuditRunOutputSchema,
    RecordAuditRunSchemaMcp,
    normalizeAuditReadAliases,
    normalizeQueryPathsList,
    parseRecordAuditRunInput,
} from './audit-trust-schemas.js'
import {
    buildGitAncestrySnapshotAsync,
    evaluateDbOnlyAuditTrust,
    evaluateGitAuditTrust,
    verifyGitCommitShaAsync,
    type AuditKindEvaluation,
} from './audit-trust-scoring.js'
import { clearBriefingAssuranceCache } from '../resources/core/briefing/audit-section.js'
import { resolveSafeLocalGitRootAsync } from '../resources/repo-map/git-files.js'
import { formatRegisteredReposHint } from './git-workdir.js'
import { resolveGitWorkingDirAsync } from './git-workdir-async.js'
import { READ_ONLY, WRITE } from '../../utils/annotations.js'

function isUsableAuditRepoPath(
    repoPath: string | undefined,
    context: ToolContext
): repoPath is string {
    if (repoPath === undefined || repoPath.trim() === '') return false
    const isNetwork = isEffectiveNetworkTransport(context.config?.runtime)
    if (isNetwork) {
        const isNativeAbs =
            process.platform === 'win32'
                ? /^[A-Za-z]:[\\/]/.test(repoPath)
                : repoPath.startsWith('/')
        if (!isNativeAbs) return false
        return isValidProjectPath(repoPath, context.config?.allowedIoRoots ?? [])
    }
    return isValidProjectPath(repoPath)
}

function serializeAuditRunRecord(run: AuditRunRecord): Record<string, unknown> {
    return {
        id: run.id,
        workspace_id: fenceNonCanonicalRefOrKey(run.workspaceId),
        project_number: run.projectNumber,
        audit_kind: run.auditKind,
        tier: run.tier,
        scope_paths: run.scopePaths.map((p) => (p === '*' ? '*' : fenceNonCanonicalRefOrKey(p))),
        head_sha: run.headSha,
        pass_count: run.passCount,
        outcome: run.outcome,
        open_counts: { ...run.openCounts },
        fixed_counts: run.fixedCounts !== null ? { ...run.fixedCounts } : null,
        entry_id: run.entryId,
        model: run.model !== null ? fenceNonCanonicalRefOrKey(run.model, true) : null,
        audited_at: run.auditedAt,
    }
}

function serializeByAuditKindMap(
    byAuditKind: Record<string, AuditKindEvaluation>
): Record<string, AuditKindEvaluation> {
    const out = createNullProtoRecord<AuditKindEvaluation>()
    for (const [kind, row] of Object.entries(byAuditKind)) {
        out[kind] = {
            ...row,
            latest_model:
                row.latest_model !== null ? fenceNonCanonicalRefOrKey(row.latest_model, true) : null,
        }
    }
    return out
}

function resolveAuditToolRegistry(
    context: ToolContext
): Record<string, ProjectRegistryEntry> | undefined {
    return resolveEffectiveProjectRegistry(
        context.config?.projectRegistry,
        context.config?.runtime,
        context.config?.allowedIoRoots
    )
}

async function executeRecordAuditRun(
    params: unknown,
    context: ToolContext
): Promise<Record<string, unknown> | ErrorResponse> {
    try {
        const registry = resolveAuditToolRegistry(context)
        const validated = parseRecordAuditRunInput(params, registry)
        const canonicalKey =
            registry !== undefined
                ? findCanonicalRegistryKey(validated.workspaceId, registry)
                : undefined
        const regEntry =
            canonicalKey !== undefined && registry !== undefined ? registry[canonicalKey] : undefined
        if (canonicalKey === undefined || regEntry === undefined) {
            throw new ValidationError(
                `Workspace '${validated.workspaceId}' is not registered in projectRegistry. ${formatRegisteredReposHint(registry)}`
            )
        }
        if (
            regEntry.project_number !== undefined &&
            regEntry.project_number !== validated.projectNumber
        ) {
            throw new ValidationError(
                `project_number ${String(validated.projectNumber)} does not match registered project ${String(regEntry.project_number)} for workspace '${canonicalKey}'.`
            )
        }
        const conflictOwner =
            registry !== undefined
                ? findProjectNumberConflict(registry, validated.projectNumber, [canonicalKey])
                : undefined
        if (conflictOwner !== undefined) {
            throw new ValidationError(
                `project_number ${String(validated.projectNumber)} belongs to workspace '${conflictOwner}', not '${canonicalKey}'.`
            )
        }

        let headSha = validated.headSha
        if (isUsableAuditRepoPath(regEntry.path, context)) {
            const safeGitRoot = await resolveSafeLocalGitRootAsync(
                regEntry.path,
                context.config?.allowedIoRoots
            )
            if (safeGitRoot !== null) {
                headSha = await verifyGitCommitShaAsync(
                    safeGitRoot,
                    validated.headSha,
                    path.dirname(safeGitRoot)
                )
            }
        }
        if (typeof context.db.recordAuditRun !== 'function') {
            throw new QueryError('Database adapter does not support recordAuditRun.')
        }
        const created = context.db.recordAuditRun({
            workspaceId: canonicalKey,
            projectNumber: validated.projectNumber,
            auditKind: validated.auditKind,
            tier: validated.tier,
            scopePaths: validated.scopePaths,
            headSha,
            passCount: validated.passCount,
            outcome: validated.outcome,
            openCounts: validated.openCounts,
            ...(validated.fixedCounts !== undefined ? { fixedCounts: validated.fixedCounts } : {}),
            ...(validated.entryId !== undefined ? { entryId: validated.entryId } : {}),
            ...(validated.model !== undefined ? { model: validated.model } : {}),
            ...(validated.auditedAt !== undefined ? { auditedAt: validated.auditedAt } : {}),
        })
        clearBriefingAssuranceCache()
        return {
            success: true,
            run: serializeAuditRunRecord(created),
        }
    } catch (err) {
        return formatHandlerError(err)
    }
}

function resolveAuditReadScope(
    rawWorkspaceId: string | undefined,
    rawProjectNumber: number | undefined,
    context: ToolContext,
    allowWildcard: boolean
): {
    workspaceId: string
    projectNumber: number | undefined
    regEntry: ProjectRegistryEntry | undefined
} {
    const registry = resolveAuditToolRegistry(context)
    const trimmedWs = rawWorkspaceId?.trim()
    if (trimmedWs === '*') {
        if (!allowWildcard) {
            throw new ValidationError(
                "get_audit_trust requires a concrete workspace_id (wildcard '*' is not supported)."
            )
        }
        return { workspaceId: '*', projectNumber: rawProjectNumber, regEntry: undefined }
    }
    const resolved = resolveProjectContext(
        {
            ...(trimmedWs !== undefined ? { workspace_id: trimmedWs } : {}),
            ...(rawProjectNumber !== undefined ? { project_number: rawProjectNumber } : {}),
        },
        context.config
    )
    const paired = pairStoredScope(
        resolved.workspaceId,
        rawProjectNumber ?? resolved.projectNumber,
        registry
    )
    const finalWs = paired.workspaceId ?? resolved.workspaceId
    const canonicalKey =
        registry !== undefined ? findCanonicalRegistryKey(finalWs, registry) : undefined
    const regEntry =
        canonicalKey !== undefined && registry !== undefined ? registry[canonicalKey] : undefined
    return {
        workspaceId: canonicalKey ?? finalWs,
        projectNumber: paired.projectNumber ?? undefined,
        regEntry,
    }
}

async function resolveOptionalLocalGitRepoAsync(
    workspaceId: string,
    projectNumber: number | undefined,
    regEntry: ProjectRegistryEntry | undefined,
    context: ToolContext
): Promise<string | null> {
    if (regEntry !== undefined) {
        return isUsableAuditRepoPath(regEntry.path, context)
            ? resolveSafeLocalGitRootAsync(regEntry.path, context.config?.allowedIoRoots)
            : null
    }
    if (isEffectiveNetworkTransport(context.config?.runtime)) {
        return null
    }
    try {
        const cwd = await resolveGitWorkingDirAsync(
            {
                workspace_id: workspaceId,
                ...(projectNumber !== undefined ? { project_number: projectNumber } : {}),
            },
            context.config
        )
        return await resolveSafeLocalGitRootAsync(cwd, context.config?.allowedIoRoots)
    } catch (err: unknown) {
        logger.debug('Falling back to db_only audit trust after Git working dir resolution error', {
            module: 'AuditTrust',
            workspaceId,
            error: err instanceof Error ? err.message : String(err),
        })
        return null
    }
}

function serializeAuditTrustEvaluation(
    workspaceId: string,
    projectNumber: number | undefined,
    evaluation: ReturnType<typeof evaluateGitAuditTrust>
): Record<string, unknown> {
    return {
        success: true,
        workspace_id: fenceNonCanonicalRefOrKey(workspaceId),
        project_number: projectNumber ?? null,
        mode: evaluation.mode,
        git_available: evaluation.gitAvailable,
        head_sha: evaluation.headSha,
        trust_score: evaluation.trustScore,
        baseline_score: evaluation.baselineScore,
        core_score: evaluation.coreScore,
        supplementary_score: evaluation.supplementaryScore,
        critical_blocker: evaluation.criticalBlocker,
        audit_profile: evaluation.auditProfile,
        evaluated_files_count: evaluation.evaluatedFilesCount,
        drifted_files_count: evaluation.driftedFilesCount,
        drifted_files: evaluation.driftedFiles.map((f) => fenceNonCanonicalRefOrKey(f)),
        by_audit_kind: serializeByAuditKindMap(evaluation.byAuditKind),
        ...(evaluation.fileScores !== undefined
            ? {
                  file_scores: evaluation.fileScores.map((fs) => ({
                      path: fenceNonCanonicalRefOrKey(fs.path),
                      trust_score: fs.trust_score,
                      critical_blocker: fs.critical_blocker,
                  })),
              }
            : {}),
    }
}

async function tryBuildGitSnapshotAsync(
    gitCwd: string,
    workspaceId: string,
    runs: Parameters<typeof buildGitAncestrySnapshotAsync>[1],
    queryPaths: readonly string[] | undefined
): Promise<Awaited<ReturnType<typeof buildGitAncestrySnapshotAsync>> | null> {
    try {
        return await buildGitAncestrySnapshotAsync(
            gitCwd,
            runs,
            undefined,
            queryPaths,
            path.dirname(gitCwd)
        )
    } catch (err: unknown) {
        logger.debug('Falling back to db_only audit trust after Git snapshot error', {
            module: 'AuditTrust',
            workspaceId,
            error: err instanceof Error ? err.message : String(err),
        })
        return null
    }
}

async function executeGetAuditTrust(
    params: unknown,
    context: ToolContext
): Promise<Record<string, unknown> | ErrorResponse> {
    try {
        const registry = resolveAuditToolRegistry(context)
        const normalized = normalizeAuditReadAliases(params, registry)
        const parsed = GetAuditTrustStrictSchema.parse(normalized)
        const queryPaths = normalizeQueryPathsList(parsed.paths)
        const { workspaceId, projectNumber, regEntry } = resolveAuditReadScope(
            parsed.workspace_id,
            parsed.project_number,
            context,
            false
        )
        if (typeof context.db.getRecentAuditRunsByKind !== 'function') {
            throw new QueryError('Database adapter does not support getRecentAuditRunsByKind.')
        }
        const runs = context.db.getRecentAuditRunsByKind(workspaceId, 16)
        const gitCwd = await resolveOptionalLocalGitRepoAsync(
            workspaceId,
            projectNumber,
            regEntry,
            context
        )
        const snapshot =
            gitCwd !== null
                ? await tryBuildGitSnapshotAsync(gitCwd, workspaceId, runs, queryPaths)
                : null
        const evaluation =
            snapshot !== null
                ? evaluateGitAuditTrust({
                      runs,
                      snapshot,
                      ...(regEntry?.audit_profile !== undefined
                          ? { configuredProfile: regEntry.audit_profile }
                          : {}),
                      ...(regEntry?.audit_matchers !== undefined
                          ? { auditMatchers: regEntry.audit_matchers }
                          : {}),
                      ...(queryPaths !== undefined ? { queryPaths, includeFileScores: true } : {}),
                  })
                : evaluateDbOnlyAuditTrust(runs, regEntry?.audit_profile)

        return serializeAuditTrustEvaluation(workspaceId, projectNumber, evaluation)
    } catch (err) {
        return formatHandlerError(err)
    }
}

function executeListAuditRuns(
    params: unknown,
    context: ToolContext
): Promise<Record<string, unknown> | ErrorResponse> {
    try {
        const registry = resolveAuditToolRegistry(context)
        const normalized = normalizeAuditReadAliases(params, registry)
        const parsed = ListAuditRunsStrictSchema.parse(normalized)
        const { workspaceId, projectNumber } = resolveAuditReadScope(
            parsed.workspace_id,
            parsed.project_number,
            context,
            true
        )
        const limit = parsed.limit ?? 50
        const offset = parsed.offset ?? 0
        if (typeof context.db.listAuditRuns !== 'function') {
            throw new QueryError('Database adapter does not support listAuditRuns.')
        }
        const listed = context.db.listAuditRuns({
            workspaceId,
            ...(parsed.project_number !== undefined
                ? { projectNumber: parsed.project_number }
                : workspaceId !== '*' && projectNumber !== undefined
                  ? { projectNumber }
                  : {}),
            ...(parsed.audit_kind !== undefined ? { auditKind: parsed.audit_kind } : {}),
            ...(parsed.tier !== undefined ? { tier: parsed.tier } : {}),
            ...(parsed.outcome !== undefined ? { outcome: parsed.outcome } : {}),
            ...(parsed.head_sha !== undefined ? { headSha: parsed.head_sha } : {}),
            ...(parsed.model !== undefined ? { model: parsed.model } : {}),
            ...(parsed.since !== undefined ? { since: parsed.since } : {}),
            limit,
            offset,
        })

        return Promise.resolve({
            success: true,
            workspace_id: workspaceId === '*' ? '*' : fenceNonCanonicalRefOrKey(workspaceId),
            runs: listed.runs.map(serializeAuditRunRecord),
            total: listed.total,
            limit,
            offset,
        })
    } catch (err) {
        return Promise.resolve(formatHandlerError(err))
    }
}

export function getAuditTrustTools(context: ToolContext): ToolDefinition[] {
    return [
        {
            name: 'record_audit_run',
            title: 'Record Audit Run',
            description:
                'Record an audit execution or convergence run into the event-sourced audit_runs ledger for Git-anchored dynamic trust scoring.',
            group: 'git',
            inputSchema: RecordAuditRunSchemaMcp,
            outputSchema: RecordAuditRunOutputSchema,
            annotations: WRITE,
            handler: (params: unknown) => executeRecordAuditRun(params, context),
        },
        {
            name: 'get_audit_trust',
            title: 'Get Audit Trust',
            description:
                'Compute the dynamic 0.00-1.00 Git-anchored audit trust score at repository, directory, or file granularity.',
            group: 'git',
            inputSchema: GetAuditTrustSchemaMcp,
            outputSchema: GetAuditTrustOutputSchema,
            annotations: READ_ONLY,
            handler: (params?: unknown) => executeGetAuditTrust(params, context),
        },
        {
            name: 'list_audit_runs',
            title: 'List Audit Runs',
            description:
                'List recorded audit runs from the audit_runs ledger filtered by workspace, audit_kind, or outcome.',
            group: 'git',
            inputSchema: ListAuditRunsSchemaMcp,
            outputSchema: ListAuditRunsOutputSchema,
            annotations: READ_ONLY,
            handler: (params?: unknown) => executeListAuditRuns(params, context),
        },
    ]
}
