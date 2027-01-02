/**
 * Prefetched Git Commit Counter & Response Helpers
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import type { AnchorStatus } from '../../types/index.js'
import type { IDatabaseAdapter } from '../../database/core/interfaces.js'
import { mcpLogger } from '../../utils/mcp-logger.js'
import { sanitizeErrorMessageForResponse } from '../../utils/error-helpers.js'
import { assertSafeDirectoryPathAsync } from '../../utils/path-safety-async.js'
import { hasTrailingDotOrSpaceSegment, hasWinReservedDeviceSegment } from '../../utils/path-safety.js'
import { fenceNonCanonicalRefOrKey } from '../../utils/security-utils.js'
import { resolveSafeLocalGitRootAsync } from '../resources/repo-map/git-files.js'
import { normalizeSqliteUtcTimestamp, resolveStalenessBaseline } from './git-staleness-noise.js'

export interface CompanionWikiFallback {
    wikiRoot: string
    wikiRealRoot: string
    countCommitsSince: (anchorPath: string, since: string) => Promise<number>
}

export function isOutsideRoot(rootPath: string, candidatePath: string): boolean {
    const relPath =
        process.platform === 'win32'
            ? path.relative(rootPath.toLowerCase(), candidatePath.toLowerCase())
            : path.relative(rootPath, candidatePath)
    return relPath === '..' || relPath.startsWith('..' + path.sep) || path.isAbsolute(relPath)
}

const STALENESS_LINE_SUFFIX_RE = /:L?\d+(?:[-:]L?\d+)?$/i

export function resolveSafeStalenessAnchorFile(
    rawAnchorPath: string,
    resolvedRoot: string
): { relAnchorFile: string; fullPath: string } {
    const normalizedRaw = rawAnchorPath.replace(/\\/g, '/')
    const hashIdx = normalizedRaw.indexOf('#')
    const withoutSymbol = (hashIdx >= 0 ? normalizedRaw.slice(0, hashIdx) : normalizedRaw).trim()
    const candidatePath = withoutSymbol.replace(STALENESS_LINE_SUFFIX_RE, '').trim()
    const hasWinDrivePrefix = process.platform === 'win32' && /^[A-Za-z]:\//.test(candidatePath)
    const pathBody = hasWinDrivePrefix ? candidatePath.slice(3) : candidatePath
    if (
        candidatePath === '' ||
        pathBody === '' ||
        candidatePath.startsWith('//') ||
        pathBody.includes(':') ||
        hasWinReservedDeviceSegment(pathBody) ||
        hasTrailingDotOrSpaceSegment(pathBody)
    ) {
        throw new Error(`Path traversal detected: ${rawAnchorPath}`)
    }
    const fullPath = path.resolve(resolvedRoot, candidatePath)
    if (isOutsideRoot(resolvedRoot, fullPath)) {
        throw new Error(`Path traversal detected: ${rawAnchorPath}`)
    }
    const alignedRoot =
        hasWinDrivePrefix && /^[A-Za-z]:/.test(resolvedRoot) && /^[A-Za-z]:/.test(fullPath)
            ? fullPath.charAt(0) + resolvedRoot.slice(1)
            : resolvedRoot
    const relAnchorFile = path.relative(alignedRoot, fullPath).replace(/\\/g, '/') || '.'
    return { relAnchorFile, fullPath }
}

// [INTENT] Returns true if the anchor is missing (ENOENT), false if it exists inside realRoot; throws on symlink or root escape.
export async function assertAnchorWithinRealWorkspaceRoot(
    resolvedRoot: string,
    fullPath: string,
    rawAnchorPath: string,
    precomputedRealRoot?: string
): Promise<boolean> {
    try {
        if ((await fs.promises.lstat(fullPath)).isSymbolicLink()) {
            throw new Error(`Path traversal detected: ${rawAnchorPath}`)
        }
        const [realRoot, realFull] = await Promise.all([
            precomputedRealRoot !== undefined
                ? Promise.resolve(precomputedRealRoot)
                : fs.promises.realpath(resolvedRoot).catch(() => resolvedRoot),
            fs.promises.realpath(fullPath),
        ])
        if (isOutsideRoot(realRoot, realFull)) {
            throw new Error(`Path traversal detected: ${rawAnchorPath}`)
        }
        return false
    } catch (err) {
        if (isEnoent(err)) return true
        throw err
    }
}

export function buildCachedCommitCounter(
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

/**
 * Detect a sibling `<repo>.wiki` git repository (non-symlink directory containing `.git`)
 * so wiki `.md` anchors logged under the parent project workspace resolve accurately
 * instead of false-invalidating against the main repo root.
 */
export async function resolveCompanionWikiRoot(
    resolvedRoot: string,
    allowedIoRoots?: readonly string[]
): Promise<{ wikiRoot: string; wikiRealRoot: string } | undefined> {
    const wikiRoot = `${resolvedRoot}.wiki`
    try {
        const stat = await fs.promises.lstat(wikiRoot)
        if (stat.isSymbolicLink() || !stat.isDirectory()) return undefined
        const safeWikiRoot = await resolveSafeLocalGitRootAsync(wikiRoot, allowedIoRoots)
        if (safeWikiRoot === null) return undefined
        const wikiRealRoot = await fs.promises.realpath(safeWikiRoot).catch(() => safeWikiRoot)
        if (allowedIoRoots !== undefined && allowedIoRoots.length > 0) {
            await assertSafeDirectoryPathAsync(wikiRealRoot, [...allowedIoRoots])
        }
        return { wikiRoot, wikiRealRoot }
    } catch (err: unknown) {
        if (!isEnoent(err)) {
            mcpLogger.debug('GitStaleness', 'Companion wiki repo check skipped', {
                error: err instanceof Error ? err.message : String(err),
            })
        }
        return undefined
    }
}

export interface StalenessCheckRow {
    anchorId: number
    path: string
    oldStatus: AnchorStatus
    newStatus: AnchorStatus
    commitsSince: number
    isDeleted: boolean
    /** Set when git failed for a reason other than a missing path or rejected traversal. */
    error?: string
}

export function isEnoent(err: unknown): boolean {
    return typeof err === 'object' && err !== null && 'code' in err && err.code === 'ENOENT'
}

/**
 * A missing path or a rejected traversal is a permanent resolution failure.
 * Other errors, including a failed git command, leave the stored status alone
 * and surface `error` on the row so the caller does not report success.
 */
export function stalenessFailure(
    anchor: { id?: number; anchorPath: string; status: AnchorStatus },
    err: unknown
): { row: StalenessCheckRow; persistUnresolvable: boolean } {
    const message = err instanceof Error ? err.message : String(err)
    const missingPath = isEnoent(err)
    const pathRejected = message.includes('Path traversal detected')
    if (missingPath || pathRejected) {
        return {
            persistUnresolvable: anchor.status !== 'unresolvable' && anchor.id !== undefined,
            row: {
                anchorId: anchor.id ?? 0,
                path: fenceNonCanonicalRefOrKey(anchor.anchorPath),
                oldStatus: anchor.status,
                newStatus: 'unresolvable',
                commitsSince: 0,
                isDeleted: missingPath,
            },
        }
    }

    mcpLogger.warning('git', 'Staleness check failed', {
        path: anchor.anchorPath,
        error: message,
    })
    return {
        persistUnresolvable: false,
        row: {
            anchorId: anchor.id ?? 0,
            path: fenceNonCanonicalRefOrKey(anchor.anchorPath),
            oldStatus: anchor.status,
            newStatus: anchor.status,
            commitsSince: 0,
            isDeleted: false,
            error: sanitizeErrorMessageForResponse(message),
        },
    }
}

// [INVARIANT] rows and anchorJobs must remain 1:1 index-aligned (never filter or reorder rows before calling).
export function collectWorkspaceDownstreamImpact(
    db: Pick<IDatabaseAdapter, 'getDownstreamImpact'>,
    wsId: string,
    includeDownstreamImpact: boolean,
    rows: readonly StalenessCheckRow[],
    anchorJobs: readonly { entryId: number }[]
): { entry_id: number; relationship_type: string; source_entry_id: number }[] | undefined {
    if (!includeDownstreamImpact || typeof db.getDownstreamImpact !== 'function') return undefined
    const staleOrInvalidatedIds: number[] = []
    for (let i = 0; i < rows.length; i++) {
        const row = rows[i]
        const job = anchorJobs[i]
        if (
            row !== undefined &&
            job !== undefined &&
            row.error === undefined &&
            (row.newStatus === 'invalidated' || row.newStatus === 'stale')
        ) {
            staleOrInvalidatedIds.push(job.entryId)
        }
    }
    if (staleOrInvalidatedIds.length === 0) return undefined
    const impacted = db.getDownstreamImpact(staleOrInvalidatedIds, wsId, 10)
    return impacted.length > 0 ? impacted : undefined
}

export interface StalenessSummary {
    checked: number
    changed: number
    invalidated: number
    errors: number
    unchangedOmitted: number
}

function summarizeStalenessRows(
    allResults: readonly StalenessCheckRow[],
    transitionsOnly: boolean
): { results: StalenessCheckRow[]; summary: StalenessSummary } {
    let changed = 0
    let invalidated = 0
    let errors = 0
    for (const row of allResults) {
        if (row.error !== undefined) errors++
        if (row.oldStatus !== row.newStatus) changed++
        if (row.newStatus === 'invalidated') invalidated++
    }
    // [INVARIANT] Always retain error rows even when transitionsOnly is true so failures never hide.
    const results = transitionsOnly
        ? allResults.filter((row) => row.oldStatus !== row.newStatus || row.error !== undefined)
        : [...allResults]
    return {
        results,
        summary: {
            checked: allResults.length,
            changed,
            invalidated,
            errors,
            unchangedOmitted: allResults.length - results.length,
        },
    }
}

export function formatStalenessResponse(
    targetWorkspaces: string[],
    outcomes: {
        rows: StalenessCheckRow[]
        skipped: boolean
        impactedEntries?: { entry_id: number; relationship_type: string; source_entry_id: number }[] | undefined
    }[],
    transitionsOnly = false
): Record<string, unknown> {
    const allResults: StalenessCheckRow[] = []
    const skippedWorkspaces: string[] = []
    const impactedSeen = new Set<string>()
    const mergedImpacted: { entry_id: number; relationship_type: string; source_entry_id: number }[] = []
    for (let i = 0; i < targetWorkspaces.length; i++) {
        const wsId = targetWorkspaces[i]
        const outcome = outcomes[i]
        if (wsId === undefined || outcome === undefined) continue
        if (outcome.skipped) {
            skippedWorkspaces.push(fenceNonCanonicalRefOrKey(wsId))
            continue
        }
        allResults.push(...outcome.rows)
        for (const imp of outcome.impactedEntries ?? []) {
            const key = `${String(imp.entry_id)}:${imp.relationship_type}:${String(imp.source_entry_id)}`
            if (impactedSeen.has(key)) continue
            impactedSeen.add(key)
            mergedImpacted.push(imp)
        }
    }
    mergedImpacted.sort(
        (a, b) =>
            b.entry_id - a.entry_id ||
            b.source_entry_id - a.source_entry_id ||
            a.relationship_type.localeCompare(b.relationship_type)
    )
    const impacted = mergedImpacted.length > 0 ? { impacted_entries: mergedImpacted.slice(0, 10) } : {}
    const { results, summary } = summarizeStalenessRows(allResults, transitionsOnly)

    const failureMessages = allResults
        .filter((row) => row.error !== undefined)
        .map((row) => `${row.path}: ${row.error ?? ''}`)
    const skipped = skippedWorkspaces.length > 0 ? { skippedWorkspaces } : {}
    if (failureMessages.length > 0) {
        return {
            success: false,
            results,
            summary,
            error: failureMessages.join('; '),
            code: 'GIT_ERROR',
            category: 'internal',
            suggestion: 'Verify the registered repository path and git history, then retry.',
            recoverable: true,
            ...skipped,
        }
    }
    if (
        allResults.length === 0 &&
        skippedWorkspaces.length > 0 &&
        skippedWorkspaces.length === targetWorkspaces.length
    ) {
        return {
            success: false,
            results,
            summary,
            error: 'No anchor check ran because no workspace had a registered repository path.',
            code: 'CONFIGURATION_ERROR',
            category: 'configuration',
            suggestion: 'Register a local repository path for the workspace via register_project before running check_entry_staleness.',
            recoverable: true,
            skippedWorkspaces,
        }
    }
    return { success: true, results, summary, ...skipped, ...impacted }
}

export interface PrefetchedCommitFiles {
    date: string
    files?: readonly { file: string; oldFile?: string | undefined }[] | undefined
    isFilesTruncated?: boolean | undefined
    nonSemantic?: boolean | undefined
}

export function normalizeRepoRelPath(p: string): string {
    const clean = p.replace(/\\/g, '/').replace(/^\.\//, '')
    return process.platform === 'win32' ? clean.toLowerCase() : clean
}

export function buildPrefetchedCommitCounter(
    prefetched: readonly PrefetchedCommitFiles[],
    fetchCap: number,
    maxCommitsPerAnchor: number
): (anchorPath: string, since: string) => number | undefined {
    const indexed = prefetched.map((c) => {
        const paths = new Set<string>()
        for (const f of c.files ?? []) {
            paths.add(normalizeRepoRelPath(f.file))
            if (f.oldFile !== undefined) paths.add(normalizeRepoRelPath(f.oldFile))
        }
        return {
            epochMs: Date.parse(c.date),
            paths,
            truncated: c.isFilesTruncated === true,
            nonSemantic: c.nonSemantic === true,
        }
    })
    const windowTruncated = prefetched.length >= fetchCap
    const oldestMs = indexed.reduce(
        (m, c) => (!Number.isNaN(c.epochMs) && c.epochMs < m ? c.epochMs : m),
        Infinity
    )
    return (anchorPath: string, since: string): number | undefined => {
        const sinceMs = Date.parse(normalizeSqliteUtcTimestamp(since))
        if (Number.isNaN(sinceMs)) return undefined
        const target = normalizeRepoRelPath(anchorPath)
        let hits = 0
        let sawTruncated = false
        for (const c of indexed) {
            if (c.nonSemantic || Number.isNaN(c.epochMs) || c.epochMs < sinceMs) continue
            if (c.paths.has(target)) hits++
            else if (c.truncated) sawTruncated = true
        }
        // [INVARIANT] Fall back to per-anchor git only when 0 hits may be a truncation false negative; hits > 0 already proves staleness.
        if (hits === 0 && (sawTruncated || (windowTruncated && sinceMs <= oldestMs))) return undefined
        return Math.min(hits, maxCommitsPerAnchor)
    }
}

export async function resolvePrefetchedLookup(
    anchorJobs: readonly { entryTimestamp: string }[],
    registryPath: string,
    maxCommitsPerAnchor: number,
    prefetchCommitsSince:
        | ((since: string, cwd: string, maxCount: number) => Promise<PrefetchedCommitFiles[]>)
        | undefined
): Promise<((anchorPath: string, since: string) => number | undefined) | undefined> {
    if (prefetchCommitsSince === undefined || anchorJobs.length < 4) return undefined
    let earliestSince = normalizeSqliteUtcTimestamp(anchorJobs[0]?.entryTimestamp ?? '')
    let earliestMs = Date.parse(earliestSince)
    for (const job of anchorJobs) {
        const normalizedJobTs = normalizeSqliteUtcTimestamp(job.entryTimestamp)
        const ms = Date.parse(normalizedJobTs)
        if (!Number.isNaN(ms) && (Number.isNaN(earliestMs) || ms < earliestMs)) {
            earliestMs = ms
            earliestSince = normalizedJobTs
        }
    }
    if (earliestSince === '') return undefined
    try {
        const prefetched = await prefetchCommitsSince(earliestSince, registryPath, 500)
        return buildPrefetchedCommitCounter(prefetched, 500, maxCommitsPerAnchor)
    } catch (err: unknown) {
        mcpLogger.debug(
            'GitStaleness',
            'Prefetched git commit counter failed; using per-anchor fallback',
            { error: err instanceof Error ? err.message : String(err) }
        )
        return undefined
    }
}

export function flushPendingAnchorUpdates(
    db: IDatabaseAdapter,
    wsId: string,
    pendingUpdates: readonly { anchorId: number; status: AnchorStatus }[]
): void {
    if (pendingUpdates.length === 0) return
    const flushUpdates = (): void => {
        for (const u of pendingUpdates) db.updateAnchorStatus(u.anchorId, u.status, wsId)
    }
    if (typeof db.executeInTransaction === 'function') db.executeInTransaction(flushUpdates)
    else flushUpdates()
}

export function buildAnchorJobsForTargets(
    db: IDatabaseAdapter,
    wsId: string,
    targets: readonly { id: number; timestamp: string }[],
    includeInvalidated: boolean
): {
    entryId: number
    anchor: { id?: number; anchorPath: string; status: AnchorStatus }
    entryTimestamp: string
}[] {
    const anchorsByEntry =
        targets.length > 0 && typeof db.getAnchorsByEntryIds === 'function'
            ? db.getAnchorsByEntryIds(targets.map((t) => t.id), wsId)
            : undefined
    const jobs: {
        entryId: number
        anchor: { id?: number; anchorPath: string; status: AnchorStatus }
        entryTimestamp: string
    }[] = []
    for (const target of targets) {
        const anchors =
            anchorsByEntry !== undefined
                ? (anchorsByEntry.get(target.id) ?? [])
                : db.getAnchorsByEntryId(target.id, wsId)
        for (const anchor of anchors) {
            if (!includeInvalidated && anchor.status === 'invalidated') continue
            jobs.push({
                entryId: target.id,
                anchor,
                entryTimestamp: resolveStalenessBaseline(target.timestamp, anchor.reviewedAt),
            })
        }
    }
    return jobs
}
