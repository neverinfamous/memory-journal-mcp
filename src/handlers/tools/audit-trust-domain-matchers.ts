/**
 * [INTENT] File/directory prefix coverage, domain-specific touch matchers, and weight helpers
 * for audit-driven trust scoring.
 */
import type { AuditRunRecord } from '../../database/core/audit-runs-interfaces.js'
import type { AncestryCommitRecord, GitAncestrySnapshot } from './audit-trust-git.js'
import {
    BIG_FOUR_CORE_AUDIT_SET,
    DEFAULT_SUPPLEMENTARY_AUDIT_PROFILE,
} from './audit-trust-schemas.js'
import {
    resolveCommitIndex,
    type AncestryIndex,
    type CoreKindStatsAccumulator,
    type PrecomputedSuppScore,
} from './audit-trust-summary.js'
import { walkInvertedFileTouches } from './audit-trust-ancestry-index.js'

export function resolveEffectiveAuditProfile(configured?: readonly string[]): string[] {
    const filtered: string[] = []
    const seen = new Set<string>()
    for (const slug of configured ?? []) {
        if (!BIG_FOUR_CORE_AUDIT_SET.has(slug) && !seen.has(slug)) {
            seen.add(slug)
            filtered.push(slug)
        }
    }
    return filtered.length > 0 ? filtered : [...DEFAULT_SUPPLEMENTARY_AUDIT_PROFILE]
}

export function freshnessFromSemanticCommits(commitsSince: number): number {
    if (commitsSince <= 0) return 1.0
    if (commitsSince === 1) return 0.75
    if (commitsSince === 2) return 0.5
    if (commitsSince === 3) return 0.25
    return 0.0
}

export function computeOutcomeWeight(run: Pick<AuditRunRecord, 'outcome' | 'passCount' | 'openCounts'>): {
    outcomeWeight: number
    criticalBlocker: boolean
} {
    if (run.openCounts.critical > 0) return { outcomeWeight: 0, criticalBlocker: true }
    if (run.outcome === 'converged') return { outcomeWeight: 1.0, criticalBlocker: false }
    if (run.outcome === 'passed') {
        return { outcomeWeight: run.passCount >= 2 ? 1.0 : 0.65, criticalBlocker: false }
    }
    if (run.openCounts.high > 0) return { outcomeWeight: 0.2, criticalBlocker: false }
    if (run.openCounts.moderate > 0) return { outcomeWeight: 0.45, criticalBlocker: false }
    if (run.openCounts.low > 0) {
        return { outcomeWeight: run.passCount >= 2 ? 0.85 : 0.55, criticalBlocker: false }
    }
    return { outcomeWeight: 0, criticalBlocker: false }
}

export function groupRunsByKind(runs: readonly AuditRunRecord[]): Map<string, AuditRunRecord[]> {
    const byKind = new Map<string, AuditRunRecord[]>()
    for (const r of runs) {
        const list = byKind.get(r.auditKind)
        if (list !== undefined) list.push(r)
        else byKind.set(r.auditKind, [r])
    }
    return byKind
}

export function scopePathCoversFile(scopePath: string, filePath: string): boolean {
    return scopePath === '*' || filePath === scopePath || filePath.startsWith(`${scopePath}/`)
}

export function runCoversFilePath(run: Pick<AuditRunRecord, 'scopePaths'>, filePath: string): boolean {
    return run.scopePaths.some((sp) => scopePathCoversFile(sp, filePath))
}

export function resolveTargetFiles(
    snapshot: GitAncestrySnapshot,
    queryPaths?: readonly string[]
): string[] {
    if (queryPaths === undefined || queryPaths.length === 0) {
        return Array.from(snapshot.headTreeFiles).sort()
    }
    const matched = new Set<string>()
    const prefixSet = new Set<string>()
    for (const qp of queryPaths) {
        if (qp === '*') {
            for (const tf of snapshot.headTreeFiles) matched.add(tf)
        } else if (snapshot.headTreeFiles.has(qp)) {
            matched.add(qp)
        } else {
            prefixSet.add(qp)
        }
    }
    if (prefixSet.size === 1) {
        const [single] = prefixSet
        if (single !== undefined) {
            const dirPrefix = `${single}/`
            let hit = false
            for (const tf of snapshot.headTreeFiles) {
                if (tf.startsWith(dirPrefix)) {
                    matched.add(tf)
                    hit = true
                }
            }
            if (!hit) matched.add(single)
        }
    } else if (prefixSet.size > 1) {
        const hitPrefixes = new Set<string>()
        for (const tf of snapshot.headTreeFiles) {
            let idx = tf.indexOf('/')
            while (idx !== -1) {
                const seg = tf.slice(0, idx)
                if (prefixSet.has(seg)) {
                    matched.add(tf)
                    hitPrefixes.add(seg)
                }
                idx = tf.indexOf('/', idx + 1)
            }
        }
        for (const qp of prefixSet) {
            if (!hitPrefixes.has(qp)) matched.add(qp)
        }
    }
    return Array.from(matched).sort()
}

const DOMAIN_PATH_MATCHERS: Record<string, (p: string) => boolean> = {
    'doc-audit': (p) =>
        p.endsWith('.md') ||
        p.startsWith('docs/') ||
        p.startsWith('skills/') ||
        p.startsWith('examples/') ||
        p.startsWith('src/constants/instructions/') ||
        p === 'LICENSE' ||
        p === 'NOTICE.md',
    'briefing-audit': (p) =>
        p.startsWith('src/handlers/resources/core/briefing/') ||
        p === 'src/handlers/resources/briefing-config.ts' ||
        p === 'src/handlers/resources/fencing-helpers.ts' ||
        p === 'src/handlers/resources/shared.ts' ||
        p === 'src/handlers/resources/uri-and-fencing.ts' ||
        p === 'src/handlers/resources/core/agent-context.ts' ||
        p === 'src/handlers/resources/graph.ts' ||
        p === 'src/handlers/resources/graph-neighborhood.ts' ||
        p.startsWith('src/database/sqlite-adapter/graph-pivots') ||
        p === 'src/database/sqlite-adapter/audit-runs.ts' ||
        p.startsWith('src/cli/commands/audit-trust') ||
        p === 'src/handlers/prompts/load-briefing.ts' ||
        p.startsWith('src/utils/config-manager') ||
        p.startsWith('src/handlers/tools/admin/update_configuration') ||
        p === 'src/handlers/tools/admin/update-configuration-preprocess.ts' ||
        p.startsWith('src/handlers/tools/audit-trust'),
    'repo-map-audit': (p) =>
        p.startsWith('src/handlers/resources/repo-map/') ||
        p === 'src/database/sqlite-adapter/repo-map-anchors.ts' ||
        p.startsWith('src/cli/commands/admin-repo-map'),
    'prompt-resource-audit': (p) =>
        p.startsWith('src/handlers/prompts/') ||
        p.startsWith('src/handlers/resources/') ||
        p.startsWith('src/constants/instructions/') ||
        p.startsWith('skills/'),
    'dynamic-audit': (p) =>
        p.startsWith('src/handlers/tools/') ||
        p.startsWith('src/codemode/') ||
        p.startsWith('src/filtering/') ||
        p.startsWith('test-server/'),
    'observability-audit': (p) =>
        p.startsWith('src/observability/') ||
        p.startsWith('src/utils/logger') ||
        p.startsWith('src/handlers/resources/core/health'),
    'cli-audit': (p) => p === 'src/cli.ts' || p.startsWith('src/cli/'),
}

export function isDomainRelevantTouch(
    auditKind: string,
    scopePaths: readonly string[],
    filePath: string,
    nonSemanticCommit: boolean,
    customMatchers?: Readonly<Record<string, readonly string[]>>
): boolean {
    if (auditKind !== 'doc-audit' && nonSemanticCommit) return false
    if (customMatchers !== undefined && Object.hasOwn(customMatchers, auditKind)) {
        const prefixes = customMatchers[auditKind]
        if (prefixes !== undefined) {
            return prefixes.some((prefix) => scopePathCoversFile(prefix, filePath))
        }
    }
    if (auditKind === 'doc-audit') {
        return DOMAIN_PATH_MATCHERS['doc-audit']?.(filePath) ?? filePath.endsWith('.md')
    }
    const matcher = Object.hasOwn(DOMAIN_PATH_MATCHERS, auditKind)
        ? DOMAIN_PATH_MATCHERS[auditKind]
        : undefined
    if (matcher !== undefined) return matcher(filePath)
    return scopePaths.some((sp) => scopePathCoversFile(sp, filePath))
}

export function lookupRunIdx(
    snapshot: GitAncestrySnapshot,
    runSha: string,
    index?: AncestryIndex
): number {
    if (index !== undefined) {
        return resolveCommitIndex(index.commitIdxBySha, index.shortShaIdxCache, snapshot.commits, runSha)
    }
    const lower = runSha.toLowerCase()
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
    if (index !== undefined && !index.touchedFiles.has(filePath)) {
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
    if (run.scopePaths.includes('*')) return true
    const runIdx = lookupRunIdx(snapshot, run.headSha, index)
    if (runIdx < 0) return runCoversFilePath(run, filePath)
    const preTruncated = index !== undefined && index.earliestTruncatedIdx < runIdx
    if (preTruncated) return runCoversFilePath(run, filePath)
    const walked = walkTrackedPathAndTouches(filePath, runIdx, snapshot, pendingModifiedSet, index)
    return walked.truncated
        ? runCoversFilePath(run, filePath)
        : runCoversFilePath(run, walked.trackedPath)
}

/**
 * True when a `critical === 0` run covers `filePath` (via historical rename walkback),
 * superseding older `openCounts.critical > 0` runs on that path.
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
    if (!candidates.some((r) => r.openCounts.critical > 0)) return undefined
    for (let ci = 0; ci < candidates.length; ci++) {
        const critRun = candidates[ci]
        if (critRun === undefined || critRun.openCounts.critical <= 0) continue
        if (!runCoversCriticalTargetForFile(critRun, filePath, snapshot, pendingModifiedSet, index)) continue
        const critIdx = lookupRunIdx(snapshot, critRun.headSha, index)
        const cleared = candidates.some((cand, cj) => {
            if (cand.openCounts.critical > 0) return false
            const clearIdx = lookupRunIdx(snapshot, cand.headSha, index)
            return (
                doesGitRunClearCriticalCandidate(cj, clearIdx, ci, critIdx) &&
                runClearsCriticalForFile(cand, filePath, snapshot, pendingModifiedSet, index)
            )
        })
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
    if (newerClearRuns.some((nr) => nr.scopePaths.includes('*'))) return true
    if (critRun.scopePaths.includes('*')) return false
    return critRun.scopePaths.every((sp) =>
        newerClearRuns.some((nr) => nr.scopePaths.some((nsp) => scopePathCoversFile(nsp, sp)))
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

export function fileExistedAtCoveringRun(
    filePath: string,
    run: AuditRunRecord,
    snapshot: GitAncestrySnapshot,
    index: AncestryIndex
): boolean {
    const runIdx = lookupRunIdx(snapshot, run.headSha, index)
    if (runIdx < 0 || index.earliestTruncatedIdx < runIdx) return false
    const tracked = index.renamedFiles.has(filePath)
        ? walkInvertedFileTouches(filePath, runIdx, index).trackedPath
        : filePath
    if (!runCoversFilePath(run, tracked)) return false
    return getRunTree(snapshot, run, runIdx)?.has(tracked) === true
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

export function scoreSuppSlotsForFile(
    filePath: string,
    suppScores: readonly PrecomputedSuppScore[],
    snapshot: GitAncestrySnapshot,
    pendingSet: ReadonlySet<string>,
    index: AncestryIndex,
    suppStats: ReadonlyMap<string, CoreKindStatsAccumulator>
): { suppEarned: number; critical: boolean; matchedCoveringRun: boolean } {
    let suppEarned = 0
    let critical = false
    let matchedCoveringRun = false
    for (const s of suppScores) {
        const stats = suppStats.get(s.slug)
        const activeCrit = findActiveCriticalCandidateForFile(
            s.runs,
            filePath,
            snapshot,
            pendingSet,
            index
        )
        if (activeCrit !== undefined) {
            critical = true
            matchedCoveringRun = true
            recordKindStatMatch(stats, activeCrit.ci, activeCrit.run, 0, 0, 0, true)
            continue
        }
        for (let ci = 0; ci < s.candidates.length; ci++) {
            const cand = s.candidates[ci]
            if (cand === undefined || cand.run.openCounts.critical > 0) continue
            if (!fileExistedAtCoveringRun(filePath, cand.run, snapshot, index)) continue
            matchedCoveringRun = true
            suppEarned += cand.earned
            recordKindStatMatch(stats, ci, cand.run, cand.freshness, cand.earned, cand.commitsSince, false)
            break
        }
    }
    return { suppEarned, critical, matchedCoveringRun }
}
