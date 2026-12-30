/**
 * [INTENT] Precomputed Git ancestry index and accumulator interfaces shared by
 * `audit-trust-critical-helpers.ts`, `audit-trust-domain-matchers.ts`, and `audit-trust-summary.ts`.
 */
import type { AuditRunRecord } from '../../database/core/audit-runs-interfaces.js'
import type { AncestryCommitRecord } from './audit-trust-git.js'

export interface FileCommitTouch {
    readonly commitIdx: number
    readonly nonSemantic: boolean
    readonly oldFile: string | undefined
}

export interface AncestryIndex {
    readonly commitIdxBySha: Map<string, number>
    readonly shortShaIdxCache: Map<string, number>
    readonly touchedFiles: Set<string>
    readonly commitFileMaps: Map<string, string | undefined>[]
    readonly fileTouches: Map<string, FileCommitTouch[]>
    readonly renamedFiles: Set<string>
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

export function resolveCommitIndex(
    commitIdxBySha: ReadonlyMap<string, number>,
    shortShaIdxCache: Map<string, number>,
    commits: readonly AncestryCommitRecord[],
    runSha: string
): number {
    const lower = runSha.trim().toLowerCase()
    if (lower.length === 0) return -1
    if (lower.length === 40) {
        return commitIdxBySha.get(lower) ?? -1
    }
    const cached = shortShaIdxCache.get(lower)
    if (cached !== undefined) return cached
    const idx = commits.findIndex((c) => c.sha.startsWith(lower))
    shortShaIdxCache.set(lower, idx)
    return idx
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
    const fileTouches = new Map<string, FileCommitTouch[]>()
    const renamedFiles = new Set<string>()
    let earliestTruncatedIdx = Number.POSITIVE_INFINITY
    for (let i = 0; i < maxRunIdx; i++) {
        const commit = commits[i]
        const fileMap = new Map<string, string | undefined>()
        commitFileMaps.push(fileMap)
        if (commit === undefined) continue
        if (commit.isFilesTruncated && earliestTruncatedIdx === Number.POSITIVE_INFINITY) {
            earliestTruncatedIdx = i
        }
        for (const f of commit.files) {
            touchedFiles.add(f.file)
            if (fileMap.has(f.file)) continue
            fileMap.set(f.file, f.oldFile)
            const touch: FileCommitTouch = {
                commitIdx: i,
                nonSemantic: commit.nonSemantic,
                oldFile: f.oldFile,
            }
            const list = fileTouches.get(f.file)
            if (list !== undefined) list.push(touch)
            else fileTouches.set(f.file, [touch])
            if (f.oldFile !== undefined && f.oldFile !== '') {
                renamedFiles.add(f.file)
            }
        }
    }
    return {
        commitIdxBySha,
        shortShaIdxCache,
        touchedFiles,
        commitFileMaps,
        fileTouches,
        renamedFiles,
        earliestTruncatedIdx,
    }
}

// [INVARIANT] `index.fileTouches` entries are ordered ascending by `commitIdx` (0 = HEAD to older ancestors), so switching to `t.oldFile` and advancing `curIdx = t.commitIdx + 1` walks strictly older pre-rename commits.
export function walkInvertedFileTouches(
    filePath: string,
    runIdx: number,
    index: AncestryIndex,
    initialSemanticTouches = 0
): { trackedPath: string; semanticTouches: number } {
    let trackedPath = filePath
    let semanticTouches = initialSemanticTouches
    let curIdx = 0
    while (curIdx < runIdx) {
        const touches = index.fileTouches.get(trackedPath)
        if (touches === undefined) break
        let renamed = false
        for (const t of touches) {
            if (t.commitIdx < curIdx || t.commitIdx >= runIdx) continue
            if (!t.nonSemantic && !trackedPath.endsWith('.md')) semanticTouches++
            if (t.oldFile !== undefined && t.oldFile !== '') {
                trackedPath = t.oldFile
                curIdx = t.commitIdx + 1
                renamed = true
                break
            }
        }
        if (!renamed) break
    }
    return { trackedPath, semanticTouches }
}

interface ScopePathsIndex {
    hasWildcard: boolean
    scopeSet: ReadonlySet<string>
}

const SCOPE_PATHS_INDEX_CACHE = new WeakMap<readonly string[], ScopePathsIndex>()

function getScopePathsIndex(scopePaths: readonly string[]): ScopePathsIndex {
    const canCache = Object.isFrozen(scopePaths)
    let cached = canCache ? SCOPE_PATHS_INDEX_CACHE.get(scopePaths) : undefined
    if (cached === undefined) {
        cached = { hasWildcard: scopePaths.includes('*'), scopeSet: new Set(scopePaths) }
        if (canCache) {
            SCOPE_PATHS_INDEX_CACHE.set(scopePaths, cached)
        }
    }
    return cached
}

export function scopePathsHasWildcard(scopePaths: readonly string[]): boolean {
    return getScopePathsIndex(scopePaths).hasWildcard
}

export function matchesScopePaths(scopePaths: readonly string[], filePath: string): boolean {
    const cached = getScopePathsIndex(scopePaths)
    if (cached.hasWildcard || cached.scopeSet.has(filePath)) return true
    let idx = filePath.indexOf('/')
    while (idx !== -1) {
        if (cached.scopeSet.has(filePath.slice(0, idx))) return true
        idx = filePath.indexOf('/', idx + 1)
    }
    return false
}
