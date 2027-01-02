/**
 * [INTENT] Acyclic leaf helpers for path-coverage predicates, Git rename walkback,
 * ancestry-aware Critical-blocker resolution, and per-kind score accumulators.
 * [INVARIANT] Imports only leaf interfaces and `audit-trust-ancestry-index.ts` so
 * `audit-trust-summary.ts` and `audit-trust-domain-matchers.ts` form a strict DAG.
 */
import type { AuditRunRecord } from '../../database/core/audit-runs-interfaces.js'
import type { AncestryCommitRecord, GitAncestrySnapshot } from './audit-trust-git.js'
import {
    matchesScopePaths,
    resolveCommitIndex,
    scopePathsHasWildcard,
    walkInvertedFileTouches,
    type AncestryIndex,
    type CoreKindStatsAccumulator,
} from './audit-trust-ancestry-index.js'

export function scopePathCoversFile(scopePath: string, filePath: string): boolean {
    return scopePath === '*' || filePath === scopePath || filePath.startsWith(`${scopePath}/`)
}

export function runCoversFilePath(run: Pick<AuditRunRecord, 'scopePaths'>, filePath: string): boolean {
    return matchesScopePaths(run.scopePaths, filePath)
}

export function lookupRunIdx(
    snapshot: GitAncestrySnapshot,
    runSha: string,
    index?: AncestryIndex
): number {
    if (index !== undefined) {
        return resolveCommitIndex(index.commitIdxBySha, index.shortShaIdxCache, snapshot.commits, runSha)
    }
    const lower = runSha.trim().toLowerCase()
    if (lower.length === 0) return -1
    return snapshot.commits.findIndex((c) =>
        lower.length === 40 ? c.sha === lower : c.sha.startsWith(lower)
    )
}

function traceCommitTouchForFile(
    commit: AncestryCommitRecord,
    trackedPath: string,
    fileMap: ReadonlyMap<string, string | undefined> | undefined
): { touched: boolean; oldFile: string | undefined } {
    if (fileMap !== undefined) {
        return fileMap.has(trackedPath)
            ? { touched: true, oldFile: fileMap.get(trackedPath) }
            : { touched: false, oldFile: undefined }
    }
    const hit = commit.files.find((f) => f.file === trackedPath)
    return hit !== undefined ? { touched: true, oldFile: hit.oldFile } : { touched: false, oldFile: undefined }
}

export function getRunTree(
    snapshot: GitAncestrySnapshot,
    run: AuditRunRecord,
    runIdx: number
): ReadonlySet<string> | undefined {
    return (
        snapshot.treeBySha.get(snapshot.commits[runIdx]?.sha ?? run.headSha.toLowerCase()) ??
        snapshot.treeBySha.get(run.headSha.toLowerCase())
    )
}

export function walkTrackedPathAndTouches(
    filePath: string,
    runIdx: number,
    snapshot: GitAncestrySnapshot,
    pendingModifiedSet: ReadonlySet<string>,
    index?: AncestryIndex
): { trackedPath: string; semanticTouches: number; truncated: boolean } {
    let trackedPath = filePath
    let semanticTouches = pendingModifiedSet.has(filePath) && !filePath.endsWith('.md') ? 1 : 0
    if (index !== undefined && index.earliestTruncatedIdx >= runIdx && !index.touchedFiles.has(filePath)) {
        return { trackedPath, semanticTouches, truncated: false }
    }
    if (index !== undefined && index.earliestTruncatedIdx >= runIdx) {
        const walked = walkInvertedFileTouches(filePath, runIdx, index, semanticTouches)
        return { trackedPath: walked.trackedPath, semanticTouches: walked.semanticTouches, truncated: false }
    }
    for (let i = 0; i < runIdx; i++) {
        const commit = snapshot.commits[i]
        if (commit === undefined) continue
        if (commit.isFilesTruncated) {
            return { trackedPath, semanticTouches, truncated: true }
        }
        const touch = traceCommitTouchForFile(commit, trackedPath, index?.commitFileMaps[i])
        if (!touch.touched) continue
        if (!commit.nonSemantic && !trackedPath.endsWith('.md')) semanticTouches++
        if (touch.oldFile !== undefined && touch.oldFile !== '') trackedPath = touch.oldFile
    }
    return { trackedPath, semanticTouches, truncated: false }
}

/**
 * Symmetric path-coverage predicate for both `openCounts.critical === 0` clearing runs and
 * `openCounts.critical > 0` blocking runs: walks `filePath` back to `runIdx` when untruncated
 * ancestry is available so renames into/out of `run.scopePaths` evaluate against the file's
 * path at `run.headSha` (while brand-new files keep `walked.trackedPath === filePath`).
 */
export function runCoversCriticalTargetForFile(
    run: AuditRunRecord,
    filePath: string,
    snapshot: GitAncestrySnapshot,
    pendingModifiedSet: ReadonlySet<string>,
    index?: AncestryIndex
): boolean {
    if (scopePathsHasWildcard(run.scopePaths)) return true
    const runIdx = lookupRunIdx(snapshot, run.headSha, index)
    if (runIdx < 0) return runCoversFilePath(run, filePath)
    const preTruncated = index !== undefined && index.earliestTruncatedIdx < runIdx
    if (preTruncated) return runCoversFilePath(run, filePath)
    if (index !== undefined) {
        const tracked = index.renamedFiles.has(filePath)
            ? walkInvertedFileTouches(filePath, runIdx, index).trackedPath
            : filePath
        return runCoversFilePath(run, tracked)
    }
    const walked = walkTrackedPathAndTouches(filePath, runIdx, snapshot, pendingModifiedSet, index)
    return walked.truncated
        ? runCoversFilePath(run, filePath)
        : runCoversFilePath(run, walked.trackedPath)
}

/**
 * True when a `critical === 0` run covers `filePath` (via historical rename walkback).
 * Recency and Git-ancestry ordering against blocking runs are enforced separately by `doesGitRunClearCriticalCandidate`.
 */
export function runClearsCriticalForFile(
    run: AuditRunRecord,
    filePath: string,
    snapshot: GitAncestrySnapshot,
    pendingModifiedSet: ReadonlySet<string>,
    index?: AncestryIndex
): boolean {
    return (
        run.openCounts.critical === 0 &&
        runCoversCriticalTargetForFile(run, filePath, snapshot, pendingModifiedSet, index)
    )
}

// [INVARIANT] `candidates` are ordered newest-first (`cj < ci` = newer DB record), while `snapshot.commits`
// are ordered `0 = HEAD` to older ancestors (`0 <= clearIdx < critIdx` = newer Git commit; `-1` = off-branch/db_only).
function doesGitRunClearCriticalCandidate(
    cj: number,
    clearIdx: number,
    ci: number,
    critIdx: number
): boolean {
    if (clearIdx >= 0 && critIdx >= 0) return clearIdx < critIdx || (clearIdx === critIdx && cj < ci)
    if (clearIdx >= 0) return cj < ci
    return critIdx < 0 && cj < ci
}

interface PrecomputedCriticalState {
    hasCritical: boolean
    clearCandidates: { cj: number; clearIdx: number; cand: AuditRunRecord; isWildcard: boolean }[]
    critCandidates: { ci: number; critIdx: number; run: AuditRunRecord }[]
}

const CRITICAL_STATE_CACHE = new WeakMap<
    readonly AuditRunRecord[],
    WeakMap<GitAncestrySnapshot, PrecomputedCriticalState>
>()

function getPrecomputedCriticalState(
    candidates: readonly AuditRunRecord[],
    snapshot: GitAncestrySnapshot,
    index?: AncestryIndex
): PrecomputedCriticalState {
    const canCache = Object.isFrozen(candidates)
    let bySnap = canCache ? CRITICAL_STATE_CACHE.get(candidates) : undefined
    if (canCache && bySnap === undefined) {
        bySnap = new WeakMap()
        CRITICAL_STATE_CACHE.set(candidates, bySnap)
    }
    const cached = bySnap?.get(snapshot)
    if (cached !== undefined) return cached

    const clearCandidates: PrecomputedCriticalState['clearCandidates'] = []
    const rawCrit: { ci: number; critIdx: number; run: AuditRunRecord }[] = []
    for (let i = 0; i < candidates.length; i++) {
        const cand = candidates[i]
        if (cand === undefined) continue
        if (cand.openCounts.critical <= 0) {
            clearCandidates.push({
                cj: i,
                clearIdx: lookupRunIdx(snapshot, cand.headSha, index),
                cand,
                isWildcard: scopePathsHasWildcard(cand.scopePaths),
            })
        } else {
            rawCrit.push({
                ci: i,
                critIdx: lookupRunIdx(snapshot, cand.headSha, index),
                run: cand,
            })
        }
    }
    // [INTENT] Drop critical candidates already superseded by a wildcard `['*']` clear run (on-branch, or newer off-branch when `critIdx < 0 && clearIdx < 0 && cj < ci`).
    const critCandidates = rawCrit.filter(
        ({ ci, critIdx }) =>
            !clearCandidates.some(
                ({ cj, clearIdx, isWildcard }) =>
                    isWildcard && doesGitRunClearCriticalCandidate(cj, clearIdx, ci, critIdx)
            )
    )
    const state: PrecomputedCriticalState = {
        hasCritical: critCandidates.length > 0,
        clearCandidates,
        critCandidates,
    }
    if (bySnap !== undefined) {
        bySnap.set(snapshot, state)
    }
    return state
}

/**
 * Find the highest-priority active (un-superseded) `openCounts.critical > 0` candidate covering
 * `filePath`, honoring Git ancestry so non-ancestor (`clearIdx < 0`) or backfilled older-ancestor
 * (`clearIdx > critIdx >= 0`) clean runs never clear or shadow an active on-branch critical blocker.
 */
export function findActiveCriticalCandidateForFile(
    candidates: readonly AuditRunRecord[],
    filePath: string,
    snapshot: GitAncestrySnapshot,
    pendingModifiedSet: ReadonlySet<string>,
    index?: AncestryIndex
): { ci: number; run: AuditRunRecord } | undefined {
    if (candidates.length === 0) return undefined
    const state = getPrecomputedCriticalState(candidates, snapshot, index)
    if (!state.hasCritical) return undefined
    for (const { ci, critIdx, run: critRun } of state.critCandidates) {
        if (!runCoversCriticalTargetForFile(critRun, filePath, snapshot, pendingModifiedSet, index)) continue
        const cleared = state.clearCandidates.some(
            ({ cj, clearIdx, cand }) =>
                doesGitRunClearCriticalCandidate(cj, clearIdx, ci, critIdx) &&
                runClearsCriticalForFile(cand, filePath, snapshot, pendingModifiedSet, index)
        )
        if (!cleared) return { ci, run: critRun }
    }
    return undefined
}

/** True when every scope prefix of `critRun` is covered by at least one newer `critical === 0` run. */
export function isCriticalRunSuperseded(
    critRun: Pick<AuditRunRecord, 'scopePaths'>,
    newerClearRuns: readonly Pick<AuditRunRecord, 'scopePaths'>[]
): boolean {
    if (newerClearRuns.length === 0) return false
    if (newerClearRuns.some((nr) => scopePathsHasWildcard(nr.scopePaths))) return true
    if (critRun.scopePaths.length === 0 || scopePathsHasWildcard(critRun.scopePaths)) return false
    return critRun.scopePaths.every((sp) =>
        newerClearRuns.some((nr) => matchesScopePaths(nr.scopePaths, sp))
    )
}

/** Pick the display run and active critical-blocker flag for `db_only` or empty-tree Git mode. */
export function selectDbOnlyDisplayRun(
    candidates: readonly AuditRunRecord[],
    snapshot?: GitAncestrySnapshot,
    index?: AncestryIndex
): { run: AuditRunRecord | undefined; activeCrit: boolean } {
    for (let ci = 0; ci < candidates.length; ci++) {
        const critRun = candidates[ci]
        if (critRun === undefined || critRun.openCounts.critical <= 0) continue
        const critIdx = snapshot !== undefined ? lookupRunIdx(snapshot, critRun.headSha, index) : -1
        const qualifyingClears = candidates.filter((cand, cj) => {
            if (cand.openCounts.critical > 0) return false
            const clearIdx = snapshot !== undefined ? lookupRunIdx(snapshot, cand.headSha, index) : -1
            return doesGitRunClearCriticalCandidate(cj, clearIdx, ci, critIdx)
        })
        if (!isCriticalRunSuperseded(critRun, qualifyingClears)) return { run: critRun, activeCrit: true }
    }
    const ancestorClean =
        snapshot !== undefined
            ? candidates.find((r) => r.openCounts.critical === 0 && lookupRunIdx(snapshot, r.headSha, index) >= 0)
            : undefined
    return { run: ancestorClean ?? candidates[0], activeCrit: false }
}

/** True when `candidates` contains an un-superseded `openCounts.critical > 0` run (ancestry-aware when `snapshot` is supplied). */
export function hasActiveCriticalInCandidates(
    candidates: readonly AuditRunRecord[],
    snapshot?: GitAncestrySnapshot,
    index?: AncestryIndex
): boolean {
    return selectDbOnlyDisplayRun(candidates, snapshot, index).activeCrit
}

export function createEmptyKindStats(): CoreKindStatsAccumulator {
    return {
        sumFreshness: 0,
        sumEarned: 0,
        maxCommits: 0,
        crit: false,
        matchedFiles: 0,
        primaryCandIdx: Number.POSITIVE_INFINITY,
        primaryRun: undefined,
        primaryCritCandIdx: Number.POSITIVE_INFINITY,
        primaryCritRun: undefined,
    }
}

export function recordKindStatMatch(
    stats: CoreKindStatsAccumulator | undefined,
    ci: number,
    run: AuditRunRecord,
    freshness: number,
    earned: number,
    commitsSince: number,
    isCrit: boolean
): void {
    if (stats === undefined) return
    if (isCrit) {
        stats.crit = true
        if (ci < stats.primaryCritCandIdx) {
            stats.primaryCritCandIdx = ci
            stats.primaryCritRun = run
        }
    }
    stats.matchedFiles++
    if (ci < stats.primaryCandIdx) {
        stats.primaryCandIdx = ci
        stats.primaryRun = run
    }
    stats.sumFreshness += freshness
    stats.sumEarned += earned
    if (commitsSince > stats.maxCommits) stats.maxCommits = commitsSince
}
