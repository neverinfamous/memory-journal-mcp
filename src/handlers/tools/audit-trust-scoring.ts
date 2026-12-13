import type { AuditRunRecord } from '../../database/core/audit-runs-interfaces.js'
import {
    AUDIT_ANCESTRY_COMMIT_WINDOW,
    buildGitAncestrySnapshotAsync,
    verifyGitCommitShaAsync,
    type AncestryCommitRecord,
    type GitAncestrySnapshot,
} from './audit-trust-git.js'
import {
    computeOutcomeWeight,
    freshnessFromSemanticCommits,
    getRunTree,
    groupRunsByKind,
    hasActiveCriticalInCandidates,
    isDomainRelevantTouch,
    isSuppCriticalActiveForFile,
    lookupRunIdx,
    resolveEffectiveAuditProfile,
    resolveTargetFiles,
    runClearsCriticalForFile,
    runCoversFilePath,
    scopePathCoversFile,
    selectActiveSupplementaryRun,
    walkTrackedPathAndTouches,
} from './audit-trust-domain-matchers.js'
import { BIG_FOUR_CORE_AUDITS } from './audit-trust-schemas.js'
import {
    buildAncestryIndex,
    buildByAuditKindSummary,
    buildDbOnlyAuditTrustSummary,
    type AncestryIndex,
    type AuditKindEvaluation,
    type AuditTrustEvaluation,
    type CoreKindStatsAccumulator,
    type PrecomputedSuppScore,
} from './audit-trust-summary.js'

export {
    AUDIT_ANCESTRY_COMMIT_WINDOW,
    buildGitAncestrySnapshotAsync,
    computeOutcomeWeight,
    freshnessFromSemanticCommits,
    isDomainRelevantTouch,
    resolveEffectiveAuditProfile,
    runCoversFilePath,
    scopePathCoversFile,
    verifyGitCommitShaAsync,
    type AncestryCommitRecord,
    type AuditKindEvaluation,
    type AuditTrustEvaluation,
    type GitAncestrySnapshot,
}

export const BASELINE_TRUST_SCORE = 0.25
export const CORE_AUDIT_TOTAL_WEIGHT = 0.55
export const CORE_AUDIT_EACH_WEIGHT = CORE_AUDIT_TOTAL_WEIGHT / 4
export const SUPPLEMENTARY_TOTAL_WEIGHT = 0.2

function round2(val: number): number {
    return Math.round(val * 100) / 100
}

function round4(val: number): number {
    return Math.round(val * 10_000) / 10_000
}

function evaluateCoreRunForFile(
    run: AuditRunRecord,
    filePath: string,
    snapshot: GitAncestrySnapshot,
    pendingModifiedSet: ReadonlySet<string>,
    index?: AncestryIndex
): { matched: boolean; commitsSince: number; freshness: number; criticalBlocker: boolean } {
    const runIdx = lookupRunIdx(snapshot, run.headSha, index)
    const preTruncated = index !== undefined && runIdx >= 0 && index.earliestTruncatedIdx < runIdx
    if (run.openCounts.critical > 0) {
        if (runCoversFilePath(run, filePath)) {
            return { matched: true, commitsSince: 0, freshness: 0, criticalBlocker: true }
        }
        if (!run.scopePaths.includes('*') && runIdx >= 0 && !preTruncated) {
            const walked = walkTrackedPathAndTouches(filePath, runIdx, snapshot, pendingModifiedSet, index)
            if (
                !walked.truncated &&
                runCoversFilePath(run, walked.trackedPath) &&
                getRunTree(snapshot, run, runIdx)?.has(walked.trackedPath) === true
            ) {
                return { matched: true, commitsSince: 0, freshness: 0, criticalBlocker: true }
            }
        }
        return { matched: false, commitsSince: 0, freshness: 0, criticalBlocker: false }
    }
    // [INVARIANT] Non-ancestor or >501-commit runs without open Critical findings must return matched: false
    // so valid older ancestor runs of the same audit_kind are not shadowed by amended/off-branch SHAs.
    if (runIdx < 0) return { matched: false, commitsSince: 0, freshness: 0, criticalBlocker: false }
    if (preTruncated) {
        return runCoversFilePath(run, filePath)
            ? { matched: true, commitsSince: 4, freshness: 0, criticalBlocker: false }
            : { matched: false, commitsSince: 0, freshness: 0, criticalBlocker: false }
    }
    const walked = walkTrackedPathAndTouches(filePath, runIdx, snapshot, pendingModifiedSet, index)
    if (walked.truncated) {
        return runCoversFilePath(run, walked.trackedPath)
            ? { matched: true, commitsSince: 4, freshness: 0, criticalBlocker: false }
            : { matched: false, commitsSince: 0, freshness: 0, criticalBlocker: false }
    }
    if (!runCoversFilePath(run, walked.trackedPath)) {
        return { matched: false, commitsSince: 0, freshness: 0, criticalBlocker: false }
    }
    if (getRunTree(snapshot, run, runIdx)?.has(walked.trackedPath) !== true) {
        return { matched: false, commitsSince: 0, freshness: 0, criticalBlocker: false }
    }
    return {
        matched: true,
        commitsSince: walked.semanticTouches,
        freshness: freshnessFromSemanticCommits(walked.semanticTouches),
        criticalBlocker: false,
    }
}

function evaluateSupplementaryRun(
    run: AuditRunRecord,
    snapshot: GitAncestrySnapshot,
    pendingModifiedPaths: readonly string[],
    index?: AncestryIndex
): { commitsSince: number; freshness: number; criticalBlocker: boolean } {
    if (run.openCounts.critical > 0) return { commitsSince: 0, freshness: 0, criticalBlocker: true }
    const runIdx = lookupRunIdx(snapshot, run.headSha, index)
    if (runIdx < 0) return { commitsSince: 4, freshness: 0, criticalBlocker: false }
    if (index !== undefined && index.earliestTruncatedIdx < runIdx) {
        return { commitsSince: 4, freshness: 0, criticalBlocker: false }
    }
    let domainTouches = pendingModifiedPaths.some((p) =>
        isDomainRelevantTouch(run.auditKind, run.scopePaths, p, false)
    )
        ? 1
        : 0
    for (let i = 0; i < runIdx; i++) {
        const commit = snapshot.commits[i]
        if (commit === undefined) continue
        if (commit.isFilesTruncated) return { commitsSince: 4, freshness: 0, criticalBlocker: false }
        if (
            commit.files.some((f) =>
                isDomainRelevantTouch(run.auditKind, run.scopePaths, f.file, commit.nonSemantic)
            )
        ) {
            domainTouches++
        }
    }
    return {
        commitsSince: domainTouches,
        freshness: freshnessFromSemanticCommits(domainTouches),
        criticalBlocker: false,
    }
}

export function evaluateDbOnlyAuditTrust(
    runs: readonly AuditRunRecord[],
    configuredProfile?: readonly string[]
): AuditTrustEvaluation {
    return buildDbOnlyAuditTrustSummary({
        runs,
        profile: resolveEffectiveAuditProfile(configuredProfile),
        byKind: groupRunsByKind(runs),
        baselineScore: BASELINE_TRUST_SCORE,
        coreEachWeight: CORE_AUDIT_EACH_WEIGHT,
        suppTotalWeight: SUPPLEMENTARY_TOTAL_WEIGHT,
        computeOutcomeWeightFn: computeOutcomeWeight,
    })
}

function precomputeSupplementaryScores(
    profile: readonly string[],
    byKind: ReadonlyMap<string, AuditRunRecord[]>,
    snapshot: GitAncestrySnapshot,
    pendingModifiedPaths: readonly string[],
    index: AncestryIndex
): PrecomputedSuppScore[] {
    const suppWeight = SUPPLEMENTARY_TOTAL_WEIGHT / profile.length
    return profile.map((slug) => {
        const candidates = byKind.get(slug) ?? []
        const latest = selectActiveSupplementaryRun(candidates, snapshot, index)
        if (latest === undefined) {
            return {
                slug,
                run: undefined,
                weight: suppWeight,
                outcomeWeight: 0,
                commitsSince: null,
                freshness: 0,
                earned: 0,
                criticalBlocker: false,
            }
        }
        const { outcomeWeight, criticalBlocker: outCrit } = computeOutcomeWeight(latest)
        const evalRes = evaluateSupplementaryRun(latest, snapshot, pendingModifiedPaths, index)
        const crit = outCrit || evalRes.criticalBlocker
        return {
            slug,
            run: latest,
            weight: suppWeight,
            outcomeWeight,
            commitsSince: evalRes.commitsSince,
            freshness: evalRes.freshness,
            earned: crit ? 0 : suppWeight * outcomeWeight * evalRes.freshness,
            criticalBlocker: crit,
        }
    })
}

function fileExistedAtCoveringRun(
    filePath: string,
    run: AuditRunRecord,
    snapshot: GitAncestrySnapshot,
    index: AncestryIndex
): boolean {
    const runIdx = lookupRunIdx(snapshot, run.headSha, index)
    if (runIdx < 0 || index.earliestTruncatedIdx < runIdx) return false
    let tracked = filePath
    if (index.touchedFiles.has(filePath)) {
        for (let i = 0; i < runIdx; i++) {
            const oldFile = index.commitFileMaps[i]?.get(tracked)
            if (oldFile !== undefined && oldFile !== '') tracked = oldFile
        }
    }
    if (!runCoversFilePath(run, tracked)) return false
    return getRunTree(snapshot, run, runIdx)?.has(tracked) === true
}

function scoreSingleFile(
    filePath: string,
    byKind: ReadonlyMap<string, AuditRunRecord[]>,
    suppScores: readonly PrecomputedSuppScore[],
    outcomeWeightByRun: ReadonlyMap<AuditRunRecord, { outcomeWeight: number; criticalBlocker: boolean }>,
    allRuns: readonly AuditRunRecord[],
    snapshot: GitAncestrySnapshot,
    pendingSet: ReadonlySet<string>,
    index: AncestryIndex,
    coreStats: ReadonlyMap<string, CoreKindStatsAccumulator>
): { coreEarned: number; suppEarned: number; total: number; critical: boolean; drifted: boolean } {
    let critical = suppScores.some(
        (s) =>
            s.criticalBlocker &&
            (s.run === undefined ||
                (isSuppCriticalActiveForFile(
                    s.run,
                    byKind.get(s.slug) ?? [],
                    filePath,
                    snapshot,
                    pendingSet,
                    index
                ) &&
                    (runCoversFilePath(s.run, filePath) ||
                        fileExistedAtCoveringRun(filePath, s.run, snapshot, index))))
    )
    let coreEarned = 0
    let drifted = false
    for (const kind of BIG_FOUR_CORE_AUDITS) {
        const stats = coreStats.get(kind)
        const candidates = byKind.get(kind) ?? []
        let criticalCleared = false
        for (let ci = 0; ci < candidates.length; ci++) {
            const run = candidates[ci]
            if (run === undefined) continue
            if (run.openCounts.critical > 0 && criticalCleared) continue
            if (!criticalCleared && runClearsCriticalForFile(run, filePath, snapshot, pendingSet, index)) {
                criticalCleared = true
            }
            const ev = evaluateCoreRunForFile(run, filePath, snapshot, pendingSet, index)
            if (!ev.matched) continue
            const { outcomeWeight, criticalBlocker } = outcomeWeightByRun.get(run) ?? computeOutcomeWeight(run)
            const earned = CORE_AUDIT_EACH_WEIGHT * outcomeWeight * ev.freshness
            if (ev.criticalBlocker || criticalBlocker) {
                critical = true
                if (stats !== undefined) stats.crit = true
            }
            if (ev.commitsSince > 0) drifted = true
            coreEarned += earned
            if (stats !== undefined) {
                stats.matchedFiles++
                if (ci < stats.primaryCandIdx) {
                    stats.primaryCandIdx = ci
                    stats.primaryRun = run
                }
                stats.sumFreshness += ev.freshness
                stats.sumEarned += earned
                if (ev.commitsSince > stats.maxCommits) stats.maxCommits = ev.commitsSince
            }
            break
        }
    }
    let suppEarned = 0
    for (const s of suppScores) {
        if (s.run !== undefined && s.earned > 0 && fileExistedAtCoveringRun(filePath, s.run, snapshot, index)) {
            suppEarned += s.earned
        }
    }
    const existed = allRuns.some((r) => fileExistedAtCoveringRun(filePath, r, snapshot, index))
    if (!existed && allRuns.length > 0 && !filePath.endsWith('.md')) drifted = true
    const total = critical ? 0 : Math.min(1, BASELINE_TRUST_SCORE + coreEarned + suppEarned)
    return { coreEarned, suppEarned, total, critical, drifted }
}

function accumulateFileAuditScores(params: {
    targetFiles: readonly string[]
    runs: readonly AuditRunRecord[]
    byKind: ReadonlyMap<string, AuditRunRecord[]>
    suppScores: readonly PrecomputedSuppScore[]
    snapshot: GitAncestrySnapshot
    pendingSet: ReadonlySet<string>
    index: AncestryIndex
    coreStats: ReadonlyMap<string, CoreKindStatsAccumulator>
    includeFileScores: boolean
    hasQueryFilter: boolean
}): {
    coreSum: number
    suppSum: number
    totalSum: number
    anyCritical: boolean
    driftedFiles: string[]
    fileScores: { path: string; trust_score: number; critical_blocker: boolean }[]
} {
    const {
        targetFiles,
        runs,
        byKind,
        suppScores,
        snapshot,
        pendingSet,
        index,
        coreStats,
        includeFileScores,
        hasQueryFilter,
    } = params
    let coreSum = 0
    let suppSum = 0
    let totalSum = 0
    const outcomeWeightByRun = new Map<AuditRunRecord, { outcomeWeight: number; criticalBlocker: boolean }>()
    for (const r of runs) outcomeWeightByRun.set(r, computeOutcomeWeight(r))
    let anyCritical =
        !hasQueryFilter &&
        (suppScores.some((s) => s.criticalBlocker) ||
            (targetFiles.length === 0 &&
                BIG_FOUR_CORE_AUDITS.some((kind) => hasActiveCriticalInCandidates(byKind.get(kind) ?? []))))
    const driftedFiles: string[] = []
    const fileScores: { path: string; trust_score: number; critical_blocker: boolean }[] = []

    if (runs.length > 0 && targetFiles.length > 0) {
        for (const fp of targetFiles) {
            const res = scoreSingleFile(
                fp,
                byKind,
                suppScores,
                outcomeWeightByRun,
                runs,
                snapshot,
                pendingSet,
                index,
                coreStats
            )
            if (res.critical) anyCritical = true
            if (res.drifted) driftedFiles.push(fp)
            coreSum += res.coreEarned
            suppSum += res.suppEarned
            totalSum += res.total
            if (includeFileScores) {
                fileScores.push({ path: fp, trust_score: round2(res.total), critical_blocker: res.critical })
            }
        }
    } else if (includeFileScores) {
        for (const fp of targetFiles) {
            fileScores.push({
                path: fp,
                trust_score: anyCritical ? 0 : BASELINE_TRUST_SCORE,
                critical_blocker: anyCritical,
            })
        }
    }

    return { coreSum, suppSum, totalSum, anyCritical, driftedFiles, fileScores }
}

export function evaluateGitAuditTrust(options: {
    runs: readonly AuditRunRecord[]
    snapshot: GitAncestrySnapshot
    configuredProfile?: readonly string[]
    queryPaths?: readonly string[]
    pendingModifiedPaths?: readonly string[]
    includeFileScores?: boolean
}): AuditTrustEvaluation {
    const profile = resolveEffectiveAuditProfile(options.configuredProfile)
    const byKind = groupRunsByKind(options.runs)
    const pendingList = options.pendingModifiedPaths ?? []
    const pendingSet = new Set(pendingList)
    const index = buildAncestryIndex(options.snapshot.commits, options.runs)
    const suppScores = precomputeSupplementaryScores(profile, byKind, options.snapshot, pendingList, index)
    const targetFiles = resolveTargetFiles(options.snapshot, options.queryPaths)
    const coreStats = new Map<string, CoreKindStatsAccumulator>()
    for (const kind of BIG_FOUR_CORE_AUDITS) {
        coreStats.set(kind, {
            sumFreshness: 0,
            sumEarned: 0,
            maxCommits: 0,
            crit: false,
            matchedFiles: 0,
            primaryCandIdx: Number.POSITIVE_INFINITY,
            primaryRun: undefined,
        })
    }

    const { coreSum, suppSum, totalSum, anyCritical, driftedFiles, fileScores } =
        accumulateFileAuditScores({
            targetFiles,
            runs: options.runs,
            byKind,
            suppScores,
            snapshot: options.snapshot,
            pendingSet,
            index,
            coreStats,
            includeFileScores: options.includeFileScores === true,
            hasQueryFilter: options.queryPaths !== undefined && options.queryPaths.length > 0,
        })

    const n = targetFiles.length
    const finalTrust =
        anyCritical ? 0.0 : options.runs.length === 0 || n === 0 ? BASELINE_TRUST_SCORE : round2(totalSum / n)
    return {
        mode: 'git',
        gitAvailable: true,
        headSha: options.snapshot.headSha,
        trustScore: finalTrust,
        baselineScore: BASELINE_TRUST_SCORE,
        coreScore: anyCritical || options.runs.length === 0 || n === 0 ? 0 : round4(coreSum / n),
        supplementaryScore: anyCritical || options.runs.length === 0 || n === 0 ? 0 : round4(suppSum / n),
        criticalBlocker: anyCritical,
        auditProfile: profile,
        evaluatedFilesCount: n,
        driftedFilesCount: driftedFiles.length,
        driftedFiles: driftedFiles.slice(0, 50),
        byAuditKind: buildByAuditKindSummary({
            targetFiles,
            byKind,
            suppScores,
            snapshot: options.snapshot,
            pendingSet,
            coreEachWeight: CORE_AUDIT_EACH_WEIGHT,
            evaluateCoreFn: evaluateCoreRunForFile,
            computeOutcomeWeightFn: computeOutcomeWeight,
            precomputedCoreStats: coreStats,
        }),
        ...(options.includeFileScores === true ? { fileScores } : {}),
    }
}
