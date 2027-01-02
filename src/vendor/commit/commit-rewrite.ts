// @ts-nocheck
/**
 * [INTENT]: Safe local-only Git history rewrite helpers for `--amend` (tip commit) and
 * `--rescore <sha>` (zero-shell `git commit-tree` + atomic CAS `git update-ref` trailer edit).
 *
 * [BOUNDARY]: 100% zero-shell (`shell: false`, `windowsHide: true`). Never invokes
 * `git filter-branch`. Batches commit-object reads and tree-hash checks via `git cat-file --batch` / `--batch-check`
 * (`O(1)` probe spawns). Fails closed on pushed (`refs/remotes/*`), tagged (`refs/tags/*`),
 * sibling-branch-shared (`refs/heads/*`), merge (`> 1` parent), or GPG-signed (`gpgsig`/`mergetag`)
 * commits, active merge/rebase states, unmerged index entries, and `--rescore` ranges `> 50` commits.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { anyPathTargetsDir, exceedsCliPathspecBudget } from './commit-git-paths.js';
import { findUnmergedPaths } from './commit-git-queries.js';
import type { CommitCategory } from './commit-journal.js';
import type { CommitShaMapping } from './commit-journal-remap.js';
import { cleanupPrivateTempDir, createPrivateTempFile, readBoundedFdUtf8 } from './commit-security.js';
import { execGitWithIndexLockRetry, hasMergeRebaseConflictState } from './commit-stage.js';
import { getSanitizedGitEnv } from './commit-test-receipts.js';
import {
  parseExistingCommitPayload,
  parseRawGitCommitObject,
  replaceHistoryTrailers,
  type ParsedExistingCommitPayload,
  type ParsedGitCommitObject,
} from './commit-trailers.js';

export {
  parseExistingCommitPayload, parseRawGitCommitObject, replaceHistoryTrailers,
  type ParsedExistingCommitPayload, type ParsedGitCommitObject,
} from './commit-trailers.js';

export const MAX_RESCORE_COMMITS = 50;
const GIT_PROBE_TIMEOUT_MS = 10_000;
const GIT_WRITE_TIMEOUT_MS = 15_000;
const HEX_SHA_40_RE = /^[0-9a-f]{40}$/i;
const GIT_IDENTITY_ENV_RE = /^GIT_(?:AUTHOR|COMMITTER)_(?:NAME|EMAIL|DATE)$/i;
const HEX_SHA_ARG_RE = /^[0-9a-f]{7,40}$/i;
const DECIMAL_NONNEG_INT_RE = /^\d+$/;
const REWRITE_GIT_ENV_OVERRIDE_RE =
  /^GIT_(?:DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES)$/i;
const AMEND_MSG_PREFIX = 'commit-amend-';

// [BOUNDARY]: Fail closed before getSanitizedGitEnv() strips GIT_* overrides so --amend/--rescore cannot silently rewrite cwd instead of the caller's intended repo.
function assertNoRewriteGitEnvOverrides(): void {
  for (const [key, val] of Object.entries(process.env)) {
    if (REWRITE_GIT_ENV_OVERRIDE_RE.test(key) && val !== undefined && val.trim().length > 0) {
      throw new Error(
        'Refusing --amend/--rescore while GIT_DIR/GIT_WORK_TREE/GIT_INDEX_FILE environment overrides are active. Pass --cwd <repo> instead.'
      );
    }
  }
}

function runGitReadOnly(cwd: string, args: readonly string[], input?: string): string {
  return execFileSync('git', ['--no-optional-locks', ...args], {
    cwd, env: getSanitizedGitEnv(), ...(input !== undefined ? { input } : {}),
    encoding: 'utf8', shell: false, timeout: GIT_PROBE_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024,
    windowsHide: true, stdio: [input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
  });
}

// [INTENT]: Batch-read 1..N commit objects in a single `git cat-file --batch` subprocess (zero N+1 git spawns).
export function readCommitObjectsBatch(cwd: string, shas: readonly string[]): ParsedGitCommitObject[] {
  if (shas.length === 0) return [];
  for (const sha of shas) {
    if (!HEX_SHA_40_RE.test(sha)) throw new Error(`Invalid 40-char commit SHA '${sha}'.`);
  }
  const outBuf = execFileSync('git', ['--no-optional-locks', 'cat-file', '--batch'], {
    cwd, env: getSanitizedGitEnv(), input: `${shas.join('\n')}\n`,
    shell: false, timeout: GIT_PROBE_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024,
    windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  });

  const parsed: ParsedGitCommitObject[] = [];
  let offset = 0;
  for (const expectedSha of shas) {
    const nlIdx = outBuf.indexOf(0x0a, offset);
    if (nlIdx === -1) throw new Error(`Truncated git cat-file --batch header for ${expectedSha.slice(0, 7)}.`);
    const headerLine = outBuf.subarray(offset, nlIdx).toString('utf8').trim();
    const parts = headerLine.split(' ');
    const actualSha = (parts[0] ?? '').toLowerCase();
    const objType = parts[1] ?? '';
    const rawSize = parts[2] ?? '';
    const byteLen = parts.length === 3 && DECIMAL_NONNEG_INT_RE.test(rawSize) ? Number(rawSize) : -1;
    if (actualSha !== expectedSha.toLowerCase() || objType !== 'commit' || !Number.isSafeInteger(byteLen) || byteLen < 0) {
      throw new Error(`Unexpected git cat-file --batch entry '${headerLine}'.`);
    }
    const bodyStart = nlIdx + 1;
    const bodyEnd = bodyStart + byteLen;
    if (bodyEnd > outBuf.length) {
      throw new Error(`Truncated git cat-file --batch payload for ${expectedSha.slice(0, 7)}.`);
    }
    const rawText = outBuf.subarray(bodyStart, bodyEnd).toString('utf8');
    parsed.push(parseRawGitCommitObject(actualSha, rawText));
    offset = bodyEnd;
    if (outBuf[offset] === 0x0d) offset++;
    if (outBuf[offset] === 0x0a) offset++;
  }
  return parsed;
}

function assertNoConflictState(resolvedGitDir: string | null, repoRoot: string): void {
  if (resolvedGitDir !== null && hasMergeRebaseConflictState(resolvedGitDir)) {
    throw new Error('Repository is in a merge/rebase/cherry-pick/revert state. Complete or abort it first.');
  }
  const unmerged = findUnmergedPaths(repoRoot);
  if (unmerged.length > 0) {
    throw new Error(`Unmerged conflict path(s) in index (${unmerged.join(', ')}). Resolve conflicts first.`);
  }
}

function resolveVerifiedCommitSha(cwd: string, shaRef: string): string {
  if (shaRef !== 'HEAD' && !HEX_SHA_ARG_RE.test(shaRef)) {
    throw new Error('Invalid commit SHA reference.');
  }
  try {
    const resolved = runGitReadOnly(cwd, ['rev-parse', '--verify', `${shaRef}^{commit}`]).trim().toLowerCase();
    if (!HEX_SHA_40_RE.test(resolved)) throw new Error('Could not resolve commit SHA.');
    return resolved;
  } catch {
    throw new Error('Could not resolve commit SHA in repository.');
  }
}

// [INVARIANT]: Rejects Git's reftable HEAD stub ('ref: refs/heads/.invalid') so reftable repos fall through to 'git symbolic-ref -q HEAD' instead of rewriting a placeholder ref.
function resolveSymbolicBranchRef(cwd: string, resolvedGitDir: string | null): string | null {
  if (resolvedGitDir !== null) {
    try {
      const headFile = path.join(resolvedGitDir, 'HEAD');
      const st = fs.lstatSync(headFile, { throwIfNoEntry: false });
      if (st !== undefined && !st.isSymbolicLink() && st.isFile() && st.size <= 4096) {
        const raw = readBoundedFdUtf8(headFile, st, 4096).trim();
        if (raw.startsWith('ref: refs/heads/') && raw !== 'ref: refs/heads/.invalid') {
          return raw.slice('ref: '.length).trim();
        }
        if (HEX_SHA_40_RE.test(raw)) return null;
      }
    } catch {
      // Fall back to git symbolic-ref below
    }
  }
  try {
    const ref = runGitReadOnly(cwd, ['symbolic-ref', '-q', 'HEAD']).trim();
    return ref.startsWith('refs/heads/') && ref !== 'refs/heads/.invalid' ? ref : null;
  } catch {
    return null;
  }
}

function assertLocalUnsharedAncestry(cwd: string, targetSha: string, currentBranchRef: string | null, label: string): void {
  const allRefs = runGitReadOnly(cwd, [
    'for-each-ref', `--contains=${targetSha}`, '--format=%(refname)', 'refs/remotes', 'refs/tags', 'refs/heads',
  ]).split('\n').map((r) => r.trim()).filter((r) => r.length > 0);
  const remoteOrTagRefs = allRefs.filter((r) => r.startsWith('refs/remotes/') || r.startsWith('refs/tags/'));
  if (remoteOrTagRefs.length > 0) {
    throw new Error(`Refusing ${label}: commit ${targetSha.slice(0, 7)} is already reachable from remote/tag ref(s) (${remoteOrTagRefs.slice(0, 4).join(', ')}).`);
  }
  const siblingLocalHeads = allRefs.filter((r) => r.startsWith('refs/heads/') && r !== currentBranchRef);
  if (siblingLocalHeads.length > 0) {
    throw new Error(`Refusing ${label}: commit ${targetSha.slice(0, 7)} is shared with other local branch(es) (${siblingLocalHeads.slice(0, 4).join(', ')}).`);
  }
}

export function prepareSafeAmendHead(
  cwd: string,
  repoRoot: string,
  resolvedGitDir: string | null
): { headSha: string; branchRef: string; commitObj: ParsedGitCommitObject; payload: ParsedExistingCommitPayload } {
  assertNoRewriteGitEnvOverrides();
  assertNoConflictState(resolvedGitDir, repoRoot);
  const branchRef = resolveSymbolicBranchRef(cwd, resolvedGitDir);
  if (branchRef === null) throw new Error('Refusing --amend on detached HEAD. Switch to a local branch first.');
  const headSha = resolveVerifiedCommitSha(cwd, 'HEAD');
  assertLocalUnsharedAncestry(cwd, headSha, branchRef, '--amend');
  const [commitObj] = readCommitObjectsBatch(cwd, [headSha]);
  if (commitObj === undefined) throw new Error(`Could not read HEAD commit object (${headSha.slice(0, 7)}).`);
  if (commitObj.parents.length > 1) throw new Error(`Refusing --amend: HEAD (${headSha.slice(0, 7)}) is a merge commit.`);
  if (commitObj.hasSignature) throw new Error(`Refusing --amend: HEAD (${headSha.slice(0, 7)}) carries a cryptographic signature.`);
  return { headSha, branchRef, commitObj, payload: parseExistingCommitPayload(commitObj.rawMessage) };
}

export function executeAmendCommit(options: {
  readonly headerAndMsg: string;
  readonly historyTrailers: string;
  readonly cwd: string;
  readonly repoRoot: string;
  readonly resolvedGitDir: string | null;
  readonly expectedHeadSha: string;
  readonly expectedBranchRef: string;
  readonly onlyFiles?: readonly string[] | undefined;
  readonly addTargetsRepoRoot?: boolean | undefined;
}): string {
  // [INVARIANT]: Re-verify HEAD SHA and symbolic branch ref immediately before git commit --amend so concurrent HEAD movement during async confidence resolution cannot amend a different, pushed, tagged, merge, or signed commit.
  const liveBranchRef = resolveSymbolicBranchRef(options.cwd, options.resolvedGitDir);
  if (liveBranchRef !== options.expectedBranchRef) {
    throw new Error(
      `Refusing --amend: active branch changed concurrently (expected ${options.expectedBranchRef}, got ${liveBranchRef ?? 'detached HEAD'}).`
    );
  }
  const liveHeadSha = resolveVerifiedCommitSha(options.cwd, 'HEAD');
  if (liveHeadSha !== options.expectedHeadSha) {
    throw new Error(
      `Refusing --amend: HEAD moved concurrently (${options.expectedHeadSha.slice(0, 7)} -> ${liveHeadSha.slice(0, 7)}).`
    );
  }
  const { dirPath, filePath } = createPrivateTempFile(
    AMEND_MSG_PREFIX,
    'commit-amend-msg.txt',
    `${options.headerAndMsg}${options.historyTrailers}`
  );
  try {
    const commitArgs = ['commit', '--amend', '--no-gpg-sign', '-q', '-F', filePath];
    const sanitizedEnv = getSanitizedGitEnv();
    const onlyFiles = options.onlyFiles;
    const targetsRoot =
      options.addTargetsRepoRoot ??
      (onlyFiles !== undefined && onlyFiles.length > 0 && anyPathTargetsDir(options.cwd, onlyFiles, options.repoRoot));
    if (onlyFiles !== undefined && onlyFiles.length > 0 && !targetsRoot && exceedsCliPathspecBudget(onlyFiles)) {
      commitArgs.push('--only', '--pathspec-from-file=-', '--pathspec-file-nul');
      execGitWithIndexLockRetry(commitArgs, {
        cwd: options.cwd,
        env: sanitizedEnv,
        input: onlyFiles.join('\0'),
      });
    } else {
      if (onlyFiles !== undefined && onlyFiles.length > 0 && !targetsRoot) {
        commitArgs.push('--only', '--', ...onlyFiles);
      }
      execGitWithIndexLockRetry(commitArgs, {
        cwd: options.cwd,
        env: sanitizedEnv,
      });
    }
  } finally {
    cleanupPrivateTempDir(dirPath);
  }
  const newSha = resolveVerifiedCommitSha(options.cwd, 'HEAD');
  console.log(`\n✅ Successfully amended HEAD -> ${newSha.slice(0, 7)} (${newSha})`);
  console.log(`__COMMIT_SHA__:${newSha}`);
  return newSha;
}

function collectLinearRangeCommits(cwd: string, targetSha: string, headSha: string): ParsedGitCommitObject[] {
  let descendantShas: string[] = [];
  if (targetSha !== headSha) {
    const descendantOut = runGitReadOnly(cwd, [
      'rev-list',
      '--reverse',
      '--ancestry-path',
      `--max-count=${String(MAX_RESCORE_COMMITS)}`,
      `${targetSha}..${headSha}`,
    ]);
    descendantShas = descendantOut
      .split('\n')
      .map((s) => s.trim().toLowerCase())
      .filter((s) => s.length > 0);
    if (descendantShas.length === 0) {
      throw new Error(`Refusing --rescore: commit ${targetSha.slice(0, 7)} is not an ancestor of HEAD.`);
    }
  }
  const allShas = [targetSha, ...descendantShas];
  if (allShas.length > MAX_RESCORE_COMMITS) {
    throw new Error(
      `Refusing --rescore: range exceeds ${String(MAX_RESCORE_COMMITS)} commits (max ${String(MAX_RESCORE_COMMITS)}).`
    );
  }
  const objects = readCommitObjectsBatch(cwd, allShas);
  for (let i = 0; i < objects.length; i++) {
    const obj = objects[i];
    if (obj === undefined) continue;
    if (obj.parents.length > 1) {
      throw new Error(`Refusing --rescore: commit ${obj.sha.slice(0, 7)} in rewrite range is a merge commit.`);
    }
    if (obj.hasSignature) {
      throw new Error(`Refusing --rescore: commit ${obj.sha.slice(0, 7)} carries a cryptographic signature.`);
    }
    if (i > 0 && obj.parents[0] !== objects[i - 1]?.sha) {
      throw new Error(`Refusing --rescore: non-linear parent topology detected at ${obj.sha.slice(0, 7)}.`);
    }
  }
  return objects;
}

export interface PreparedRescorePlan {
  readonly branchRef: string;
  readonly oldHeadSha: string;
  readonly targetSha: string;
  readonly commits: readonly ParsedGitCommitObject[];
  readonly targetPayload: ParsedExistingCommitPayload;
  readonly rewrittenTargetMessage: string;
}

export function prepareSafeRescorePlan(options: {
  readonly cwd: string;
  readonly repoRoot: string;
  readonly resolvedGitDir: string | null;
  readonly targetShaArg: string;
  readonly nextImpact: number;
  readonly nextCategory?: CommitCategory | undefined;
}): PreparedRescorePlan {
  assertNoRewriteGitEnvOverrides();
  if (!HEX_SHA_ARG_RE.test(options.targetShaArg)) {
    throw new Error('Invalid commit SHA reference for --rescore (expected 7-40 hex characters).');
  }
  assertNoConflictState(options.resolvedGitDir, options.repoRoot);
  const branchRef = resolveSymbolicBranchRef(options.cwd, options.resolvedGitDir);
  if (branchRef === null) throw new Error('Refusing --rescore on detached HEAD. Switch to a local branch first.');
  const dirtyStatus = runGitReadOnly(options.repoRoot, ['status', '--porcelain=v1', '-z', '-uno', '--ignore-submodules=all']);
  if (dirtyStatus.length > 0) {
    throw new Error('Refusing --rescore with staged or unstaged tracked changes. Commit or stash changes first.');
  }
  const resolvedLines = runGitReadOnly(
    options.cwd,
    ['cat-file', '--batch-check=%(objectname) %(objecttype)'],
    `HEAD^{commit}\n${options.targetShaArg}^{commit}\n`
  )
    .trim()
    .split(/\r?\n/)
    .map((s) => s.trim().toLowerCase());
  const headParts = (resolvedLines[0] ?? '').split(' ');
  const targetParts = (resolvedLines[1] ?? '').split(' ');
  const oldHeadSha = headParts[1] === 'commit' ? (headParts[0] ?? '') : '';
  const targetSha = targetParts[1] === 'commit' ? (targetParts[0] ?? '') : '';
  if (!HEX_SHA_40_RE.test(oldHeadSha) || !HEX_SHA_40_RE.test(targetSha)) {
    throw new Error('Could not resolve target commit SHA for --rescore in repository.');
  }
  assertLocalUnsharedAncestry(options.cwd, targetSha, branchRef, '--rescore');
  const commits = collectLinearRangeCommits(options.cwd, targetSha, oldHeadSha);
  const targetObj = commits[0];
  if (targetObj === undefined) throw new Error(`Could not load target commit ${targetSha.slice(0, 7)}.`);
  return {
    branchRef,
    oldHeadSha,
    targetSha,
    commits,
    targetPayload: parseExistingCommitPayload(targetObj.rawMessage),
    rewrittenTargetMessage: replaceHistoryTrailers(targetObj.rawMessage, options.nextImpact, options.nextCategory),
  };
}

function commitTreePreservingIdentity(
  cwd: string,
  orig: ParsedGitCommitObject,
  parentSha: string | undefined,
  message: string,
  baseGitEnv: Readonly<Record<string, string | undefined>>
): string {
  const parentArgs = parentSha !== undefined ? ['-p', parentSha] : [];
  const childEnv: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(baseGitEnv)) {
    if (!GIT_IDENTITY_ENV_RE.test(k)) {
      childEnv[k] = v;
    }
  }
  childEnv['GIT_AUTHOR_NAME'] = orig.author.name;
  childEnv['GIT_AUTHOR_EMAIL'] = orig.author.email;
  childEnv['GIT_AUTHOR_DATE'] = orig.author.date;
  childEnv['GIT_COMMITTER_NAME'] = orig.committer.name;
  childEnv['GIT_COMMITTER_EMAIL'] = orig.committer.email;
  childEnv['GIT_COMMITTER_DATE'] = orig.committer.date;
  const newSha = execFileSync('git', ['commit-tree', '--no-gpg-sign', orig.treeSha, ...parentArgs], {
    cwd, env: childEnv, input: message, encoding: 'utf8',
    shell: false, timeout: GIT_WRITE_TIMEOUT_MS, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  }).trim().toLowerCase();
  if (!HEX_SHA_40_RE.test(newSha)) {
    throw new Error(`git commit-tree returned invalid SHA for ${orig.sha.slice(0, 7)}.`);
  }
  return newSha;
}

function verifyRewrittenTreesBatch(
  cwd: string,
  rewritten: ReadonlyArray<{ readonly newSha: string; readonly expectedTreeSha: string }>
): void {
  if (rewritten.length === 0) return;
  const out = runGitReadOnly(
    cwd,
    ['cat-file', '--batch-check=%(objectname) %(objecttype)'],
    `${rewritten.map((r) => `${r.newSha}^{tree}`).join('\n')}\n`
  );
  const lines = out
    .trim()
    .split(/\r?\n/)
    .filter((l) => l.length > 0);
  if (lines.length !== rewritten.length) {
    throw new Error('Tree hash batch verification count mismatch.');
  }
  for (let i = 0; i < rewritten.length; i++) {
    const item = rewritten[i];
    const parts = (lines[i] ?? '').trim().toLowerCase().split(' ');
    if (item === undefined || parts[0] !== item.expectedTreeSha || parts[1] !== 'tree') {
      throw new Error(`Tree hash invariance check failed on commit ${item?.newSha.slice(0, 7) ?? 'unknown'}.`);
    }
  }
}

// [INVARIANT]: All rewritten commit objects are created via git commit-tree (bounded by MAX_RESCORE_COMMITS = 50; intentionally chosen over git fast-import to reuse orig.treeSha verbatim with zero ref mutation prior to verification) and verified for tree-hash invariance (verifyRewrittenTreesBatch) before the atomic CAS git update-ref, so mid-range failures leave HEAD and the working tree untouched.
export function executeRescorePlan(cwd: string, plan: PreparedRescorePlan): {
  readonly newHeadSha: string;
  readonly mappings: readonly CommitShaMapping[];
  readonly newTargetSha: string;
} {
  if (plan.commits[0] !== undefined && plan.rewrittenTargetMessage === plan.commits[0].rawMessage) {
    console.log(`\n✅ Rescored ${plan.targetSha.slice(0, 7)} -> ${plan.targetSha.slice(0, 7)} (0 commit(s) rewritten):`);
    console.log(`__COMMIT_SHA__:${plan.oldHeadSha}`);
    return { newHeadSha: plan.oldHeadSha, mappings: [], newTargetSha: plan.targetSha };
  }
  const baseGitEnv = getSanitizedGitEnv();
  const mappings: CommitShaMapping[] = [];
  const treeChecks: Array<{ newSha: string; expectedTreeSha: string }> = [];
  let mappedParent = plan.commits[0]?.parents[0];

  for (let i = 0; i < plan.commits.length; i++) {
    const orig = plan.commits[i];
    if (orig === undefined) continue;
    const message = i === 0 ? plan.rewrittenTargetMessage : orig.rawMessage;
    const newSha = commitTreePreservingIdentity(cwd, orig, mappedParent, message, baseGitEnv);
    treeChecks.push({ newSha, expectedTreeSha: orig.treeSha });
    if (newSha !== orig.sha) mappings.push({ oldSha: orig.sha, newSha });
    mappedParent = newSha;
  }

  verifyRewrittenTreesBatch(cwd, treeChecks);

  const newHeadSha = mappedParent ?? plan.oldHeadSha;
  const newTargetSha = mappings[0]?.newSha ?? plan.targetSha;
  if (newHeadSha !== plan.oldHeadSha) {
    // [SIDE-EFFECT]: Atomic compare-and-swap ref update; fails closed if HEAD moved concurrently.
    execFileSync(
      'git',
      ['update-ref', '-m', `commit --rescore ${plan.targetSha.slice(0, 7)}`, plan.branchRef, newHeadSha, plan.oldHeadSha],
      {
        cwd,
        env: baseGitEnv,
        shell: false,
        timeout: GIT_WRITE_TIMEOUT_MS,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );
  }
  console.log(`\n✅ Rescored ${plan.targetSha.slice(0, 7)} -> ${newTargetSha.slice(0, 7)} (${String(mappings.length)} commit(s) rewritten):`);
  for (const pair of mappings) console.log(`  ${pair.oldSha.slice(0, 7)} -> ${pair.newSha.slice(0, 7)}`);
  console.log(`__COMMIT_SHA__:${newHeadSha}`);
  return { newHeadSha, mappings, newTargetSha };
}
