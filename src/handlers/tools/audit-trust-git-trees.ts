/**
 * [INTENT] Tree-snapshot population helpers for `audit-trust-git.ts`.
 * [INVARIANT] Preserves narrow `cat-file --batch-check` fast-path with full-tree fallback only when
 * tracked path counts exceed thresholds; stops rename collection at the first `isFilesTruncated`
 * commit because scoring never walks renames or reads `treeBySha` past `earliestTruncatedIdx`.
 */
import type { AncestryCommitRecord } from './audit-trust-git.js'
import { checkGitTreeEntriesBatchAsync } from './audit-trust-git-helpers.js'
import { matchDirectoryPrefixes } from './audit-trust-paths.js'

function resolveNarrowTargetPaths(
    headTree: ReadonlySet<string>,
    queryPaths: readonly string[]
): string[] {
    const matched = new Set<string>()
    const prefixSet = new Set<string>()
    for (const qp of queryPaths) {
        if (headTree.has(qp)) matched.add(qp)
        else prefixSet.add(qp)
    }
    if (prefixSet.size > 0) {
        matchDirectoryPrefixes(headTree, prefixSet, matched)
    }
    return Array.from(matched)
}

function collectNarrowTrackedPaths(
    commits: readonly AncestryCommitRecord[],
    targetPaths: readonly string[]
): string[] | null {
    if (targetPaths.length === 0) return []
    if (targetPaths.length > 100) return null
    const tracked = new Set<string>(targetPaths)
    for (const commit of commits) {
        // [INVARIANT] Scoring stops walking renames and skips `treeBySha` lookups at/past the first
        // truncated commit, so breaking here preserves exact narrow-tree parity without falling back
        // to O(distinctShas) full `git ls-tree` spawns.
        if (commit.isFilesTruncated) break
        for (const f of commit.files) {
            if (f.oldFile !== undefined && tracked.has(f.file)) {
                tracked.add(f.oldFile)
                if (tracked.size > 250) return null
            }
        }
    }
    return Array.from(tracked)
}

export async function populateSnapshotTreesAsync(params: {
    cwd: string
    headSha: string | null
    commits: readonly AncestryCommitRecord[]
    coldShas: readonly string[]
    treeBySha: Map<string, ReadonlySet<string>>
    queryPaths?: readonly string[] | undefined
    ceilingDir?: string | undefined
    readGitTreeFilesAtShaAsync: (
        cwd: string,
        sha: string,
        ceilingDir?: string
    ) => Promise<ReadonlySet<string>>
    populateTreeBatchesAsync: (
        cwd: string,
        coldShas: readonly string[],
        offset: number,
        treeBySha: Map<string, ReadonlySet<string>>,
        ceilingDir?: string
    ) => Promise<void>
}): Promise<void> {
    const {
        cwd,
        headSha,
        commits,
        coldShas,
        treeBySha,
        queryPaths,
        ceilingDir,
        readGitTreeFilesAtShaAsync,
        populateTreeBatchesAsync,
    } = params
    const narrowMode =
        queryPaths !== undefined && queryPaths.length > 0 && !queryPaths.includes('*')
    if (narrowMode && headSha !== null && !treeBySha.has(headSha) && coldShas.includes(headSha)) {
        treeBySha.set(headSha, await readGitTreeFilesAtShaAsync(cwd, headSha, ceilingDir))
    }
    const remainingColdShas = coldShas.filter((sha) => !treeBySha.has(sha))
    if (narrowMode && headSha !== null && remainingColdShas.length > 0) {
        const headTree = treeBySha.get(headSha)
        const trackedPaths =
            headTree !== undefined
                ? collectNarrowTrackedPaths(commits, resolveNarrowTargetPaths(headTree, queryPaths))
                : null
        if (trackedPaths?.length === 0) return
        const batchRes =
            trackedPaths !== null
                ? await checkGitTreeEntriesBatchAsync(cwd, remainingColdShas, trackedPaths, ceilingDir)
                : null
        if (batchRes !== null) {
            for (const [sha, files] of batchRes) treeBySha.set(sha, files)
            return
        }
    }
    await populateTreeBatchesAsync(cwd, remainingColdShas, 0, treeBySha, ceilingDir)
}
