// @ts-nocheck
import { parseShortOptionCluster } from './argv/argv-scanner.js';
import { CLI_MANDATORY_VALUE_FLAG_SET_BY_TOOL, SHORT_VALUE_CHAR_SET_BY_TOOL } from './argv/tool-specs.js';
import { extractFinalTokensFromPayload, findGitSubcommand } from './exit-code-shell-extract.js';
import type { ExecPayload } from './schema.js';

export interface ExitCodeAnalysis {
  isGrepNoMatch: boolean;
  /** @deprecated Always false; retained for ExitCodeAnalysis compatibility. */
  isGrepMatchesFound: boolean;
  isDiffFound: boolean;
  isOutdatedInfo: boolean;
  /** @deprecated Always false; retained for ExitCodeAnalysis compatibility. */
  isLsNoMatch: boolean;
  /** @deprecated Always false; retained for ExitCodeAnalysis compatibility. */
  isRmNoMatch: boolean;
  /** @deprecated Always false; retained for ExitCodeAnalysis compatibility. */
  isFindNoMatch: boolean;
}

const NO_HEAL: ExitCodeAnalysis = {
  isGrepNoMatch: false, isGrepMatchesFound: false, isDiffFound: false, isOutdatedInfo: false,
  isLsNoMatch: false, isRmNoMatch: false, isFindNoMatch: false,
};

const GREP_BASENAMES = new Set(['grep', 'grep.exe', 'egrep', 'egrep.exe', 'rg', 'rg.exe']);
const DIFF_BASENAMES = new Set(['diff', 'diff.exe']);
const OUTDATED_BASENAMES = new Set(['npm', 'npm.cmd', 'npm.exe', 'pnpm', 'pnpm.cmd', 'pnpm.exe']);

const NPM_PNPM_GLOBAL_VALUE_FLAGS = new Set([
  '-C', '--dir', '--prefix', '--filter', '-F',
  '--loglevel', '--registry', '--config', '--userconfig', '--globalconfig', '--cache', '--store-dir', '--reporter',
]);

const STDERR_SHELL_FS_RE = /fatal:|mkdir:|Permission denied|No such file or directory|cd:|Set-Location:|New-Item:|Cannot find path|The system cannot find the (?:path|file) specified|Access is denied|Access to the path|A subdirectory or file|is not recognized|command not found|: not found/;
const STDERR_GREP_RE = new RegExp(`${STDERR_SHELL_FS_RE.source}|grep:|rg:|git:|error:|Error:|usage:`);
const STDERR_DIFF_RE = new RegExp(`${STDERR_SHELL_FS_RE.source}|diff:|git:|error:|Error:|usage:`);
const STDERR_GIT_BOOLEAN_RE = new RegExp(`${STDERR_SHELL_FS_RE.source}|git:|error:|Error:|usage:`);
const STDERR_OUTDATED_RE = new RegExp(`${STDERR_SHELL_FS_RE.source}|ERR_PNPM|npm ERR!|npm error |error:|Error:`);

function stderrBlocksGrep(stderr: string): boolean { return stderr.length > 0 && STDERR_GREP_RE.test(stderr); }
function stderrBlocksDiff(stderr: string): boolean { return stderr.length > 0 && STDERR_DIFF_RE.test(stderr); }
function stderrBlocksGitBoolean(stderr: string): boolean { return stderr.length > 0 && STDERR_GIT_BOOLEAN_RE.test(stderr); }
function stderrBlocksOutdated(stderr: string): boolean { return stderr.length > 0 && STDERR_OUTDATED_RE.test(stderr); }

const GIT_DIFF_VALUE_FLAGS = new Set([
  '-S', '-G', '-O', '-L', '--output', '--src-prefix', '--dst-prefix', '--line-prefix',
]);

function hasGitSubcommandFlag(
  args: readonly string[],
  startIdx: number,
  matchesFlag: (arg: string) => boolean,
  valueFlags?: ReadonlySet<string>,
): boolean {
  for (let i = startIdx; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (arg === '--') return false;
    if (valueFlags?.has(arg) === true) { i++; continue; }
    if (matchesFlag(arg)) return true;
  }
  return false;
}

const isQuietFlag = (arg: string): boolean => arg === '--quiet' || (arg.startsWith('-') && !arg.startsWith('--') && arg.includes('q'));
const isDiffExitSignalFlag = (arg: string): boolean => arg === '--quiet' || arg === '--exit-code';
const isMergeBaseAncestorFlag = (arg: string): boolean => arg === '--is-ancestor';
const GIT_GREP_EXTRA_VAL_FLAGS = new Set(['-O', '--open-files-in-pager', '--threads', '--max-depth', '--parent-basename']);
const GIT_GREP_VAL_CHARS: ReadonlySet<string> = new Set([...(SHORT_VALUE_CHAR_SET_BY_TOOL.get('grep') ?? []), 'O']);

function hasGrepQuietFlag(args: readonly string[], tool: string, startIdx = 0, isGitGrep = false): boolean {
  const valueFlags = Object.hasOwn(CLI_MANDATORY_VALUE_FLAG_SET_BY_TOOL, tool) ? CLI_MANDATORY_VALUE_FLAG_SET_BY_TOOL[tool] : undefined;
  const valueChars = isGitGrep ? GIT_GREP_VAL_CHARS : SHORT_VALUE_CHAR_SET_BY_TOOL.get(tool);
  for (let i = startIdx; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined || arg === '--') return false;
    if (arg === '--quiet' || arg === '--silent') return true;
    if (valueFlags?.has(arg) === true || (isGitGrep && GIT_GREP_EXTRA_VAL_FLAGS.has(arg))) { i++; continue; }
    if (valueChars === undefined || !arg.startsWith('-') || arg.startsWith('--')) continue;
    const parsed = parseShortOptionCluster(arg, valueChars);
    if (parsed === null) continue;
    if (parsed.terminalChar === 'q' || parsed.prefixFlags.includes('q')) return true;
    if (valueChars.has(parsed.terminalChar) && parsed.attachedValue === undefined) i++;
  }
  return false;
}

function matchesGrep(target: { tool: string; args: string[] } | null): boolean {
  if (target === null) return false;
  if (GREP_BASENAMES.has(target.tool)) return !hasGrepQuietFlag(target.args, target.tool.replace(/\.exe$/, ''));
  if (target.tool !== 'git' && target.tool !== 'git.exe') return false;
  const git = findGitSubcommand(target.args);
  // [INVARIANT]: Quiet grep/rg/git-grep and `git check-ignore -q/--quiet` suppress stdout so exit 1 is the sole boolean channel; never rewrite to 0.
  if (git === null) return false;
  if (git.sub === 'grep') return !hasGrepQuietFlag(target.args, 'grep', git.idx + 1, true);
  return git.sub === 'check-ignore' && !hasGitSubcommandFlag(target.args, git.idx + 1, isQuietFlag);
}

function matchesDiff(target: { tool: string; args: string[] } | null): boolean {
  if (target === null) return false;
  if (DIFF_BASENAMES.has(target.tool)) return true;
  if (target.tool !== 'git' && target.tool !== 'git.exe') return false;
  const git = findGitSubcommand(target.args);
  // [INVARIANT]: `git diff --quiet`/`--exit-code` uses exit 1 as the boolean diff signal; never rewrite to 0.
  return git?.sub === 'diff' && !hasGitSubcommandFlag(target.args, git.idx + 1, isDiffExitSignalFlag, GIT_DIFF_VALUE_FLAGS);
}

function matchesOutdated(target: { tool: string; args: string[] } | null): boolean {
  if (target === null || !OUTDATED_BASENAMES.has(target.tool)) return false;
  const isNpm = target.tool === 'npm' || target.tool === 'npm.cmd' || target.tool === 'npm.exe';
  for (let i = 0; i < target.args.length; i++) {
    const arg = target.args[i];
    if (arg === undefined || arg === '--') return false;
    if (NPM_PNPM_GLOBAL_VALUE_FLAGS.has(arg) || (isNpm && (arg === '-w' || arg === '--workspace'))) {
      i++;
      continue;
    }
    if (arg.startsWith('-')) continue;
    return arg.toLowerCase() === 'outdated';
  }
  return false;
}

export function isGracefulExitAnalysis(analysis: ExitCodeAnalysis): boolean {
  return analysis.isGrepNoMatch || analysis.isGrepMatchesFound || analysis.isDiffFound
    || analysis.isOutdatedInfo || analysis.isLsNoMatch || analysis.isRmNoMatch || analysis.isFindNoMatch;
}

/**
 * [INTENT]: Detect quiet boolean exit-code-1 probes (`rg -q`, `grep -q`, `git grep -q`, `git check-ignore -q`, `git diff --quiet/--exit-code`, `git merge-base --is-ancestor`)
 * that intentionally preserve exit code `1` without error stderr, so telemetry does not log false-positive `EXECUTION_ERROR`s.
 */
export function isQuietBooleanExitCode1(payload: ExecPayload, stderr: string): boolean {
  const target = extractFinalTokensFromPayload(payload);
  if (target === null) return false;
  if (GREP_BASENAMES.has(target.tool)) {
    return hasGrepQuietFlag(target.args, target.tool.replace(/\.exe$/, '')) && !stderrBlocksGrep(stderr);
  }
  if (target.tool !== 'git' && target.tool !== 'git.exe') return false;
  const git = findGitSubcommand(target.args);
  if (git === null) return false;
  if (git.sub === 'grep') return hasGrepQuietFlag(target.args, 'grep', git.idx + 1, true) && !stderrBlocksGitBoolean(stderr);
  if (git.sub === 'check-ignore') return hasGitSubcommandFlag(target.args, git.idx + 1, isQuietFlag) && !stderrBlocksGitBoolean(stderr);
  if (git.sub === 'diff') return hasGitSubcommandFlag(target.args, git.idx + 1, isDiffExitSignalFlag, GIT_DIFF_VALUE_FLAGS) && !stderrBlocksGitBoolean(stderr);
  if (git.sub === 'merge-base') return hasGitSubcommandFlag(target.args, git.idx + 1, isMergeBaseAncestorFlag) && !stderrBlocksGitBoolean(stderr);
  return false;
}

/**
 * [INVARIANT]: Only exit code 1 from non-quiet grep, egrep, rg, git grep, git check-ignore, diff, git diff (without --quiet/--exit-code), and npm/pnpm outdated
 * (excluding error-matching stderr) is a non-match/informational success. Exit codes >= 2 are never rewritten.
 */
export function analyzeExitCode1(
  payload: ExecPayload,
  code: number,
  _stdout: string,
  stderr: string,
): ExitCodeAnalysis {
  if (code !== 1) return { ...NO_HEAL };
  const target = extractFinalTokensFromPayload(payload);
  return {
    isGrepNoMatch: matchesGrep(target) && !stderrBlocksGrep(stderr),
    isGrepMatchesFound: false,
    isDiffFound: matchesDiff(target) && !stderrBlocksDiff(stderr),
    isOutdatedInfo: matchesOutdated(target) && !stderrBlocksOutdated(stderr),
    isLsNoMatch: false,
    isRmNoMatch: false,
    isFindNoMatch: false,
  };
}
