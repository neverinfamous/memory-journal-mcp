// @ts-nocheck
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { resolveDynamicCommitConfidence } from './commit-audit-trust.js';
import { promoteTestReceiptsAfterCommit, resolveCurrentHeadSha } from './commit-test-receipts.js';
import { getChangelogImpactAdvisory } from './commit-changelog-advisory.js';
import { generateHistoryEntry, createJournalEntry, resolveJournalTarget } from './commit-journal.js';
import {
  CANONICAL_RELATION_TYPES,
  CONVENTIONAL_COMMIT_REGEX,
  cliSchema,
  fatalError,
  getErrorMessage,
  parseArguments,
} from './commit-cli-schema.js';
import { normalizeLineEndings } from './commit-cli-help.js';
import { MAX_HISTORY_BYTES, resolveAddFilePaths } from './commit-cli-normalize.js';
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
  resolveExplicitAddPaths,
  type KnownAddPathInfo,
} from './commit-stage.js';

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
let didAutoRunCli = false;

function resolveHistoryContent(args: ReturnType<typeof parseArguments>, cwd: string): string {
  let historyContent = args.history ? normalizeLineEndings(args.history.replace(/^\uFEFF/, '')) : '';
  const historyFile = args['history-file'];
  if (historyFile !== undefined && historyFile.length > 0) {
    assertSafeCliPath(historyFile, '--history-file');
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
      console.warn(`⚠️ AUTONOMOUS HEALING: History file '${historyFile}' not found. Defaulting to --no-history.`);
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
  if (historyContent.length === 0 && !args['no-history']) {
    console.warn('⚠️ AUTONOMOUS HEALING: Missing history flag detected. Defaulting to --no-history.');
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
    const { stagedFiles, stagedModifiedFiles } = ensureStagedFilesWithModified(
      cwd, args.add, knownStagedDeletions, checkedNotStagedDeletions, resolvedGitDir, repoRoot, knownPathInfo, addTargetsRepoRoot
    );
    const resolvedJournalTarget = args.journal ? resolveJournalTarget(cwd, args['journal-project']) : undefined;
    const resolvedConfidence = await resolveDynamicCommitConfidence({
      cwd,
      stagedFiles,
      modifiedFiles: stagedModifiedFiles,
      validation: args.validation,
      explicitConfidence: args.confidence,
      resolvedTarget: resolvedJournalTarget,
    });
    const resolvedArgs = { ...args, confidence: resolvedConfidence };
    const body = generateHistoryEntry(resolvedArgs, type, historyContent, cwd, resolvedJournalTarget);
    const newlineIdx = args.msg.indexOf('\n');
    const msgBody = newlineIdx === -1 ? undefined : args.msg.slice(newlineIdx + 1);
    const advisory = getChangelogImpactAdvisory({
      header: firstLine,
      impact: args.impact,
      historyText: historyContent,
      ...(msgBody !== undefined ? { msgBody } : {}),
    });
    if (advisory !== null) console.warn(advisory);
    const parentSha = resolveCurrentHeadSha(cwd);
    const sha = executeCommit(args.msg, body, cwd, args.add, repoRoot, addTargetsRepoRoot);
    promoteTestReceiptsAfterCommit({ cwd, repoRoot, parentSha, newHeadSha: sha });
    await createJournalEntry(sha, args.msg, resolvedArgs, historyContent, cwd, getErrorMessage, stagedFiles.length > 0 ? stagedFiles : undefined, resolvedJournalTarget);
    // [AGENT-HINT] Re-emit last so tailed output (e.g. Select -Last 1) still surfaces the advisory.
    if (advisory !== null) console.warn(advisory);
  } catch (error) {
    if (error instanceof Error && error.stack) console.error(redactSensitiveText(error.stack));
    fatalError(`Commit failed: ${getErrorMessage(error)}`);
  }
}

// [INVARIANT] Single-entry bundle latch: didAutoRunCli prevents dist/commit.js from running main() twice across bin/commit.ts and shouldAutoRunMain(), while direct main(rawArgv) calls remain repeatable in tests and set didRunCliMain to block later auto-run.
export function runCliEntry(rawArgv?: readonly string[]): void {
  if (didAutoRunCli) return;
  didAutoRunCli = true;
  void main(rawArgv);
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
