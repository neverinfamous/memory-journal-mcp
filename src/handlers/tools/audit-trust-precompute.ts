/**
 * [INTENT] Precomputes per-kind core audit candidate metadata and valid existence runs
 * before per-file trust scoring loops run.
 * [INVARIANT] Excludes runs with `openCounts.critical > 0` from `precomputedCoreByKind` because
 * critical blockers are evaluated via ancestry-aware `findActiveCriticalCandidateForFile`.
 */
import type { AuditRunRecord } from '../../database/core/audit-runs-interfaces.js'
import type { GitAncestrySnapshot } from './audit-trust-git.js'
import {
    computeOutcomeWeight,
    getRunTree,
    lookupRunIdx,
} from './audit-trust-domain-matchers.js'
import { BIG_FOUR_CORE_AUDITS } from './audit-trust-paths.js'
import type { AncestryIndex } from './audit-trust-summary.js'

export interface PrecomputedCoreCandidate {
    ci: number
    run: AuditRunRecord
    runIdx: number
    runTree: ReadonlySet<string> | undefined
    preTruncated: boolean
    outcomeWeight: number
    criticalBlocker: boolean
}

export interface ValidExistenceRun {
    run: AuditRunRecord
    runIdx: number
    runTree: ReadonlySet<string>
}

export function precomputeCoreAndExistenceRuns(
    runs: readonly AuditRunRecord[],
    byKind: ReadonlyMap<string, readonly AuditRunRecord[]>,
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
