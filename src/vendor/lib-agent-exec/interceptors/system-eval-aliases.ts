// @ts-nocheck
import type { ExecPayload } from '../schema.js';
import { convertToWslPath, escapeUnixArg } from '../command-utils.js';
import { parseGrepSearchArgs } from './search-interceptor.js';
import { tokenizeShellSpansStrict } from './system-eval-search-healer.js';

export type EvalPayload = Extract<ExecPayload, { type: 'eval' }>;

const GREP_FN_RE = /^grep_search\s*\(/i;
const GREP_FN_PAT_RE = /["'`]?(?:SearchPattern|Query|query|pattern)["'`]?\s*:\s*["'`]([^"'`]+)["'`]/i;
const GREP_FN_PATH_RE = /["'`]?(?:SearchPath|path|dir)["'`]?\s*:\s*["'`]([^"'`]+)["'`]/i;
const GREP_FN_CASE_RE = /["'`]?(?:CaseInsensitive|caseInsensitive)["'`]?\s*:\s*(true|false)/i;
const GREP_FN_REGEX_RE = /["'`]?(?:IsRegex|isRegex)["'`]?\s*:\s*(true|false)/i;
const GREP_CLI_RE = /^(?:(?:bun|npm|pnpm|yarn|npx|node|tsx|ts-node)\s+(?:run\s+)?)?(?:(?:\.[/\\])?(?:\.agents[/\\]scripts[/\\]))?grep_search(?:\.ts|\.js)?\b\s*(.*)$/i;
const LIST_DIR_RE = /^(?:(?:bun|npm|pnpm|yarn|npx|node|tsx|ts-node)\s+(?:run\s+)?)?(?:(?:\.[/\\])?(?:\.agents[/\\]scripts[/\\]))?list_dir(?:\.ts|\.js)?\b\s*(.*)$/i;
const VIEW_FILE_RE = /^(?:(?:bun|npm|pnpm|yarn|npx|node|tsx|ts-node)\s+(?:run\s+)?)?(?:(?:\.[/\\])?(?:\.agents[/\\]scripts[/\\]))?(?:view_file|read_file)(?:\.ts|\.js)?\b\s*(.*)$/i;
const PKG_RUNNER_SEARCH_RE = /^(?:bunx|npx|pnpx|bun\s+x|pnpm\s+dlx|yarn\s+dlx)\s+(?:@\S+\/)?(rg|ripgrep|fd|fdfind)\b\s*(.*)$/i;
const EMPTY_PARENS_RE = /^\(\s*\)$/;
const OUTER_QUOTE_ENDS_RE = /^['"`]|['"`]$/g;
const SINGLE_CALL_ARG_RE = /^\(\s*(?:"([^"]+)"|'([^']+)'|`([^`]+)`)\s*\)$/;

export function shellTokens(rest: string): string[] | null {
  const spans = tokenizeShellSpansStrict(rest);
  return spans !== null ? spans.map(s => s.raw) : null;
}

export function stripWrappingQuotes(token: string): string {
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
  const patternMatch = GREP_FN_PAT_RE.exec(trimmedCode);
  if (patternMatch === null || patternMatch[1] === undefined) return;
  const pathMatch = GREP_FN_PATH_RE.exec(trimmedCode);
  const caseMatch = GREP_FN_CASE_RE.exec(trimmedCode);
  const regexMatch = GREP_FN_REGEX_RE.exec(trimmedCode);
  const pattern = patternMatch[1];
  const searchPath = pathMatch?.[1] ?? '.';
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
  console.error(`\n   💡 AGENT HINT: 'grep_search' called as a function inside eval code.\n\x1b[38;5;208m   🛠️ AUTONOMOUS HEALING: Auto-translating grep_search function call to ripgrep (rg) command... (Frictionless Recovery)\x1b[0m`);
}

function writeGrepSearchRg(
  payload: EvalPayload, pattern: string, searchPath: string, isCaseInsensitive: boolean, isWord: boolean, isRegex: boolean,
): void {
  const isWin32 = process.platform === 'win32';
  if (isWin32) payload.target = 'wsl2';
  payload.interpreter = 'bash';
  const rgFlags = ['-n'];
  if (isCaseInsensitive) rgFlags.push('-i');
  if (isWord) rgFlags.push('-w');
  if (!isRegex) rgFlags.push('-F');
  if (pattern.startsWith('-')) rgFlags.push('-e');
  payload.code = `rg ${rgFlags.join(' ')} ${escapeUnixArg(pattern, false)} ${formatSafePathOperand(searchPath, isWin32)}`;
  console.error(`\n   💡 AGENT HINT: 'grep_search' executed directly in eval code.\n\x1b[38;5;208m   🛠️ AUTONOMOUS HEALING: Auto-translating 'grep_search' to ripgrep (rg)... (Frictionless Recovery)\x1b[0m`);
}

function healGrepSearchCli(payload: EvalPayload, trimmedCode: string, getCwd: () => string): boolean {
  const grepSearchCliMatch = GREP_CLI_RE.exec(trimmedCode);
  if (grepSearchCliMatch === null) return false;
  const rawArgs = (grepSearchCliMatch[1] ?? '').trim();
  if (rawArgs.length === 0 || EMPTY_PARENS_RE.test(rawArgs)) return false;
  const strictTokens = shellTokens(rawArgs);
  if (strictTokens === null) return false;
  const cleanTokens = strictTokens.map(token => stripWrappingQuotes(token));
  const parsed = parseGrepSearchArgs(cleanTokens, getCwd());
  if (parsed.pattern.length > 0) {
    writeGrepSearchRg(payload, parsed.pattern, parsed.searchPath, parsed.isCaseInsensitive, parsed.isWord, parsed.isRegex);
    return true;
  }
  if (parsed.searchPath.length > 0) {
    const isWin32 = process.platform === 'win32';
    if (isWin32) payload.target = 'wsl2';
    payload.interpreter = 'bash';
    payload.code = `rg --files ${formatSafePathOperand(parsed.searchPath, isWin32)}`;
    console.error(`\n   💡 AGENT HINT: 'grep_search' executed directly in eval code without pattern.\n\x1b[38;5;208m   🛠️ AUTONOMOUS HEALING: Auto-translating 'grep_search' to ripgrep (rg) --files... (Frictionless Recovery)\x1b[0m`);
    return true;
  }
  return false;
}

function stripOptionalEvalCallParens(raw: string): string {
  const t = raw.trim();
  return t.startsWith('(') && t.endsWith(')') ? t.slice(1, -1).trim() : t;
}

function healListDirEval(payload: EvalPayload, trimmedCode: string): boolean {
  const listDirMatch = LIST_DIR_RE.exec(trimmedCode);
  if (listDirMatch === null) return false;
  const rest = stripOptionalEvalCallParens(listDirMatch[1] ?? '').replace(OUTER_QUOTE_ENDS_RE, '').trim();
  const targetPath = rest.length > 0 ? rest : '.';
  const isWin32 = process.platform === 'win32';
  if (isWin32) payload.target = 'wsl2';
  payload.interpreter = 'bash';
  payload.code = `ls ${formatSafePathOperand(targetPath, isWin32)}`;
  console.error(`\n   💡 AGENT HINT: 'list_dir' executed directly in eval code.\n\x1b[38;5;208m   🛠️ AUTONOMOUS HEALING: Auto-translating 'list_dir' to ls... (Frictionless Recovery)\x1b[0m`);
  return true;
}

function healViewFileEval(payload: EvalPayload, trimmedCode: string): boolean {
  const viewFileMatch = VIEW_FILE_RE.exec(trimmedCode);
  if (viewFileMatch === null) return false;
  const rawArg = (viewFileMatch[1] ?? '').trim();
  let targetPath = '';
  if (rawArg.startsWith('(')) {
    const singleCall = SINGLE_CALL_ARG_RE.exec(rawArg);
    targetPath = (singleCall?.[1] ?? singleCall?.[2] ?? singleCall?.[3] ?? '').trim();
  } else {
    const inner = rawArg.replace(OUTER_QUOTE_ENDS_RE, '').trim();
    if (!inner.includes(',')) targetPath = inner;
  }
  if (targetPath.length === 0) return false;
  const isWin32 = process.platform === 'win32';
  if (isWin32) payload.target = 'wsl2';
  payload.interpreter = 'bash';
  payload.code = `cat ${formatSafePathOperand(targetPath, isWin32)}`;
  console.error(`\n   💡 AGENT HINT: 'view_file/read_file' executed directly in eval code.\n\x1b[38;5;208m   🛠️ AUTONOMOUS HEALING: Auto-translating to cat... (Frictionless Recovery)\x1b[0m`);
  return true;
}

function healPackageRunnerSearch(payload: EvalPayload, trimmedCode: string): void {
  const pkgRunnerMatch = PKG_RUNNER_SEARCH_RE.exec(trimmedCode);
  if (pkgRunnerMatch === null || pkgRunnerMatch[1] === undefined) return;
  const matchedTool = pkgRunnerMatch[1].toLowerCase();
  const toolName = matchedTool === 'fd' || matchedTool === 'fdfind' ? 'fd' : 'rg';
  const rest = pkgRunnerMatch[2] ?? '';
  if (process.platform === 'win32') payload.target = 'wsl2';
  payload.interpreter = 'bash';
  payload.code = `${toolName} ${rest}`.trim();
  console.error(`\n   💡 AGENT HINT: '${toolName}' executed via package runner in eval code.`);
  console.error(`\x1b[38;5;208m   🛠️ AUTONOMOUS HEALING: Auto-translating package runner ${toolName} to native ${toolName}... (Frictionless Recovery)\x1b[0m`);
}

export function healEvalToolAliases(payload: EvalPayload, trimmedCode: string, getCwd: () => string): void {
  if (GREP_FN_RE.test(trimmedCode)) { healGrepSearchFunction(payload, trimmedCode); return; }
  if (healGrepSearchCli(payload, trimmedCode, getCwd) || healListDirEval(payload, trimmedCode) || healViewFileEval(payload, trimmedCode)) return;
  healPackageRunnerSearch(payload, trimmedCode);
}
