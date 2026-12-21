/**
 * [INTENT] Computes audit-driven trust scores across core, supplementary, and DB-only modes.
 * [INVARIANT] Aggregates per-kind freshness against `BASELINE_TRUST_SCORE` and clamps to 0.00 when `anyCritical` is true.
 */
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
    createEmptyKindStats,
    fileExistedAtCoveringRun,
    findActiveCriticalCandidateForFile,
    freshnessFromSemanticCommits,
    getRunTree,
    groupRunsByKind,
    hasActiveCriticalInCandidates,
    isDomainRelevantTouch,
    lookupRunIdx,
    precomputeSupplementaryScores,
    recordKindStatMatch,
    resolveEffectiveAuditProfile,
    resolveTargetFiles,
    runCoversCriticalTargetForFile,
    runCoversFilePath,
    scopePathCoversFile,
    scoreSuppSlotsForFile,
    walkTrackedPathAndTouches,
} from './audit-trust-domain-matchers.js'
import {
    BASELINE_TRUST_SCORE,
    BIG_FOUR_CORE_AUDITS,
    CORE_AUDIT_EACH_WEIGHT,
    CORE_AUDIT_TOTAL_WEIGHT,
    CORE_AUDIT_WITH_RUNTIME_TOTAL_WEIGHT,
    RUNTIME_DYNAMIC_TEST_AUDIT,
    RUNTIME_TEST_WEIGHT,
    SUPPLEMENTARY_TOTAL_WEIGHT,
    SUPPLEMENTARY_WITH_RUNTIME_TOTAL_WEIGHT,
    resolveAuditWeightAllocation,
} from './audit-trust-paths.js'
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
    BASELINE_TRUST_SCORE,
    CORE_AUDIT_EACH_WEIGHT,
    CORE_AUDIT_TOTAL_WEIGHT,
    CORE_AUDIT_WITH_RUNTIME_TOTAL_WEIGHT,
    RUNTIME_DYNAMIC_TEST_AUDIT,
    RUNTIME_TEST_WEIGHT,
    SUPPLEMENTARY_TOTAL_WEIGHT,
    SUPPLEMENTARY_WITH_RUNTIME_TOTAL_WEIGHT,
    buildGitAncestrySnapshotAsync,
    computeOutcomeWeight,
    freshnessFromSemanticCommits,
    isDomainRelevantTouch,
    resolveAuditWeightAllocation,
    resolveEffectiveAuditProfile,
    runCoversFilePath,
    scopePathCoversFile,
    verifyGitCommitShaAsync,
    type AncestryCommitRecord,
    type AuditKindEvaluation,
    type AuditTrustEvaluation,
    type GitAncestrySnapshot,
}

function round2(val: number): number {
    return Math.round(val * 100) / 100
}

function round4(val: number): number {
    return Math.round(val * 10_000) / 10_000
}

interface PrecomputedCoreCandidate {
    ci: number
    run: AuditRunRecord
    runIdx: number
    runTree: ReadonlySet<string> | undefined
    preTruncated: boolean
    outcomeWeight: number
    criticalBlocker: boolean
}

interface ValidExistenceRun {
    run: AuditRunRecord
    runIdx: number
    runTree: ReadonlySet<string>
}

function evaluateCoreRunForFile(
    run: AuditRunRecord,
    filePath: string,
    snapshot: GitAncestrySnapshot,
    pendingModifiedSet: ReadonlySet<string>,
    index?: AncestryIndex,
    precomputedRunIdx?: number,
    precomputedRunTree?: ReadonlySet<string>,
    precomputedPreTruncated?: boolean
): { matched: boolean; commitsSince: number; freshness: number; criticalBlocker: boolean } {
    const runIdx = precomputedRunIdx ?? lookupRunIdx(snapshot, run.headSha, index)
    const preTruncated =
        precomputedPreTruncated ?? (index !== undefined && runIdx >= 0 && index.earliestTruncatedIdx < runIdx)
    if (run.openCounts.critical > 0) {
        return runCoversCriticalTargetForFile(run, filePath, snapshot, pendingModifiedSet, index)
            ? { matched: true, commitsSince: 0, freshness: 0, criticalBlocker: true }
            : { matched: false, commitsSince: 0, freshness: 0, criticalBlocker: false }
    }
    // [INVARIANT] Non-ancestor or >501-commit runs without open Critical findings must return matched: false
    // so valid older ancestor runs of the same audit_kind are not shadowed by amended/off-branch SHAs.
    if (runIdx < 0) return { matched: false, commitsSince: 0, freshness: 0, criticalBlocker: false }
    if (preTruncated) {
        return runCoversFilePath(run, filePath)
            ? { matched: true, commitsSince: 4, freshness: 0, criticalBlocker: false }
            : { matched: false, commitsSince: 0, freshness: 0, criticalBlocker: false }
    }
    const hasRename = index === undefined || index.renamedFiles.has(filePath)
    if (!hasRename) {
        if (!runCoversFilePath(run, filePath)) {
            return { matched: false, commitsSince: 0, freshness: 0, criticalBlocker: false }
        }
        const tree = precomputedRunIdx !== undefined ? precomputedRunTree : getRunTree(snapshot, run, runIdx)
        if (tree?.has(filePath) !== true) {
            return { matched: false, commitsSince: 0, freshness: 0, criticalBlocker: false }
        }
    }
    const walked = walkTrackedPathAndTouches(filePath, runIdx, snapshot, pendingModifiedSet, index)
    if (walked.truncated) {
        return runCoversFilePath(run, walked.trackedPath)
            ? { matched: true, commitsSince: 4, freshness: 0, criticalBlocker: false }
            : { matched: false, commitsSince: 0, freshness: 0, criticalBlocker: false }
    }
    if (hasRename) {
        if (!runCoversFilePath(run, walked.trackedPath)) {
            return { matched: false, commitsSince: 0, freshness: 0, criticalBlocker: false }
        }
        const tree = precomputedRunIdx !== undefined ? precomputedRunTree : getRunTree(snapshot, run, runIdx)
        if (tree?.has(walked.trackedPath) !== true) {
            return { matched: false, commitsSince: 0, freshness: 0, criticalBlocker: false }
        }
    }
    return {
        matched: true,
        commitsSince: walked.semanticTouches,
        freshness: freshnessFromSemanticCommits(walked.semanticTouches),
        criticalBlocker: false,
    }
}

export function evaluateDbOnlyAuditTrust(
    runs: readonly AuditRunRecord[],
    configuredProfile?: readonly string[]
): AuditTrustEvaluation {
    const profile = resolveEffectiveAuditProfile(configuredProfile)
    const alloc = resolveAuditWeightAllocation(profile)
    return buildDbOnlyAuditTrustSummary({
        profile,
        byKind: groupRunsByKind(runs),
        baselineScore: BASELINE_TRUST_SCORE,
        coreEachWeight: alloc.coreEach,
        suppTotalWeight: alloc.otherSuppTotal,
        weightForSlug: alloc.weightForProfileSlug,
        computeOutcomeWeightFn: computeOutcomeWeight,
    })
}

function scoreSingleFile(
    filePath: string,
    byKind: ReadonlyMap<string, AuditRunRecord[]>,
    precomputedCoreByKind: ReadonlyMap<string, readonly PrecomputedCoreCandidate[]>,
    suppScores: readonly PrecomputedSuppScore[],
    validExistenceRuns: readonly ValidExistenceRun[],
    snapshot: GitAncestrySnapshot,
    pendingSet: ReadonlySet<string>,
    index: AncestryIndex,
    coreStats: ReadonlyMap<string, CoreKindStatsAccumulator>,
    suppStats: ReadonlyMap<string, CoreKindStatsAccumulator>,
    coreEachWeight: number
): { coreEarned: number; suppEarned: number; total: number; critical: boolean; drifted: boolean } {
    const suppRes = scoreSuppSlotsForFile(filePath, suppScores, snapshot, pendingSet, index, suppStats)
    let critical = suppRes.critical
    let coreEarned = 0
    let drifted = false
    let matchedCoveringRun = suppRes.matchedCoveringRun
    for (const kind of BIG_FOUR_CORE_AUDITS) {
        const candidates = byKind.get(kind)
        if (candidates === undefined || candidates.length === 0) continue
        const stats = coreStats.get(kind)
        const activeCrit = findActiveCriticalCandidateForFile(
            candidates,
            filePath,
            snapshot,
            pendingSet,
            index
        )
        if (activeCrit !== undefined) {
            critical = true
            recordKindStatMatch(stats, activeCrit.ci, activeCrit.run, 0, 0, 0, true)
            continue
        }
        const preCandidates = precomputedCoreByKind.get(kind)
        if (preCandidates === undefined) continue
        for (const pc of preCandidates) {
            const ev = evaluateCoreRunForFile(
                pc.run,
                filePath,
                snapshot,
                pendingSet,
                index,
                pc.runIdx,
                pc.runTree,
                pc.preTruncated
            )
            if (!ev.matched) continue
            matchedCoveringRun = true
            const earned = coreEachWeight * pc.outcomeWeight * ev.freshness
            const isCrit = ev.criticalBlocker || pc.criticalBlocker
            if (isCrit) critical = true
            if (ev.commitsSince > 0) drifted = true
            coreEarned += earned
            recordKindStatMatch(stats, pc.ci, pc.run, ev.freshness, earned, ev.commitsSince, isCrit)
            break
        }
    }
    const suppEarned = suppRes.suppEarned
    // [INVARIANT] Non-Markdown files absent from every valid covering run's tree (created after audited commits) are flagged drifted.
    if (!drifted && !matchedCoveringRun && validExistenceRuns.length > 0 && !filePath.endsWith('.md')) {
        let existed = false
        for (const r of validExistenceRuns) {
            if (fileExistedAtCoveringRun(filePath, r.run, snapshot, index, r.runIdx, r.runTree)) {
                existed = true
                break
            }
        }
        if (!existed) drifted = true
    }
    const total = critical ? 0 : Math.min(1, BASELINE_TRUST_SCORE + coreEarned + suppEarned)
    return { coreEarned, suppEarned, total, critical, drifted }
}

function hasEmptyTreeActiveCritical(
    byKind: ReadonlyMap<string, AuditRunRecord[]>,
    suppScores: readonly PrecomputedSuppScore[],
    snapshot: GitAncestrySnapshot,
    index: AncestryIndex
): boolean {
    return (
        BIG_FOUR_CORE_AUDITS.some((kind) =>
            hasActiveCriticalInCandidates(byKind.get(kind) ?? [], snapshot, index)
        ) ||
        suppScores.some((s) => hasActiveCriticalInCandidates(s.runs, snapshot, index))
    )
}

function precomputeCoreAndExistenceRuns(
    runs: readonly AuditRunRecord[],
    byKind: ReadonlyMap<string, AuditRunRecord[]>,
    snapshot: GitAncestrySnapshot,
    index: AncestryIndex
): {
    precomputedCoreByKind: Map<string, PrecomputedCoreCandidate[]>
    validExistenceRuns: ValidExistenceRun[]
} {
    const runMetaByRun = new Map<
        AuditRunRecord,
        { runIdx: number; runTree: ReadonlySet<string> | undefined; preTruncated: boolean }
    >()
    const validExistenceRuns: ValidExistenceRun[] = []
    for (const r of runs) {
        const runIdx = lookupRunIdx(snapshot, r.headSha, index)
        const preTruncated = runIdx >= 0 && index.earliestTruncatedIdx < runIdx
        const runTree = runIdx >= 0 && !preTruncated ? getRunTree(snapshot, r, runIdx) : undefined
        runMetaByRun.set(r, { runIdx, runTree, preTruncated })
        if (runIdx >= 0 && !preTruncated && runTree !== undefined) {
            validExistenceRuns.push({ run: r, runIdx, runTree })
        }
    }
    const precomputedCoreByKind = new Map<string, PrecomputedCoreCandidate[]>()
    for (const kind of BIG_FOUR_CORE_AUDITS) {
        const candidates = byKind.get(kind)
        if (candidates === undefined || candidates.length === 0) continue
        const list: PrecomputedCoreCandidate[] = []
        for (let ci = 0; ci < candidates.length; ci++) {
            const run = candidates[ci]
            if (run === undefined || run.openCounts.critical > 0) continue
            const meta = runMetaByRun.get(run)
            const runIdx = meta?.runIdx ?? lookupRunIdx(snapshot, run.headSha, index)
            if (runIdx < 0) continue
            const { outcomeWeight, criticalBlocker } = computeOutcomeWeight(run)
            list.push({
                ci,
                run,
                runIdx,
                runTree: meta?.runTree,
                preTruncated: meta?.preTruncated ?? index.earliestTruncatedIdx < runIdx,
                outcomeWeight,
                criticalBlocker,
            })
        }
        precomputedCoreByKind.set(kind, list)
    }
    return { precomputedCoreByKind, validExistenceRuns }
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
    suppStats: ReadonlyMap<string, CoreKindStatsAccumulator>
    coreEachWeight: number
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
    const { targetFiles, runs, byKind, suppScores, snapshot, pendingSet, index, coreStats, suppStats, coreEachWeight, includeFileScores, hasQueryFilter } = params
    let coreSum = 0
    let suppSum = 0
    let totalSum = 0
    const { precomputedCoreByKind, validExistenceRuns } = precomputeCoreAndExistenceRuns(
        runs,
        byKind,
        snapshot,
        index
    )
    let anyCritical =
        !hasQueryFilter && targetFiles.length === 0 && hasEmptyTreeActiveCritical(byKind, suppScores, snapshot, index)
    const driftedFiles: string[] = []
    const fileScores: { path: string; trust_score: number; critical_blocker: boolean }[] = []

    if (runs.length > 0 && targetFiles.length > 0) {
        for (const fp of targetFiles) {
            const res = scoreSingleFile(
                fp,
                byKind,
                precomputedCoreByKind,
                suppScores,
                validExistenceRuns,
                snapshot,
                pendingSet,
                index,
                coreStats,
                suppStats,
                coreEachWeight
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

function createKindStatsMap(kinds: readonly string[]): Map<string, CoreKindStatsAccumulator> {
    const map = new Map<string, CoreKindStatsAccumulator>()
    for (const k of kinds) map.set(k, createEmptyKindStats())
    return map
}

export function evaluateGitAuditTrust(options: {
    runs: readonly AuditRunRecord[]
    snapshot: GitAncestrySnapshot
    configuredProfile?: readonly string[]
    auditMatchers?: Readonly<Record<string, readonly string[]>>
    queryPaths?: readonly string[]
    pendingModifiedPaths?: readonly string[]
    includeFileScores?: boolean
}): AuditTrustEvaluation {
    const profile = resolveEffectiveAuditProfile(options.configuredProfile)
    const alloc = resolveAuditWeightAllocation(profile)
    const byKind = groupRunsByKind(options.runs)
    const pendingList = options.pendingModifiedPaths ?? []
    const pendingSet = new Set(pendingList)
    const index = buildAncestryIndex(options.snapshot.commits, options.runs)
    const suppScores = precomputeSupplementaryScores(
        profile,
        byKind,
        options.snapshot,
        pendingList,
        index,
        options.auditMatchers,
        alloc
    )
    const targetFiles = resolveTargetFiles(options.snapshot, options.queryPaths)
    const coreStats = createKindStatsMap(BIG_FOUR_CORE_AUDITS)
    const suppStats = createKindStatsMap(profile)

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
            suppStats,
            coreEachWeight: alloc.coreEach,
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
            coreEachWeight: alloc.coreEach,
            evaluateCoreFn: evaluateCoreRunForFile,
            computeOutcomeWeightFn: computeOutcomeWeight,
            index,
            precomputedCoreStats: coreStats,
            precomputedSuppStats: suppStats,
        }),
        ...(options.includeFileScores === true ? { fileScores } : {}),
    }
}
