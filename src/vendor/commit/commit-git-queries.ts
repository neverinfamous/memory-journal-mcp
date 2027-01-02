// @ts-nocheck
/**
 * [INTENT]: Batched git pathspec, deletion, tracked-index, scratch-target, and unmerged-conflict
 * query helpers for commit staging.
 *
 * [INVARIANT]: All git queries use `-z` NUL-delimited output, `--` option termination, and
 * pathspec char-budget chunking to stay within OS argv limits.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  chunkByPathspecCharBudget,
  foldPathForCompare,
  getValidatedRepoRelPath,
  isSameResolvedPath,
  isScratchRepoPath,
  resolveGitDir,
  resolveRepoRootForGuard,
} from './commit-git-paths.js';
import { isGlobTarget, isSensitiveRepoPath, redactSensitiveText } from './commit-security.js';

function queryMatchingGitRelPathMap(
  cwd: string,
  candidates: ReadonlyArray<{ original: string; relPosix: string }>,
  gitArgsPrefix: readonly string[]
): Map<string, string> {
  const matched = new Map<string, string>();
  if (candidates.length === 0) return matched;
  try {
    const prefix = process.platform === 'win32' ? ':(icase,literal)' : ':(literal)';
    const hitMap = new Map<string, string>();
    const batches = chunkByPathspecCharBudget(candidates, (c) => prefix.length + c.relPosix.length + 3);
    for (const chunk of batches) {
      const pathspecs = chunk.map((c) => `${prefix}${c.relPosix}`);
      const res = spawnSync('git', ['--no-optional-locks', ...gitArgsPrefix, '--', ...pathspecs], {
        cwd,
        encoding: 'utf8',
        shell: false,
        timeout: 10000,
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
      });
      if (res.error !== undefined || res.status !== 0 || typeof res.stdout !== 'string') {
        const detail = res.error?.message || (typeof res.stderr === 'string' ? res.stderr.trim() : '') || `exit ${String(res.status)}`;
        console.warn(`⚠️ Git pathspec lookup failed: ${redactSensitiveText(detail)}`);
        // [INVARIANT]: Fail-open on mid-batch failure — keep and return partial matches from earlier chunks instead of throwing or clearing hitMap.
        break;
      }
      for (const rawHit of res.stdout.split('\0')) {
        if (rawHit.length > 0) hitMap.set(foldPathForCompare(rawHit), rawHit);
      }
    }
    for (const item of candidates) {
      const canonicalRel = hitMap.get(foldPathForCompare(item.relPosix));
      if (canonicalRel !== undefined) {
        matched.set(item.original, path.resolve(cwd, canonicalRel));
      }
    }
  } catch (err: unknown) {
    console.warn(`⚠️ Git pathspec lookup failed: ${redactSensitiveText(err instanceof Error ? err.message : String(err))}`);
    return matched;
  }
  return matched;
}

function resolveTargetsForGitQuery(
  cwd: string,
  targetPaths: readonly string[],
  onlyMissing: boolean,
  resolvedGitDir?: string | null
): { queryCwd: string; candidates: Array<{ original: string; relPosix: string }> } {
  const filtered: string[] = [];
  const cwdCandidates: Array<{ original: string; relPosix: string }> = [];
  let hasEscapedTarget = false;
  for (const targetPath of targetPaths) {
    if (onlyMissing && fs.lstatSync(path.resolve(cwd, targetPath), { throwIfNoEntry: false }) !== undefined) continue;
    filtered.push(targetPath);
    const relPosix = getValidatedRepoRelPath(cwd, targetPath);
    if (relPosix !== null) cwdCandidates.push({ original: targetPath, relPosix });
    else hasEscapedTarget = true;
  }
  if (!hasEscapedTarget) return { queryCwd: cwd, candidates: cwdCandidates };
  const gitDir = resolvedGitDir !== undefined ? resolvedGitDir : resolveGitDir(cwd);
  const repoRoot = resolveRepoRootForGuard(cwd, gitDir);
  if (isSameResolvedPath(repoRoot, cwd)) return { queryCwd: cwd, candidates: cwdCandidates };
  const repoCandidates: Array<{ original: string; relPosix: string }> = [];
  for (const targetPath of filtered) {
    const relPosix = getValidatedRepoRelPath(repoRoot, path.resolve(cwd, targetPath));
    if (relPosix !== null) repoCandidates.push({ original: targetPath, relPosix });
  }
  return { queryCwd: repoRoot, candidates: repoCandidates };
}

/**
 * [INTENT]: Batched pathspec-chunked detector (single subprocess when within CLI budget) returning input -> canonical disk/index path for `--add`
 * targets that are missing on disk and already staged as deletions (`D  <path>`), preventing `git add` exit 128.
 */
export function findAlreadyStagedDeletionMap(
  cwd: string,
  targetPaths: readonly string[],
  resolvedGitDir?: string | null,
  assumeMissing = false
): Map<string, string> {
  const { queryCwd, candidates } = resolveTargetsForGitQuery(cwd, targetPaths, !assumeMissing, resolvedGitDir);
  return queryMatchingGitRelPathMap(queryCwd, candidates, ['diff', '--cached', '--relative', '--name-only', '--diff-filter=D', '-z']);
}

export function findAlreadyStagedDeletions(
  cwd: string,
  targetPaths: readonly string[],
  resolvedGitDir?: string | null
): Set<string> {
  return new Set(findAlreadyStagedDeletionMap(cwd, targetPaths, resolvedGitDir).keys());
}

export function findTrackedIndexPathMap(
  cwd: string,
  targetPaths: readonly string[],
  resolvedGitDir?: string | null
): Map<string, string> {
  const { queryCwd, candidates } = resolveTargetsForGitQuery(cwd, targetPaths, false, resolvedGitDir);
  return queryMatchingGitRelPathMap(queryCwd, candidates, ['ls-files', '-z']);
}

export function findTrackedIndexPaths(
  cwd: string,
  targetPaths: readonly string[],
  resolvedGitDir?: string | null
): Set<string> {
  return new Set(findTrackedIndexPathMap(cwd, targetPaths, resolvedGitDir).keys());
}

export function isAlreadyStagedDeletion(cwd: string, targetPath: string): boolean {
  return findAlreadyStagedDeletions(cwd, [targetPath]).has(targetPath);
}

function collectScratchHitsFromStatus(stdout: string, seen: Set<string>, scratchHits: string[]): void {
  const parts = stdout.split('\0');
  let i = 0;
  while (i < parts.length) {
    const part = parts[i];
    if (!part) { i++; continue; }
    const indexStatus = part[0];
    const workTreeStatus = part[1];
    const filepath = part.substring(3);
    if (
      indexStatus !== 'D' &&
      workTreeStatus !== 'D' &&
      !seen.has(filepath) &&
      (isScratchRepoPath(filepath) || isSensitiveRepoPath(filepath))
    ) {
      seen.add(filepath);
      scratchHits.push(filepath);
    }
    i += indexStatus === 'R' || indexStatus === 'C' || workTreeStatus === 'R' || workTreeStatus === 'C' ? 2 : 1;
  }
}

// [INVARIANT]: Despite its name, guards both scratch and sensitive paths in directory/glob targets while skipping 'D' deletions so tracked secrets/scratch files can still be deleted.
export function findScratchInDirOrGlobTargets(cwd: string, targetPaths: readonly string[]): string[] {
  const targets: string[] = [];
  for (const p of targetPaths) {
    if (isGlobTarget(p)) { targets.push(p); continue; }
    const st = fs.statSync(path.resolve(cwd, p), { throwIfNoEntry: false });
    if (st !== undefined && st.isDirectory()) targets.push(p);
  }
  if (targets.length === 0) return [];
  const batches = chunkByPathspecCharBudget(targets, (t) => t.length + 3);
  const scratchHits: string[] = [];
  const seen = new Set<string>();
  for (const batch of batches) {
    const res = spawnSync('git', ['--no-optional-locks', 'status', '-z', '-uall', '--', ...batch], {
      cwd,
      encoding: 'utf8',
      shell: false,
      timeout: 10000,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
    });
    if (res.error !== undefined || res.status !== 0 || typeof res.stdout !== 'string') {
      const detail = res.error?.message || (typeof res.stderr === 'string' ? res.stderr.trim() : '') || `exit ${String(res.status)}`;
      throw new Error(`Failed pre-stage status check in '${cwd}': ${redactSensitiveText(detail)}`);
    }
    collectScratchHitsFromStatus(res.stdout, seen, scratchHits);
  }
  return scratchHits;
}

/**
 * [INTENT]: Detect unmerged conflict entries (`UU`/`AA`/`DD`) in `.git/index` before
 * `git add` can silently mark conflicts resolved (e.g. `git stash pop` conflicts).
 */
export function findUnmergedPaths(cwd: string): string[] {
  const res = spawnSync('git', ['--no-optional-locks', 'ls-files', '-u', '-z', '--full-name', '--', ':(top)'], {
    cwd,
    encoding: 'utf8',
    shell: false,
    timeout: 10000,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
  if (res.error !== undefined || res.status !== 0 || typeof res.stdout !== 'string') {
    const detail = res.error?.message || (typeof res.stderr === 'string' ? res.stderr.trim() : '') || `exit ${String(res.status)}`;
    throw new Error(`Failed unmerged index check in '${cwd}': ${redactSensitiveText(detail)}`);
  }
  if (res.stdout.length === 0) return [];
  const unmerged = new Set<string>();
  for (const record of res.stdout.split('\0')) {
    if (!record) continue;
    const tabIdx = record.indexOf('\t');
    if (tabIdx !== -1 && tabIdx + 1 < record.length) {
      unmerged.add(record.slice(tabIdx + 1));
    }
  }
  return Array.from(unmerged);
}

/**
 * [INTENT]: Detect active merge/rebase/cherry-pick/revert sequencer state files in the resolved
 * git directory before mutating the index or rewriting history.
 */
export function hasMergeRebaseConflictState(resolvedGitDir: string): boolean {
  return (
    fs.statSync(path.join(resolvedGitDir, 'MERGE_HEAD'), { throwIfNoEntry: false }) !== undefined ||
    fs.statSync(path.join(resolvedGitDir, 'CHERRY_PICK_HEAD'), { throwIfNoEntry: false }) !== undefined ||
    fs.statSync(path.join(resolvedGitDir, 'REVERT_HEAD'), { throwIfNoEntry: false }) !== undefined ||
    fs.statSync(path.join(resolvedGitDir, 'rebase-merge'), { throwIfNoEntry: false }) !== undefined ||
    fs.statSync(path.join(resolvedGitDir, 'rebase-apply'), { throwIfNoEntry: false }) !== undefined
  );
}
