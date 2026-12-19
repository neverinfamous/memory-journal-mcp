/**
 * [INTENT] Audit-profile & `queryPaths` target-file resolution, domain-specific touch matchers,
 * freshness/outcome weight helpers, per-file supplementary-slot scoring, and `audit-trust-critical-helpers.ts` re-exports.
 */
import type { AuditRunRecord } from '../../database/core/audit-runs-interfaces.js'
import type { GitAncestrySnapshot } from './audit-trust-git.js'
import {
    BIG_FOUR_CORE_AUDIT_SET,
    DEFAULT_SUPPLEMENTARY_AUDIT_PROFILE,
    resolveAuditWeightAllocation,
    type AuditWeightAllocation,
} from './audit-trust-paths.js'
import type { PrecomputedSuppScore } from './audit-trust-summary.js'
import {
    matchesScopePaths,
    scopePathsHasWildcard,
    walkInvertedFileTouches,
    type AncestryIndex,
    type CoreKindStatsAccumulator,
} from './audit-trust-ancestry-index.js'
import {
    createEmptyKindStats,
    findActiveCriticalCandidateForFile,
    getRunTree,
    hasActiveCriticalInCandidates,
    isCriticalRunSuperseded,
    lookupRunIdx,
    recordKindStatMatch,
    runClearsCriticalForFile,
    runCoversCriticalTargetForFile,
    runCoversFilePath,
    scopePathCoversFile,
    selectDbOnlyDisplayRun,
    walkTrackedPathAndTouches,
} from './audit-trust-critical-helpers.js'

export {
    createEmptyKindStats,
    findActiveCriticalCandidateForFile,
    getRunTree,
    hasActiveCriticalInCandidates,
    isCriticalRunSuperseded,
    lookupRunIdx,
    recordKindStatMatch,
    runClearsCriticalForFile,
    runCoversCriticalTargetForFile,
    runCoversFilePath,
    scopePathCoversFile,
    selectDbOnlyDisplayRun,
    walkTrackedPathAndTouches,
}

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

// [INVARIANT] Unmatched `queryPaths` entries are retained literally so queried paths absent from `HEAD`
// (e.g., pending/deleted files) evaluate against ancestry runs rather than collapsing to `BASELINE_TRUST_SCORE`.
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
        p === 'src/handlers/prompts/load-briefing.ts' ||
        p.startsWith('src/utils/config-manager') ||
        p.startsWith('src/handlers/tools/admin/update_configuration') ||
        p === 'src/handlers/tools/admin/update-configuration-preprocess.ts',
    'audit-trust-audit': (p) =>
        p.startsWith('src/handlers/tools/audit-trust') ||
        p === 'src/database/sqlite-adapter/audit-runs.ts' ||
        p === 'src/database/core/audit-runs-interfaces.ts' ||
        (p.startsWith('src/database/migrations/') && p.includes('audit-runs')) ||
        p === 'src/handlers/resources/core/briefing/audit-section.ts' ||
        p.startsWith('src/cli/commands/audit-trust') ||
        p === 'src/utils/audit-profile-guards.ts' ||
        p === 'src/utils/project-registry-guards.ts' ||
        p.startsWith('src/handlers/tools/admin/project-') ||
        p === 'src/handlers/tools/admin/schemas/project-schemas.ts' ||
        p === 'src/codemode/api/project-registry-ops.ts' ||
        p === 'src/handlers/prompts/onboard-audit.ts' ||
        p === 'scripts/backfill-audit-runs.ts' ||
        p === 'src/vendor/commit/commit-audit-trust.ts',
    'repo-map-audit': (p) =>
        p.startsWith('src/handlers/resources/repo-map/') ||
        p === 'src/database/sqlite-adapter/repo-map-anchors.ts' ||
        p === 'src/handlers/prompts/maintain-code-map.ts' ||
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
    'dynamic-test': (p) =>
        p.startsWith('src/handlers/tools/') ||
        p.startsWith('src/codemode/') ||
        p.startsWith('src/filtering/') ||
        p.startsWith('src/server/') ||
        p.startsWith('src/database/') ||
        p.startsWith('src/cli/') ||
        p.startsWith('test-server/'),
    'fuzz-test': (p) =>
        p.startsWith('src/handlers/tools/') ||
        p.startsWith('src/codemode/') ||
        p.startsWith('src/filtering/') ||
        p.startsWith('test-server/usability/') ||
        p.startsWith('usability/'),
    'observability-audit': (p) =>
        p.startsWith('src/observability/') ||
        p.startsWith('src/audit/') ||
        p.startsWith('src/utils/logger') ||
        p === 'src/utils/mcp-logger.ts' ||
        p === 'src/utils/issue-logger.ts' ||
        p.startsWith('src/handlers/resources/core/health') ||
        p === 'src/handlers/resources/core/metrics-resource.ts' ||
        p === 'src/handlers/resources/insights.ts' ||
        p.startsWith('examples/observability/') ||
        p.startsWith('test-server/infrastructure/'),
    'cli-audit': (p) => p === 'src/cli.ts' || p.startsWith('src/cli/'),
}

// [INVARIANT] `'doc-audit'` evaluates even on `nonSemanticCommit` (`docs`/`chore(docs)` commits) while still honoring `customMatchers['doc-audit']` first.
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
            return matchesScopePaths(prefixes, filePath)
        }
    }
    if (auditKind === 'doc-audit') {
        return DOMAIN_PATH_MATCHERS['doc-audit']?.(filePath) ?? filePath.endsWith('.md')
    }
    const matcher = Object.hasOwn(DOMAIN_PATH_MATCHERS, auditKind)
        ? DOMAIN_PATH_MATCHERS[auditKind]
        : undefined
    if (matcher !== undefined) return matcher(filePath)
    return matchesScopePaths(scopePaths, filePath)
}

export function fileExistedAtCoveringRun(
    filePath: string,
    run: AuditRunRecord,
    snapshot: GitAncestrySnapshot,
    index: AncestryIndex,
    precomputedRunIdx?: number,
    precomputedRunTree?: ReadonlySet<string>
): boolean {
    const runIdx = precomputedRunIdx ?? lookupRunIdx(snapshot, run.headSha, index)
    if (runIdx < 0 || index.earliestTruncatedIdx < runIdx) return false
    const tracked = index.renamedFiles.has(filePath)
        ? walkInvertedFileTouches(filePath, runIdx, index).trackedPath
        : filePath
    if (!runCoversFilePath(run, tracked)) return false
    const tree = precomputedRunIdx !== undefined ? precomputedRunTree : getRunTree(snapshot, run, runIdx)
    return tree?.has(tracked) === true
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
            recordKindStatMatch(stats, activeCrit.ci, activeCrit.run, 0, 0, 0, true)
            continue
        }
        for (let ci = 0; ci < s.candidates.length; ci++) {
            const cand = s.candidates[ci]
            if (cand === undefined || cand.run.openCounts.critical > 0) continue
            if (
                !fileExistedAtCoveringRun(
                    filePath,
                    cand.run,
                    snapshot,
                    index,
                    cand.runIdx,
                    cand.runTree
                )
            ) {
                continue
            }
            matchedCoveringRun = true
            suppEarned += cand.earned
            recordKindStatMatch(stats, ci, cand.run, cand.freshness, cand.earned, cand.commitsSince, false)
            break
        }
    }
    return { suppEarned, critical, matchedCoveringRun }
}

const WILDCARD_SCOPE_SENTINEL: readonly string[] = ['*']

function commitHasDomainTouch(
    slug: string,
    scopePaths: readonly string[],
    files: readonly { file: string; oldFile?: string | undefined }[],
    nonSemantic: boolean,
    auditMatchers?: Readonly<Record<string, readonly string[]>>
): boolean {
    for (const f of files) {
        if (
            isDomainRelevantTouch(slug, scopePaths, f.file, nonSemantic, auditMatchers) ||
            (f.oldFile !== undefined &&
                isDomainRelevantTouch(slug, scopePaths, f.oldFile, nonSemantic, auditMatchers))
        ) {
            return true
        }
    }
    return false
}

function buildWildcardSuppPrefixTouches(
    slug: string,
    maxRunIdx: number,
    snapshot: GitAncestrySnapshot,
    auditMatchers?: Readonly<Record<string, readonly string[]>>
): { prefixTouches: Int32Array; firstTruncatedIdx: number } {
    const prefixTouches = new Int32Array(maxRunIdx + 1)
    let firstTruncatedIdx = Number.POSITIVE_INFINITY
    let running = 0
    for (let i = 0; i < maxRunIdx; i++) {
        prefixTouches[i] = running
        const commit = snapshot.commits[i]
        if (commit === undefined) continue
        if (commit.isFilesTruncated) {
            if (firstTruncatedIdx === Number.POSITIVE_INFINITY) firstTruncatedIdx = i
            continue
        }
        if (slug !== 'doc-audit' && commit.nonSemantic) continue
        if (commitHasDomainTouch(slug, WILDCARD_SCOPE_SENTINEL, commit.files, commit.nonSemantic, auditMatchers)) {
            running++
        }
    }
    prefixTouches[maxRunIdx] = running
    return { prefixTouches, firstTruncatedIdx }
}

function evaluateSupplementaryRun(
    run: AuditRunRecord,
    snapshot: GitAncestrySnapshot,
    pendingModifiedPaths: readonly string[],
    index?: AncestryIndex,
    auditMatchers?: Readonly<Record<string, readonly string[]>>,
    precomputedRunIdx?: number
): { commitsSince: number; freshness: number; criticalBlocker: boolean } {
    if (run.openCounts.critical > 0) return { commitsSince: 0, freshness: 0, criticalBlocker: true }
    const runIdx = precomputedRunIdx ?? lookupRunIdx(snapshot, run.headSha, index)
    if (runIdx < 0) return { commitsSince: 4, freshness: 0, criticalBlocker: false }
    if (index !== undefined && index.earliestTruncatedIdx < runIdx) {
        return { commitsSince: 4, freshness: 0, criticalBlocker: false }
    }
    let domainTouches = pendingModifiedPaths.some((p) =>
        isDomainRelevantTouch(run.auditKind, run.scopePaths, p, false, auditMatchers)
    )
        ? 1
        : 0
    for (let i = 0; i < runIdx; i++) {
        const commit = snapshot.commits[i]
        if (commit === undefined) continue
        if (commit.isFilesTruncated) return { commitsSince: 4, freshness: 0, criticalBlocker: false }
        if (run.auditKind !== 'doc-audit' && commit.nonSemantic) continue
        if (commitHasDomainTouch(run.auditKind, run.scopePaths, commit.files, commit.nonSemantic, auditMatchers)) {
            domainTouches++
        }
    }
    return {
        commitsSince: domainTouches,
        freshness: freshnessFromSemanticCommits(domainTouches),
        criticalBlocker: false,
    }
}

export function precomputeSupplementaryScores(
    profile: readonly string[],
    byKind: ReadonlyMap<string, AuditRunRecord[]>,
    snapshot: GitAncestrySnapshot,
    pendingModifiedPaths: readonly string[],
    index: AncestryIndex,
    auditMatchers?: Readonly<Record<string, readonly string[]>>,
    precomputedAlloc?: AuditWeightAllocation
): PrecomputedSuppScore[] {
    const weightAlloc = precomputedAlloc ?? resolveAuditWeightAllocation(profile)
    return profile.map((slug) => {
        const slugWeight = weightAlloc.weightForProfileSlug(slug)
        const rawCandidates = byKind.get(slug) ?? []
        let maxWildcardRunIdx = 0
        let wildcardValidCount = 0
        const runIndices = rawCandidates.map((run) => {
            const runIdx = lookupRunIdx(snapshot, run.headSha, index)
            if (
                run.openCounts.critical === 0 &&
                runIdx > 0 &&
                index.earliestTruncatedIdx >= runIdx &&
                scopePathsHasWildcard(run.scopePaths)
            ) {
                wildcardValidCount++
                if (runIdx > maxWildcardRunIdx) maxWildcardRunIdx = runIdx
            }
            return runIdx
        })
        const prefixData =
            wildcardValidCount >= 2 && maxWildcardRunIdx > 0
                ? buildWildcardSuppPrefixTouches(slug, maxWildcardRunIdx, snapshot, auditMatchers)
                : undefined
        const wildcardPendingTouch =
            prefixData !== undefined
                ? pendingModifiedPaths.some((p) =>
                      isDomainRelevantTouch(slug, WILDCARD_SCOPE_SENTINEL, p, false, auditMatchers)
                  )
                    ? 1
                    : 0
                : 0
        const candidates = rawCandidates.map((run, idx) => {
            const runIdx = runIndices[idx] ?? -1
            const runTree = runIdx >= 0 ? getRunTree(snapshot, run, runIdx) : undefined
            const { outcomeWeight, criticalBlocker: outCrit } = computeOutcomeWeight(run)
            let evalRes: { commitsSince: number; freshness: number; criticalBlocker: boolean }
            if (
                prefixData !== undefined &&
                run.openCounts.critical === 0 &&
                runIdx >= 0 &&
                index.earliestTruncatedIdx >= runIdx &&
                scopePathsHasWildcard(run.scopePaths)
            ) {
                if (prefixData.firstTruncatedIdx < runIdx) {
                    evalRes = { commitsSince: 4, freshness: 0, criticalBlocker: false }
                } else {
                    const domainTouches = wildcardPendingTouch + (prefixData.prefixTouches[runIdx] ?? 0)
                    evalRes = {
                        commitsSince: domainTouches,
                        freshness: freshnessFromSemanticCommits(domainTouches),
                        criticalBlocker: false,
                    }
                }
            } else {
                evalRes = evaluateSupplementaryRun(run, snapshot, pendingModifiedPaths, index, auditMatchers, runIdx)
            }
            const crit = outCrit || evalRes.criticalBlocker
            return {
                run,
                runIdx,
                runTree,
                outcomeWeight,
                commitsSince: evalRes.commitsSince,
                freshness: evalRes.freshness,
                earned: crit ? 0 : slugWeight * outcomeWeight * evalRes.freshness,
                criticalBlocker: crit,
            }
        })
        return { slug, weight: slugWeight, runs: rawCandidates, candidates }
    })
}
