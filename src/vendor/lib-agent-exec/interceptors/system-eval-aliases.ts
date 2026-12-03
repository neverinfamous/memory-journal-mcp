// @ts-nocheck
import { parseShortOptionCluster } from '../argv/argv-scanner.js';
import { type ExecPayload } from '../schema.js';
import { convertToWslPath, escapeUnixArg } from '../command-utils.js';
import { type ShellProgramIR, parseShellProgram } from '../shell-ir/shell-parser.js';
import { parseGrepSearchArgs } from './grep-arg-parser.js';
import { assertNoUnsafeFdExecFlags, normalizeSearchPackageSpec } from './package-manager-tool-rewrites.js';
import { assertNoUnsafeRipgrepExecFlags, unwrapShellSegmentTokens } from './ripgrep-interceptor.js';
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
const PKG_RUNNER_SEARCH_RE = /^(?:bunx|npx|pnpx|bun\s+x|pnpm\s+dlx|yarn\s+dlx)\s+(?:@[^\s/]+\/)?(rg|ripgrep|fd|fdfind)(?:@\S+)?(?=\s|$)\s*(.*)$/i;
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

export const PM_EVAL_WRAPPER_BASES: ReadonlySet<string> = new Set(['npx', 'pnpx', 'bunx', 'yarn', 'pnpm', 'npm', 'bun']);
export const PNPM_SHELL_MODE_FLAGS: ReadonlySet<string> = new Set(['-c', '-s', '--shell-mode', '--shell-mode=true']);

function isPnpmShellModeFlag(a: string): boolean {
  return PNPM_SHELL_MODE_FLAGS.has(a);
}

const PM_SHORT_P_SET: ReadonlySet<string> = new Set(['p']);
const PM_SHORT_CALL_OR_PKG_SET: ReadonlySet<string> = new Set(['c', 'p']);

function isShortPkgConsumingNext(arg: string): boolean {
  const cluster = parseShortOptionCluster(arg, PM_SHORT_P_SET);
  return cluster !== null && cluster.terminalChar === 'p' && cluster.attachedValue === undefined;
}

function isShortCallOrPkgConsumingNext(arg: string): boolean {
  const cluster = parseShortOptionCluster(arg, PM_SHORT_CALL_OR_PKG_SET);
  return cluster !== null && (cluster.terminalChar === 'p' || cluster.terminalChar === 'c') && cluster.attachedValue === undefined;
}

function findPmFlagScanEnd(args: readonly string[], startIdx: number): number {
  for (let i = Math.max(0, startIdx); i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') return i;
    if (PM_CALL_SKIP_VALUE_FLAGS.has(a) || a === '-c' || a === '--call' || isShortCallOrPkgConsumingNext(a)) {
      i++;
      continue;
    }
    if (a.startsWith('-')) continue;
    return i;
  }
  return args.length;
}

function findPmExecSubcommandIndex(args: readonly string[], allowX: boolean): number {
  const idx = findPmFlagScanEnd(args, 0);
  if (idx >= args.length) return -1;
  const low = (args[idx] ?? '').toLowerCase();
  return low === 'exec' || (allowX && low === 'x') ? idx : -1;
}

function findPnpmDelegateSubcommand(args: readonly string[]): { subIdx: number; preShellMode: boolean } {
  let preShellMode = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    if (a === '--shell-mode' || a === '--shell-mode=true') { preShellMode = true; continue; }
    if (a === '--config' || PM_CALL_SKIP_VALUE_FLAGS.has(a) || isShortPkgConsumingNext(a)) {
      i++;
      continue;
    }
    if (a.startsWith('-')) continue;
    const low = a.toLowerCase();
    return low === 'exec' || low === 'dlx' ? { subIdx: i, preShellMode } : { subIdx: -1, preShellMode: false };
  }
  return { subIdx: -1, preShellMode: false };
}

function scanPnpmShellModeArgs(args: readonly string[], startIdx: number, preShellMode: boolean, isPwsh: boolean, depth: number): void {
  let shellMode = preShellMode;
  for (let i = Math.max(0, startIdx); i < args.length; i++) {
    const a = args[i];
    if (a === undefined) continue;
    if (a === '--') {
      if (shellMode && i + 1 < args.length) guardShellBodySearchExecFlags(args.slice(i + 1).join(' '), undefined, isPwsh, depth);
      return;
    }
    if (isPnpmShellModeFlag(a)) { shellMode = true; continue; }
    if (a === '--config' || PM_CALL_SKIP_VALUE_FLAGS.has(a) || isShortPkgConsumingNext(a)) {
      i++;
      continue;
    }
    if (a.startsWith('-')) continue;
    if (shellMode) guardShellBodySearchExecFlags(args.slice(i).join(' '), undefined, isPwsh, depth);
    return;
  }
}

export function guardPmSegmentCallAndShellMode(base: string, args: readonly string[], isPwsh: boolean, depth: number): void {
  if (base === 'npx' || base === 'bunx') {
    guardPmCallFlagValues(args, 0, findPmFlagScanEnd(args, 0), true, depth);
    return;
  }
  if (base === 'pnpx') {
    scanPnpmShellModeArgs(args, 0, false, isPwsh, depth);
    return;
  }
  if (base === 'npm') {
    const subIdx = findPmExecSubcommandIndex(args, true);
    if (subIdx === -1) return;
    guardPmCallFlagValues(args, 0, subIdx, true, depth);
    guardPmCallFlagValues(args, subIdx + 1, findPmFlagScanEnd(args, subIdx + 1), true, depth);
    return;
  }
  if (base !== 'pnpm') return;
  const { subIdx, preShellMode } = findPnpmDelegateSubcommand(args);
  if (subIdx !== -1) scanPnpmShellModeArgs(args, subIdx + 1, preShellMode, isPwsh, depth);
}

function checkSegmentTokensSearchExecFlags(argv: readonly string[], isPwsh = false, depth = 0): void {
  if (depth >= 4 || argv.length === 0) return;
  const prePm = unwrapShellSegmentTokens(argv, isPwsh, false);
  if (prePm === null) return;
  const isPm = PM_EVAL_WRAPPER_BASES.has(prePm.base);
  if (depth < 3 && isPm) guardPmSegmentCallAndShellMode(prePm.base, prePm.args, isPwsh, depth + 1);
  const unwrapped = isPm ? unwrapShellSegmentTokens(argv, isPwsh, true) : prePm;
  if (unwrapped === null) return;
  const searchTool = normalizeSearchPackageSpec(unwrapped.base);
  if (searchTool === 'fd' || searchTool === 'fdfind') {
    assertNoUnsafeFdExecFlags(unwrapped.args);
  } else if (searchTool === 'rg' || searchTool === 'ripgrep') {
    assertNoUnsafeRipgrepExecFlags(unwrapped.args);
  } else if (depth < 3 && unwrapped.args.length === 0 && (unwrapped.base.includes(' ') || unwrapped.base.includes('\t'))) {
    guardShellBodySearchExecFlags(unwrapped.base, undefined, isPwsh, depth + 1);
  }
}

function guardRestToolSegments(toolName: 'fd' | 'rg', rest: string): void {
  const ir = parseShellProgram(`${toolName} ${rest}`, 'posix');
  for (let i = 0; i < ir.segments.length; i++) {
    const seg = ir.segments[i];
    if (seg === undefined) continue;
    if (i === 0 && seg.argv[0] === toolName) {
      const toolArgs = seg.argv.slice(1);
      if (toolName === 'fd') assertNoUnsafeFdExecFlags(toolArgs);
      else assertNoUnsafeRipgrepExecFlags(toolArgs);
      continue;
    }
    checkSegmentTokensSearchExecFlags(seg.argv);
  }
  for (const nested of ir.nestedSources) {
    if (nested.kind !== 'heredoc') guardShellBodySearchExecFlags(nested.code, undefined, false, 1);
  }
}

const SHELL_SEARCH_EXEC_FAST_RE = /\b(?:fd|fdfind|rg|ripgrep)\b/i;

/** [INTENT]: Scan shell eval segments for fd (-x/-X/--exec) and rg (--pre/--hostname-bin) external command flags. */
export function guardShellBodySearchExecFlags(
  code: string,
  _spans?: readonly { start: number; end: number }[],
  isPwsh = false,
  depth = 0,
  irOrProvider?: ShellProgramIR | (() => ShellProgramIR),
): void {
  if (depth >= 4 || (!SHELL_SEARCH_EXEC_FAST_RE.test(code) && !code.includes('\\') && !code.includes('$') && !code.includes('`') && !code.includes("'") && !code.includes('"'))) return;
  const ir = typeof irOrProvider === 'function'
    ? irOrProvider()
    : (irOrProvider ?? parseShellProgram(code, isPwsh ? 'pwsh' : 'posix'));
  if (!SHELL_SEARCH_EXEC_FAST_RE.test(ir.normalizedBody) && !code.includes("$'") && !code.includes('$"') && !ir.normalizedBody.includes('\\') && !ir.normalizedBody.includes("'") && !ir.normalizedBody.includes('"') && (!isPwsh || !ir.normalizedBody.includes('`'))) return;
  for (const seg of ir.segments) {
    checkSegmentTokensSearchExecFlags(seg.argv, isPwsh, depth);
  }
  for (const nested of ir.nestedSources) {
    if (nested.kind !== 'heredoc') {
      guardShellBodySearchExecFlags(nested.code, undefined, nested.dialect === 'pwsh', depth + 1);
    }
  }
}

const PM_CALL_SKIP_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-p', '--package', '--prefix', '--dir', '-C', '--cwd', '--userconfig',
  '--cache', '--registry', '--workspace', '-w', '--filter', '-F',
]);

/** [INTENT]: Inspect npx/npm-exec `-c`/`--call` shell operand strings for unsafe search exec flags before skipping them. */
export function guardPmCallFlagValues(args: readonly string[], startIdx: number, endIdx = args.length, allowShortC = true, depth = 0): void {
  const limit = Math.min(endIdx, args.length);
  for (let i = Math.max(0, startIdx); i < limit; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    if (PM_CALL_SKIP_VALUE_FLAGS.has(a)) { i++; continue; }
    if (a === '--call') {
      const val = args[i + 1];
      if (val !== undefined) guardShellBodySearchExecFlags(val, undefined, false, depth);
      i++;
      continue;
    }
    if (a.startsWith('--call=')) { guardShellBodySearchExecFlags(a.slice('--call='.length), undefined, false, depth); continue; }
    const cluster = parseShortOptionCluster(a, allowShortC ? PM_SHORT_CALL_OR_PKG_SET : PM_SHORT_P_SET);
    if (cluster === null) continue;
    if (cluster.terminalChar === 'p') {
      if (cluster.attachedValue === undefined) i++;
      continue;
    }
    if (cluster.terminalChar === 'c' && allowShortC) {
      if (cluster.attachedValue !== undefined) {
        const inlineVal = cluster.attachedValue.startsWith('=') ? cluster.attachedValue.slice(1) : cluster.attachedValue;
        guardShellBodySearchExecFlags(inlineVal, undefined, false, depth);
      } else {
        const val = args[i + 1];
        if (val !== undefined) guardShellBodySearchExecFlags(val, undefined, false, depth);
        i++;
      }
    }
  }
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
  console.error(`\n   💡 AGENT HINT: '${toolName}' executed via package runner in eval code.`);
  console.error(`\x1b[38;5;208m   🛠️ AUTONOMOUS HEALING: Auto-translating package runner ${toolName} to native ${toolName}... (Frictionless Recovery)\x1b[0m`);
}

export function healEvalToolAliases(payload: EvalPayload, trimmedCode: string, getCwd: () => string): void {
  if (GREP_FN_RE.test(trimmedCode)) { healGrepSearchFunction(payload, trimmedCode); return; }
  if (healGrepSearchCli(payload, trimmedCode, getCwd) || healListDirEval(payload, trimmedCode) || healViewFileEval(payload, trimmedCode)) return;
  healPackageRunnerSearch(payload, trimmedCode);
}
