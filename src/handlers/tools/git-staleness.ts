import { execFile } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'

const execFileAsync = promisify(execFile)
import type { AnchorStatus, ToolContext, ToolHandlerConfig } from '../../types/index.js'
import type { IDatabaseAdapter } from '../../database/core/interfaces.js'
import { formatHandlerError } from '../../utils/error-helpers.js'
import { ValidationError, ResourceNotFoundError } from '../../types/errors.js'
import {
    findCanonicalRegistryKey,
    loadProjectRegistryFromConfig,
    resolveWorkspaceId,
} from '../../utils/workspace-resolver.js'
import { parseCanonicalPositiveInt } from '../../utils/safe-positive-int.js'
import {
    assertAnchorWithinRealWorkspaceRoot,
    formatStalenessResponse,
    isOutsideRoot,
    resolveCompanionWikiRoot,
    resolvePrefetchedLookup,
    stalenessFailure,
    type CompanionWikiFallback,
    type PrefetchedCommitFiles,
    type StalenessCheckRow,
} from './git-staleness-prefetch.js'

export { stalenessFailure, type PrefetchedCommitFiles, type StalenessCheckRow } from './git-staleness-prefetch.js'
export { resolveGitWorkingDir, type GitWorkingDirInput } from './git-workdir.js'
import { getSanitizedGitEnv } from './git-workdir.js'

function stderrText(err: unknown): string {
    if (typeof err !== 'object' || err === null || !('stderr' in err)) return ''
    const stderr = err.stderr
    if (typeof stderr === 'string') return stderr
    if (stderr instanceof Uint8Array) return new TextDecoder().decode(stderr)
    return ''
}

/** `git describe` with no tags. Other describe failures must propagate. */
export async function readLatestGitTag(cwd: string): Promise<string | null> {
    try {
        const { stdout } = await execFileAsync('git', ['describe', '--tags', '--abbrev=0'], {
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
        if (`${message}\n${stderrText(err)}`.includes('No names found')) return null
        throw err
    }
}

async function pathExistsAsync(targetPath: string): Promise<boolean> {
    try {
        await fs.promises.access(targetPath)
        return true
    } catch {
        return false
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
        const normalizedRaw = anchor.anchorPath.replace(/\\/g, '/')
        const hashIdx = normalizedRaw.indexOf('#')
        const withoutSymbol = (hashIdx >= 0 ? normalizedRaw.slice(0, hashIdx) : normalizedRaw).trim()
        const relAnchorFile = withoutSymbol.replace(/:(\d+)(?::\d+)?$/, '').trim()
        if (relAnchorFile === '') {
            throw new Error(`Path traversal detected: ${anchor.anchorPath}`)
        }
        const fullPath = path.resolve(resolvedRoot, relAnchorFile)
        if (isOutsideRoot(resolvedRoot, fullPath)) {
            throw new Error(`Path traversal detected: ${anchor.anchorPath}`)
        }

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
    db: Pick<IDatabaseAdapter, 'getEntryByIdIncludeDeleted' | 'getRecentEntries'>,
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

function buildCachedCommitCounter(
    repoRoot: string,
    countCommitsSince: (anchorPath: string, since: string, cwd: string) => Promise<number>,
    fastLookup?: (anchorPath: string, since: string) => number | undefined
): (anchorPath: string, since: string) => Promise<number> {
    const cache = new Map<string, Promise<number>>()
    return (anchorPath: string, since: string): Promise<number> => {
        const fastCount = fastLookup?.(anchorPath, since)
        if (fastCount !== undefined) return Promise.resolve(fastCount)
        const key = `${anchorPath}\0${since}`
        let pending = cache.get(key)
        if (pending === undefined) {
            pending = countCommitsSince(anchorPath, since, repoRoot)
            cache.set(key, pending)
        }
        return pending
    }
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
    registry: ToolHandlerConfig['projectRegistry'] | undefined
    maxRecentEntries?: number | undefined
    maxCommitsPerAnchor?: number | undefined
    countCommitsSince: (anchorPath: string, since: string, cwd: string) => Promise<number>
    prefetchCommitsSince?:
        | ((since: string, cwd: string, maxCount: number) => Promise<PrefetchedCommitFiles[]>)
        | undefined
}): Promise<{ rows: StalenessCheckRow[]; skipped: boolean }> {
    const {
        db, wsId, rawWs, rawProj, resolvedEntryId, sessionId, includeInvalidated = false, registry, maxRecentEntries,
        maxCommitsPerAnchor = 25, countCommitsSince, prefetchCommitsSince,
    } = options
    const canonicalWs = findCanonicalRegistryKey(wsId, registry) ?? wsId
    const registryPath = registry?.[canonicalWs]?.path
    if (registryPath === undefined || registryPath.length === 0 || !(await pathExistsAsync(registryPath))) {
        if (rawWs?.trim() === '*') return { rows: [], skipped: true }
        throw new ValidationError(
            registryPath !== undefined && registryPath.length > 0
                ? `Registered repository path for workspace '${wsId}' does not exist: ${registryPath}`
                : `No registered repository path for workspace '${wsId}'. Register the project path before checking its anchors.`
        )
    }

    const resolvedRoot = path.resolve(registryPath)
    const [precomputedRealRoot, companionWiki] = await Promise.all([
        fs.promises.realpath(resolvedRoot).catch(() => resolvedRoot),
        resolveCompanionWikiRoot(resolvedRoot),
    ])
    const targets = collectStalenessTargetsForWorkspace(
        db, wsId, rawWs, rawProj, resolvedEntryId, maxRecentEntries ?? 20, sessionId
    )
    const anchorsByEntry =
        targets.length > 0 && typeof db.getAnchorsByEntryIds === 'function'
            ? db.getAnchorsByEntryIds(targets.map((t) => t.id), wsId)
            : undefined
    const anchorJobs: { anchor: { id?: number; anchorPath: string; status: AnchorStatus }; entryTimestamp: string }[] = []
    for (const target of targets) {
        const anchors = anchorsByEntry !== undefined ? (anchorsByEntry.get(target.id) ?? []) : db.getAnchorsByEntryId(target.id, wsId)
        for (const anchor of anchors) {
            if (!includeInvalidated && anchor.status === 'invalidated') continue
            anchorJobs.push({ anchor, entryTimestamp: target.timestamp })
        }
    }

    const fastLookup = await resolvePrefetchedLookup(anchorJobs, registryPath, maxCommitsPerAnchor, prefetchCommitsSince)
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
        db,
        anchorJobs,
        registryPath,
        cachedCountCommits,
        wsId,
        precomputedRealRoot,
        pendingUpdates,
        wikiFallback
    )
    if (pendingUpdates.length > 0) {
        const flushUpdates = (): void => {
            for (const u of pendingUpdates) db.updateAnchorStatus(u.anchorId, u.status, wsId)
        }
        if (typeof db.executeInTransaction === 'function') db.executeInTransaction(flushUpdates)
        else flushUpdates()
    }
    return { rows, skipped: false }
}

const coercedPositiveInt = z.preprocess(
    (v) => (typeof v === 'string' ? (parseCanonicalPositiveInt(v) ?? v) : v),
    z.number().int().positive()
)

const CheckEntryStalenessParseSchema = z
    .object({
        entry_id: coercedPositiveInt.optional(),
        entryId: coercedPositiveInt.optional(),
        workspace_id: z.string().max(255).optional(),
        workspaceId: z.string().max(255).optional(),
        project_number: coercedPositiveInt.optional(),
        projectNumber: coercedPositiveInt.optional(),
        session_id: z.string().max(255).optional(),
        include_invalidated: z.boolean().optional(),
        includeInvalidated: z.boolean().optional(),
        limit: z.preprocess(
            (v) => (typeof v === 'string' ? (parseCanonicalPositiveInt(v) ?? v) : v),
            z.number().int().positive().max(50)
        ).optional(),
    })
    .strict()

function assertNoStalenessAliasConflicts(parsed: z.infer<typeof CheckEntryStalenessParseSchema>): void {
    if (parsed.entry_id !== undefined && parsed.entryId !== undefined && parsed.entry_id !== parsed.entryId) {
        throw new ValidationError("Conflicting values provided for 'entry_id' and 'entryId'.")
    }
    if (
        parsed.project_number !== undefined &&
        parsed.projectNumber !== undefined &&
        parsed.project_number !== parsed.projectNumber
    ) {
        throw new ValidationError("Conflicting values provided for 'project_number' and 'projectNumber'.")
    }
    if (
        parsed.include_invalidated !== undefined &&
        parsed.includeInvalidated !== undefined &&
        parsed.include_invalidated !== parsed.includeInvalidated
    ) {
        throw new ValidationError("Conflicting values provided for 'include_invalidated' and 'includeInvalidated'.")
    }
    const wsA = parsed.workspace_id?.trim()
    const wsB = parsed.workspaceId?.trim()
    if (wsA !== undefined && wsB !== undefined && wsA.toLowerCase() !== wsB.toLowerCase()) {
        throw new ValidationError("Conflicting values provided for 'workspace_id' and 'workspaceId'.")
    }
}

/** Execute `check_entry_staleness` across target workspaces and format the aggregate result. */
export async function runCheckEntryStaleness(
    params: unknown,
    context: ToolContext,
    countCommits: (anchorPath: string, since: string, cwd: string, maxCount: number) => Promise<number>,
    prefetchCommits?: (since: string, cwd: string, maxCount: number) => Promise<PrefetchedCommitFiles[]>
): Promise<unknown> {
    try {
        const parsed = CheckEntryStalenessParseSchema.parse(params)
        assertNoStalenessAliasConflicts(parsed)
        const resolvedEntryId = parsed.entry_id ?? parsed.entryId
        const rawWs = (parsed.workspace_id ?? parsed.workspaceId)?.trim()
        const rawProj = parsed.project_number ?? parsed.projectNumber
        const includeInvalidated = parsed.include_invalidated ?? parsed.includeInvalidated ?? false
        const registry = context.config?.projectRegistry ?? loadProjectRegistryFromConfig()
        const targetWorkspaces = resolveStalenessTargetWorkspaces(context.db, rawWs, rawProj, resolvedEntryId, registry, context.config)

        const defaultMaxRecentEntries = targetWorkspaces.length > 1 ? 8 : 20
        const maxRecentEntries =
            parsed.limit !== undefined
                ? Math.min(parsed.limit, defaultMaxRecentEntries)
                : defaultMaxRecentEntries
        const maxCommitsPerAnchor = targetWorkspaces.length > 1 ? 5 : 25
        const outcomes = await awaitAllSettledOrThrow(
            targetWorkspaces.map((wsId) =>
                evaluateWorkspaceAnchors({
                    db: context.db,
                    wsId,
                    rawWs,
                    rawProj,
                    resolvedEntryId,
                    includeInvalidated,
                    ...(parsed.session_id !== undefined ? { sessionId: parsed.session_id } : {}),
                    registry,
                    maxRecentEntries,
                    maxCommitsPerAnchor,
                    countCommitsSince: (anchorPath, since, cwd) => countCommits(anchorPath, since, cwd, maxCommitsPerAnchor),
                    ...(prefetchCommits !== undefined ? { prefetchCommitsSince: prefetchCommits } : {}),
                })
            )
        )
        return formatStalenessResponse(targetWorkspaces, outcomes)
    } catch (err) {
        return formatHandlerError(err)
    }
}
