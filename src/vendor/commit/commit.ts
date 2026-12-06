// @ts-nocheck
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { generateHistoryEntry, createJournalEntry, resolveJournalTarget } from './commit-journal.js';
import {
  CANONICAL_RELATION_TYPES, CONVENTIONAL_COMMIT_REGEX, cliSchema, fatalError, getErrorMessage, parseArguments,
} from './commit-cli-schema.js';
import { resolveAddFilePaths } from './commit-cli-normalize.js';
import {
  abortIfScratchPaths, anyPathTargetsDir, exceedsCliPathspecBudget, findAlreadyStagedDeletionMap, findAlreadyStagedDeletions,
  findScratchInDirOrGlobTargets, findTrackedIndexPathMap, findTrackedIndexPaths, findUnmergedPaths,
  getValidatedRepoRelPath, hasGitDirEnvOverride, isAlreadyStagedDeletion, isGlobTarget, isScratchRepoPath,
  normalizeAddPathForGit, normalizeRelGitPath, resolveCanonicalPath, resolveGitDir, resolveRepoRootForGuard,
  type AddPathProbe,
} from './commit-git-paths.js';
import {
  assertSafeCliPath, cleanupPrivateTempDir, createPrivateTempFile, hasDisallowedControlChars,
  isSensitiveRepoPath, parseStagedStatus, readBoundedHistoryFile, redactSensitiveText,
} from './commit-security.js';

export { cliSchema, CANONICAL_RELATION_TYPES, findAlreadyStagedDeletions, isAlreadyStagedDeletion };

const COMMIT_MSG_PREFIX = 'commit-msg-';
/** [INVARIANT]: 5-minute stale-lock threshold; keep aligned with external git-hook stale-lock cleaners. */
const STALE_LOCK_MS = 5 * 60 * 1000;

function healStaleIndexLock(resolvedGitDir: string): void {
  const lockFile = path.join(resolvedGitDir, 'index.lock');
  const lockStats = fs.lstatSync(lockFile, { throwIfNoEntry: false });
  if (lockStats === undefined || lockStats.isSymbolicLink() || !lockStats.isFile()) return;
  const ageMs = Date.now() - lockStats.mtimeMs;
  if (ageMs > STALE_LOCK_MS) {
    try {
      fs.unlinkSync(lockFile);
      console.warn(`⚠️ AUTONOMOUS HEALING: Removed stale git index.lock (${Math.round(ageMs / 60000)}m old) in ${resolvedGitDir}`);
    } catch {
      // Ignore and let git surface the error if locked by an active process
    }
  }
}

function assertNoMergeRebaseConflict(resolvedGitDir: string): void {
  if (
    fs.statSync(path.join(resolvedGitDir, 'MERGE_HEAD'), { throwIfNoEntry: false }) !== undefined ||
    fs.statSync(path.join(resolvedGitDir, 'CHERRY_PICK_HEAD'), { throwIfNoEntry: false }) !== undefined ||
    fs.statSync(path.join(resolvedGitDir, 'REVERT_HEAD'), { throwIfNoEntry: false }) !== undefined ||
    fs.statSync(path.join(resolvedGitDir, 'rebase-merge'), { throwIfNoEntry: false }) !== undefined ||
    fs.statSync(path.join(resolvedGitDir, 'rebase-apply'), { throwIfNoEntry: false }) !== undefined
  ) {
    fatalError('Repository is in a merge/rebase/cherry-pick/revert conflict state. Resolve conflicts first.');
  }
}

function resolveScratchCandidateRelPath(cwd: string, guardRoot: string, targetPath: string): string | null {
  const fromGuardRoot = getValidatedRepoRelPath(guardRoot, targetPath);
  if (fromGuardRoot !== null) return fromGuardRoot;
  const relFromCwd = path.relative(cwd, path.resolve(cwd, targetPath));
  if (relFromCwd.length > 0 && !path.isAbsolute(relFromCwd)) {
    return normalizeRelGitPath(relFromCwd);
  }
  return null;
}

interface KnownAddPathInfo {
  lstats: ReadonlyMap<string, fs.Stats | undefined>;
  realpaths: ReadonlyMap<string, string | null>;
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
    const rel = resolveScratchCandidateRelPath(cwd, repoRoot, p);
    const absTarget = path.resolve(cwd, p);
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
        execFileSync('git', ['add', '--pathspec-from-file=-', '--pathspec-file-nul'], {
          input: pathsToStage.join('\0'),
          stdio: ['pipe', 'inherit', 'inherit'],
          cwd,
          windowsHide: true,
        });
      } else {
        execFileSync('git', ['add', '--', ...pathsToStage], { stdio: 'inherit', cwd, windowsHide: true });
      }
    } catch (e) {
      fatalError(`Error adding files: ${getErrorMessage(e)}`);
    }
  }
}

function ensureStagedFiles(
  cwd: string,
  filesToAdd?: string[],
  precomputedStagedDeletions?: ReadonlySet<string>,
  precomputedCheckedNotStaged?: ReadonlySet<string>,
  resolvedGitDirArg?: string | null,
  repoRootArg?: string,
  knownPathInfo?: KnownAddPathInfo,
  addTargetsRepoRootArg?: boolean
): string[] {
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
  let allowedRepoRelPaths: Set<string> | undefined;
  const statusArgs = ['status', '-z'];
  if (filesToAdd && filesToAdd.length > 0 && !targetsRoot && !useBulkStatus) {
    statusArgs.push('-uno', '--', ...filesToAdd);
  } else if (useBulkStatus) {
    statusArgs.push('-uno');
    const hasDirOrGlob = filesToAdd.some((f) => isGlobTarget(f) || (knownPathInfo?.lstats.get(path.resolve(cwd, f))?.isDirectory() ?? false));
    if (!hasDirOrGlob) {
      allowedRepoRelPaths = new Set<string>();
      for (const f of filesToAdd) {
        const rel = getValidatedRepoRelPath(repoRoot, path.resolve(cwd, f));
        if (rel !== null) allowedRepoRelPaths.add(process.platform === 'win32' ? rel.toLowerCase() : rel);
      }
    }
  }
  let status: string;
  try {
    status = execFileSync('git', statusArgs, { encoding: 'utf-8', cwd, windowsHide: true });
  } catch (e) {
    fatalError(`Not a git repository or git command failed.\n${getErrorMessage(e)}`);
  }

  const { hasStagedFiles, stagedScratchFiles, stagedSensitiveFiles, stagedFiles, unmergedFiles } = parseStagedStatus(
    status,
    isScratchRepoPath,
    allowedRepoRelPaths
  );

  if (unmergedFiles.length > 0) {
    fatalError(`Unmerged conflict path(s) detected in index (${unmergedFiles.join(', ')}). Resolve conflicts before committing.`);
  }

  if (!hasStagedFiles) {
    console.error('🛠️ AUTONOMOUS HEALING: No files staged for commit.');
    console.error('You MUST explicitly stage the files you want to commit using `git add <file-path>` before running this wrapper.');
    console.error('If you used `git add .` or `--add .`, ensure you actually had modified files to stage.');
    try {
      const shortStatus = execFileSync('git', ['status', '--short'], { encoding: 'utf-8', cwd, windowsHide: true });
      if (shortStatus.trim()) {
        console.error('Current status:');
        console.error(shortStatus);
      }
    } catch {
      // Non-fatal: still abort via fatalError below
    }
    fatalError('No files staged for commit.');
  }

  if (stagedSensitiveFiles.length > 0) {
    fatalError(`Commit aborted: Sensitive file(s) staged (${stagedSensitiveFiles.join(', ')}).`);
  }
  if (stagedScratchFiles.length > 0) {
    abortIfScratchPaths(stagedScratchFiles);
  }

  return stagedFiles;
}

// [INTENT]: Executes native git commit. [SIDE-EFFECT]: Writes the commit message to a private temporary file on disk rather than passing it inline to prevent shell escaping traps.
function executeCommit(
  header: string,
  body: string,
  cwd?: string,
  onlyFiles?: string[],
  repoRoot?: string,
  addTargetsRepoRootArg?: boolean
): string {
  const { dirPath: msgDir, filePath: msgFile } = createPrivateTempFile(COMMIT_MSG_PREFIX, 'commit-msg.txt', `${header}${body}`);
  try {
    const commitArgs = ['commit', '-q', '-F', msgFile];
    const absCwd = path.resolve(cwd ?? process.cwd());
    const isolationRoot = repoRoot ?? absCwd;
    const targetsRoot = addTargetsRepoRootArg ?? (onlyFiles !== undefined && onlyFiles.length > 0 && anyPathTargetsDir(absCwd, onlyFiles, isolationRoot));
    if (onlyFiles && !targetsRoot && exceedsCliPathspecBudget(onlyFiles)) {
      commitArgs.push('--only', '--pathspec-from-file=-', '--pathspec-file-nul');
      execFileSync('git', commitArgs, { input: onlyFiles.join('\0'), stdio: ['pipe', 'inherit', 'inherit'], cwd, windowsHide: true });
    } else {
      if (onlyFiles && onlyFiles.length > 0 && !targetsRoot) {
        commitArgs.push('--only', '--', ...onlyFiles);
      }
      execFileSync('git', commitArgs, { stdio: 'inherit', cwd, windowsHide: true });
    }
  } finally {
    cleanupPrivateTempDir(msgDir);
  }

  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf-8', cwd, windowsHide: true }).trim();
  console.log(`\n✅ Successfully committed ${sha.slice(0, 7)} (${sha})`);
  console.log(`__COMMIT_SHA__:${sha}`);

  return sha;
}

let didRunCliMain = false;

function resolveExplicitAddPaths(
  cwd: string,
  rawAdd: readonly string[],
  repoRoot: string,
  resolvedGitDir?: string | null,
  allowSpaceSplit = true,
  precomputedCanonRoot?: string | null,
  noSpaceSplitPaths?: ReadonlySet<string>
): {
  paths: string[];
  knownStagedDeletions: Set<string>;
  checkedNotStagedDeletions: Set<string>;
  knownPathInfo: KnownAddPathInfo;
} {
  const canonRoot =
    precomputedCanonRoot !== undefined
      ? precomputedCanonRoot
      : (process.platform === 'win32' ? resolveCanonicalPath(repoRoot) : null);
  const classified: Array<{ isMissing: boolean; hasSpace: boolean; raw: string; resolved: string; lstat: fs.Stats | undefined; realPath: string | null | undefined }> = [];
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

  const stagedDelMap = missingRaw.length > 0 ? findAlreadyStagedDeletionMap(cwd, missingRaw, resolvedGitDir, true) : new Map<string, string>();
  const remainingMissing = missingRaw.filter((p) => !stagedDelMap.has(p));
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
      console.warn(`⚠️ AUTONOMOUS HEALING: Path '${item.raw}' not found and contains spaces. Splitting by space to recover hallucinated --add list.`);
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

function resolveHistoryContent(args: ReturnType<typeof parseArguments>, cwd: string): string {
  let historyContent = args.history ? args.history.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n') : '';
  const historyFile = args['history-file'];
  if (historyFile !== undefined && historyFile.length > 0) {
    assertSafeCliPath(historyFile, '--history-file');
    const candidateCwdPath = path.resolve(cwd, historyFile);
    const candidateExists = fs.lstatSync(candidateCwdPath, { throwIfNoEntry: false }) !== undefined;
    const fallbackPath = path.resolve(historyFile);
    const fallbackExists = !candidateExists && fallbackPath !== candidateCwdPath && fs.lstatSync(fallbackPath, { throwIfNoEntry: false }) !== undefined;
    const resolvedPath = candidateExists ? candidateCwdPath : fallbackPath;
    if (!candidateExists && !fallbackExists) {
      console.warn(`⚠️ AUTONOMOUS HEALING: History file '${historyFile}' not found. Defaulting to --no-history.`);
      historyContent = '';
      args['no-history'] = true;
    } else {
      try {
        historyContent = readBoundedHistoryFile(resolvedPath).replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
        if (hasDisallowedControlChars(historyContent)) fatalError('History file contains disallowed control characters or NUL bytes.');
      } catch (e) {
        fatalError(`Error reading history file: ${getErrorMessage(e)}`);
      }
    }
  }
  if (historyContent.trim().length === 0) historyContent = '';
  if (historyContent.length === 0 && !args['no-history']) {
    console.warn("⚠️ AUTONOMOUS HEALING: Missing history flag detected. Defaulting to --no-history.");
    args['no-history'] = true;
  }
  return historyContent;
}

export async function main(rawArgv?: readonly string[]): Promise<void> {
  didRunCliMain = true;
  try {
    const args = parseArguments(rawArgv);
    let cwd = process.cwd();
    if (args.cwd !== undefined) {
      assertSafeCliPath(args.cwd, '--cwd');
      const targetCwd = path.resolve(args.cwd);
      const cwdStats = fs.statSync(targetCwd, { throwIfNoEntry: false });
      if (cwdStats === undefined || !cwdStats.isDirectory()) {
        fatalError(`Commit failed: Directory does not exist or is not a directory: ${targetCwd}`);
      }
      cwd = targetCwd;
    }
    const hasGitEnvOverride = hasGitDirEnvOverride();
    if (!hasGitEnvOverride) cwd = resolveCanonicalPath(cwd) ?? cwd;
    const resolvedGitDir = resolveGitDir(cwd);
    const repoRoot = resolveRepoRootForGuard(cwd, resolvedGitDir);
    if (hasGitEnvOverride) cwd = normalizeAddPathForGit(cwd, repoRoot, '.');

    let knownStagedDeletions: Set<string> | undefined;
    let checkedNotStagedDeletions: Set<string> | undefined;
    let knownPathInfo: KnownAddPathInfo | undefined;
    const addFilePaths = args['add-file'] !== undefined ? resolveAddFilePaths(args['add-file'], cwd, repoRoot) : [];
    const noSpaceSplitPaths = addFilePaths.length > 0 ? new Set(addFilePaths) : undefined;
    const rawAdd = [...(args.add ?? []), ...addFilePaths];
    if (rawAdd.length > 0) {
      const dedupedAdd = Array.from(new Set(rawAdd));
      const resolvedAdd = resolveExplicitAddPaths(cwd, dedupedAdd, repoRoot, resolvedGitDir, true, undefined, noSpaceSplitPaths);
      args.add = resolvedAdd.paths;
      knownStagedDeletions = resolvedAdd.knownStagedDeletions;
      checkedNotStagedDeletions = resolvedAdd.checkedNotStagedDeletions;
      knownPathInfo = resolvedAdd.knownPathInfo;
    }

    const firstLine = (args.msg.trim().split('\n')[0] ?? '').trim();
    const type = firstLine.match(CONVENTIONAL_COMMIT_REGEX)?.[1] ?? 'chore';
    const historyContent = resolveHistoryContent(args, cwd);
    const addTargetsRepoRoot = args.add !== undefined && args.add.length > 0 ? anyPathTargetsDir(cwd, args.add, repoRoot) : false;
    const stagedFiles = ensureStagedFiles(
      cwd, args.add, knownStagedDeletions, checkedNotStagedDeletions, resolvedGitDir, repoRoot, knownPathInfo, addTargetsRepoRoot
    );
    const resolvedJournalTarget = args.journal ? resolveJournalTarget(cwd, args['journal-project']) : undefined;
    const body = generateHistoryEntry(args, type, historyContent, cwd, resolvedJournalTarget);
    const sha = executeCommit(args.msg, body, cwd, args.add, repoRoot, addTargetsRepoRoot);
    await createJournalEntry(sha, args.msg, args, historyContent, cwd, getErrorMessage, stagedFiles.length > 0 ? stagedFiles : undefined, resolvedJournalTarget);
  } catch (error) {
    if (error instanceof Error && error.stack) console.error(redactSensitiveText(error.stack));
    fatalError(`Commit failed: ${getErrorMessage(error)}`);
  }
}

function shouldAutoRunMain(): boolean {
  if (didRunCliMain) return false;
  if (typeof import.meta.main === 'boolean' && import.meta.main) {
    return true;
  }
  const entryArg = process.argv[1];
  if (entryArg === undefined || entryArg.length === 0) return false;
  const resolved = path.resolve(entryArg).replace(/\\/g, '/');
  const normalized = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  return (
    normalized.endsWith('/dist/vendor/commit/commit.js') ||
    normalized.endsWith('/src/vendor/commit/commit.ts') ||
    normalized.endsWith('/.agents/scripts/commit.ts')
  );
}

if (shouldAutoRunMain()) {
  void main();
}
