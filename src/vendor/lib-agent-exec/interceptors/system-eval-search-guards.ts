// @ts-nocheck
import { parseShortOptionCluster } from '../argv/argv-scanner.js';
import { PM_SHORT_BOOL_CHARS, PM_WRAPPER_BASES, getPmShortValueChars, isPmCommonValueFlag } from '../argv/tool-specs.js';
import { type ShellProgramIR, normalizePosixParamExpansions, parseShellProgram } from '../shell-ir/shell-parser.js';
import { stripPosixLineContinuations, stripPwshLineContinuations } from '../shell-ir/shell-heredoc.js';
import { stripPwshNonDelimBacktickEscapes } from '../shell-ir/shell-subst.js';
import { assertNoUnsafeFdExecFlags, normalizeSearchPackageSpec } from './package-manager-tool-rewrites.js';
import { assertNoUnsafeRipgrepExecFlags, unwrapShellSegmentTokens } from './ripgrep-interceptor.js';

export const PM_EVAL_WRAPPER_BASES: ReadonlySet<string> = PM_WRAPPER_BASES;
export const PNPM_SHELL_MODE_FLAGS: ReadonlySet<string> = new Set(['-c', '-s', '--shell-mode', '--shell-mode=true']);
const SHELL_QUOTE_NEEDED_RE = /[\s'"]/;

// [INVARIANT]: Always scan raw space-joined shell body first so separate operators (`&&`, `;`, `|`) and substitutions stay visible, then re-scan with single-quoted tokens when `length > 1` and any token contains whitespace/quotes.
export function guardPnpmShellModeSlice(shellSlice: readonly string[], isPwsh = false, depth = 0): void {
  if (shellSlice.length === 0) return;
  guardShellBodySearchExecFlags(shellSlice.join(' '), isPwsh, depth);
  if (shellSlice.length > 1 && shellSlice.some((t) => SHELL_QUOTE_NEEDED_RE.test(t))) {
    guardShellBodySearchExecFlags(
      shellSlice.map((t) => (SHELL_QUOTE_NEEDED_RE.test(t) ? `'${t.replaceAll("'", isPwsh ? "''" : "'\\''")}'` : t)).join(' '),
      isPwsh,
      depth,
    );
  }
}

function isPnpmShellModeFlag(a: string): boolean {
  return PNPM_SHELL_MODE_FLAGS.has(a);
}

function isPmFlagConsumingNext(base: string, arg: string, allowCallFlags: boolean): boolean {
  const eqIdx = arg.indexOf('=');
  const flagKey = eqIdx === -1 ? arg : arg.slice(0, eqIdx);
  if (isPmCommonValueFlag(base, flagKey) && eqIdx === -1) return true;
  if (allowCallFlags && (arg === '-c' || arg === '--call')) return true;
  if (arg.startsWith('--')) return false;
  const shortValChars = getPmShortValueChars(base);
  const cluster = parseShortOptionCluster(arg, shortValChars, PM_SHORT_BOOL_CHARS);
  return cluster !== null
    && shortValChars.has(cluster.terminalChar)
    && cluster.attachedValue === undefined
    && (allowCallFlags || cluster.terminalChar !== 'c');
}

function findPmFlagScanEnd(base: string, args: readonly string[], startIdx: number, allowCallFlags: boolean): number {
  for (let i = Math.max(0, startIdx); i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') return i;
    if (isPmFlagConsumingNext(base, a, allowCallFlags)) {
      i++;
      continue;
    }
    if (a.startsWith('-')) continue;
    return i;
  }
  return args.length;
}

function findPmExecSubcommandIndex(base: string, args: readonly string[], allowX: boolean): number {
  const idx = findPmFlagScanEnd(base, args, 0, true);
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
    if (isPmFlagConsumingNext('pnpm', a, false)) {
      i++;
      continue;
    }
    if (a.startsWith('-')) continue;
    const low = a.toLowerCase();
    return low === 'exec' || low === 'dlx' ? { subIdx: i, preShellMode } : { subIdx: -1, preShellMode: false };
  }
  return { subIdx: -1, preShellMode: false };
}

function scanPnpmShellModeArgs(base: string, args: readonly string[], startIdx: number, preShellMode: boolean, isPwsh: boolean, depth: number): void {
  let shellMode = preShellMode;
  for (let i = Math.max(0, startIdx); i < args.length; i++) {
    const a = args[i];
    if (a === undefined) continue;
    if (a === '--') {
      if (shellMode && i + 1 < args.length) guardPnpmShellModeSlice(args.slice(i + 1), isPwsh, depth);
      return;
    }
    if (isPnpmShellModeFlag(a)) { shellMode = true; continue; }
    if (isPmFlagConsumingNext(base, a, false)) {
      i++;
      continue;
    }
    if (a.startsWith('-')) continue;
    if (shellMode) guardPnpmShellModeSlice(args.slice(i), isPwsh, depth);
    return;
  }
}

export function guardPmSegmentCallAndShellMode(base: string, args: readonly string[], isPwsh: boolean, depth: number): void {
  if (base === 'npx' || base === 'bunx') {
    guardPmCallFlagValues(args, 0, findPmFlagScanEnd(base, args, 0, true), true, depth, base);
    return;
  }
  if (base === 'pnpx') {
    scanPnpmShellModeArgs(base, args, 0, false, isPwsh, depth);
    return;
  }
  if (base === 'npm') {
    const subIdx = findPmExecSubcommandIndex(base, args, true);
    if (subIdx === -1) return;
    guardPmCallFlagValues(args, 0, subIdx, true, depth, base);
    guardPmCallFlagValues(args, subIdx + 1, findPmFlagScanEnd(base, args, subIdx + 1, true), true, depth, base);
    return;
  }
  if (base !== 'pnpm') return;
  const { subIdx, preShellMode } = findPnpmDelegateSubcommand(args);
  if (subIdx !== -1) scanPnpmShellModeArgs(base, args, subIdx + 1, preShellMode, isPwsh, depth);
}

function checkSegmentTokensSearchExecFlags(argv: readonly string[], isPwsh = false, depth = 0): void {
  if (depth >= 4 || argv.length === 0) return;
  const prePm = unwrapShellSegmentTokens(argv, isPwsh, false);
  if (prePm === null) return;
  const isPm = PM_EVAL_WRAPPER_BASES.has(prePm.base);
  if (depth < 3 && isPm) guardPmSegmentCallAndShellMode(prePm.base, prePm.args, isPwsh, depth + 1);
  const unwrapped = isPm ? unwrapShellSegmentTokens([prePm.base, ...prePm.args], isPwsh, true) : prePm;
  if (unwrapped === null) return;
  const searchTool = normalizeSearchPackageSpec(unwrapped.base);
  if (searchTool === 'fd' || searchTool === 'fdfind') {
    assertNoUnsafeFdExecFlags(unwrapped.args);
  } else if (searchTool === 'rg' || searchTool === 'ripgrep') {
    assertNoUnsafeRipgrepExecFlags(unwrapped.args);
  } else if (depth < 3 && unwrapped.args.length === 0 && (unwrapped.base.includes(' ') || unwrapped.base.includes('\t'))) {
    guardShellBodySearchExecFlags(unwrapped.base, isPwsh, depth + 1);
  }
  const evalJoined = unwrapped.evalJoinedBody ?? prePm.evalJoinedBody;
  if (depth < 3 && evalJoined !== undefined && evalJoined.trim().length > 0 && (evalJoined !== unwrapped.base || unwrapped.args.length > 0)) {
    guardShellBodySearchExecFlags(evalJoined, isPwsh, depth + 1);
  }
}

export function guardRestToolSegments(toolName: 'fd' | 'rg', rest: string): void {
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
    if (nested.kind !== 'heredoc') guardShellBodySearchExecFlags(nested.code, false, 1);
  }
}

const SHELL_SEARCH_EXEC_FAST_RE = /\b(?:fd|fdfind|rg|ripgrep)\b/i;
const PM_EVAL_FAST_RE = /\b(?:npx|pnpx|bunx|npm|pnpm|yarn|bun)\b/i;
const SEARCH_DEOBF_POSIX_RE = /['"\\]+|\$(?:[@*!1-9]|[A-Za-z_][A-Za-z0-9_]*)?/g;
const SEARCH_DEOBF_PWSH_RE = /['"`\\]+|\$(?:[@*!1-9]|[A-Za-z_][A-Za-z0-9_]*)?/g;

const isAsciiAlphaCode = (c: number): boolean => (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
const isDollarVarContCode = (c: number): boolean => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95;

function advanceDollarToken(text: string, len: number, startIdx: number): number {
  let j = startIdx + 1;
  const next = j < len ? text.charCodeAt(j) : -1;
  if (next === 64 || next === 42 || next === 33 || (next >= 49 && next <= 57)) return j + 1;
  if ((next >= 65 && next <= 90) || (next >= 97 && next <= 122) || next === 95) {
    j++;
    while (j < len && isDollarVarContCode(text.charCodeAt(j))) j++;
  }
  return j;
}

// [INVARIANT]: allowLeadingHyphen=false is a strict subset of allowLeadingHyphen=true (true->false implies false->false; false->true implies true->true).
let lastSplitText = '';
let lastSplitBacktick = false;
let lastSplitFalse: boolean | undefined;
let lastSplitTrue: boolean | undefined;

/** [INTENT]: Return true iff `text` contains quotes/escapes/`$VAR` (or backticks when `allowBacktick`) joining two identifier fragments (allowing a leading hyphen when `allowLeadingHyphen`). */
export function hasSplitIdentifierToken(text: string, allowBacktick: boolean, allowLeadingHyphen = false): boolean {
  if (text === lastSplitText && allowBacktick === lastSplitBacktick) {
    if (!allowLeadingHyphen && lastSplitFalse !== undefined) return lastSplitFalse;
    if (allowLeadingHyphen && lastSplitTrue !== undefined) return lastSplitTrue;
    if (!allowLeadingHyphen && lastSplitTrue === false) return false;
    if (allowLeadingHyphen && lastSplitFalse === true) return true;
  } else {
    lastSplitText = text;
    lastSplitBacktick = allowBacktick;
    lastSplitFalse = undefined;
    lastSplitTrue = undefined;
  }
  const len = text.length;
  let found = false;
  for (let i = 1; i < len - 1; i++) {
    const prev = text.charCodeAt(i - 1);
    if (!isAsciiAlphaCode(prev) && !(allowLeadingHyphen && prev === 45)) continue;
    const ch = text.charCodeAt(i);
    if (ch !== 39 && ch !== 34 && ch !== 92 && ch !== 36 && !(allowBacktick && ch === 96)) continue;
    let j = i;
    while (j < len) {
      const c = text.charCodeAt(j);
      if (c === 39 || c === 34 || c === 92 || (allowBacktick && c === 96)) { j++; continue; }
      if (c === 36) { j = advanceDollarToken(text, len, j); continue; }
      break;
    }
    if (j < len && isAsciiAlphaCode(text.charCodeAt(j))) { found = true; break; }
    if (j > i) i = j - 1;
  }
  if (allowLeadingHyphen) lastSplitTrue = found;
  else lastSplitFalse = found;
  return found;
}

const SPLIT_SUBST_ABUT_RE = /[A-Za-z0-9_](?:\$\{|\$\(|`)|(?:\}|\)|`)[A-Za-z0-9_]/;
const SPLIT_SUBST_ABUT_HYPHEN_RE = /[A-Za-z0-9_-](?:\$\{|\$\(|`)|(?:\}|\)|`)[A-Za-z0-9_-]/;
const POSIX_LINE_CONT_RE = /\\\r?\n/;
const PWSH_LINE_CONT_RE = /`\r?\n/;

// [INVARIANT]: allowLeadingHyphen=false is a strict subset of allowLeadingHyphen=true (true->false implies false->false; false->true implies true->true).
let lastSubstText = '';
let lastSubstPwsh = false;
let lastSubstFalse: boolean | undefined;
let lastSubstTrue: boolean | undefined;

export function hasSubstAbutOrLineCont(text: string, isPwsh: boolean, allowLeadingHyphen = false): boolean {
  if (text === lastSubstText && isPwsh === lastSubstPwsh) {
    if (!allowLeadingHyphen && lastSubstFalse !== undefined) return lastSubstFalse;
    if (allowLeadingHyphen && lastSubstTrue !== undefined) return lastSubstTrue;
    if (!allowLeadingHyphen && lastSubstTrue === false) return false;
    if (allowLeadingHyphen && lastSubstFalse === true) return true;
  } else {
    lastSubstText = text;
    lastSubstPwsh = isPwsh;
    lastSubstFalse = undefined;
    lastSubstTrue = undefined;
  }
  let found = false;
  if (isPwsh ? PWSH_LINE_CONT_RE.test(text) : POSIX_LINE_CONT_RE.test(text)) {
    found = true;
  } else if (text.includes('${') || text.includes('$(') || text.includes('`')) {
    found = (allowLeadingHyphen ? SPLIT_SUBST_ABUT_HYPHEN_RE : SPLIT_SUBST_ABUT_RE).test(text);
  }
  if (allowLeadingHyphen) lastSubstTrue = found;
  else lastSubstFalse = found;
  return found;
}

function hasSearchOrPmLiteralOrSplitCandidate(text: string, isPwsh: boolean): boolean {
  if (SHELL_SEARCH_EXEC_FAST_RE.test(text) || PM_EVAL_FAST_RE.test(text)) return true;
  if (!isPwsh && (text.includes("$'") || text.includes('$"')) ) return true;
  if ((text.includes("'") || text.includes('"') || text.includes('\\') || text.includes('$') || (isPwsh && text.includes('`'))) && hasSplitIdentifierToken(text, isPwsh, false)) {
    const stripped = text.replace(isPwsh ? SEARCH_DEOBF_PWSH_RE : SEARCH_DEOBF_POSIX_RE, '');
    return SHELL_SEARCH_EXEC_FAST_RE.test(stripped) || PM_EVAL_FAST_RE.test(stripped);
  }
  return false;
}

function shouldParseSearchOrPmBody(text: string, isPwsh: boolean, lineContinuationsStripped = false): boolean {
  if (hasSearchOrPmLiteralOrSplitCandidate(text, isPwsh)) return true;
  if (!hasSubstAbutOrLineCont(text, isPwsh)) return false;
  const contStripped = lineContinuationsStripped ? text : (isPwsh ? stripPwshLineContinuations(text) : stripPosixLineContinuations(text));
  const quickNorm = isPwsh ? stripPwshNonDelimBacktickEscapes(contStripped) : normalizePosixParamExpansions(contStripped);
  return hasSearchOrPmLiteralOrSplitCandidate(quickNorm, isPwsh);
}

/** [INTENT]: Scan shell eval segments for fd (-x/-X/--exec) and rg (--pre/--hostname-bin) external command flags. */
export function guardShellBodySearchExecFlags(
  code: string,
  isPwsh = false,
  depth = 0,
  irOrProvider?: ShellProgramIR | (() => ShellProgramIR),
  lineContinuationsStripped = false,
): void {
  if (depth >= 4 || !shouldParseSearchOrPmBody(code, isPwsh, lineContinuationsStripped)) return;
  const ir = typeof irOrProvider === 'function'
    ? irOrProvider()
    : (irOrProvider ?? parseShellProgram(code, isPwsh ? 'pwsh' : 'posix'));
  const hasDollarQ = !isPwsh && (code.includes("$'") || code.includes('$"'));
  if (!hasDollarQ && !hasSearchOrPmLiteralOrSplitCandidate(ir.normalizedBody, isPwsh)) return;
  const visitIr = (curIr: ShellProgramIR, curDepth: number): void => {
    const curPwsh = curIr.dialect === 'pwsh';
    for (const seg of curIr.segments) {
      if (seg.argv.length > 0 && (hasSearchOrPmLiteralOrSplitCandidate(seg.rawText, curPwsh) || seg.argv.some(a => SHELL_SEARCH_EXEC_FAST_RE.test(a) || PM_EVAL_FAST_RE.test(a)))) {
        checkSegmentTokensSearchExecFlags(seg.argv, curPwsh, curDepth);
      }
    }
    if (curDepth >= 3) return;
    for (const nested of curIr.nestedSources) {
      if (nested.kind !== 'heredoc' && shouldParseSearchOrPmBody(nested.code, nested.dialect === 'pwsh')) {
        visitIr(parseShellProgram(nested.code, nested.dialect), curDepth + 1);
      }
    }
  };
  visitIr(ir, depth);
}

/** [INTENT]: Inspect npx/bunx/npm-exec `-c`/`--call` shell operand strings for unsafe search exec flags before skipping them. */
export function guardPmCallFlagValues(
  args: readonly string[],
  startIdx: number,
  endIdx = args.length,
  allowShortC = true,
  depth = 0,
  pmBase = 'npm',
): void {
  const limit = Math.min(endIdx, args.length);
  const shortValChars = getPmShortValueChars(pmBase);
  for (let i = Math.max(0, startIdx); i < limit; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    const eqIdx = a.indexOf('=');
    const flagKey = eqIdx === -1 ? a : a.slice(0, eqIdx);
    if (flagKey !== '-c' && flagKey !== '--call' && isPmCommonValueFlag(pmBase, flagKey)) {
      if (eqIdx === -1) i++;
      continue;
    }
    if (a === '--call') {
      const val = args[i + 1];
      if (val !== undefined) guardShellBodySearchExecFlags(val, false, depth);
      i++;
      continue;
    }
    if (a.startsWith('--call=')) { guardShellBodySearchExecFlags(a.slice('--call='.length), false, depth); continue; }
    const cluster = !a.startsWith('--') ? parseShortOptionCluster(a, shortValChars, PM_SHORT_BOOL_CHARS) : null;
    if (cluster === null || !shortValChars.has(cluster.terminalChar)) continue;
    if (cluster.terminalChar === 'c' && allowShortC) {
      if (cluster.attachedValue !== undefined) {
        const inlineVal = cluster.attachedValue.startsWith('=') ? cluster.attachedValue.slice(1) : cluster.attachedValue;
        guardShellBodySearchExecFlags(inlineVal, false, depth);
      } else {
        const val = args[i + 1];
        if (val !== undefined) guardShellBodySearchExecFlags(val, false, depth);
        i++;
      }
      continue;
    }
    if (cluster.terminalChar !== 'c' && cluster.attachedValue === undefined) i++;
  }
}
