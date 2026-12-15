import { execFile } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
import type { AnchorStatus, ToolContext, ToolHandlerConfig } from '../../types/index.js'
import type { DownstreamImpactEntry, IDatabaseAdapter } from '../../database/core/interfaces.js'
import { formatHandlerError } from '../../utils/error-helpers.js'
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
    assertAnchorWithinRealWorkspaceRoot,
    buildAnchorJobsForTargets,
    buildCachedCommitCounter,
    collectWorkspaceDownstreamImpact,
    flushPendingAnchorUpdates,
    formatStalenessResponse,
    isOutsideRoot,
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
import { getSanitizedGitEnv } from './git-workdir.js'

function stderrText(err: unknown): string {
    if (typeof err !== 'object' || err === null || !('stderr' in err)) return ''
    const stderr = err.stderr
    if (typeof stderr === 'string') return stderr
    if (stderr instanceof Uint8Array) return new TextDecoder().decode(stderr)
    return ''
}

/** Read the latest git tag, returning `null` when `git describe` finds no tags; other errors propagate. */
export async function readLatestGitTag(cwd: string): Promise<string | null> {
    try {
        const { stdout } = await execFileAsync('git', ['--no-optional-locks', 'describe', '--tags', '--abbrev=0'], {
            cwd,
            encoding: 'utf-8',
            windowsHide: true,
            timeout: 5000,
            env: getSanitizedGitEnv(),
        })
        const described = stdout.trim()
        return described === '' || described.startsWith('-') ? null : described
    } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err)
        const combined = `${message}\n${stderrText(err)}`
        if (combined.includes('No names found')) return null
        if (/not a git repository/i.test(combined)) {
            throw new ValidationError(
                `Git command failed because '${cwd}' is not a valid git repository. Pass a registered repo, project_number, or valid git cwd.`
            )
        }
        throw err
    }
}

async function tryRealpathAsync(targetPath: string): Promise<string | undefined> {
    try {
        return await fs.promises.realpath(targetPath)
    } catch {
        return undefined
    }
}

async function resolveAnchorExistenceWithWikiFallback(
    resolvedRoot: string,
    fullPath: string,
    relAnchorFile: string,
    rawAnchorPath: string,
    precomputedRealRoot: string | undefined,
    countCommitsSince: (anchorPath: string, since: string) => Promise<number>,
    wikiFallback: CompanionWikiFallback | undefined
): Promise<{ isDeleted: boolean; activeCountCommits: (anchorPath: string, since: string) => Promise<number> }> {
    const isDeleted = await assertAnchorWithinRealWorkspaceRoot(
        resolvedRoot,
        fullPath,
        rawAnchorPath,
        precomputedRealRoot
    )
    if (isDeleted && wikiFallback !== undefined) {
        const wikiFullPath = path.resolve(wikiFallback.wikiRoot, relAnchorFile)
        if (!isOutsideRoot(wikiFallback.wikiRoot, wikiFullPath)) {
            const wikiDeleted = await assertAnchorWithinRealWorkspaceRoot(
                wikiFallback.wikiRoot,
                wikiFullPath,
                rawAnchorPath,
                wikiFallback.wikiRealRoot
            )
            if (!wikiDeleted) {
                return { isDeleted: false, activeCountCommits: wikiFallback.countCommitsSince }
            }
        }
    }
    return { isDeleted, activeCountCommits: countCommitsSince }
}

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
            path: anchor.anchorPath,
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

/** Resolve target workspaces to scan during `check_entry_staleness`. */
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
    sessionId?: string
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
        return db.getRecentAnchoredEntries(maxRecentEntries, wsId, projectNumber, sessionId)
    }
    const { entries: recent } = db.getRecentEntries(maxRecentEntries, undefined, undefined, undefined, false, wsId, projectNumber)
    const trimmedSession = sessionId !== undefined && sessionId.trim() !== '' ? sessionId.trim() : undefined
    const filtered = trimmedSession !== undefined ? recent.filter((r) => r.sessionId === trimmedSession) : recent
    return filtered.map((r) => ({ id: r.id, timestamp: r.timestamp }))
}

async function awaitAllSettledOrThrow<T>(tasks: readonly Promise<T>[]): Promise<T[]> {
    const settled = await Promise.allSettled(tasks)
    const values: T[] = []
    for (const outcome of settled) {
        if (outcome.status === 'rejected') {
            throw outcome.reason instanceof Error
                ? outcome.reason
                : new Error(String(outcome.reason))
        }
        values.push(outcome.value)
    }
    return values
}

async function runAnchorChunkSettled(
    db: IDatabaseAdapter,
    chunk: readonly { anchor: { id?: number; anchorPath: string; status: AnchorStatus }; entryTimestamp: string }[],
    registryPath: string,
    cachedCountCommits: (anchorPath: string, since: string) => Promise<number>,
    wsId: string,
    precomputedRealRoot: string,
    pendingUpdates: { anchorId: number; status: AnchorStatus }[],
    wikiFallback?: CompanionWikiFallback
): Promise<StalenessCheckRow[]> {
    return awaitAllSettledOrThrow(
        chunk.map(({ anchor, entryTimestamp }) =>
            evaluateAnchorStaleness(
                db, anchor, entryTimestamp, registryPath, cachedCountCommits,
                wsId, precomputedRealRoot, pendingUpdates, wikiFallback
            )
        )
    )
}

async function runAnchorChunksSequentially(
    db: IDatabaseAdapter,
    anchorJobs: readonly { anchor: { id?: number; anchorPath: string; status: AnchorStatus }; entryTimestamp: string }[],
    registryPath: string,
    cachedCountCommits: (anchorPath: string, since: string) => Promise<number>,
    wsId: string,
    precomputedRealRoot: string,
    pendingUpdates: { anchorId: number; status: AnchorStatus }[],
    wikiFallback?: CompanionWikiFallback
): Promise<StalenessCheckRow[]> {
    const STALENESS_CONCURRENCY = 8
    const chunks: (typeof anchorJobs)[] = []
    for (let i = 0; i < anchorJobs.length; i += STALENESS_CONCURRENCY) {
        chunks.push(anchorJobs.slice(i, i + STALENESS_CONCURRENCY))
    }
    const rows: StalenessCheckRow[] = []
    await chunks.reduce(async (prev, chunk) => {
        await prev
        rows.push(
            ...(await runAnchorChunkSettled(
                db,
                chunk,
                registryPath,
                cachedCountCommits,
                wsId,
                precomputedRealRoot,
                pendingUpdates,
                wikiFallback
            ))
        )
    }, Promise.resolve())
    return rows
}

/** Evaluate all anchors in a single workspace and report whether it was skipped for missing a path. */
export async function evaluateWorkspaceAnchors(options: {
    db: IDatabaseAdapter
    wsId: string
    rawWs: string | undefined
    rawProj: number | undefined
    resolvedEntryId: number | undefined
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
}): Promise<{
    rows: StalenessCheckRow[]
    skipped: boolean
    impactedEntries?: DownstreamImpactEntry[] | undefined
}> {
    const {
        db, wsId, rawWs, rawProj, resolvedEntryId, sessionId, includeInvalidated = false,
        includeDownstreamImpact = false, registry, allowedIoRoots, networkTransport = false, maxRecentEntries,
        maxCommitsPerAnchor = 25, countCommitsSince, prefetchCommitsSince,
    } = options
    const canonicalWs = findCanonicalRegistryKey(wsId, registry) ?? wsId
    const registryPath = registry?.[canonicalWs]?.path
    const precomputedRealRoot =
        registryPath !== undefined && registryPath.length > 0
            ? await tryRealpathAsync(path.resolve(registryPath))
            : undefined
    if (registryPath === undefined || registryPath.length === 0 || precomputedRealRoot === undefined) {
        if (rawWs?.trim() === '*') return { rows: [], skipped: true }
        throw new ValidationError(
            registryPath !== undefined && registryPath.length > 0
                ? networkTransport
                    ? `Registered repository path for workspace '${wsId}' does not exist.`
                    : `Registered repository path for workspace '${wsId}' does not exist: ${registryPath}`
                : `No registered repository path for workspace '${wsId}'. Register the project path before checking its anchors.`
        )
    }

    const targets = collectStalenessTargetsForWorkspace(
        db, wsId, rawWs, rawProj, resolvedEntryId, maxRecentEntries ?? 20, sessionId
    )
    const anchorJobs = buildAnchorJobsForTargets(db, wsId, targets, includeInvalidated)
    const [companionSettled, lookupSettled] = await Promise.allSettled([
        anchorJobs.length > 0
            ? resolveCompanionWikiRoot(path.resolve(registryPath), allowedIoRoots)
            : Promise.resolve(undefined),
        resolvePrefetchedLookup(anchorJobs, registryPath, maxCommitsPerAnchor, prefetchCommitsSince),
    ])
    if (companionSettled.status === 'rejected') throw companionSettled.reason
    if (lookupSettled.status === 'rejected') throw lookupSettled.reason
    const companionWiki = companionSettled.value
    const fastLookup = lookupSettled.value
    const cachedCountCommits = buildCachedCommitCounter(registryPath, countCommitsSince, fastLookup)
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
        db, anchorJobs, registryPath, cachedCountCommits, wsId, precomputedRealRoot, pendingUpdates, wikiFallback
    )
    flushPendingAnchorUpdates(db, wsId, pendingUpdates)
    const impactedEntries = collectWorkspaceDownstreamImpact(
        db, wsId, includeDownstreamImpact, rows, anchorJobs
    )
    return { rows, skipped: false, ...(impactedEntries !== undefined ? { impactedEntries } : {}) }
}

/** Execute `check_entry_staleness` across target workspaces and format the aggregate result. */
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
        const rawWs = (parsed.workspace_id ?? parsed.workspaceId)?.trim()
        const rawProj = parsed.project_number ?? parsed.projectNumber
        const includeInvalidated = parsed.include_invalidated ?? parsed.includeInvalidated ?? false
        const includeDownstreamImpact =
            parsed.include_downstream_impact ?? parsed.includeDownstreamImpact ?? false
        const targetWorkspaces = resolveStalenessTargetWorkspaces(context.db, rawWs, rawProj, resolvedEntryId, registry, context.config)

        const defaultMaxRecentEntries = targetWorkspaces.length > 1 ? 8 : 20
        const maxPerWorkspace = targetWorkspaces.length > 1 ? 20 : 50
        const maxRecentEntries =
            parsed.limit !== undefined
                ? Math.min(parsed.limit, maxPerWorkspace)
                : defaultMaxRecentEntries
        const maxCommitsPerAnchor = targetWorkspaces.length > 1 ? 5 : 25
        const WORKSPACE_STALENESS_CONCURRENCY = 4
        const outcomes: Awaited<ReturnType<typeof evaluateWorkspaceAnchors>>[] = []
        for (let i = 0; i < targetWorkspaces.length; i += WORKSPACE_STALENESS_CONCURRENCY) {
            const batch = targetWorkspaces.slice(i, i + WORKSPACE_STALENESS_CONCURRENCY)
            // eslint-disable-next-line no-await-in-loop -- bounded workspace concurrency prevents git subprocess thrashing on wildcard '*'
            const batchOutcomes = await awaitAllSettledOrThrow(
                batch.map((wsId) =>
                    evaluateWorkspaceAnchors({
                        db: context.db,
                        wsId,
                        rawWs,
                        rawProj,
                        resolvedEntryId,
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
                    })
                )
            )
            outcomes.push(...batchOutcomes)
        }
        return formatStalenessResponse(targetWorkspaces, outcomes)
    } catch (err) {
        return formatHandlerError(err)
    }
}
