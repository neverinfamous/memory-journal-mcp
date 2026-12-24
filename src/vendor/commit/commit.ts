// @ts-nocheck
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { resolveDynamicCommitConfidence } from './commit-audit-trust.js';
import {
  getChangelogImpactAdvisory,
  getStrictImpactFailureMessage,
  parseStrictImpactEnv,
  type ChangelogAdvisoryInput,
} from './commit-changelog-advisory.js';
import {
  CANONICAL_SIGNIFICANCE_TYPES,
  normalizeLineEndings,
  resolveJournalSignificance,
  sanitizeEchoedCliValue,
} from './commit-cli-help.js';
import { MAX_HISTORY_BYTES, resolveAddFilePaths } from './commit-cli-normalize.js';
import {
  CANONICAL_RELATION_TYPES,
  CONVENTIONAL_COMMIT_REGEX,
  cliSchema,
  fatalError,
  getErrorMessage,
  hasExplicitValidationArg,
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
  extractCommittedFiles,
  generateHistoryEntry,
  resolveJournalTarget,
  type CommitJournalArgs,
} from './commit-journal.js';
import { remapJournalAndAuditShas } from './commit-journal-remap.js';
import {
  executeAmendCommit,
  executeRescorePlan,
  prepareSafeAmendHead,
  prepareSafeRescorePlan,
  type ParsedExistingCommitPayload,
} from './commit-rewrite.js';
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

interface StagedAddContext {
  knownStagedDeletions?: Set<string> | undefined;
  checkedNotStagedDeletions?: Set<string> | undefined;
  knownPathInfo?: KnownAddPathInfo | undefined;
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
      execFileSync('git', commitArgs, { input: onlyFiles.join('\0'), stdio: ['pipe', 'inherit', 'inherit'], cwd, shell: false, windowsHide: true });
    } else {
      if (onlyFiles && onlyFiles.length > 0 && !targetsRoot) {
        commitArgs.push('--only', '--', ...onlyFiles);
      }
      execFileSync('git', commitArgs, { stdio: 'inherit', cwd, shell: false, windowsHide: true });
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

function resolveHistoryContent(args: CliArgs, cwd: string): string {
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

function enforceImpactPolicy(input: ChangelogAdvisoryInput, strictImpact: boolean): string | null {
  if (strictImpact) {
    const failure = getStrictImpactFailureMessage(input);
    if (failure !== null) fatalError(failure);
    return null;
  }
  return getChangelogImpactAdvisory(input);
}

function resolveAmendHistory(
  args: CliArgs,
  cwd: string,
  existing: ParsedExistingCommitPayload
): { historyContent: string; noHistory: boolean } {
  if (args['no-history']) return { historyContent: '', noHistory: true };
  if (args.history !== undefined || args['history-file'] !== undefined) {
    const historyContent = resolveHistoryContent(args, cwd);
    return { historyContent, noHistory: args['no-history'] };
  }
  if (existing.hasHistoryEntryTrailer) {
    return {
      historyContent: existing.historyEntry,
      noHistory: existing.historyEntry.length === 0,
    };
  }
  return { historyContent: '', noHistory: true };
}

async function runRescoreFlow(
  args: CliArgs,
  cwd: string,
  repoRoot: string,
  resolvedGitDir: string | null,
  strictImpact: boolean
): Promise<void> {
  const plan = prepareSafeRescorePlan({
    cwd,
    repoRoot,
    resolvedGitDir,
    targetShaArg: args.rescore ?? '',
    nextImpact: args.impact,
    ...(args.category !== undefined ? { nextCategory: args.category } : {}),
  });
  const advisory = enforceImpactPolicy(
    {
      header: plan.targetPayload.header,
      impact: args.impact,
      historyText: plan.targetPayload.historyEntry,
      ...(plan.targetPayload.msgBody !== undefined ? { msgBody: plan.targetPayload.msgBody } : {}),
    },
    strictImpact
  );
  if (advisory !== null) console.warn(advisory);
  const { newHeadSha, mappings, newTargetSha } = executeRescorePlan(cwd, plan);
  if (mappings.length > 0) {
    promoteTestReceiptsAfterCommit({ cwd, repoRoot, parentSha: plan.oldHeadSha, newHeadSha, resolvedGitDir });
    const resolvedTarget = resolveJournalTarget(cwd, args['journal-project']);
    await remapJournalAndAuditShas({
      cwd,
      mappings,
      ...(args['journal-project'] !== undefined ? { explicitProjectNumber: args['journal-project'] } : {}),
      resolvedTarget,
      updatedTarget: {
        oldSha: plan.targetSha,
        newSha: newTargetSha,
        impactScore: args.impact,
      },
    });
  }
  if (advisory !== null) console.warn(advisory);
}

async function resolveAmendConfidence(options: {
  readonly args: CliArgs;
  readonly cwd: string;
  readonly headSha: string;
  readonly existingConfidence: number | undefined;
  readonly existingValidation: 'passed' | 'none' | 'failed' | undefined;
  readonly effectiveValidation: 'passed' | 'none' | 'failed';
  readonly stagedFiles: readonly string[];
  readonly stagedModifiedFiles: readonly string[];
  readonly resolvedTarget: ReturnType<typeof resolveJournalTarget>;
}): Promise<number> {
  if (options.args.confidence !== undefined) return options.args.confidence;
  if (options.effectiveValidation === 'failed') return 0;
  const recoveredFromFailed = options.existingValidation === 'failed';
  if (options.stagedFiles.length === 0 && options.existingConfidence !== undefined && !recoveredFromFailed) {
    return options.existingConfidence;
  }
  const headFiles = extractCommittedFiles(options.headSha, options.cwd, 500);
  const unionStaged = Array.from(new Set([...headFiles, ...options.stagedFiles]));
  return resolveDynamicCommitConfidence({
    cwd: options.cwd,
    stagedFiles: unionStaged,
    modifiedFiles: options.stagedModifiedFiles,
    validation: options.effectiveValidation,
    resolvedTarget: options.resolvedTarget,
  });
}

function normalizeAmendSignificance(
  effectiveJournal: boolean,
  rawSignificance: string | undefined
): string | undefined {
  if (!effectiveJournal || rawSignificance === undefined) return rawSignificance;
  const resolvedSig = resolveJournalSignificance(rawSignificance);
  if (!resolvedSig.valid) {
    fatalError(
      `Invalid significance '${sanitizeEchoedCliValue(rawSignificance)}' for --journal on --amend. Expected one of: ${CANONICAL_SIGNIFICANCE_TYPES.join(', ')}.`
    );
  }
  return resolvedSig.canonical;
}

async function runAmendFlow(
  args: CliArgs, cwd: string, repoRoot: string, resolvedGitDir: string | null,
  staging: StagedAddContext, strictImpact: boolean
): Promise<void> {
  const headInfo = prepareSafeAmendHead(cwd, repoRoot, resolvedGitDir);
  const effectiveMsg = args.msg ?? headInfo.payload.cleanMsg;
  const firstLine = (effectiveMsg.trim().split('\n')[0] ?? '').trim();
  const headerMatch = CONVENTIONAL_COMMIT_REGEX.exec(firstLine);
  if (headerMatch === null) {
    fatalError("Amended commit subject must follow conventional commit format (e.g., 'feat(core): subject').");
  }
  const type = (headerMatch[1] ?? 'chore').toLowerCase();
  const { historyContent, noHistory } = resolveAmendHistory(args, cwd, headInfo.payload);
  const newlineIdx = effectiveMsg.indexOf('\n');
  const msgBody = newlineIdx === -1 ? undefined : effectiveMsg.slice(newlineIdx + 1);
  const advisory = enforceImpactPolicy(
    { header: firstLine, impact: args.impact, historyText: historyContent, ...(msgBody !== undefined ? { msgBody } : {}) },
    strictImpact
  );
  const effectiveJournal = args.journal || headInfo.payload.journal;
  const effectiveSignificance = normalizeAmendSignificance(effectiveJournal, args.significance ?? headInfo.payload.significance);
  const addTargetsRepoRoot = args.add !== undefined && args.add.length > 0 ? anyPathTargetsDir(cwd, args.add, repoRoot) : false;
  const { stagedFiles, stagedModifiedFiles } = ensureStagedFilesWithModified(
    cwd, args.add, staging.knownStagedDeletions, staging.checkedNotStagedDeletions, resolvedGitDir, repoRoot, staging.knownPathInfo, addTargetsRepoRoot, true
  );
  const effectiveValidation = hasExplicitValidationArg(args) ? args.validation : (headInfo.payload.validation ?? args.validation);
  const effectiveCategory = args.category ?? headInfo.payload.category;
  const effectiveJournalProject = args['journal-project'] ?? headInfo.payload.journalProject;
  const resolvedTarget = resolveJournalTarget(cwd, effectiveJournalProject);
  const resolvedConfidence = await resolveAmendConfidence({
    args, cwd, headSha: headInfo.headSha, existingConfidence: headInfo.payload.confidence,
    existingValidation: headInfo.payload.validation, effectiveValidation, stagedFiles, stagedModifiedFiles, resolvedTarget,
  });
  const amendArgs: CommitJournalArgs = {
    ...args, confidence: resolvedConfidence, validation: effectiveValidation, journal: effectiveJournal, 'no-history': noHistory,
    ...(effectiveCategory !== undefined ? { category: effectiveCategory } : {}),
    ...(effectiveSignificance !== undefined ? { significance: effectiveSignificance } : {}),
    ...(effectiveJournalProject !== undefined ? { 'journal-project': effectiveJournalProject } : {}),
  };
  const body = generateHistoryEntry(amendArgs, type, historyContent, cwd, resolvedTarget);
  if (advisory !== null) console.warn(advisory);
  const newSha = executeAmendCommit({
    headerAndMsg: effectiveMsg, historyTrailers: body, cwd, repoRoot, onlyFiles: args.add, addTargetsRepoRoot,
  });
  if (newSha !== headInfo.headSha) {
    promoteTestReceiptsAfterCommit({ cwd, repoRoot, parentSha: headInfo.headSha, newHeadSha: newSha, resolvedGitDir });
    const finalFiles = extractCommittedFiles(newSha, cwd, 25);
    const remapRes = await remapJournalAndAuditShas({
      cwd, mappings: [{ oldSha: headInfo.headSha, newSha }],
      ...(effectiveJournalProject !== undefined ? { explicitProjectNumber: effectiveJournalProject } : {}),
      resolvedTarget,
      updatedTarget: {
        oldSha: headInfo.headSha, newSha, impactScore: args.impact, trustScore: resolvedConfidence,
        validationStatus: effectiveValidation, contentBody: historyContent.trim().length > 0 ? historyContent : effectiveMsg,
        ...(finalFiles.length > 0 ? { anchors: finalFiles } : {}),
      },
    });
    if (args.journal && (remapRes === null || !remapRes.targetEntryUpdated)) {
      await createJournalEntry(newSha, effectiveMsg, amendArgs, historyContent, cwd, getErrorMessage, finalFiles.length > 0 ? finalFiles : undefined, resolvedTarget);
    }
  }
  if (advisory !== null) console.warn(advisory);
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
  const hasGitEnvOverride = hasGitDirEnvOverride();
  if (!hasGitEnvOverride) cwd = resolveCanonicalPath(cwd) ?? cwd;
  const resolvedGitDir = resolveGitDir(cwd);
  const repoRoot = resolveRepoRootForGuard(cwd, resolvedGitDir);
  if (hasGitEnvOverride) cwd = normalizeAddPathForGit(cwd, repoRoot, '.');

  const staging: StagedAddContext = {};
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
      await runAmendFlow(args, cwd, repoRoot, resolvedGitDir, staging, strictImpact);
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
    const body = generateHistoryEntry(resolvedArgs, type, historyContent, cwd, resolvedJournalTarget);
    if (advisory !== null) console.warn(advisory);
    const parentSha = hasTestReceiptsLedger(cwd, resolvedGitDir) ? resolveCurrentHeadSha(cwd) : null;
    const sha = executeCommit(commitMsg, body, cwd, args.add, repoRoot, addTargetsRepoRoot);
    if (parentSha !== null) {
      promoteTestReceiptsAfterCommit({ cwd, repoRoot, parentSha, newHeadSha: sha, resolvedGitDir });
    }
    await createJournalEntry(sha, commitMsg, resolvedArgs, historyContent, cwd, getErrorMessage, stagedFiles.length > 0 ? stagedFiles : undefined, resolvedJournalTarget);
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
