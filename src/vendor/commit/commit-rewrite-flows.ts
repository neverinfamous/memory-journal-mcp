// @ts-nocheck
/**
 * [INTENT]: Local unpushed `--amend` and `--rescore` orchestration flows with receipt promotion and journal/audit SHA remapping.
 * [BOUNDARY]: Acyclic dependency — receives `resolveHistoryContent` from `commit.ts` via parameter.
 */
import { resolveDynamicCommitConfidence } from './commit-audit-trust.js';
import {
  getAgentFrictionFixTagAdvisory,
  getChangelogImpactAdvisory,
  getStrictImpactFailureMessage,
  type ChangelogAdvisoryInput,
} from './commit-changelog-advisory.js';
import {
  CANONICAL_SIGNIFICANCE_TYPES,
  resolveJournalSignificance,
  sanitizeEchoedCliValue,
} from './commit-cli-help.js';
import {
  CONVENTIONAL_COMMIT_REGEX,
  fatalError,
  getErrorMessage,
  hasExplicitValidationArg,
  type CliArgs,
} from './commit-cli-schema.js';
import { anyPathTargetsDir } from './commit-git-paths.js';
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
import { ensureStagedFilesWithModified, type KnownAddPathInfo } from './commit-stage.js';
import { promoteTestReceiptsAfterCommit } from './commit-test-receipts.js';

export interface StagedAddContext {
  knownStagedDeletions?: Set<string> | undefined;
  checkedNotStagedDeletions?: Set<string> | undefined;
  knownPathInfo?: KnownAddPathInfo | undefined;
}

export function enforceImpactPolicy(input: ChangelogAdvisoryInput, strictImpact: boolean): string | null {
  if (strictImpact) {
    const failure = getStrictImpactFailureMessage(input);
    if (failure !== null) fatalError(failure);
    return null;
  }
  return getChangelogImpactAdvisory(input);
}

// [INVARIANT]: Precedence on --amend: explicit --history/--history-file (via resolveHistoryContent, which overrides --no-history when non-empty) > explicit --no-history (strips HEAD trailer) > existing HEAD History-Entry > noHistory.
function resolveAmendHistory(
  args: CliArgs,
  cwd: string,
  existing: ParsedExistingCommitPayload,
  resolveHistoryContent: (args: CliArgs, cwd: string) => string
): { historyContent: string; noHistory: boolean } {
  if (args.history !== undefined || args['history-file'] !== undefined) {
    const historyContent = resolveHistoryContent(args, cwd);
    return { historyContent, noHistory: args['no-history'] };
  }
  if (args['no-history']) return { historyContent: '', noHistory: true };
  if (existing.hasHistoryEntryTrailer) {
    return {
      historyContent: existing.historyEntry,
      noHistory: existing.historyEntry.length === 0,
    };
  }
  return { historyContent: '', noHistory: true };
}

export async function runRescoreFlow(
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

// [INVARIANT]: Preserve existing confidence on metadata-only amends unless recovering from existingValidation === 'failed' (which forced confidence to 0 and must recompute across HEAD union staged files).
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

// [SIDE-EFFECT]: Always remap existing journal/audit SHAs when HEAD changes; create a new journal entry only if --journal is active and no target entry was remapped (prevents duplicates).
async function syncPostAmendState(params: {
  args: CliArgs;
  amendArgs: CommitJournalArgs;
  cwd: string;
  repoRoot: string;
  resolvedGitDir: string | null;
  oldSha: string;
  newSha: string;
  effectiveMsg: string;
  effectiveJournalProject: number | undefined;
  resolvedTarget: ReturnType<typeof resolveJournalTarget>;
  effectiveValidation: CommitJournalArgs['validation'];
  resolvedConfidence: number;
  historyContent: string;
}): Promise<void> {
  promoteTestReceiptsAfterCommit({ cwd: params.cwd, repoRoot: params.repoRoot, parentSha: params.oldSha, newHeadSha: params.newSha, resolvedGitDir: params.resolvedGitDir });
  const finalFiles = extractCommittedFiles(params.newSha, params.cwd, 25);
  const remapRes = await remapJournalAndAuditShas({
    cwd: params.cwd,
    mappings: [{ oldSha: params.oldSha, newSha: params.newSha }],
    ...(params.effectiveJournalProject !== undefined ? { explicitProjectNumber: params.effectiveJournalProject } : {}),
    resolvedTarget: params.resolvedTarget,
    updatedTarget: {
      oldSha: params.oldSha, newSha: params.newSha, impactScore: params.args.impact, trustScore: params.resolvedConfidence,
      validationStatus: params.effectiveValidation, contentBody: params.historyContent.trim().length > 0 ? params.historyContent : params.effectiveMsg,
      ...(finalFiles.length > 0 ? { anchors: finalFiles } : {}),
    },
  });
  if (params.args.journal && (remapRes === null || !remapRes.targetEntryUpdated)) {
    await createJournalEntry(params.newSha, params.effectiveMsg, params.amendArgs, params.historyContent, params.cwd, getErrorMessage, finalFiles.length > 0 ? finalFiles : undefined, params.resolvedTarget);
  }
}

export async function runAmendFlow(
  args: CliArgs,
  cwd: string,
  repoRoot: string,
  resolvedGitDir: string | null,
  staging: StagedAddContext,
  strictImpact: boolean,
  resolveHistoryContent: (args: CliArgs, cwd: string) => string
): Promise<void> {
  const headInfo = prepareSafeAmendHead(cwd, repoRoot, resolvedGitDir);
  const effectiveMsg = args.msg ?? headInfo.payload.cleanMsg;
  const firstLine = (effectiveMsg.trim().split('\n')[0] ?? '').trim();
  const headerMatch = CONVENTIONAL_COMMIT_REGEX.exec(firstLine);
  if (headerMatch === null) {
    fatalError("Amended commit subject must follow conventional commit format (e.g., 'feat(core): subject').");
  }
  const type = (headerMatch[1] ?? 'chore').toLowerCase();
  const { historyContent, noHistory } = resolveAmendHistory(args, cwd, headInfo.payload, resolveHistoryContent);
  const newlineIdx = effectiveMsg.indexOf('\n');
  const msgBody = newlineIdx === -1 ? undefined : effectiveMsg.slice(newlineIdx + 1);
  const advisory = enforceImpactPolicy(
    { header: firstLine, impact: args.impact, historyText: historyContent, ...(msgBody !== undefined ? { msgBody } : {}) },
    strictImpact
  );
  const effectiveJournal = args.journal || headInfo.payload.journal;
  const effectiveSignificance = normalizeAmendSignificance(effectiveJournal, args.significance ?? headInfo.payload.significance);
  const addTargetsRepoRoot = args.add !== undefined && args.add.length > 0 ? anyPathTargetsDir(cwd, args.add, repoRoot) : false;
  // [INVARIANT]: enforceImpactPolicy runs above so rejected amends never mutate .git/index; allowEmptyIndex=true permits metadata-only amends without newly staged files.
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
  const frictionAdvisory = getAgentFrictionFixTagAdvisory({
    header: firstLine,
    tags: args.tags,
    relate: args.relate,
  });
  const body = generateHistoryEntry(amendArgs, type, historyContent, cwd, resolvedTarget);
  if (advisory !== null) console.warn(advisory);
  if (frictionAdvisory !== null) console.warn(frictionAdvisory);
  const newSha = executeAmendCommit({
    headerAndMsg: effectiveMsg,
    historyTrailers: body,
    cwd,
    repoRoot,
    resolvedGitDir,
    expectedHeadSha: headInfo.headSha,
    expectedBranchRef: headInfo.branchRef,
    onlyFiles: args.add,
    addTargetsRepoRoot,
  });
  if (newSha !== headInfo.headSha) {
    await syncPostAmendState({
      args, amendArgs, cwd, repoRoot, resolvedGitDir, oldSha: headInfo.headSha, newSha, effectiveMsg,
      effectiveJournalProject, resolvedTarget, effectiveValidation, resolvedConfidence, historyContent,
    });
  }
  if (advisory !== null) console.warn(advisory);
  if (frictionAdvisory !== null) console.warn(frictionAdvisory);
}
