/**
 * [INTENT] Per-kind Git-anchored and DB-only audit freshness, coverage, and critical-blocker summary builders.
 * [INVARIANT] Receives `evaluateCoreFn` and `computeOutcomeWeightFn` via callback injection so this module
 * never imports `audit-trust-domain-matchers.ts` or `audit-trust-scoring.ts` (strict acyclic DAG).
 */
import type { AuditRunRecord, AuditRunTier } from '../../database/core/audit-runs-interfaces.js'
import { createNullProtoRecord } from '../../utils/type-guards.js'
import type { GitAncestrySnapshot } from './audit-trust-git.js'
import { BIG_FOUR_CORE_AUDITS, KNOWN_DOMAIN_AUDIT_SET } from './audit-trust-paths.js'
import {
    buildAncestryIndex,
    resolveCommitIndex,
    type AncestryIndex,
    type CoreKindStatsAccumulator,
} from './audit-trust-ancestry-index.js'
import {
    createEmptyKindStats,
    findActiveCriticalCandidateForFile,
    recordKindStatMatch,
    selectDbOnlyDisplayRun,
} from './audit-trust-critical-helpers.js'

export {
    buildAncestryIndex,
    resolveCommitIndex,
    type AncestryIndex,
    type CoreKindStatsAccumulator,
}

function defaultTierForSlug(slug: string): AuditRunTier {
    return KNOWN_DOMAIN_AUDIT_SET.has(slug) ? 'domain' : 'supplementary'
}

export interface AuditKindEvaluation {
    audit_kind: string
    tier: 'core' | 'supplementary' | 'domain'
    weight: number
    matched_run_id: number | null
    head_sha: string | null
    latest_model: string | null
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
    runIdx?: number
    runTree: ReadonlySet<string> | undefined
    outcomeWeight: number
    commitsSince: number
    freshness: number
    earned: number
    criticalBlocker: boolean
}

export interface PrecomputedSuppScore {
    slug: string
    weight: number
    runs: readonly AuditRunRecord[]
    candidates: readonly PrecomputedSuppCandidate[]
}

export type CoreRunEvalFn = (
    run: AuditRunRecord,
    filePath: string,
    snapshot: GitAncestrySnapshot,
    pendingModifiedSet: ReadonlySet<string>,
    index?: AncestryIndex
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
    profile: string[]
    byKind: ReadonlyMap<string, AuditRunRecord[]>
    baselineScore: number
    coreEachWeight: number
    suppTotalWeight: number
    weightForSlug?: (slug: string) => number
    computeOutcomeWeightFn: OutcomeWeightFn
}): AuditTrustEvaluation {
    const { profile, byKind, baselineScore, coreEachWeight, suppTotalWeight, weightForSlug, computeOutcomeWeightFn } =
        params
    const defaultSuppWeight = profile.length > 0 ? suppTotalWeight / profile.length : 0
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
        // [INVARIANT] `latest_model` stays raw on internal AuditKindEvaluation; callers egress-fence via `serializeByAuditKindMap`.
        byAuditKind[kind] = {
            audit_kind: kind,
            tier,
            weight: round4(weight),
            matched_run_id: latest?.id ?? null,
            head_sha: latest?.headSha ?? null,
            latest_model: latest?.model ?? null,
            outcome: latest?.outcome ?? null,
            pass_count: latest?.passCount ?? null,
            outcome_weight:
                latest !== undefined && !crit
                    ? round4(computeOutcomeWeightFn(latest).outcomeWeight)
                    : 0,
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
        const slugWeight = weightForSlug !== undefined ? weightForSlug(slug) : defaultSuppWeight
        populateRow(slug, cands[0]?.tier ?? defaultTierForSlug(slug), slugWeight, cands)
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
        latest_model: null,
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
    snapshot?: GitAncestrySnapshot,
    index?: AncestryIndex
): AuditKindEvaluation {
    const { run: latest, activeCrit } = selectDbOnlyDisplayRun(candidates, snapshot, index)
    return {
        audit_kind: kind,
        tier: 'core',
        weight: round4(coreEachWeight),
        matched_run_id: latest?.id ?? null,
        head_sha: latest?.headSha ?? null,
        latest_model: latest?.model ?? null,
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
    index?: AncestryIndex
}): CoreKindStatsAccumulator {
    const acc = createEmptyKindStats()
    for (const fp of params.targetFiles) {
        const activeCrit = findActiveCriticalCandidateForFile(
            params.candidates,
            fp,
            params.snapshot,
            params.pendingSet,
            params.index
        )
        if (activeCrit !== undefined) {
            recordKindStatMatch(acc, activeCrit.ci, activeCrit.run, 0, 0, 0, true)
            continue
        }
        for (let ci = 0; ci < params.candidates.length; ci++) {
            const run = params.candidates[ci]
            if (run === undefined || run.openCounts.critical > 0) continue
            const ev = params.evaluateCoreFn(run, fp, params.snapshot, params.pendingSet, params.index)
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
    index?: AncestryIndex
}): AuditKindEvaluation {
    if (params.candidates[0] === undefined || params.targetFiles.length === 0) {
        return buildEmptyTargetCoreKindSummary(
            params.kind,
            params.candidates,
            params.coreEachWeight,
            params.computeOutcomeWeightFn,
            params.snapshot,
            params.index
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
        latest_model: chosen.model,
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
    snapshot?: GitAncestrySnapshot,
    index?: AncestryIndex
): AuditKindEvaluation {
    if (s.candidates.length === 0 || denom === 0) {
        const { run: latest, activeCrit } = selectDbOnlyDisplayRun(s.runs, snapshot, index)
        return {
            audit_kind: s.slug,
            tier: latest?.tier ?? defaultTierForSlug(s.slug),
            weight: round4(s.weight),
            matched_run_id: latest?.id ?? null,
            head_sha: latest?.headSha ?? null,
            latest_model: latest?.model ?? null,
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
            s.candidates[0]?.run.tier ?? defaultTierForSlug(s.slug),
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
        latest_model: chosen.model,
        outcome: chosen.outcome,
        pass_count: chosen.passCount,
        outcome_weight: pre.crit ? 0 : round4(computeOutcomeWeightFn(chosen).outcomeWeight),
        commits_since: pre.maxCommits,
        freshness: round4(pre.sumFreshness / denom),
        earned_score: round4(pre.crit ? 0 : pre.sumEarned / denom),
        critical_blocker: pre.crit,
    }
}

// [INVARIANT] `sumFreshness` and `sumEarned` divide by total `targetFiles.length` (`denom`) so uncovered files
// dilute per-kind scores, and any active critical blocker selects `primaryCritRun` and zeroes `earned_score`.
export function buildByAuditKindSummary(params: {
    targetFiles: readonly string[]
    byKind: ReadonlyMap<string, AuditRunRecord[]>
    suppScores: readonly PrecomputedSuppScore[]
    snapshot: GitAncestrySnapshot
    pendingSet: ReadonlySet<string>
    coreEachWeight: number
    evaluateCoreFn: CoreRunEvalFn
    computeOutcomeWeightFn: OutcomeWeightFn
    index?: AncestryIndex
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
                    ...(params.index !== undefined ? { index: params.index } : {}),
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
                    latest_model: chosen.model,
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
                ...(params.index !== undefined ? { index: params.index } : {}),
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
            params.snapshot,
            params.index
        )
    }
    return out
}
