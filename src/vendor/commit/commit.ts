// @ts-nocheck
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { resolveDynamicCommitConfidence } from './commit-audit-trust.js';
import { getAgentFrictionFixTagAdvisory, parseStrictImpactEnv } from './commit-changelog-advisory.js';
import { normalizeLineEndings, sanitizeEchoedCliValue } from './commit-cli-help.js';
import { MAX_HISTORY_BYTES, resolveAddFilePaths } from './commit-cli-normalize.js';
import {
  CANONICAL_RELATION_TYPES,
  CONVENTIONAL_COMMIT_REGEX,
  cliSchema,
  fatalError,
  getErrorMessage,
  parseArguments,
  type CliArgs,
} from './commit-cli-schema.js';
import {
  anyPathTargetsDir,
  exceedsCliPathspecBudget,
  findAlreadyStagedDeletions,
  hasGitDirEnvOverride,
  isAlreadyStagedDeletion,
  normalizeAddPathForGit,
  resolveCanonicalPath,
  resolveGitDir,
  resolveRepoRootForGuard,
} from './commit-git-paths.js';
import {
  createJournalEntry,
  generateHistoryEntry,
  resolveJournalTarget,
} from './commit-journal.js';
import {
  enforceImpactPolicy,
  runAmendFlow,
  runRescoreFlow,
  type StagedAddContext,
} from './commit-rewrite-flows.js';
import {
  assertSafeCliPath,
  cleanupPrivateTempDir,
  createPrivateTempFile,
  hasDisallowedControlChars,
  readBoundedHistoryFile,
  redactSensitiveText,
} from './commit-security.js';
import {
  ensureStagedFiles,
  ensureStagedFilesWithModified,
  execGitWithIndexLockRetry,
  resolveExplicitAddPaths,
} from './commit-stage.js';
import {
  hasTestReceiptsLedger,
  promoteTestReceiptsAfterCommit,
  resolveCurrentHeadSha,
} from './commit-test-receipts.js';

export {
  cliSchema,
  CANONICAL_RELATION_TYPES,
  ensureStagedFiles,
  findAlreadyStagedDeletions,
  isAlreadyStagedDeletion,
};

const COMMIT_MSG_PREFIX = 'commit-msg-';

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
    // [INVARIANT]: Use --only (with NUL stdin pathspecs over argv budget, else '--' barrier) to isolate explicit --add paths from unrelated staged index entries; omit --only when targeting repoRoot so the prepared index commits as-is.
    const targetsRoot = addTargetsRepoRootArg ?? (onlyFiles !== undefined && onlyFiles.length > 0 && anyPathTargetsDir(absCwd, onlyFiles, isolationRoot));
    if (onlyFiles && !targetsRoot && exceedsCliPathspecBudget(onlyFiles)) {
      commitArgs.push('--only', '--pathspec-from-file=-', '--pathspec-file-nul');
      execGitWithIndexLockRetry(commitArgs, { cwd, input: onlyFiles.join('\0') });
    } else {
      if (onlyFiles && onlyFiles.length > 0 && !targetsRoot) {
        commitArgs.push('--only', '--', ...onlyFiles);
      }
      execGitWithIndexLockRetry(commitArgs, { cwd });
    }
  } finally {
    cleanupPrivateTempDir(msgDir);
  }

  const sha = execFileSync('git', ['rev-parse', 'HEAD'], {
    encoding: 'utf-8',
    cwd,
    shell: false,
    timeout: 15_000,
    windowsHide: true,
  }).trim();
  console.log(`\n✅ Successfully committed ${sha.slice(0, 7)} (${sha})`);
  console.log(`__COMMIT_SHA__:${sha}`);

  return sha;
}

let didRunCliMain = false;
let didAutoRunCli = false;

// [SIDE-EFFECT]: Mutates args['no-history'] = true when --history-file is missing or resolves to empty content (or false with an AUTONOMOUS HEALING warning when explicit history content overrides --no-history); callers (including runAmendFlow) rely on this in-place flag update.
function resolveHistoryContent(args: CliArgs, cwd: string): string {
  let historyContent = args.history ? args.history.replace(/^\uFEFF/, '') : '';
  const historyFile = args['history-file'];
  if (historyFile !== undefined && historyFile.length > 0) {
    try {
      assertSafeCliPath(historyFile, '--history-file');
    } catch (e) {
      fatalError(getErrorMessage(e));
    }
    const candidateCwdPath = path.resolve(cwd, historyFile);
    const candidateLstat = fs.lstatSync(candidateCwdPath, { throwIfNoEntry: false });
    const fallbackPath = path.resolve(historyFile);
    const fallbackLstat =
      candidateLstat === undefined && fallbackPath !== candidateCwdPath
        ? fs.lstatSync(fallbackPath, { throwIfNoEntry: false })
        : undefined;
    const resolvedLstat = candidateLstat ?? fallbackLstat;
    const resolvedPath = candidateLstat !== undefined ? candidateCwdPath : fallbackPath;
    if (resolvedLstat === undefined) {
      console.warn(`⚠️ AUTONOMOUS HEALING: History file '${sanitizeEchoedCliValue(historyFile)}' not found. Defaulting to --no-history.`);
      historyContent = '';
      args['no-history'] = true;
    } else {
      try {
        historyContent = normalizeLineEndings(readBoundedHistoryFile(resolvedPath, MAX_HISTORY_BYTES, resolvedLstat).replace(/^\uFEFF/, ''));
        if (hasDisallowedControlChars(historyContent)) fatalError('History file contains disallowed control characters or NUL bytes.');
      } catch (e) {
        fatalError(`Error reading history file: ${getErrorMessage(e)}`);
      }
    }
  }
  if (historyContent.trim().length === 0) historyContent = '';
  if (historyContent.length > 0 && args['no-history']) {
    console.warn('⚠️ AUTONOMOUS HEALING: Conflicting --no-history with --history/--history-file; using provided history content.');
    args['no-history'] = false;
  }
  if (historyContent.length === 0 && !args['no-history']) {
    console.warn('⚠️ AUTONOMOUS HEALING: Missing history flag detected. Defaulting to --no-history.');
    args['no-history'] = true;
  }
  return historyContent;
}

function resolveWorkingContext(args: CliArgs): {
  cwd: string;
  repoRoot: string;
  resolvedGitDir: string | null;
  staging: StagedAddContext;
} {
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
  // [BOUNDARY]: Under GIT_DIR/GIT_WORK_TREE overrides, skip realpath canonicalization on cwd and align via normalizeAddPathForGit after repoRoot resolution so symlinked/detached worktrees stay consistent.
  const hasGitEnvOverride = hasGitDirEnvOverride();
  if (!hasGitEnvOverride) cwd = resolveCanonicalPath(cwd) ?? cwd;
  const resolvedGitDir = resolveGitDir(cwd);
  const repoRoot = resolveRepoRootForGuard(cwd, resolvedGitDir);
  if (hasGitEnvOverride) cwd = normalizeAddPathForGit(cwd, repoRoot, '.');

  const staging: StagedAddContext = {};
  // [SIDE-EFFECT]: Mutates args.add in-place with resolved --add and --add-file paths; noSpaceSplitPaths exempts --add-file lines from space-split recovery.
  const addFilePaths = args['add-file'] !== undefined ? resolveAddFilePaths(args['add-file'], cwd, repoRoot) : [];
  const noSpaceSplitPaths = addFilePaths.length > 0 ? new Set(addFilePaths) : undefined;
  const rawAdd = [...(args.add ?? []), ...addFilePaths];
  if (rawAdd.length > 0) {
    const resolvedAdd = resolveExplicitAddPaths(cwd, Array.from(new Set(rawAdd)), repoRoot, resolvedGitDir, true, undefined, noSpaceSplitPaths);
    args.add = resolvedAdd.paths;
    staging.knownStagedDeletions = resolvedAdd.knownStagedDeletions;
    staging.checkedNotStagedDeletions = resolvedAdd.checkedNotStagedDeletions;
    staging.knownPathInfo = resolvedAdd.knownPathInfo;
  }
  return { cwd, repoRoot, resolvedGitDir, staging };
}

export async function main(rawArgv?: readonly string[]): Promise<void> {
  didRunCliMain = true;
  try {
    const args = parseArguments(rawArgv);
    const strictImpact = args['strict-impact'] || parseStrictImpactEnv();
    const { cwd, repoRoot, resolvedGitDir, staging } = resolveWorkingContext(args);

    if (args.rescore !== undefined) {
      await runRescoreFlow(args, cwd, repoRoot, resolvedGitDir, strictImpact);
      return;
    }
    if (args.amend) {
      await runAmendFlow(args, cwd, repoRoot, resolvedGitDir, staging, strictImpact, resolveHistoryContent);
      return;
    }

    const commitMsg = args.msg ?? '';
    const firstLine = (commitMsg.trim().split('\n')[0] ?? '').trim();
    const type = firstLine.match(CONVENTIONAL_COMMIT_REGEX)?.[1] ?? 'chore';
    const historyContent = resolveHistoryContent(args, cwd);
    const newlineIdx = commitMsg.indexOf('\n');
    const msgBody = newlineIdx === -1 ? undefined : commitMsg.slice(newlineIdx + 1);
    // [INVARIANT]: Enforce --strict-impact BEFORE ensureStagedFilesWithModified so rejected commits never mutate .git/index.
    const advisory = enforceImpactPolicy(
      { header: firstLine, impact: args.impact, historyText: historyContent, ...(msgBody !== undefined ? { msgBody } : {}) },
      strictImpact
    );
    const addTargetsRepoRoot = args.add !== undefined && args.add.length > 0 ? anyPathTargetsDir(cwd, args.add, repoRoot) : false;
    const { stagedFiles, stagedModifiedFiles } = ensureStagedFilesWithModified(
      cwd, args.add, staging.knownStagedDeletions, staging.checkedNotStagedDeletions, resolvedGitDir, repoRoot, staging.knownPathInfo, addTargetsRepoRoot
    );
    const resolvedJournalTarget = args.journal ? resolveJournalTarget(cwd, args['journal-project']) : undefined;
    const resolvedConfidence = await resolveDynamicCommitConfidence({
      cwd, stagedFiles, modifiedFiles: stagedModifiedFiles, validation: args.validation,
      explicitConfidence: args.confidence, resolvedTarget: resolvedJournalTarget,
    });
    const resolvedArgs = { ...args, confidence: resolvedConfidence };
    const frictionAdvisory = getAgentFrictionFixTagAdvisory({
      header: firstLine,
      tags: args.tags,
      relate: args.relate,
    });
    const body = generateHistoryEntry(resolvedArgs, type, historyContent, cwd, resolvedJournalTarget);
    if (advisory !== null) console.warn(advisory);
    if (frictionAdvisory !== null) console.warn(frictionAdvisory);
    // [INVARIANT]: Capture pre-commit HEAD before executeCommit advances it so promoteTestReceiptsAfterCommit matches receipts recorded against the parent SHA.
    const parentSha = hasTestReceiptsLedger(cwd, resolvedGitDir) ? resolveCurrentHeadSha(cwd) : null;
    const sha = executeCommit(commitMsg, body, cwd, args.add, repoRoot, addTargetsRepoRoot);
    if (parentSha !== null) {
      promoteTestReceiptsAfterCommit({ cwd, repoRoot, parentSha, newHeadSha: sha, resolvedGitDir });
    }
    await createJournalEntry(sha, commitMsg, resolvedArgs, historyContent, cwd, getErrorMessage, stagedFiles.length > 0 ? stagedFiles : undefined, resolvedJournalTarget);
    // [AGENT-HINT]: Re-emit last so tailed output (e.g. Select -Last 1) still surfaces advisories.
    if (advisory !== null) console.warn(advisory);
    if (frictionAdvisory !== null) console.warn(frictionAdvisory);
  } catch (error) {
    if (error instanceof Error && error.stack) console.error(redactSensitiveText(error.stack));
    fatalError(`Commit failed: ${getErrorMessage(error)}`);
  }
}

// [INVARIANT]: Single-entry bundle latch: didAutoRunCli prevents dist/commit.js from running main() twice across bin/commit.ts and shouldAutoRunMain(), while direct main(rawArgv) calls remain repeatable in tests and set didRunCliMain to block later auto-run.
export function runCliEntry(rawArgv?: readonly string[]): void {
  if (didAutoRunCli) return;
  didAutoRunCli = true;
  warnIfSourceModeIgnored();
  void main(rawArgv);
}

// [AGENT-HINT]: The built bundle cannot honor COMMIT_USE_SOURCE (only an external COMMIT_USE_SOURCE-aware runner wrapper can), so warn instead of silently running stale dist code.
export function warnIfSourceModeIgnored(
  argv1: string | undefined = process.argv[1],
  env: NodeJS.ProcessEnv = process.env
): boolean {
  const raw = env['COMMIT_USE_SOURCE']?.trim().toLowerCase();
  if (raw === undefined || raw.length === 0 || raw === '0' || raw === 'false') return false;
  const entry = argv1 !== undefined && argv1.length > 0 ? path.resolve(argv1).replace(/\\/g, '/').toLowerCase() : '';
  if (entry.endsWith('/dist/commit.js')) {
    console.warn('⚠️ COMMIT_USE_SOURCE is ignored by dist/commit.js; run bun ./bin/commit.ts for source mode.');
    return true;
  }
  return false;
}

function shouldAutoRunMain(): boolean {
  if (didRunCliMain || didAutoRunCli) return false;
  if (typeof import.meta.main === 'boolean' && import.meta.main) {
    return true;
  }
  const entryArg = process.argv[1];
  if (entryArg === undefined || entryArg.length === 0) return false;
  const resolved = path.resolve(entryArg).replace(/\\/g, '/');
  const normalized = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  return (
    normalized.endsWith('/dist/commit.js') ||
    normalized.endsWith('/bin/commit.ts') ||
    normalized.endsWith('/src/commit.ts') ||
    normalized.endsWith('/dist/vendor/commit/commit.js') ||
    normalized.endsWith('/src/vendor/commit/commit.ts') ||
    normalized.endsWith('/.agents/scripts/commit.ts')
  );
}

if (shouldAutoRunMain()) {
  runCliEntry();
}
