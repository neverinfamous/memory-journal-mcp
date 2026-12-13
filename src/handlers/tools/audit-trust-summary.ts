import type { AuditRunRecord } from '../../database/core/audit-runs-interfaces.js'
import { createNullProtoRecord } from '../../utils/type-guards.js'
import type { AncestryCommitRecord, GitAncestrySnapshot } from './audit-trust-git.js'
import { BIG_FOUR_CORE_AUDITS } from './audit-trust-schemas.js'
import {
    createEmptyKindStats,
    findActiveCriticalCandidateForFile,
    recordKindStatMatch,
    selectDbOnlyDisplayRun,
} from './audit-trust-domain-matchers.js'

export interface AncestryIndex {
    readonly commitIdxBySha: Map<string, number>
    readonly shortShaIdxCache: Map<string, number>
    readonly touchedFiles: Set<string>
    readonly commitFileMaps: Map<string, string | undefined>[]
    readonly earliestTruncatedIdx: number
}

export interface CoreKindStatsAccumulator {
    sumFreshness: number
    sumEarned: number
    maxCommits: number
    crit: boolean
    matchedFiles: number
    primaryCandIdx: number
    primaryRun: AuditRunRecord | undefined
    primaryCritCandIdx: number
    primaryCritRun: AuditRunRecord | undefined
}

export function buildAncestryIndex(
    commits: readonly AncestryCommitRecord[],
    runs: readonly AuditRunRecord[]
): AncestryIndex {
    const commitIdxBySha = new Map<string, number>()
    for (let i = 0; i < commits.length; i++) {
        const c = commits[i]
        if (c !== undefined && !commitIdxBySha.has(c.sha)) {
            commitIdxBySha.set(c.sha, i)
        }
    }
    const shortShaIdxCache = new Map<string, number>()
    let maxRunIdx = -1
    for (const r of runs) {
        const idx = resolveCommitIndex(commitIdxBySha, shortShaIdxCache, commits, r.headSha)
        if (idx > maxRunIdx) maxRunIdx = idx
    }
    const touchedFiles = new Set<string>()
    const commitFileMaps: Map<string, string | undefined>[] = []
    let earliestTruncatedIdx = Number.POSITIVE_INFINITY
    for (let i = 0; i < maxRunIdx; i++) {
        const commit = commits[i]
        const fileMap = new Map<string, string | undefined>()
        if (commit !== undefined) {
            if (commit.isFilesTruncated && earliestTruncatedIdx === Number.POSITIVE_INFINITY) {
                earliestTruncatedIdx = i
            }
            for (const f of commit.files) {
                if (!fileMap.has(f.file)) {
                    fileMap.set(f.file, f.oldFile)
                }
                touchedFiles.add(f.file)
            }
        }
        commitFileMaps.push(fileMap)
    }
    return { commitIdxBySha, shortShaIdxCache, touchedFiles, commitFileMaps, earliestTruncatedIdx }
}

export function resolveCommitIndex(
    commitIdxBySha: ReadonlyMap<string, number>,
    shortShaIdxCache: Map<string, number>,
    commits: readonly AncestryCommitRecord[],
    runSha: string
): number {
    const lower = runSha.toLowerCase()
    if (lower.length === 40) {
        return commitIdxBySha.get(lower) ?? -1
    }
    const cached = shortShaIdxCache.get(lower)
    if (cached !== undefined) return cached
    const idx = commits.findIndex((c) => c.sha.startsWith(lower))
    shortShaIdxCache.set(lower, idx)
    return idx
}

export interface AuditKindEvaluation {
    audit_kind: string
    tier: 'core' | 'supplementary' | 'domain'
    weight: number
    matched_run_id: number | null
    head_sha: string | null
    outcome: string | null
    pass_count: number | null
    outcome_weight: number
    commits_since: number | null
    freshness: number
    earned_score: number
    critical_blocker: boolean
}

export interface AuditTrustEvaluation {
    mode: 'git' | 'db_only'
    gitAvailable: boolean
    headSha: string | null
    trustScore: number
    baselineScore: number
    coreScore: number
    supplementaryScore: number
    criticalBlocker: boolean
    auditProfile: string[]
    evaluatedFilesCount: number
    driftedFilesCount: number
    driftedFiles: string[]
    byAuditKind: Record<string, AuditKindEvaluation>
    fileScores?: { path: string; trust_score: number; critical_blocker: boolean }[]
}

export interface PrecomputedSuppCandidate {
    run: AuditRunRecord
    outcomeWeight: number
    commitsSince: number
    freshness: number
    earned: number
    criticalBlocker: boolean
}

export interface PrecomputedSuppScore {
    slug: string
    weight: number
    candidates: readonly PrecomputedSuppCandidate[]
}

export type CoreRunEvalFn = (
    run: AuditRunRecord,
    filePath: string,
    snapshot: GitAncestrySnapshot,
    pendingModifiedSet: ReadonlySet<string>
) => { matched: boolean; commitsSince: number; freshness: number; criticalBlocker: boolean }

export type OutcomeWeightFn = (
    run: Pick<AuditRunRecord, 'outcome' | 'passCount' | 'openCounts'>
) => {
    outcomeWeight: number
    criticalBlocker: boolean
}

function round4(val: number): number {
    return Math.round(val * 10_000) / 10_000
}

export function buildDbOnlyAuditTrustSummary(params: {
    runs: readonly AuditRunRecord[]
    profile: string[]
    byKind: ReadonlyMap<string, AuditRunRecord[]>
    baselineScore: number
    coreEachWeight: number
    suppTotalWeight: number
    computeOutcomeWeightFn: OutcomeWeightFn
}): AuditTrustEvaluation {
    const { profile, byKind, baselineScore, coreEachWeight, suppTotalWeight, computeOutcomeWeightFn } =
        params
    const suppWeight = suppTotalWeight / profile.length
    const byAuditKind = createNullProtoRecord<AuditKindEvaluation>()
    let criticalBlocker = false

    const populateRow = (
        kind: string,
        tier: 'core' | 'supplementary' | 'domain',
        weight: number,
        candidates: readonly AuditRunRecord[]
    ): void => {
        const { run: latest, activeCrit: crit } = selectDbOnlyDisplayRun(candidates)
        if (crit) criticalBlocker = true
        byAuditKind[kind] = {
            audit_kind: kind,
            tier,
            weight: round4(weight),
            matched_run_id: latest?.id ?? null,
            head_sha: latest?.headSha ?? null,
            outcome: latest?.outcome ?? null,
            pass_count: latest?.passCount ?? null,
            outcome_weight: latest !== undefined && !crit ? computeOutcomeWeightFn(latest).outcomeWeight : 0,
            commits_since: null,
            freshness: 0,
            earned_score: 0,
            critical_blocker: crit,
        }
    }

    for (const kind of BIG_FOUR_CORE_AUDITS) {
        populateRow(kind, 'core', coreEachWeight, byKind.get(kind) ?? [])
    }
    for (const slug of profile) {
        const cands = byKind.get(slug) ?? []
        populateRow(slug, cands[0]?.tier ?? 'supplementary', suppWeight, cands)
    }
    return {
        mode: 'db_only',
        gitAvailable: false,
        headSha: null,
        trustScore: criticalBlocker ? 0.0 : baselineScore,
        baselineScore,
        coreScore: 0,
        supplementaryScore: 0,
        criticalBlocker,
        auditProfile: profile,
        evaluatedFilesCount: 0,
        driftedFilesCount: 0,
        driftedFiles: [],
        byAuditKind,
    }
}

function buildUnmatchedKindSummary(
    kind: string,
    tier: 'core' | 'supplementary' | 'domain',
    weight: number
): AuditKindEvaluation {
    return {
        audit_kind: kind,
        tier,
        weight: round4(weight),
        matched_run_id: null,
        head_sha: null,
        outcome: null,
        pass_count: null,
        outcome_weight: 0,
        commits_since: null,
        freshness: 0,
        earned_score: 0,
        critical_blocker: false,
    }
}

function buildEmptyTargetCoreKindSummary(
    kind: string,
    candidates: readonly AuditRunRecord[],
    coreEachWeight: number,
    computeOutcomeWeightFn: OutcomeWeightFn,
    snapshot?: GitAncestrySnapshot
): AuditKindEvaluation {
    const { run: latest, activeCrit } = selectDbOnlyDisplayRun(candidates, snapshot)
    return {
        audit_kind: kind,
        tier: 'core',
        weight: round4(coreEachWeight),
        matched_run_id: latest?.id ?? null,
        head_sha: latest?.headSha ?? null,
        outcome: latest?.outcome ?? null,
        pass_count: latest?.passCount ?? null,
        outcome_weight:
            latest !== undefined && !activeCrit
                ? round4(computeOutcomeWeightFn(latest).outcomeWeight)
                : 0,
        commits_since: latest !== undefined ? 0 : null,
        freshness: 0,
        earned_score: 0,
        critical_blocker: activeCrit,
    }
}

function accumulateFallbackCoreStats(params: {
    candidates: readonly AuditRunRecord[]
    targetFiles: readonly string[]
    snapshot: GitAncestrySnapshot
    pendingSet: ReadonlySet<string>
    coreEachWeight: number
    evaluateCoreFn: CoreRunEvalFn
    computeOutcomeWeightFn: OutcomeWeightFn
}): CoreKindStatsAccumulator {
    const acc = createEmptyKindStats()
    for (const fp of params.targetFiles) {
        const activeCrit = findActiveCriticalCandidateForFile(
            params.candidates,
            fp,
            params.snapshot,
            params.pendingSet
        )
        if (activeCrit !== undefined) {
            recordKindStatMatch(acc, activeCrit.ci, activeCrit.run, 0, 0, 0, true)
            continue
        }
        for (let ci = 0; ci < params.candidates.length; ci++) {
            const run = params.candidates[ci]
            if (run === undefined || run.openCounts.critical > 0) continue
            const ev = params.evaluateCoreFn(run, fp, params.snapshot, params.pendingSet)
            if (!ev.matched) continue
            const ow = params.computeOutcomeWeightFn(run)
            const earned = params.coreEachWeight * ow.outcomeWeight * ev.freshness
            const isCrit = ev.criticalBlocker || ow.criticalBlocker
            recordKindStatMatch(acc, ci, run, ev.freshness, earned, ev.commitsSince, isCrit)
            break
        }
    }
    return acc
}

function summarizeCoreAuditKind(params: {
    kind: string
    candidates: readonly AuditRunRecord[]
    targetFiles: readonly string[]
    snapshot: GitAncestrySnapshot
    pendingSet: ReadonlySet<string>
    coreEachWeight: number
    evaluateCoreFn: CoreRunEvalFn
    computeOutcomeWeightFn: OutcomeWeightFn
}): AuditKindEvaluation {
    if (params.candidates[0] === undefined || params.targetFiles.length === 0) {
        return buildEmptyTargetCoreKindSummary(
            params.kind,
            params.candidates,
            params.coreEachWeight,
            params.computeOutcomeWeightFn,
            params.snapshot
        )
    }
    const acc = accumulateFallbackCoreStats(params)
    const chosen = (acc.crit ? acc.primaryCritRun : undefined) ?? acc.primaryRun
    if (acc.matchedFiles === 0 || chosen === undefined) {
        return buildUnmatchedKindSummary(params.kind, 'core', params.coreEachWeight)
    }
    const denom = params.targetFiles.length
    return {
        audit_kind: params.kind,
        tier: 'core',
        weight: round4(params.coreEachWeight),
        matched_run_id: chosen.id,
        head_sha: chosen.headSha,
        outcome: chosen.outcome,
        pass_count: chosen.passCount,
        outcome_weight: acc.crit ? 0 : round4(params.computeOutcomeWeightFn(chosen).outcomeWeight),
        commits_since: acc.maxCommits,
        freshness: round4(acc.sumFreshness / denom),
        earned_score: round4(acc.crit ? 0 : acc.sumEarned / denom),
        critical_blocker: acc.crit,
    }
}

function summarizeSupplementarySlot(
    s: PrecomputedSuppScore,
    pre: CoreKindStatsAccumulator | undefined,
    denom: number,
    computeOutcomeWeightFn: OutcomeWeightFn,
    snapshot?: GitAncestrySnapshot
): AuditKindEvaluation {
    if (s.candidates.length === 0 || denom === 0) {
        const rawCands = s.candidates.map((c) => c.run)
        const { run: latest, activeCrit } = selectDbOnlyDisplayRun(rawCands, snapshot)
        return {
            audit_kind: s.slug,
            tier: latest?.tier ?? 'supplementary',
            weight: round4(s.weight),
            matched_run_id: latest?.id ?? null,
            head_sha: latest?.headSha ?? null,
            outcome: latest?.outcome ?? null,
            pass_count: latest?.passCount ?? null,
            outcome_weight:
                latest !== undefined && !activeCrit
                    ? round4(computeOutcomeWeightFn(latest).outcomeWeight)
                    : 0,
            commits_since: latest !== undefined ? 0 : null,
            freshness: 0,
            earned_score: 0,
            critical_blocker: activeCrit,
        }
    }
    if (pre === undefined || pre.matchedFiles === 0 || pre.primaryRun === undefined) {
        return buildUnmatchedKindSummary(
            s.slug,
            s.candidates[0]?.run.tier ?? 'supplementary',
            s.weight
        )
    }
    const chosen = (pre.crit ? pre.primaryCritRun : undefined) ?? pre.primaryRun
    return {
        audit_kind: s.slug,
        tier: chosen.tier,
        weight: round4(s.weight),
        matched_run_id: chosen.id,
        head_sha: chosen.headSha,
        outcome: chosen.outcome,
        pass_count: chosen.passCount,
        outcome_weight: pre.crit ? 0 : round4(computeOutcomeWeightFn(chosen).outcomeWeight),
        commits_since: pre.maxCommits,
        freshness: round4(pre.sumFreshness / denom),
        earned_score: round4(pre.crit ? 0 : pre.sumEarned / denom),
        critical_blocker: pre.crit,
    }
}

export function buildByAuditKindSummary(params: {
    targetFiles: readonly string[]
    byKind: ReadonlyMap<string, AuditRunRecord[]>
    suppScores: readonly PrecomputedSuppScore[]
    snapshot: GitAncestrySnapshot
    pendingSet: ReadonlySet<string>
    coreEachWeight: number
    evaluateCoreFn: CoreRunEvalFn
    computeOutcomeWeightFn: OutcomeWeightFn
    precomputedCoreStats?: ReadonlyMap<string, CoreKindStatsAccumulator>
    precomputedSuppStats?: ReadonlyMap<string, CoreKindStatsAccumulator>
}): Record<string, AuditKindEvaluation> {
    const out = createNullProtoRecord<AuditKindEvaluation>()
    for (const kind of BIG_FOUR_CORE_AUDITS) {
        const pre = params.precomputedCoreStats?.get(kind)
        if (pre !== undefined) {
            const candidates = params.byKind.get(kind) ?? []
            const denom = params.targetFiles.length
            if (candidates.length === 0 || denom === 0) {
                out[kind] = summarizeCoreAuditKind({
                    kind,
                    candidates,
                    targetFiles: params.targetFiles,
                    snapshot: params.snapshot,
                    pendingSet: params.pendingSet,
                    coreEachWeight: params.coreEachWeight,
                    evaluateCoreFn: params.evaluateCoreFn,
                    computeOutcomeWeightFn: params.computeOutcomeWeightFn,
                })
            } else if (pre.matchedFiles === 0 || pre.primaryRun === undefined) {
                out[kind] = buildUnmatchedKindSummary(kind, 'core', params.coreEachWeight)
            } else {
                const chosen = (pre.crit ? pre.primaryCritRun : undefined) ?? pre.primaryRun
                out[kind] = {
                    audit_kind: kind,
                    tier: 'core',
                    weight: round4(params.coreEachWeight),
                    matched_run_id: chosen.id,
                    head_sha: chosen.headSha,
                    outcome: chosen.outcome,
                    pass_count: chosen.passCount,
                    outcome_weight: pre.crit ? 0 : round4(params.computeOutcomeWeightFn(chosen).outcomeWeight),
                    commits_since: pre.maxCommits,
                    freshness: round4(pre.sumFreshness / denom),
                    earned_score: round4(pre.crit ? 0 : pre.sumEarned / denom),
                    critical_blocker: pre.crit,
                }
            }
        } else {
            out[kind] = summarizeCoreAuditKind({
                kind,
                candidates: params.byKind.get(kind) ?? [],
                targetFiles: params.targetFiles,
                snapshot: params.snapshot,
                pendingSet: params.pendingSet,
                coreEachWeight: params.coreEachWeight,
                evaluateCoreFn: params.evaluateCoreFn,
                computeOutcomeWeightFn: params.computeOutcomeWeightFn,
            })
        }
    }
    const denom = params.targetFiles.length
    for (const s of params.suppScores) {
        out[s.slug] = summarizeSupplementarySlot(
            s,
            params.precomputedSuppStats?.get(s.slug),
            denom,
            params.computeOutcomeWeightFn,
            params.snapshot
        )
    }
    return out
}
