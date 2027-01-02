import * as fs from 'node:fs'
import * as path from 'node:path'
import type { AnchorStatus, ToolContext, ToolHandlerConfig } from '../../types/index.js'
import type { DownstreamImpactEntry, IDatabaseAdapter } from '../../database/core/interfaces.js'
import { formatHandlerError } from '../../utils/error-helpers.js'
import { assertSafeDirectoryPathAsync, fenceNonCanonicalRefOrKey, PathTraversalError } from '../../utils/security-utils.js'
import { verifySafeLocalGitRootFromStatAsync } from '../resources/repo-map/git-files.js'
import { ValidationError, ResourceNotFoundError } from '../../types/errors.js'
import {
    findCanonicalRegistryKey,
    isEffectiveNetworkTransport,
    resolveEffectiveProjectRegistry,
    resolveWorkspaceId,
} from '../../utils/workspace-resolver.js'
import {
    assertNoStalenessAliasConflicts,
    CheckEntryStalenessParseSchema,
} from './git-schemas.js'
import {
    awaitAllSettledOrThrow,
    filterAnchorJobsByStatus,
    resolveAnchorExistenceWithWikiFallback,
    resolveBatchTargetsByWorkspace,
    runAnchorChunksSequentially,
    tryRealpathAsync,
    type StalenessStatusFilter,
} from './git-staleness-batch.js'
export { readLatestGitTag } from './git-staleness-batch.js'
import {
    buildAnchorJobsForTargets,
    buildCachedCommitCounter,
    collectWorkspaceDownstreamImpact,
    flushPendingAnchorUpdates,
    formatStalenessResponse,
    resolveCompanionWikiRoot,
    resolvePrefetchedLookup,
    resolveSafeStalenessAnchorFile,
    stalenessFailure,
    type CompanionWikiFallback,
    type PrefetchedCommitFiles,
    type StalenessCheckRow,
} from './git-staleness-prefetch.js'

export { stalenessFailure, type PrefetchedCommitFiles, type StalenessCheckRow } from './git-staleness-prefetch.js'
export { resolveGitWorkingDir, type GitWorkingDirInput } from './git-workdir.js'
export { resolveGitWorkingDirAsync } from './git-workdir-async.js'

export async function evaluateAnchorStaleness(
    db: Pick<IDatabaseAdapter, 'updateAnchorStatus'>,
    anchor: { id?: number; anchorPath: string; status: AnchorStatus },
    entryTimestamp: string,
    workspaceRoot: string,
    countCommitsSince: (anchorPath: string, since: string) => Promise<number>,
    workspaceId: string | undefined,
    precomputedRealRoot?: string,
    pendingUpdates?: { anchorId: number; status: AnchorStatus }[],
    wikiFallback?: CompanionWikiFallback
): Promise<StalenessCheckRow> {
    try {
        const resolvedRoot = path.resolve(workspaceRoot)
        const { relAnchorFile, fullPath } = resolveSafeStalenessAnchorFile(
            anchor.anchorPath,
            resolvedRoot
        )

        const { isDeleted, activeCountCommits } = await resolveAnchorExistenceWithWikiFallback(
            resolvedRoot,
            fullPath,
            relAnchorFile,
            anchor.anchorPath,
            precomputedRealRoot,
            countCommitsSince,
            wikiFallback
        )
        let commitsSince = 0
        let newStatus: AnchorStatus = anchor.status

        if (isDeleted) {
            newStatus = 'invalidated'
        } else {
            commitsSince = await activeCountCommits(relAnchorFile, entryTimestamp)
            if (commitsSince > 0) {
                newStatus = 'stale'
            } else if (
                anchor.status === 'pending' ||
                anchor.status === 'stale' ||
                anchor.status === 'invalidated' ||
                anchor.status === 'unresolvable'
            ) {
                newStatus = 'valid'
            }
        }

        if (newStatus !== anchor.status && anchor.id !== undefined) {
            if (pendingUpdates !== undefined) pendingUpdates.push({ anchorId: anchor.id, status: newStatus })
            else db.updateAnchorStatus(anchor.id, newStatus, workspaceId)
        }

        return {
            anchorId: anchor.id ?? 0,
            path: fenceNonCanonicalRefOrKey(anchor.anchorPath),
            oldStatus: anchor.status,
            newStatus,
            commitsSince,
            isDeleted,
        }
    } catch (err: unknown) {
        const failure = stalenessFailure(anchor, err)
        if (failure.persistUnresolvable && anchor.id !== undefined) {
            if (pendingUpdates !== undefined) {
                pendingUpdates.push({ anchorId: anchor.id, status: 'unresolvable' })
            } else {
                db.updateAnchorStatus(anchor.id, 'unresolvable', workspaceId)
            }
        }
        return failure.row
    }
}

export function resolveStalenessTargetWorkspaces(
    db: Pick<IDatabaseAdapter, 'getEntryByIdIncludeDeleted'>,
    rawWs: string | undefined,
    rawProj: number | undefined,
    resolvedEntryId: number | undefined,
    registry: ToolHandlerConfig['projectRegistry'] | undefined,
    config: ToolHandlerConfig | undefined
): string[] {
    const defaultWs = resolveWorkspaceId(undefined, undefined, config)
    const trimmedRawWs = rawWs?.trim()
    if (trimmedRawWs !== '*') {
        return [resolveWorkspaceId(rawWs, rawProj, config)]
    }
    if (resolvedEntryId !== undefined) {
        const entry = db.getEntryByIdIncludeDeleted(resolvedEntryId, '*')
        if (!entry) throw new ResourceNotFoundError('entry', String(resolvedEntryId))
        if (typeof rawProj === 'number' && entry.projectNumber !== rawProj) {
            throw new ResourceNotFoundError('entry', String(resolvedEntryId))
        }
        return [entry.workspaceId ?? defaultWs]
    }
    const registryKeys = Object.keys(registry ?? {}).filter(
        (key) => typeof rawProj !== 'number' || registry?.[key]?.project_number === rawProj
    )
    if (registryKeys.length > 0) return Array.from(new Set(registryKeys))
    return typeof rawProj !== 'number' ? [defaultWs] : []
}

function collectStalenessTargetsForWorkspace(
    db: Pick<
        IDatabaseAdapter,
        'getEntryByIdIncludeDeleted' | 'getRecentEntries' | 'getRecentAnchoredEntries'
    >,
    wsId: string,
    rawWs: string | undefined,
    rawProj: number | undefined,
    resolvedEntryId: number | undefined,
    maxRecentEntries = 20,
    sessionId?: string,
    statusFilter?: StalenessStatusFilter
): { id: number; timestamp: string }[] {
    if (resolvedEntryId !== undefined) {
        const isWildcard = rawWs?.trim() === '*'
        const entry = db.getEntryByIdIncludeDeleted(resolvedEntryId, isWildcard ? '*' : wsId)
        if (!entry || (typeof rawProj === 'number' && entry.projectNumber !== rawProj)) {
            if (!isWildcard) throw new ResourceNotFoundError('entry', String(resolvedEntryId))
            return []
        }
        return [{ id: entry.id, timestamp: entry.timestamp }]
    }
    const projectNumber = typeof rawProj === 'number' ? rawProj : undefined
    if (typeof db.getRecentAnchoredEntries === 'function') {
        return db.getRecentAnchoredEntries(
            maxRecentEntries,
            wsId,
            projectNumber,
            sessionId,
            statusFilter
        )
    }
    const { entries: recent } = db.getRecentEntries(maxRecentEntries, undefined, undefined, undefined, false, wsId, projectNumber)
    const trimmedSession = sessionId !== undefined && sessionId.trim() !== '' ? sessionId.trim() : undefined
    const filtered = trimmedSession !== undefined ? recent.filter((r) => r.sessionId === trimmedSession) : recent
    return filtered.map((r) => ({ id: r.id, timestamp: r.timestamp }))
}

// [BOUNDARY] Wildcard '*' scans soft-skip missing, outside-root, or unsafe-.git workspaces; single-workspace calls fail closed with redacted paths on networkTransport.
async function resolveStalenessWorkspaceRoot(
    wsId: string,
    rawWs: string | undefined,
    registry: ToolHandlerConfig['projectRegistry'] | undefined,
    networkTransport: boolean,
    allowedIoRoots?: readonly string[]
): Promise<{ registryPath: string; precomputedRealRoot: string } | null> {
    const canonicalWs = findCanonicalRegistryKey(wsId, registry) ?? wsId
    const registryPath = registry?.[canonicalWs]?.path
    const precomputedRealRoot =
        registryPath !== undefined && registryPath.length > 0
            ? await tryRealpathAsync(path.resolve(registryPath))
            : undefined
    if (registryPath === undefined || registryPath.length === 0 || precomputedRealRoot === undefined) {
        if (rawWs?.trim() === '*') return null
        throw new ValidationError(
            registryPath !== undefined && registryPath.length > 0
                ? networkTransport
                    ? `Registered repository path for workspace '${wsId}' does not exist.`
                    : `Registered repository path for workspace '${wsId}' does not exist: ${registryPath}`
                : `No registered repository path for workspace '${wsId}'. Register the project path before checking its anchors.`
        )
    }
    if (allowedIoRoots !== undefined && allowedIoRoots.length > 0) {
        try {
            await assertSafeDirectoryPathAsync(precomputedRealRoot, [...allowedIoRoots])
        } catch (err: unknown) {
            if (!(err instanceof PathTraversalError)) throw err
            if (rawWs?.trim() === '*') return null
            throw new ValidationError(
                networkTransport
                    ? `Registered repository path for workspace '${wsId}' is outside allowed IO roots.`
                    : `Registered repository path for workspace '${wsId}' is outside allowed IO roots: ${registryPath}`
            )
        }
    }
    let dotGitStat: fs.Stats | null | 'error'
    try {
        dotGitStat = await fs.promises.lstat(path.join(precomputedRealRoot, '.git'))
    } catch (err: unknown) {
        dotGitStat =
            typeof err === 'object' && err !== null && 'code' in err && err.code === 'ENOENT'
                ? null
                : 'error'
    }
    // [INVARIANT] When dotGitStat === null (no direct .git), downstream staleness git spawns set
    // GIT_CEILING_DIRECTORIES = path.dirname(precomputedRealRoot) so git cannot walk up to an unverified ancestor .git.
    if (dotGitStat !== null) {
        const isSafe =
            dotGitStat !== 'error' &&
            (await verifySafeLocalGitRootFromStatAsync(precomputedRealRoot, dotGitStat, allowedIoRoots))
        if (!isSafe) {
            if (rawWs?.trim() === '*') return null
            throw new ValidationError(
                networkTransport
                    ? `Registered repository path for workspace '${wsId}' has an unsafe .git configuration.`
                    : `Registered repository path for workspace '${wsId}' has an unsafe .git configuration: ${registryPath}`
            )
        }
    }
    return { registryPath, precomputedRealRoot }
}

export interface EvaluateWorkspaceAnchorsOptions {
    db: IDatabaseAdapter
    wsId: string
    rawWs: string | undefined
    rawProj: number | undefined
    resolvedEntryId: number | undefined
    preResolvedTargets?: readonly { id: number; timestamp: string }[] | undefined
    statusFilter?: StalenessStatusFilter | undefined
    sessionId?: string | undefined
    includeInvalidated?: boolean | undefined
    includeDownstreamImpact?: boolean | undefined
    registry: ToolHandlerConfig['projectRegistry'] | undefined
    allowedIoRoots?: readonly string[] | undefined
    networkTransport?: boolean | undefined
    maxRecentEntries?: number | undefined
    maxCommitsPerAnchor?: number | undefined
    countCommitsSince: (anchorPath: string, since: string, cwd: string) => Promise<number>
    prefetchCommitsSince?:
        | ((since: string, cwd: string, maxCount: number) => Promise<PrefetchedCommitFiles[]>)
        | undefined
}

/** Evaluate all anchors in a single workspace and report whether a wildcard scan skipped it (missing path, outside allowedIoRoots, or unsafe .git). */
export async function evaluateWorkspaceAnchors(
    options: EvaluateWorkspaceAnchorsOptions
): Promise<{
    rows: StalenessCheckRow[]
    skipped: boolean
    impactedEntries?: DownstreamImpactEntry[] | undefined
}> {
    const {
        db, wsId, rawWs, rawProj, resolvedEntryId, preResolvedTargets, statusFilter, sessionId, includeInvalidated = false,
        includeDownstreamImpact = false, registry, allowedIoRoots, networkTransport = false, maxRecentEntries,
        maxCommitsPerAnchor = 25, countCommitsSince, prefetchCommitsSince,
    } = options
    const rootInfo = await resolveStalenessWorkspaceRoot(wsId, rawWs, registry, networkTransport, allowedIoRoots)
    if (rootInfo === null) return { rows: [], skipped: true }
    const { precomputedRealRoot } = rootInfo

    const targets =
        preResolvedTargets !== undefined
            ? [...preResolvedTargets]
            : collectStalenessTargetsForWorkspace(
                  db,
                  wsId,
                  rawWs,
                  rawProj,
                  resolvedEntryId,
                  maxRecentEntries ?? 20,
                  sessionId,
                  statusFilter
              )
    const anchorJobs = filterAnchorJobsByStatus(
        buildAnchorJobsForTargets(db, wsId, targets, includeInvalidated),
        statusFilter
    )
    const [companionSettled, lookupSettled] = await Promise.allSettled([
        anchorJobs.length > 0
            ? resolveCompanionWikiRoot(precomputedRealRoot, allowedIoRoots)
            : Promise.resolve(undefined),
        resolvePrefetchedLookup(anchorJobs, precomputedRealRoot, maxCommitsPerAnchor, prefetchCommitsSince),
    ])
    if (companionSettled.status === 'rejected') throw companionSettled.reason
    if (lookupSettled.status === 'rejected') throw lookupSettled.reason
    const companionWiki = companionSettled.value
    const fastLookup = lookupSettled.value
    const cachedCountCommits = buildCachedCommitCounter(precomputedRealRoot, countCommitsSince, fastLookup)
    const wikiFallback: CompanionWikiFallback | undefined =
        companionWiki !== undefined
            ? {
                  wikiRoot: companionWiki.wikiRoot,
                  wikiRealRoot: companionWiki.wikiRealRoot,
                  countCommitsSince: buildCachedCommitCounter(companionWiki.wikiRoot, countCommitsSince),
              }
            : undefined
    const pendingUpdates: { anchorId: number; status: AnchorStatus }[] = []
    const rows = await runAnchorChunksSequentially(
        anchorJobs,
        ({ anchor, entryTimestamp }) =>
            evaluateAnchorStaleness(
                db, anchor, entryTimestamp, precomputedRealRoot, cachedCountCommits,
                wsId, precomputedRealRoot, pendingUpdates, wikiFallback
            )
    )
    flushPendingAnchorUpdates(db, wsId, pendingUpdates)
    const impactedEntries = collectWorkspaceDownstreamImpact(
        db, wsId, includeDownstreamImpact, rows, anchorJobs
    )
    return { rows, skipped: false, ...(impactedEntries !== undefined ? { impactedEntries } : {}) }
}

async function evaluateWorkspaceBatches(
    targetWorkspaces: readonly string[],
    buildOptions: (wsId: string) => EvaluateWorkspaceAnchorsOptions
): Promise<Awaited<ReturnType<typeof evaluateWorkspaceAnchors>>[]> {
    const WORKSPACE_STALENESS_CONCURRENCY = 4
    const outcomes: Awaited<ReturnType<typeof evaluateWorkspaceAnchors>>[] = []
    for (let i = 0; i < targetWorkspaces.length; i += WORKSPACE_STALENESS_CONCURRENCY) {
        const batch = targetWorkspaces.slice(i, i + WORKSPACE_STALENESS_CONCURRENCY)
        // eslint-disable-next-line no-await-in-loop -- bounded workspace concurrency prevents git subprocess thrashing on wildcard '*'
        const batchOutcomes = await awaitAllSettledOrThrow(
            batch.map((wsId) => evaluateWorkspaceAnchors(buildOptions(wsId)))
        )
        outcomes.push(...batchOutcomes)
    }
    return outcomes
}

export async function runCheckEntryStaleness(
    params: unknown,
    context: ToolContext,
    countCommits: (anchorPath: string, since: string, cwd: string, maxCount: number) => Promise<number>,
    prefetchCommits?: (since: string, cwd: string, maxCount: number) => Promise<PrefetchedCommitFiles[]>
): Promise<unknown> {
    try {
        const parsed = CheckEntryStalenessParseSchema.parse(params ?? {})
        const isNetwork = isEffectiveNetworkTransport(context.config?.runtime)
        const registry = resolveEffectiveProjectRegistry(
            context.config?.projectRegistry,
            context.config?.runtime,
            context.config?.allowedIoRoots
        )
        assertNoStalenessAliasConflicts(parsed, registry)
        const resolvedEntryId = parsed.entry_id ?? parsed.entryId
        const resolvedEntryIds = parsed.entry_ids ?? parsed.entryIds
        const statusFilter = parsed.status_filter ?? parsed.statusFilter
        const rawWs = (parsed.workspace_id ?? parsed.workspaceId)?.trim()
        const rawProj = parsed.project_number ?? parsed.projectNumber
        const includeInvalidated = parsed.include_invalidated ?? parsed.includeInvalidated ?? false
        const includeDownstreamImpact =
            parsed.include_downstream_impact ?? parsed.includeDownstreamImpact ?? false
        const transitionsOnly = parsed.transitions_only ?? parsed.transitionsOnly ?? false
        const batchPlan =
            resolvedEntryIds !== undefined
                ? resolveBatchTargetsByWorkspace(context.db, resolvedEntryIds, rawWs, rawProj, context.config)
                : undefined
        const targetWorkspaces =
            batchPlan !== undefined
                ? batchPlan.workspaces
                : resolveStalenessTargetWorkspaces(context.db, rawWs, rawProj, resolvedEntryId, registry, context.config)

        const defaultMaxRecentEntries = targetWorkspaces.length > 1 ? 8 : 20
        const maxPerWorkspace = targetWorkspaces.length > 1 ? 20 : 50
        const maxRecentEntries =
            parsed.limit !== undefined
                ? Math.min(parsed.limit, maxPerWorkspace)
                : defaultMaxRecentEntries
        const maxCommitsPerAnchor = targetWorkspaces.length > 1 ? 5 : 25
        const outcomes = await evaluateWorkspaceBatches(targetWorkspaces, (wsId) => ({
            db: context.db,
            wsId,
            rawWs,
            rawProj,
            resolvedEntryId,
            ...(batchPlan !== undefined
                ? { preResolvedTargets: batchPlan.targetsByWorkspace.get(wsId) }
                : {}),
            ...(statusFilter !== undefined ? { statusFilter } : {}),
            includeInvalidated,
            includeDownstreamImpact,
            ...(parsed.session_id !== undefined ? { sessionId: parsed.session_id } : {}),
            registry,
            ...(context.config?.allowedIoRoots !== undefined ? { allowedIoRoots: context.config.allowedIoRoots } : {}),
            networkTransport: isNetwork,
            maxRecentEntries,
            maxCommitsPerAnchor,
            countCommitsSince: (anchorPath, since, cwd) => countCommits(anchorPath, since, cwd, maxCommitsPerAnchor),
            ...(prefetchCommits !== undefined ? { prefetchCommitsSince: prefetchCommits } : {}),
        }))
        return formatStalenessResponse(targetWorkspaces, outcomes, transitionsOnly)
    } catch (err) {
        return formatHandlerError(err)
    }
}
