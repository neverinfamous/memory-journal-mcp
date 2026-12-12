import type { AuditRunRecord } from '../../database/core/audit-runs-interfaces.js'
import { createNullProtoRecord } from '../../utils/type-guards.js'
import type { GitAncestrySnapshot } from './audit-trust-git.js'
import { BIG_FOUR_CORE_AUDITS } from './audit-trust-schemas.js'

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

export interface PrecomputedSuppScore {
    slug: string
    run: AuditRunRecord | undefined
    weight: number
    outcomeWeight: number
    commitsSince: number | null
    freshness: number
    earned: number
    criticalBlocker: boolean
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
        latest: AuditRunRecord | undefined
    ): void => {
        const crit = latest !== undefined && latest.openCounts.critical > 0
        if (crit) criticalBlocker = true
        byAuditKind[kind] = {
            audit_kind: kind,
            tier,
            weight: round4(weight),
            matched_run_id: latest?.id ?? null,
            head_sha: latest?.headSha ?? null,
            outcome: latest?.outcome ?? null,
            pass_count: latest?.passCount ?? null,
            outcome_weight: latest !== undefined ? computeOutcomeWeightFn(latest).outcomeWeight : 0,
            commits_since: null,
            freshness: 0,
            earned_score: 0,
            critical_blocker: crit,
        }
    }

    for (const kind of BIG_FOUR_CORE_AUDITS) {
        populateRow(kind, 'core', coreEachWeight, byKind.get(kind)?.[0])
    }
    for (const slug of profile) {
        const latest = byKind.get(slug)?.[0]
        populateRow(slug, latest?.tier ?? 'supplementary', suppWeight, latest)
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
    const {
        kind,
        candidates,
        targetFiles,
        snapshot,
        pendingSet,
        coreEachWeight,
        evaluateCoreFn,
        computeOutcomeWeightFn,
    } = params
    const latest = candidates[0]
    if (latest === undefined || targetFiles.length === 0) {
        return {
            audit_kind: kind,
            tier: 'core',
            weight: round4(coreEachWeight),
            matched_run_id: latest?.id ?? null,
            head_sha: latest?.headSha ?? null,
            outcome: latest?.outcome ?? null,
            pass_count: latest?.passCount ?? null,
            outcome_weight: latest !== undefined ? computeOutcomeWeightFn(latest).outcomeWeight : 0,
            commits_since: latest !== undefined ? 0 : null,
            freshness: 0,
            earned_score: 0,
            critical_blocker: latest !== undefined && latest.openCounts.critical > 0,
        }
    }
    let sumFreshness = 0
    let sumEarned = 0
    let maxCommits = 0
    let crit = false
    for (const fp of targetFiles) {
        for (const run of candidates) {
            const ev = evaluateCoreFn(run, fp, snapshot, pendingSet)
            if (!ev.matched) continue
            const ow = computeOutcomeWeightFn(run)
            if (ev.criticalBlocker || ow.criticalBlocker) crit = true
            sumFreshness += ev.freshness
            sumEarned += coreEachWeight * ow.outcomeWeight * ev.freshness
            if (ev.commitsSince > maxCommits) maxCommits = ev.commitsSince
            break
        }
    }
    const denom = targetFiles.length
    return {
        audit_kind: kind,
        tier: 'core',
        weight: round4(coreEachWeight),
        matched_run_id: latest.id,
        head_sha: latest.headSha,
        outcome: latest.outcome,
        pass_count: latest.passCount,
        outcome_weight: round4(computeOutcomeWeightFn(latest).outcomeWeight),
        commits_since: maxCommits,
        freshness: round4(sumFreshness / denom),
        earned_score: round4(crit ? 0 : sumEarned / denom),
        critical_blocker: crit,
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
}): Record<string, AuditKindEvaluation> {
    const out = createNullProtoRecord<AuditKindEvaluation>()
    for (const kind of BIG_FOUR_CORE_AUDITS) {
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
    for (const s of params.suppScores) {
        out[s.slug] = {
            audit_kind: s.slug,
            tier: s.run?.tier ?? 'supplementary',
            weight: round4(s.weight),
            matched_run_id: s.run?.id ?? null,
            head_sha: s.run?.headSha ?? null,
            outcome: s.run?.outcome ?? null,
            pass_count: s.run?.passCount ?? null,
            outcome_weight: round4(s.outcomeWeight),
            commits_since: s.commitsSince,
            freshness: round4(s.freshness),
            earned_score: round4(s.earned),
            critical_blocker: s.criticalBlocker,
        }
    }
    return out
}
