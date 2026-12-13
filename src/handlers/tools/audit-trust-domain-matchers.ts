import type { AuditRunRecord } from '../../database/core/audit-runs-interfaces.js'
import type { AncestryCommitRecord, GitAncestrySnapshot } from './audit-trust-git.js'
import {
    BIG_FOUR_CORE_AUDIT_SET,
    DEFAULT_SUPPLEMENTARY_AUDIT_PROFILE,
} from './audit-trust-schemas.js'
import { resolveCommitIndex, type AncestryIndex } from './audit-trust-summary.js'

/**
 * [INTENT] File/directory prefix coverage, domain-specific touch matchers, and weight helpers
 * for audit-driven trust scoring. Extracted from `audit-trust-scoring.ts` to keep modules <= 450 lines.
 */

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
    for (const qp of queryPaths) {
        let hitInHead = false
        for (const tf of snapshot.headTreeFiles) {
            if (scopePathCoversFile(qp, tf)) {
                matched.add(tf)
                hitInHead = true
            }
        }
        if (!hitInHead) matched.add(qp)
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
        p === 'src/cli/commands/audit-trust.ts' ||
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
}

export function isDomainRelevantTouch(
    auditKind: string,
    scopePaths: readonly string[],
    filePath: string,
    nonSemanticCommit: boolean
): boolean {
    if (auditKind === 'doc-audit') {
        return DOMAIN_PATH_MATCHERS['doc-audit']?.(filePath) ?? filePath.endsWith('.md')
    }
    if (nonSemanticCommit) return false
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
