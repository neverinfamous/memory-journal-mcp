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
    groupRunsByKind,
    isDomainRelevantTouch,
    resolveEffectiveAuditProfile,
    resolveTargetFiles,
    runCoversFilePath,
    scopePathCoversFile,
} from './audit-trust-domain-matchers.js'
import { BIG_FOUR_CORE_AUDITS } from './audit-trust-schemas.js'
import {
    buildAncestryIndex,
    buildByAuditKindSummary,
    buildDbOnlyAuditTrustSummary,
    resolveCommitIndex,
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

function lookupRunIdx(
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

function evaluateCoreRunForFile(
    run: AuditRunRecord,
    filePath: string,
    snapshot: GitAncestrySnapshot,
    pendingModifiedSet: ReadonlySet<string>,
    index?: AncestryIndex
): { matched: boolean; commitsSince: number; freshness: number; criticalBlocker: boolean } {
    if (!runCoversFilePath(run, filePath)) {
        return { matched: false, commitsSince: 0, freshness: 0, criticalBlocker: false }
    }
    if (run.openCounts.critical > 0) {
        return { matched: true, commitsSince: 0, freshness: 0, criticalBlocker: true }
    }
    const runIdx = lookupRunIdx(snapshot, run.headSha, index)
    // [INVARIANT] Non-ancestor or >501-commit runs without open Critical findings must return matched: false
    // so valid older ancestor runs of the same audit_kind are not shadowed by amended/off-branch SHAs.
    if (runIdx < 0) return { matched: false, commitsSince: 0, freshness: 0, criticalBlocker: false }
    if (index !== undefined && index.earliestTruncatedIdx < runIdx) {
        return { matched: true, commitsSince: 4, freshness: 0, criticalBlocker: false }
    }
    let trackedPath = filePath
    let semanticTouches = pendingModifiedSet.has(filePath) && !filePath.endsWith('.md') ? 1 : 0
    if (index === undefined || index.touchedFiles.has(filePath)) {
        for (let i = 0; i < runIdx; i++) {
            const commit = snapshot.commits[i]
            if (commit === undefined) continue
            if (commit.isFilesTruncated) {
                return { matched: true, commitsSince: 4, freshness: 0, criticalBlocker: false }
            }
            const touch = traceCommitTouchForFile(commit, trackedPath, index?.commitFileMaps[i])
            if (!touch.touched) continue
            if (!commit.nonSemantic && !trackedPath.endsWith('.md')) semanticTouches++
            if (touch.oldFile !== undefined && touch.oldFile !== '') trackedPath = touch.oldFile
        }
    }
    const runTree =
        snapshot.treeBySha.get(snapshot.commits[runIdx]?.sha ?? run.headSha.toLowerCase()) ??
        snapshot.treeBySha.get(run.headSha.toLowerCase())
    if (runTree?.has(trackedPath) !== true) {
        return { matched: false, commitsSince: 0, freshness: 0, criticalBlocker: false }
    }
    return {
        matched: true,
        commitsSince: semanticTouches,
        freshness: freshnessFromSemanticCommits(semanticTouches),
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
        const latest =
            candidates.find(
                (r) => r.openCounts.critical > 0 || lookupRunIdx(snapshot, r.headSha, index) >= 0
            ) ?? candidates[0]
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

function fileExistedInAnyRun(
    filePath: string,
    runs: readonly AuditRunRecord[],
    snapshot: GitAncestrySnapshot,
    index: AncestryIndex
): boolean {
    const mayHaveRename = index.touchedFiles.has(filePath)
    for (const run of runs) {
        const runIdx = lookupRunIdx(snapshot, run.headSha, index)
        if (runIdx < 0) continue
        let tracked = filePath
        if (mayHaveRename) {
            for (let i = 0; i < runIdx; i++) {
                const oldFile = index.commitFileMaps[i]?.get(tracked)
                if (oldFile !== undefined && oldFile !== '') tracked = oldFile
            }
        }
        const tree =
            snapshot.treeBySha.get(snapshot.commits[runIdx]?.sha ?? run.headSha.toLowerCase()) ??
            snapshot.treeBySha.get(run.headSha.toLowerCase())
        if (tree?.has(tracked) === true) return true
    }
    return false
}

function scoreSingleFile(
    filePath: string,
    byKind: ReadonlyMap<string, AuditRunRecord[]>,
    suppCritical: boolean,
    suppTotalEarned: number,
    outcomeWeightByRun: ReadonlyMap<AuditRunRecord, { outcomeWeight: number; criticalBlocker: boolean }>,
    allRuns: readonly AuditRunRecord[],
    snapshot: GitAncestrySnapshot,
    pendingSet: ReadonlySet<string>,
    index: AncestryIndex,
    coreStats: ReadonlyMap<string, CoreKindStatsAccumulator>
): { coreEarned: number; suppEarned: number; total: number; critical: boolean; drifted: boolean } {
    let critical = suppCritical
    let coreEarned = 0
    let drifted = false
    for (const kind of BIG_FOUR_CORE_AUDITS) {
        const stats = coreStats.get(kind)
        for (const run of byKind.get(kind) ?? []) {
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
                stats.sumFreshness += ev.freshness
                stats.sumEarned += earned
                if (ev.commitsSince > stats.maxCommits) stats.maxCommits = ev.commitsSince
            }
            break
        }
    }
    const existed = fileExistedInAnyRun(filePath, allRuns, snapshot, index)
    const suppEarned = existed ? suppTotalEarned : 0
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
}): {
    coreSum: number
    suppSum: number
    totalSum: number
    anyCritical: boolean
    driftedFiles: string[]
    fileScores: { path: string; trust_score: number; critical_blocker: boolean }[]
} {
    const { targetFiles, runs, byKind, suppScores, snapshot, pendingSet, index, coreStats, includeFileScores } = params
    let coreSum = 0
    let suppSum = 0
    let totalSum = 0
    const suppCritical = suppScores.some((s) => s.criticalBlocker)
    const suppTotalEarned = suppScores.reduce((acc, s) => acc + s.earned, 0)
    const outcomeWeightByRun = new Map<AuditRunRecord, { outcomeWeight: number; criticalBlocker: boolean }>()
    for (const r of runs) outcomeWeightByRun.set(r, computeOutcomeWeight(r))
    let anyCritical = suppCritical
    const driftedFiles: string[] = []
    const fileScores: { path: string; trust_score: number; critical_blocker: boolean }[] = []

    if (runs.length > 0 && targetFiles.length > 0) {
        for (const fp of targetFiles) {
            const res = scoreSingleFile(
                fp,
                byKind,
                suppCritical,
                suppTotalEarned,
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
        coreStats.set(kind, { sumFreshness: 0, sumEarned: 0, maxCommits: 0, crit: false })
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
