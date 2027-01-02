// @ts-nocheck
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fatalError, getErrorMessage } from './commit-cli-schema.js';
import {
  abortIfScratchPaths,
  anyPathTargetsDir,
  exceedsCliPathspecBudget,
  findAlreadyStagedDeletionMap,
  findAlreadyStagedDeletions,
  findScratchInDirOrGlobTargets,
  findTrackedIndexPathMap,
  findTrackedIndexPaths,
  findUnmergedPaths,
  getValidatedRepoRelPath,
  isGlobTarget,
  isScratchRepoPath,
  normalizeAddPathForGit,
  normalizeRelGitPath,
  resolveCanonicalPath,
  resolveGitDir,
  resolveRepoRootForGuard,
  type AddPathProbe,
} from './commit-git-paths.js';
import { hasMergeRebaseConflictState } from './commit-git-queries.js';
import {
  assertSafeCliPath,
  isSensitiveRepoPath,
  parseStagedStatus,
  redactSensitiveText,
} from './commit-security.js';

export { hasMergeRebaseConflictState };

/** [INVARIANT]: 5-minute stale-lock threshold; keep aligned with external git-hook stale-lock cleaners. */
const STALE_LOCK_MS = 5 * 60 * 1000;
const GIT_STATUS_TIMEOUT_MS = 15_000;
/** [INVARIANT]: Bounded wait for a concurrent agent's live index.lock; never deletes a fresh lock. */
const INDEX_LOCK_RETRY_BUDGET_MS = 5_000;
const INDEX_LOCK_CONTENTION_RE = /index\.lock'?:?\s*File exists|Unable to create '[^']*index\.lock'/i;
const INDEX_LOCK_SLEEP_VIEW = new Int32Array(new SharedArrayBuffer(4));
const INDEX_LOCK_STDERR_MAX_BUFFER_BYTES = 64 * 1024 * 1024;

/**
 * [INTENT]: Run a mutating git command (`add` / `commit` / `commit --amend`), retrying with 150-300 ms jitter for up to 5 s
 * when another process holds `.git/index.lock`, so parallel agents committing in one repo do not fail on transient contention.
 * [SIDE-EFFECT]: Inherits stdout, captures stderr up to 64 MiB (replayed on success; attached to the thrown error when non-empty).
 */
export function execGitWithIndexLockRetry(
  gitArgs: readonly string[],
  opts: { cwd?: string | undefined; input?: string | undefined; env?: NodeJS.ProcessEnv | undefined; retryBudgetMs?: number | undefined; onRetryWait?: ((ms: number) => void) | undefined }
): void {
  const deadline = Date.now() + (opts.retryBudgetMs ?? INDEX_LOCK_RETRY_BUDGET_MS);
  const wait = opts.onRetryWait ?? ((ms: number) => { Atomics.wait(INDEX_LOCK_SLEEP_VIEW, 0, 0, ms); });
  let warned = false;
  for (;;) {
    const res = spawnSync('git', [...gitArgs], {
      ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
      ...(opts.input !== undefined ? { input: opts.input } : {}),
      ...(opts.env !== undefined ? { env: opts.env } : {}),
      stdio: [opts.input !== undefined ? 'pipe' : 'ignore', 'inherit', 'pipe'],
      encoding: 'utf-8',
      maxBuffer: INDEX_LOCK_STDERR_MAX_BUFFER_BYTES,
      shell: false,
      windowsHide: true,
    });
    const stderr = typeof res.stderr === 'string' ? res.stderr : '';
    if (res.error === undefined && res.status === 0) {
      if (stderr.length > 0) process.stderr.write(stderr);
      return;
    }
    if (res.error === undefined && INDEX_LOCK_CONTENTION_RE.test(stderr) && Date.now() < deadline) {
      if (!warned) {
        console.warn('⏳ git index.lock is held by another process; retrying for up to 5s...');
        warned = true;
      }
      wait(150 + Math.floor(Math.random() * 150));
      continue;
    }
    const detail = res.error !== undefined ? res.error.message : `git ${gitArgs[0] ?? ''} ${res.status !== null ? `exited with code ${String(res.status)}` : `terminated by signal ${String(res.signal ?? 'unknown')}`}`;
    throw Object.assign(
      new Error(detail, res.error !== undefined ? { cause: res.error } : undefined),
      ...(stderr.length > 0 ? [{ stderr }] : [])
    );
  }
}

export interface KnownAddPathInfo {
  lstats: ReadonlyMap<string, fs.Stats | undefined>;
  realpaths: ReadonlyMap<string, string | null>;
}

// [BOUNDARY]: Uses lstatSync (skipping symlinks/non-regular files) and only unlinks index.lock older than STALE_LOCK_MS (5m), complementing execGitWithIndexLockRetry's bounded wait on live locks.
function healStaleIndexLock(resolvedGitDir: string): void {
  const lockFile = path.join(resolvedGitDir, 'index.lock');
  const lockStats = fs.lstatSync(lockFile, { throwIfNoEntry: false });
  if (lockStats === undefined || lockStats.isSymbolicLink() || !lockStats.isFile()) return;
  const ageMs = Date.now() - lockStats.mtimeMs;
  if (ageMs > STALE_LOCK_MS) {
    try {
      fs.unlinkSync(lockFile);
      console.warn(`⚠️ AUTONOMOUS HEALING: Removed stale git index.lock (${Math.round(ageMs / 60000)}m old) in ${resolvedGitDir}`);
    } catch { /* Let git surface the error if locked by an active process. */ }
  }
}

export function assertNoMergeRebaseConflict(resolvedGitDir: string): void {
  if (hasMergeRebaseConflictState(resolvedGitDir)) {
    fatalError('Repository is in a merge/rebase/cherry-pick/revert conflict state. Resolve conflicts first.');
  }
}

function resolveScratchCandidateRelPath(cwd: string, guardRoot: string, absTarget: string): string | null {
  const fromGuardRoot = getValidatedRepoRelPath(guardRoot, absTarget);
  if (fromGuardRoot !== null) return fromGuardRoot;
  const relFromCwd = path.relative(cwd, absTarget);
  if (relFromCwd.length > 0 && !path.isAbsolute(relFromCwd)) {
    return normalizeRelGitPath(relFromCwd);
  }
  return null;
}

function resolveSymlinkRealRelPath(
  absTarget: string,
  repoRoot: string,
  knownRealpaths?: ReadonlyMap<string, string | null>
): string | null {
  const realTarget = knownRealpaths?.has(absTarget) ? (knownRealpaths.get(absTarget) ?? null) : resolveCanonicalPath(absTarget);
  if (realTarget === null) return null;
  return getValidatedRepoRelPath(repoRoot, realTarget) ?? normalizeRelGitPath(realTarget);
}

// [INVARIANT]: Resolve symlink realpaths before git add to block sensitive/scratch indirection while exempting missing-on-disk tracked scratch files so cleanup deletion commits remain allowed.
function assertPreStageTargetsSafe(
  cwd: string,
  repoRoot: string,
  pathsToStage: readonly string[],
  resolvedGitDir: string | null,
  knownPathInfo?: KnownAddPathInfo
): void {
  const candidateScratch: Array<{ raw: string; rel: string; missingOnDisk: boolean }> = [];
  for (const p of pathsToStage) {
    assertSafeCliPath(p, '--add');
    const absTarget = path.resolve(cwd, p);
    const rel = resolveScratchCandidateRelPath(cwd, repoRoot, absTarget);
    const lstat = knownPathInfo?.lstats.has(absTarget) === true
      ? knownPathInfo.lstats.get(absTarget)
      : fs.lstatSync(absTarget, { throwIfNoEntry: false });
    const symlinkReal = resolveSymlinkRealRelPath(absTarget, repoRoot, knownPathInfo?.realpaths);
    const hasDistinctReal = symlinkReal !== null && symlinkReal !== rel;
    if (isSensitiveRepoPath(p) || (rel !== null && isSensitiveRepoPath(rel)) || (hasDistinctReal && isSensitiveRepoPath(symlinkReal))) {
      fatalError(`Refusing to stage sensitive file '${p}'. Remove it from --add.`);
    }
    const blockedRel = (rel !== null && isScratchRepoPath(rel)) ? rel : (hasDistinctReal && isScratchRepoPath(symlinkReal) ? symlinkReal : null);
    if (blockedRel !== null) {
      candidateScratch.push({ raw: p, rel: blockedRel, missingOnDisk: lstat === undefined });
    }
  }
  if (candidateScratch.length > 0) {
    const missingCandidates = candidateScratch.filter((c) => c.missingOnDisk).map((c) => c.raw);
    const trackedDeletions =
      missingCandidates.length > 0 ? findTrackedIndexPaths(cwd, missingCandidates, resolvedGitDir) : new Set<string>();
    const scratchToStage = candidateScratch
      .filter((c) => !c.missingOnDisk || !trackedDeletions.has(c.raw))
      .map((c) => c.rel);
    if (scratchToStage.length > 0) abortIfScratchPaths(scratchToStage);
  }
}

function stageExplicitFiles(
  cwd: string,
  filesToAdd: readonly string[],
  resolvedGitDir: string | null,
  repoRoot: string,
  precomputedStagedDeletions?: ReadonlySet<string>,
  precomputedCheckedNotStaged?: ReadonlySet<string>,
  knownPathInfo?: KnownAddPathInfo
): void {
  const unchecked =
    (precomputedStagedDeletions !== undefined && precomputedStagedDeletions.size > 0) ||
    (precomputedCheckedNotStaged !== undefined && precomputedCheckedNotStaged.size > 0)
      ? filesToAdd.filter(
          (f) =>
            !(precomputedStagedDeletions?.has(f) ?? false) &&
            !(precomputedCheckedNotStaged?.has(f) ?? false)
        )
      : filesToAdd;
  const extraDeletions = unchecked.length > 0 ? findAlreadyStagedDeletions(cwd, unchecked, resolvedGitDir) : new Set<string>();
  const pathsToStage = filesToAdd.filter((f) => !(precomputedStagedDeletions?.has(f) ?? false) && !extraDeletions.has(f));
  if (pathsToStage.length < filesToAdd.length) {
    console.warn('⚠️ AUTONOMOUS HEALING: Skipping git add for already-staged deletion(s) (preserving staged removal for commit).');
  }
  assertPreStageTargetsSafe(cwd, repoRoot, pathsToStage, resolvedGitDir, knownPathInfo);
  const unmergedPaths = findUnmergedPaths(repoRoot);
  if (unmergedPaths.length > 0) {
    fatalError(`Unmerged conflict path(s) detected in index (${unmergedPaths.join(', ')}). Resolve conflicts before committing.`);
  }
  if (pathsToStage.length > 0) {
    const knownLstats = knownPathInfo?.lstats;
    const dirOrGlobTargets = knownLstats !== undefined
      ? pathsToStage.filter((p) => {
          if (isGlobTarget(p)) return true;
          const abs = path.resolve(cwd, p);
          if (!knownLstats.has(abs)) return true;
          const lst = knownLstats.get(abs);
          return lst !== undefined && !lst.isFile();
        })
      : pathsToStage;
    const nestedBlocked = dirOrGlobTargets.length > 0 ? findScratchInDirOrGlobTargets(cwd, dirOrGlobTargets) : [];
    if (nestedBlocked.length > 0) {
      const sensitive = nestedBlocked.filter((f) => isSensitiveRepoPath(f));
      if (sensitive.length > 0) fatalError(`Refusing to stage sensitive file(s): ${sensitive.join(', ')}`);
      abortIfScratchPaths(nestedBlocked);
    }
    try {
      if (exceedsCliPathspecBudget(pathsToStage)) {
        execGitWithIndexLockRetry(['add', '--pathspec-from-file=-', '--pathspec-file-nul'], { cwd, input: pathsToStage.join('\0') });
      } else {
        execGitWithIndexLockRetry(['add', '--', ...pathsToStage], { cwd });
      }
    } catch (e) {
      fatalError(`Error adding files: ${getErrorMessage(e)}`);
    }
  }
}

function reportNoStagedFilesAndAbort(cwd: string): never {
  console.error('🛠️ AUTONOMOUS HEALING: No files staged for commit.');
  console.error('You MUST explicitly stage the files you want to commit using `git add <file-path>` before running this wrapper.');
  console.error('If you used `git add .` or `--add .`, ensure you actually had modified files to stage.');
  try {
    const shortStatus = execFileSync('git', ['--no-optional-locks', 'status', '--short'], {
      encoding: 'utf-8',
      cwd,
      shell: false,
      timeout: GIT_STATUS_TIMEOUT_MS,
      windowsHide: true,
    });
    if (shortStatus.trim()) {
      console.error('Current status:');
      console.error(shortStatus);
    }
  } catch {
    // Non-fatal: still abort via fatalError below
  }
  return fatalError('No files staged for commit.');
}

// [INVARIANT]: Explicit non-root --add scopes git status via -uno -- <paths>, switching to post-filtering (allowedRepoRelPaths) when over the argv budget—except for dir/glob targets, where exact-path filtering would drop descendants.
function buildStatusArgsAndFilter(
  cwd: string,
  filesToAdd: string[] | undefined,
  targetsRoot: boolean,
  useBulkStatus: boolean,
  repoRoot: string,
  knownPathInfo?: KnownAddPathInfo
): { statusArgs: string[]; allowedRepoRelPaths: Set<string> | undefined } {
  const statusArgs = ['--no-optional-locks', 'status', '-z'];
  if (filesToAdd === undefined || filesToAdd.length === 0 || targetsRoot) {
    return { statusArgs, allowedRepoRelPaths: undefined };
  }
  statusArgs.push('-uno');
  if (!useBulkStatus) {
    statusArgs.push('--', ...filesToAdd);
    return { statusArgs, allowedRepoRelPaths: undefined };
  }
  const hasDirOrGlob = filesToAdd.some((f) => {
    if (isGlobTarget(f)) return true;
    const absTarget = path.resolve(cwd, f);
    if (knownPathInfo?.lstats.has(absTarget) === true) {
      return knownPathInfo.lstats.get(absTarget)?.isDirectory() ?? false;
    }
    return fs.lstatSync(absTarget, { throwIfNoEntry: false })?.isDirectory() ?? false;
  });
  if (hasDirOrGlob) return { statusArgs, allowedRepoRelPaths: undefined };
  const allowedRepoRelPaths = new Set<string>();
  for (const f of filesToAdd) {
    const rel = getValidatedRepoRelPath(repoRoot, path.resolve(cwd, f));
    if (rel !== null) allowedRepoRelPaths.add(process.platform === 'win32' ? rel.toLowerCase() : rel);
  }
  return { statusArgs, allowedRepoRelPaths };
}

// [INVARIANT]: Fail-closed staging sequence — heal stale index.lock and reject merge/rebase conflicts -> run pre-stage sensitive/scratch/symlink/unmerged guards before git add -> verify final staged state via git status -z (unmerged -> hasStagedFiles -> sensitive -> scratch).
export function ensureStagedFilesWithModified(
  cwd: string,
  filesToAdd?: string[],
  precomputedStagedDeletions?: ReadonlySet<string>,
  precomputedCheckedNotStaged?: ReadonlySet<string>,
  resolvedGitDirArg?: string | null,
  repoRootArg?: string,
  knownPathInfo?: KnownAddPathInfo,
  addTargetsRepoRootArg?: boolean,
  allowEmptyIndex = false
): { stagedFiles: string[]; stagedModifiedFiles: string[] } {
  const resolvedGitDir = resolvedGitDirArg !== undefined ? resolvedGitDirArg : resolveGitDir(cwd);
  const repoRoot = repoRootArg ?? resolveRepoRootForGuard(cwd, resolvedGitDir);
  if (resolvedGitDir !== null) {
    healStaleIndexLock(resolvedGitDir);
    assertNoMergeRebaseConflict(resolvedGitDir);
  }

  if (filesToAdd !== undefined && filesToAdd.length > 0) {
    stageExplicitFiles(cwd, filesToAdd, resolvedGitDir, repoRoot, precomputedStagedDeletions, precomputedCheckedNotStaged, knownPathInfo);
  }

  const targetsRoot = addTargetsRepoRootArg ?? (filesToAdd !== undefined && filesToAdd.length > 0 && anyPathTargetsDir(cwd, filesToAdd, repoRoot));
  const useBulkStatus = filesToAdd !== undefined && filesToAdd.length > 0 && !targetsRoot && exceedsCliPathspecBudget(filesToAdd);
  const { statusArgs, allowedRepoRelPaths } = buildStatusArgsAndFilter(cwd, filesToAdd, targetsRoot, useBulkStatus, repoRoot, knownPathInfo);
  let status: string;
  try {
    status = execFileSync('git', statusArgs, {
      encoding: 'utf-8',
      cwd,
      shell: false,
      timeout: GIT_STATUS_TIMEOUT_MS,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
    });
  } catch (e) {
    fatalError(`Not a git repository or git command failed.\n${getErrorMessage(e)}`);
  }

  const { hasStagedFiles, stagedScratchFiles, stagedSensitiveFiles, stagedFiles, stagedModifiedFiles, unmergedFiles } = parseStagedStatus(
    status,
    isScratchRepoPath,
    allowedRepoRelPaths
  );

  if (unmergedFiles.length > 0) {
    fatalError(`Unmerged conflict path(s) detected in index (${unmergedFiles.join(', ')}). Resolve conflicts before committing.`);
  }
  if (!hasStagedFiles && !allowEmptyIndex) {
    reportNoStagedFilesAndAbort(cwd);
  }
  if (stagedSensitiveFiles.length > 0) {
    fatalError(`Commit aborted: Sensitive file(s) staged (${stagedSensitiveFiles.join(', ')}).`);
  }
  if (stagedScratchFiles.length > 0) {
    abortIfScratchPaths(stagedScratchFiles);
  }

  return { stagedFiles, stagedModifiedFiles };
}

export function ensureStagedFiles(
  cwd: string,
  filesToAdd?: string[],
  precomputedStagedDeletions?: ReadonlySet<string>,
  precomputedCheckedNotStaged?: ReadonlySet<string>,
  resolvedGitDirArg?: string | null,
  repoRootArg?: string,
  knownPathInfo?: KnownAddPathInfo,
  addTargetsRepoRootArg?: boolean
): string[] {
  return ensureStagedFilesWithModified(
    cwd,
    filesToAdd,
    precomputedStagedDeletions,
    precomputedCheckedNotStaged,
    resolvedGitDirArg,
    repoRootArg,
    knownPathInfo,
    addTargetsRepoRootArg
  ).stagedFiles;
}

interface ClassifiedAddPath { isMissing: boolean; hasSpace: boolean; raw: string; resolved: string; lstat: fs.Stats | undefined; realPath: string | null | undefined; }

function classifyRawAddPaths(cwd: string, rawAdd: readonly string[], repoRoot: string, canonRoot: string | null, allowSpaceSplit: boolean, noSpaceSplitPaths?: ReadonlySet<string>): { classified: ClassifiedAddPath[]; missingRaw: string[] } {
  const classified: ClassifiedAddPath[] = [];
  const missingRaw: string[] = [];
  for (const p of rawAdd) {
    if (p.trim().length === 0) fatalError('File path for --add cannot be empty.');
    assertSafeCliPath(p, '--add');
    const isGlob = isGlobTarget(p);
    const probe: AddPathProbe = {};
    const resolved = normalizeAddPathForGit(cwd, repoRoot, p, canonRoot, isGlob ? undefined : probe);
    const lstat = isGlob ? undefined : (probe.hasLstat === true ? probe.lstat : fs.lstatSync(resolved, { throwIfNoEntry: false }));
    const isMissing = !isGlob && lstat === undefined;
    const canSpaceSplit = allowSpaceSplit && p.includes(' ') && !(noSpaceSplitPaths?.has(p) ?? false);
    classified.push({ isMissing, hasSpace: canSpaceSplit, raw: p, resolved, lstat, realPath: probe.realPath });
    if (isMissing) missingRaw.push(p);
  }
  return { classified, missingRaw };
}

export function resolveExplicitAddPaths(
  cwd: string, rawAdd: readonly string[], repoRoot: string, resolvedGitDir?: string | null, allowSpaceSplit = true, precomputedCanonRoot?: string | null, noSpaceSplitPaths?: ReadonlySet<string>
): { paths: string[]; knownStagedDeletions: Set<string>; checkedNotStagedDeletions: Set<string>; knownPathInfo: KnownAddPathInfo } {
  const canonRoot = precomputedCanonRoot !== undefined ? precomputedCanonRoot : (process.platform === 'win32' ? resolveCanonicalPath(repoRoot) : null);
  const { classified, missingRaw } = classifyRawAddPaths(cwd, rawAdd, repoRoot, canonRoot, allowSpaceSplit, noSpaceSplitPaths);

  const stagedDelMap = missingRaw.length > 0 ? findAlreadyStagedDeletionMap(cwd, missingRaw, resolvedGitDir, true) : new Map<string, string>();
  const remainingMissing = missingRaw.filter((p) => !stagedDelMap.has(p));
  // [BOUNDARY]: win32 queries all missing paths for canonical deletion casing; POSIX queries only space-containing paths to avoid false space-splitting.
  const needTrackedQuery = process.platform === 'win32' ? remainingMissing : remainingMissing.filter((p) => p.includes(' '));
  const trackedIndexMap = needTrackedQuery.length > 0 ? findTrackedIndexPathMap(cwd, needTrackedQuery, resolvedGitDir) : new Map<string, string>();

  const paths: string[] = [];
  const knownStagedDeletions = new Set<string>();
  const checkedNotStagedDeletions = new Set<string>();
  const lstats = new Map<string, fs.Stats | undefined>();
  const realpaths = new Map<string, string | null>();
  const splitTokens: string[] = [];
  for (const item of classified) {
    const stagedCanonical = stagedDelMap.get(item.raw);
    const trackedCanonical = trackedIndexMap.get(item.raw);
    if (item.isMissing && item.hasSpace && stagedCanonical === undefined && trackedCanonical === undefined) {
      console.warn(`⚠️ AUTONOMOUS HEALING: Path '${redactSensitiveText(item.raw)}' not found and contains spaces. Splitting by space to recover hallucinated --add list.`);
      for (const sp of item.raw.split(/\s+/).filter(Boolean)) splitTokens.push(sp);
      continue;
    }
    const finalPath = stagedCanonical ?? trackedCanonical ?? item.resolved;
    if (!isGlobTarget(item.raw)) {
      const absFinal = path.resolve(cwd, finalPath);
      lstats.set(absFinal, item.lstat);
      if (item.realPath !== undefined && stagedCanonical === undefined && trackedCanonical === undefined) {
        realpaths.set(absFinal, item.realPath);
      }
    }
    if (item.isMissing && stagedCanonical !== undefined) knownStagedDeletions.add(finalPath);
    else checkedNotStagedDeletions.add(finalPath);
    paths.push(finalPath);
  }
  if (splitTokens.length > 0) {
    const splitRes = resolveExplicitAddPaths(cwd, splitTokens, repoRoot, resolvedGitDir, false, canonRoot);
    paths.push(...splitRes.paths);
    for (const p of splitRes.knownStagedDeletions) knownStagedDeletions.add(p);
    for (const p of splitRes.checkedNotStagedDeletions) checkedNotStagedDeletions.add(p);
    for (const [k, v] of splitRes.knownPathInfo.lstats) lstats.set(k, v);
    for (const [k, v] of splitRes.knownPathInfo.realpaths) realpaths.set(k, v);
  }
  return { paths, knownStagedDeletions, checkedNotStagedDeletions, knownPathInfo: { lstats, realpaths } };
}
