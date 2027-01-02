// @ts-nocheck
import {
  PM_EVAL_WRAPPER_BASES,
  PNPM_SHELL_MODE_FLAGS,
  guardPmCallFlagValues,
  guardPmSegmentCallAndShellMode,
  guardPnpmShellModeSlice,
  guardRestToolSegments,
  guardShellBodySearchExecFlags,
  hasSplitIdentifierToken,
  hasSubstAbutOrLineCont,
} from './system-eval-search-guards.js';
export {
  PM_EVAL_WRAPPER_BASES,
  PNPM_SHELL_MODE_FLAGS,
  guardPmCallFlagValues,
  guardPmSegmentCallAndShellMode,
  guardPnpmShellModeSlice,
  guardShellBodySearchExecFlags,
  hasSplitIdentifierToken,
  hasSubstAbutOrLineCont,
};
import { type ExecPayload } from '../schema.js';
import { convertToWslPath, escapeUnixArg } from '../command-utils.js';
import { splitFirstShellSegment } from './utils.js';
import { parseGrepSearchArgs } from './grep-arg-parser.js';
import { shellTokens } from './system-eval-search-healer.js';
import { ANSI_RESET, ANSI_WARN } from '../ansi.js';

export { shellTokens };

export type EvalPayload = Extract<ExecPayload, { type: 'eval' }>;

const GREP_FN_RE = /^grep_search\s*\(/i;
const GREP_FN_CASE_RE = /["'`]?(?:CaseInsensitive|caseInsensitive)["'`]?\s*:\s*(true|false)/i;
const GREP_FN_REGEX_RE = /["'`]?(?:IsRegex|isRegex)["'`]?\s*:\s*(true|false)/i;
const GREP_CLI_RE = /^(?:(?:bun|npm|pnpm|yarn|npx|node|tsx|ts-node)\s+(?:run\s+)?)?(?:(?:\.[/\\])?(?:\.agents[/\\]scripts[/\\]))?grep_search(?:\.ts|\.js)?\b\s*(.*)$/i;
const LIST_DIR_RE = /^(?:(?:bun|npm|pnpm|yarn|npx|node|tsx|ts-node)\s+(?:run\s+)?)?(?:(?:\.[/\\])?(?:\.agents[/\\]scripts[/\\]))?list_dir(?:\.ts|\.js)?\b\s*(.*)$/i;
const VIEW_FILE_RE = /^(?:(?:bun|npm|pnpm|yarn|npx|node|tsx|ts-node)\s+(?:run\s+)?)?(?:(?:\.[/\\])?(?:\.agents[/\\]scripts[/\\]))?(?:view_file|read_file)(?:\.ts|\.js)?\b\s*(.*)$/i;
const PKG_RUNNER_SEARCH_RE = /^(?:bunx|npx|pnpx|bun\s+x|pnpm\s+dlx|yarn\s+dlx)\s+(?:@[^\s/]+\/)?(rg|ripgrep|fd|fdfind)(?:@\S+)?(?=\s|$)\s*(.*)$/i;
const EMPTY_PARENS_RE = /^\(\s*\)$/;
const SINGLE_CALL_ARG_RE = /^\(\s*(?:"((?:\\.|[^"\\])+)"|'((?:\\.|[^'\\])+)'|`((?:\\.|[^`\\])+)`)?\s*\)$/;

const GREP_FN_PAT_KEY_RE = /["'`]?(?:SearchPattern|Query|query|pattern)["'`]?\s*:\s*(["'`])/i;
const GREP_FN_PATH_KEY_RE = /["'`]?(?:SearchPath|path|dir)["'`]?\s*:\s*(["'`])/i;

function extractQuotedObjectField(source: string, keyRe: RegExp): string | undefined {
  const m = keyRe.exec(source);
  const quote = m?.[1];
  if (m === null || quote === undefined) return undefined;
  let out = '';
  for (let i = m.index + m[0].length; i < source.length; i++) {
    const ch = source[i];
    if (ch === '\\' && i + 1 < source.length) {
      out += source[++i] ?? '';
      continue;
    }
    if (ch === quote) return out;
    out += ch ?? '';
  }
  return undefined;
}

export function stripWrappingQuotes(token: string): string {
  if (token.length < 2) return token;
  const wrapped = (token.startsWith('"') && token.endsWith('"'))
    || (token.startsWith("'") && token.endsWith("'"))
    || (token.startsWith('`') && token.endsWith('`'));
  return wrapped ? token.slice(1, -1) : token;
}

function formatSafePathOperand(rawPath: string, isWin32: boolean): string {
  const resolved = isWin32 ? convertToWslPath(rawPath) : rawPath;
  const escaped = escapeUnixArg(resolved, false);
  return resolved.startsWith('-') ? `-- ${escaped}` : escaped;
}

function healGrepSearchFunction(payload: EvalPayload, trimmedCode: string): void {
  const pattern = extractQuotedObjectField(trimmedCode, GREP_FN_PAT_KEY_RE);
  if (pattern === undefined || pattern.length === 0) return;
  const searchPath = extractQuotedObjectField(trimmedCode, GREP_FN_PATH_KEY_RE) ?? '.';
  const caseMatch = GREP_FN_CASE_RE.exec(trimmedCode);
  const regexMatch = GREP_FN_REGEX_RE.exec(trimmedCode);
  const isCaseInsensitive = caseMatch?.[1]?.toLowerCase() === 'true';
  const isRegex = regexMatch?.[1]?.toLowerCase() === 'true';
  const flags = ['-n'];
  if (isCaseInsensitive) flags.push('-i');
  if (!isRegex) flags.push('-F');
  if (pattern.startsWith('-')) flags.push('-e');
  const isWin32 = process.platform === 'win32';
  if (isWin32) payload.target = 'wsl2';
  payload.interpreter = 'bash';
  payload.code = `rg ${flags.join(' ')} ${escapeUnixArg(pattern, false)} ${formatSafePathOperand(searchPath, isWin32)}`;
  console.error(`\n${ANSI_WARN}   💡 AGENT HINT: 'grep_search' called as a function inside eval code.\n   🛠️ AUTONOMOUS HEALING: Auto-translating grep_search function call to ripgrep (rg) command... (Frictionless Recovery)${ANSI_RESET}`);
}

function writeGrepSearchRg(
  payload: EvalPayload, pattern: string, searchPath: string, isCaseInsensitive: boolean, isWord: boolean, isRegex: boolean, remainder = '',
): void {
  const isWin32 = process.platform === 'win32';
  if (isWin32) payload.target = 'wsl2';
  payload.interpreter = 'bash';
  const rgFlags = ['-n'];
  if (isCaseInsensitive) rgFlags.push('-i');
  if (isWord) rgFlags.push('-w');
  if (!isRegex) rgFlags.push('-F');
  if (pattern.startsWith('-')) rgFlags.push('-e');
  payload.code = `rg ${rgFlags.join(' ')} ${escapeUnixArg(pattern, false)} ${formatSafePathOperand(searchPath, isWin32)}${remainder}`;
  console.error(`\n${ANSI_WARN}   💡 AGENT HINT: 'grep_search' executed directly in eval code.\n   🛠️ AUTONOMOUS HEALING: Auto-translating 'grep_search' to ripgrep (rg)... (Frictionless Recovery)${ANSI_RESET}`);
}

function healGrepSearchCli(payload: EvalPayload, seg: { firstSegment: string; remainder: string }, getCwd: () => string): boolean {
  const grepSearchCliMatch = GREP_CLI_RE.exec(seg.firstSegment);
  if (grepSearchCliMatch === null) return false;
  const rawArgs = (grepSearchCliMatch[1] ?? '').trim();
  if (rawArgs.length === 0 || EMPTY_PARENS_RE.test(rawArgs)) return false;
  const strictTokens = shellTokens(rawArgs);
  if (strictTokens === null) return false;
  const cleanTokens = strictTokens.map(token => stripWrappingQuotes(token));
  const parsed = parseGrepSearchArgs(cleanTokens, getCwd());
  if (parsed.pattern.length > 0) {
    writeGrepSearchRg(payload, parsed.pattern, parsed.searchPath, parsed.isCaseInsensitive, parsed.isWord, parsed.isRegex, seg.remainder);
    return true;
  }
  if (parsed.searchPath.length > 0) {
    const isWin32 = process.platform === 'win32';
    if (isWin32) payload.target = 'wsl2';
    payload.interpreter = 'bash';
    payload.code = `rg --files ${formatSafePathOperand(parsed.searchPath, isWin32)}${seg.remainder}`;
    console.error(`\n${ANSI_WARN}   💡 AGENT HINT: 'grep_search' executed directly in eval code without pattern.\n   🛠️ AUTONOMOUS HEALING: Auto-translating 'grep_search' to ripgrep (rg) --files... (Frictionless Recovery)${ANSI_RESET}`);
    return true;
  }
  return false;
}

function healListDirEval(payload: EvalPayload, seg: { firstSegment: string; remainder: string }): boolean {
  const listDirMatch = LIST_DIR_RE.exec(seg.firstSegment);
  if (listDirMatch === null) return false;
  const rawArg = (listDirMatch[1] ?? '').trim();
  let targetPath: string;
  if (rawArg.startsWith('(')) {
    if (EMPTY_PARENS_RE.test(rawArg)) {
      targetPath = '.';
    } else {
      const singleCall = SINGLE_CALL_ARG_RE.exec(rawArg);
      targetPath = (singleCall?.[1] ?? singleCall?.[2] ?? singleCall?.[3] ?? '').trim();
      if (targetPath.length === 0) return false;
    }
  } else {
    const inner = stripWrappingQuotes(rawArg).trim();
    if (inner.includes(',')) return false;
    targetPath = inner.length > 0 ? inner : '.';
  }
  const isWin32 = process.platform === 'win32';
  if (isWin32) payload.target = 'wsl2';
  payload.interpreter = 'bash';
  payload.code = `ls ${formatSafePathOperand(targetPath, isWin32)}${seg.remainder}`;
  console.error(`\n${ANSI_WARN}   💡 AGENT HINT: 'list_dir' executed directly in eval code.\n   🛠️ AUTONOMOUS HEALING: Auto-translating 'list_dir' to ls... (Frictionless Recovery)${ANSI_RESET}`);
  return true;
}

function healViewFileEval(payload: EvalPayload, seg: { firstSegment: string; remainder: string }): boolean {
  const viewFileMatch = VIEW_FILE_RE.exec(seg.firstSegment);
  if (viewFileMatch === null) return false;
  const rawArg = (viewFileMatch[1] ?? '').trim();
  let targetPath = '';
  if (rawArg.startsWith('(')) {
    const singleCall = SINGLE_CALL_ARG_RE.exec(rawArg);
    targetPath = (singleCall?.[1] ?? singleCall?.[2] ?? singleCall?.[3] ?? '').trim();
  } else {
    const inner = stripWrappingQuotes(rawArg).trim();
    if (!inner.includes(',')) targetPath = inner;
  }
  if (targetPath.length === 0) return false;
  const isWin32 = process.platform === 'win32';
  if (isWin32) payload.target = 'wsl2';
  payload.interpreter = 'bash';
  payload.code = `cat ${formatSafePathOperand(targetPath, isWin32)}${seg.remainder}`;
  console.error(`\n${ANSI_WARN}   💡 AGENT HINT: 'view_file/read_file' executed directly in eval code.\n   🛠️ AUTONOMOUS HEALING: Auto-translating to cat... (Frictionless Recovery)${ANSI_RESET}`);
  return true;
}

function healPackageRunnerSearch(payload: EvalPayload, trimmedCode: string): void {
  const pkgRunnerMatch = PKG_RUNNER_SEARCH_RE.exec(trimmedCode);
  if (pkgRunnerMatch === null || pkgRunnerMatch[1] === undefined) return;
  const matchedTool = pkgRunnerMatch[1].toLowerCase();
  const toolName = matchedTool === 'fd' || matchedTool === 'fdfind' ? 'fd' : 'rg';
  const rest = pkgRunnerMatch[2] ?? '';
  guardRestToolSegments(toolName, rest);
  if (process.platform === 'win32') payload.target = 'wsl2';
  payload.interpreter = 'bash';
  payload.code = `${toolName} ${rest}`.trim();
  console.error(`\n${ANSI_WARN}   💡 AGENT HINT: '${toolName}' executed via package runner in eval code.${ANSI_RESET}`);
  console.error(`${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Auto-translating package runner ${toolName} to native ${toolName}... (Frictionless Recovery)${ANSI_RESET}`);
}

// [SIDE-EFFECT]: Rewrites eval tool aliases (`payload.target`, `payload.interpreter`, `payload.code`), logs stderr hints, and may exit on unsafe `fd`/`rg` exec flags.
export function healEvalToolAliases(payload: EvalPayload, trimmedCode: string, getCwd: () => string): void {
  if (GREP_FN_RE.test(trimmedCode)) { healGrepSearchFunction(payload, trimmedCode); return; }
  const seg = splitFirstShellSegment(trimmedCode);
  if (healGrepSearchCli(payload, seg, getCwd) || healListDirEval(payload, seg) || healViewFileEval(payload, seg)) return;
  healPackageRunnerSearch(payload, trimmedCode);
}
