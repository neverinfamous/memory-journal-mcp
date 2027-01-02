// @ts-nocheck
/** [INTENT]: Houses container/JS/Python/POSIX interactive-REPL classifiers, PM-wrapper unwrapping, and recursive `$(...)` body scanning alongside REPL/TUI rule sets. */
import { PM_WRAPPER_BASES, POSIX_SHELL_BASE_SET as BODY_POSIX_SHELLS } from '../argv/tool-specs.js';
import { parseCmdExeSwitchArg } from '../path-convert.js';
import {
  type PmIncludeMode,
  type UnwrappedWrapperChain,
  inspectPmWrapperTokens,
  isWrapperOrPmCommand,
  unwrapCommandWrapperChain,
} from '../argv/wrapper-unwrapper.js';

export { isWrapperOrPmCommand };
import {
  ENV_ASSIGN_RE, NODE_VALUE_FLAGS,
  expandAttachedWrapperTokens, findPwshCommandIndex, findUnwrappedBodyCmdIndex, hasLuaInteractiveFlag,
  hasPipedNonStdinDebuggerFlag, hasPipedNonStdinDebuggerFlagInTokens, isBodyScriptingReplInteractive, isBodyWinShellOrWslInteractive,
  normalizeShellCmdToken, stripOutputRedirections,
} from './repl-body-parsers.js';
import { findInteractiveFlagInInvocations, findNodeInspectSubcmdInInvocations, isBunOrDenoRepl } from './repl-command-evaluators.js';
import { isPrePositionalWatchHelp } from './repl-inspect-evaluators.js';
export { isPrePositionalWatchHelp };
import { findDoubleQuotedParenSubstEnd, hasStdinRedirection, isWinRelativeExePath, splitUnquotedShellSegments, tokenizeShellSegment, wrapperBase } from './repl-shell-quote-utils.js';
import { POSIX_SHELL_CLUSTER_C_RE } from './repl-help-flags.js';
import { PY_VALUE_FLAGS, checkBodyPythonInteractiveArg, extractPosixHerestringTail, inspectJsShortCluster, isNodeShortEvalCluster, isPerlExecShortCluster, isPerlValueShortCluster, isPythonValueShortCluster, isRubyValueShortCluster } from './repl-runtime-parsers.js';
import { findPosixShellCAndBody } from './system-command-context.js';
import { peelLeadingShellWrapperText } from './repl-shell-wrapper-peeler.js';
import { parsePwshShellInvocation } from '../argv/shell-cli-parsers.js';
import {
  BODY_BATCH_REPLS, REPL_BASE_SET,
  SHELL_CLI_BASE_SET, SH_SHORT_I_RE, TUI_BASE_SET,
  isAdbShellInteractive, isBodyBatchReplInteractive, isTuiNonInteractiveForm,
} from './repl-tui-rules.js';
export * from './repl-body-parsers.js';
export * from './repl-tui-rules.js';
export { splitUnquotedShellSegments, tokenizeShellSegment };

const CMD_WIN_EXT_RE = /\.(?:exe|cmd|bat)$/i;
const stripTrailingCmdDelims = (s: string): string => {
  let end = s.length;
  while (end > 0) {
    const ch = s[end - 1];
    if (ch !== "'" && ch !== '"' && ch !== ')') break;
    end--;
  }
  return end < s.length ? s.slice(0, end) : s;
};
export const BODY_PM_WRAPPERS: ReadonlySet<string> = PM_WRAPPER_BASES;
const BODY_HELP_FLAGS: ReadonlySet<string> = new Set(['--version', '-version', '--help', '-help', '-V', '-h']);
const BODY_JS_REPLS: ReadonlySet<string> = new Set(['node', 'bun', 'deno', 'tsx', 'ts-node']);
const BODY_ALWAYS_INTERACTIVE_REPLS: ReadonlySet<string> = new Set(['irb', 'pry', 'iex', 'tinker', 'ghci', 'hugs', 'ftp', 'telnet']);

const CONTAINER_SHELL_VALUE_FLAGS: ReadonlySet<string> = new Set(['-o', '+o', '-O', '+O', '--rcfile', '--init-file']);
const CONTAINER_SHELL_COMBINED_O_RE = /^[-+][a-np-zA-NP-Z]*[oO][a-zA-Z]*$/;
const POSIX_SHELL_CLUSTER_S_RE = /^-[a-np-zA-NP-Z]*s/;

// [INTENT]: Classify container shell invocations as non-interactive using `-c`/`-s`/`hasStdin` precedence before `--`.
export function isContainerShellNonInteractive(args: readonly string[], hasStdin = false): boolean {
  let sawExec = false, sawShellStdin = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined) continue;
    if (a === '--') return hasStdin || (!sawShellStdin && (sawExec || i + 1 < args.length));
    if (a === '--interactive' || (!a.startsWith('--') && SH_SHORT_I_RE.test(a))) return false;
    if (a === '--version' || a === '--help') return true;
    const isShort = !a.startsWith('--') && a.startsWith('-'), isCombinedO = !a.startsWith('--') && CONTAINER_SHELL_COMBINED_O_RE.test(a);
    if (a === '-c' || a === '--command' || a.startsWith('--command=') || (isShort && POSIX_SHELL_CLUSTER_C_RE.test(a))) sawExec = true;
    else if (isShort && POSIX_SHELL_CLUSTER_S_RE.test(a)) sawShellStdin = true;
    if (CONTAINER_SHELL_VALUE_FLAGS.has(a) || isCombinedO) { i++; continue; }
    if (a.startsWith('-') || a.startsWith('+')) continue;
    return sawShellStdin ? (sawExec || hasStdin) : true;
  }
  return sawExec || hasStdin;
}

function extractSlashCmdBase(tok: string): string {
  const slash = Math.max(tok.lastIndexOf('/'), tok.lastIndexOf('\\'));
  return stripTrailingCmdDelims(slash >= 0 ? tok.slice(slash + 1) : tok).replace(CMD_WIN_EXT_RE, '').toLowerCase();
}

export function unwrapBodyPmWrapperTokens(tokens: readonly string[], allowRunSub = true): { base: string; args: string[] } | null {
  if (tokens.length === 0) return null;
  const pm = inspectPmWrapperTokens(tokens[0] ?? '', tokens.slice(1), allowRunSub);
  return pm === null ? null : { base: pm.base, args: pm.args };
}

export function unwrapShellWrapperChain(
  cmdBasename: string,
  args: readonly string[],
  includePm: PmIncludeMode = true,
): UnwrappedWrapperChain {
  return unwrapCommandWrapperChain(cmdBasename, args, includePm);
}

const BODY_JS_SUBCMDS: ReadonlySet<string> = new Set(['run', 'test', 'bench', 'serve', 'task', 'eval', 'x', 'exec']);
const BODY_FALSY_WATCH_VALS: ReadonlySet<string> = new Set(['false', '0', 'no', 'off']);


function checkBodyJsFlag(base: string, rawKey: string, normKey: string, watchEnabled: boolean): 'interactive' | 'exec' | 'exec-bool' | null {
  const isBunOrDeno = base === 'bun' || base === 'deno';
  const shortInfo = inspectJsShortCluster(rawKey, isBunOrDeno);
  if ((rawKey === '-i' && !isBunOrDeno) || normKey === '--interactive' || shortInfo?.hasInteractive === true || normKey === '--inspect' || normKey === '--inspect-brk' || normKey === '--inspect-wait' || normKey === '--inspect-port' || normKey === '--debug-port' || (watchEnabled && (normKey === '--hot' || normKey === '--watch' || normKey === '--watch-path' || normKey === '--watch-hmr' || normKey === '--watchall'))) return 'interactive';
  if (base === 'node' && normKey === '--test') return 'exec-bool';
  if (rawKey === '-e' || normKey === '--eval' || rawKey === '-p' || normKey === '--print' || (base === 'node' && normKey === '--run') || shortInfo?.hasEval === true) return 'exec';
  return null;
}

function checkBodyPosixShellArg(rawKey: string, normKey: string): 'interactive' | 'non_interactive' | 'stdin' | null {
  if (normKey === '--interactive' || (!rawKey.startsWith('--') && SH_SHORT_I_RE.test(rawKey))) return 'interactive';
  if (rawKey === '-c' || normKey === '--command' || (!rawKey.startsWith('--') && POSIX_SHELL_CLUSTER_C_RE.test(rawKey))) return 'non_interactive';
  if (!rawKey.startsWith('--') && POSIX_SHELL_CLUSTER_S_RE.test(rawKey)) return 'stdin';
  return null;
}

function shouldSkipBodyFlagValue(base: string, rawKey: string, normKey: string, isJs: boolean, isPosixShell: boolean): boolean {
  if (isJs) {
    const isBunOrDeno = base === 'bun' || base === 'deno';
    return NODE_VALUE_FLAGS.has(rawKey) || NODE_VALUE_FLAGS.has(normKey) || (isBunOrDeno && rawKey === '-c') || (inspectJsShortCluster(rawKey, isBunOrDeno)?.consumesNext === true);
  }
  if (base === 'python' || base === 'python3') return PY_VALUE_FLAGS.has(rawKey) || isPythonValueShortCluster(rawKey);
  if (base === 'lua') return rawKey === '-l';
  if (isPosixShell) return CONTAINER_SHELL_VALUE_FLAGS.has(rawKey) || (CONTAINER_SHELL_COMBINED_O_RE.test(rawKey) && !POSIX_SHELL_CLUSTER_C_RE.test(rawKey));
  return false;
}

function isBodyJsPyShellReplInteractive(base: string, restArgs: readonly string[]): boolean {
  const isJs = BODY_JS_REPLS.has(base), isPy = base === 'python' || base === 'python3', isPosixShell = BODY_POSIX_SHELLS.has(base);
  let skippedJsSubcmd = !(base === 'bun' || base === 'deno'), sawJsExec = false, sawShellExec = false, sawShellStdin = false;
  for (let i = 0; i < restArgs.length; i++) {
    const a = restArgs[i] ?? '';
    if (a === '--') return (isPosixShell && sawShellStdin && !sawShellExec) || !(i + 1 < restArgs.length || sawJsExec || sawShellExec);
    const eq = a.indexOf('=');
    const rawKey = eq === -1 ? a : a.slice(0, eq), lowKey = rawKey.toLowerCase();
    const normKey = lowKey.startsWith('--') ? `--${lowKey.slice(2).replaceAll('_', '-')}` : lowKey;
    const watchEnabled = eq === -1 || !BODY_FALSY_WATCH_VALS.has(a.slice(eq + 1).toLowerCase());
    const jsRes = isJs ? checkBodyJsFlag(base, rawKey, normKey, watchEnabled) : null;
    if (jsRes === 'interactive') return true;
    if (jsRes === 'exec' || jsRes === 'exec-bool') { sawJsExec = true; if (jsRes === 'exec' && eq === -1) i++; continue; }
    if (isPy) { const pyRes = checkBodyPythonInteractiveArg(rawKey, normKey, a, eq, restArgs[i + 1]); if (pyRes !== null) return pyRes; }
    if (base === 'lua' && (rawKey === '-e' || rawKey.startsWith('-e'))) return false;
    const shRes = isPosixShell ? checkBodyPosixShellArg(rawKey, normKey) : null;
    if (shRes === 'interactive') return true;
    if (shRes === 'non_interactive') { sawShellExec = true; if (eq === -1 && CONTAINER_SHELL_COMBINED_O_RE.test(rawKey)) i++; continue; }
    if (shRes === 'stdin') sawShellStdin = true;
    if (eq === -1 && shouldSkipBodyFlagValue(base, rawKey, normKey, isJs, isPosixShell)) { i++; continue; }
    if (a.startsWith('-') || (isPosixShell && a.startsWith('+') && a.length > 1)) continue;
    if (isJs && !sawJsExec && (((base === 'bun' || base === 'deno') && a === 'repl') || (base === 'tsx' && a === 'watch') || (base === 'node' && a === 'inspect'))) return true;
    if (isJs && !skippedJsSubcmd && BODY_JS_SUBCMDS.has(a)) { skippedJsSubcmd = true; sawJsExec = true; continue; }
    if (isPosixShell && sawShellStdin && !sawShellExec) return true;
    return false;
  }
  return !(sawJsExec || sawShellExec);
}

const BODY_V_VERSION_BASES: ReadonlySet<string> = new Set(['node', 'bun', 'tsx', 'ts-node', 'lua', 'wsl']);
const BODY_PERL_HELP_VAL_SET: ReadonlySet<string> = new Set(['-I', '-F', '-e', '-E']);
const BODY_RUBY_HELP_VAL_SET: ReadonlySet<string> = new Set(['-I', '-r', '-C', '-F', '-K', '-E', '--encoding', '-e']);
const BODY_PHP_HELP_VAL_SET: ReadonlySet<string> = new Set(['-c', '-d', '-z', '--php-ini', '--define', '--zend-extension', '-r']);
const BODY_WSL_HELP_VAL_SET: ReadonlySet<string> = new Set(['-d', '--distribution', '-u', '--user', '--cd', '--shell-type']);
const BODY_ADB_HELP_VAL_SET: ReadonlySet<string> = new Set(['-s', '-H', '-P', '-L', '-t', '-e']);
const BODY_BATCH_HELP_VAL_SET: ReadonlySet<string> = new Set(['--load', '-cp', '--classpath', '-classpath', '-encoding', '--encoding', '-i', '-T', '-A']);

function shouldSkipHelpScannerValue(base: string, rawKey: string, normKey: string, isJs: boolean, isPosixShell: boolean): boolean {
  if (shouldSkipBodyFlagValue(base, rawKey, normKey, isJs, isPosixShell)) return true;
  if (isJs && (rawKey === '-e' || normKey === '--eval' || rawKey === '-p' || normKey === '--print' || ((base === 'bun' || base === 'deno') && (rawKey === '-c' || normKey === '--config')) || isNodeShortEvalCluster(rawKey, base === 'bun' || base === 'deno'))) return true;
  if (base === 'wsl') return BODY_WSL_HELP_VAL_SET.has(normKey);
  if (base === 'adb') return BODY_ADB_HELP_VAL_SET.has(rawKey);
  if (BODY_BATCH_REPLS.has(base)) return BODY_BATCH_HELP_VAL_SET.has(rawKey) || BODY_BATCH_HELP_VAL_SET.has(normKey);
  if (base === 'perl') return BODY_PERL_HELP_VAL_SET.has(rawKey) || isPerlExecShortCluster(rawKey) || isPerlValueShortCluster(rawKey);
  if (base === 'ruby') return BODY_RUBY_HELP_VAL_SET.has(rawKey) || isRubyValueShortCluster(rawKey);
  if (base === 'php') return BODY_PHP_HELP_VAL_SET.has(rawKey);
  if (base === 'lua') return rawKey === '-e';
  if (base === 'python' || base === 'python3') return rawKey === '-c' || rawKey === '-m';
  if (isPosixShell) return rawKey === '-c' || normKey === '--command' || (!rawKey.startsWith('--') && rawKey.startsWith('-') && !CONTAINER_SHELL_COMBINED_O_RE.test(rawKey) && rawKey.slice(1).includes('c'));
  return false;
}

function hasBodyPreDashHelpFlag(base: string, restArgs: readonly string[]): boolean {
  if (base === 'cmd') {
    for (const a of restArgs) {
      if (a.toLowerCase() === '/?') return true;
      if (parseCmdExeSwitchArg(a) !== null) return false;
    }
    return false;
  }
  if (base === 'pwsh' || base === 'powershell') return parsePwshShellInvocation(restArgs).kind === 'help-or-version';
  const isPosixShell = BODY_POSIX_SHELLS.has(base), isJs = BODY_JS_REPLS.has(base), isPy = base === 'python' || base === 'python3';
  const stopsAtPos = isPosixShell || isPy || base === 'perl' || base === 'ruby' || base === 'php' || base === 'lua' || base === 'node';
  for (let i = 0; i < restArgs.length; i++) {
    const a = restArgs[i];
    if (a === undefined || a === '--') break;
    if (isPosixShell && (a === '-h' || a === '-V')) continue;
    if (BODY_HELP_FLAGS.has(a)) return true;
    if (a === '-v' && BODY_V_VERSION_BASES.has(base)) return true;
    if (!a.startsWith('-') && !(isPosixShell && a.startsWith('+'))) {
      if (stopsAtPos || (isJs && !BODY_JS_SUBCMDS.has(a) && !((base === 'bun' || base === 'deno') && a === 'repl'))) break;
      continue;
    }
    const eq = a.indexOf('=');
    const rawKey = eq === -1 ? a : a.slice(0, eq);
    const lowRawKey = rawKey.toLowerCase();
    const normKey = lowRawKey.startsWith('--') ? `--${lowRawKey.slice(2).replaceAll('_', '-')}` : lowRawKey;
    if (eq === -1 && shouldSkipHelpScannerValue(base, rawKey, normKey, isJs, isPosixShell)) { i++; continue; }
  }
  return false;
}

function isBodySegmentInteractiveRepl(base: string, restArgs: readonly string[]): boolean {
  if (base === 'lua' && hasLuaInteractiveFlag(restArgs)) return true;
  if (hasBodyPreDashHelpFlag(base, restArgs)) return false;
  if (base === 'ghci') {
    const dd = restArgs.indexOf('--');
    const pre = dd === -1 ? restArgs : restArgs.slice(0, dd);
    return !pre.some(a => a === '-e' || a.startsWith('-e=') || a === '--eval');
  }
  if (BODY_ALWAYS_INTERACTIVE_REPLS.has(base)) return true;
  if (base === 'cmd' || base === 'pwsh' || base === 'powershell' || base === 'wsl') return isBodyWinShellOrWslInteractive(base, restArgs);
  if (base === 'php' || base === 'perl' || base === 'ruby') return isBodyScriptingReplInteractive(base, restArgs);
  if (base === 'erl') { const dd = restArgs.indexOf('--'); return !(dd === -1 ? restArgs : restArgs.slice(0, dd)).some(a => a === '-noshell' || a === '-eval' || a === '-s' || a === '-run'); }
  if (BODY_BATCH_REPLS.has(base)) return isBodyBatchReplInteractive(restArgs);
  if (base === 'adb') return isAdbShellInteractive(restArgs);
  if (BODY_JS_REPLS.has(base) || base === 'python' || base === 'python3' || BODY_POSIX_SHELLS.has(base) || base === 'lua') return isBodyJsPyShellReplInteractive(base, restArgs);
  return false;
}

function startsWithShellCliBase(seg: string): boolean {
  let end = 0;
  while (end < seg.length) {
    const c = seg.charCodeAt(end);
    if (c === 32 || c === 9 || c === 13 || c === 10 || c === 58 || c === 60 || c === 62) break;
    end++;
  }
  const tok = seg.slice(0, end).toLowerCase();
  const slash = Math.max(tok.lastIndexOf('/'), tok.lastIndexOf('\\'));
  const file = slash >= 0 ? tok.slice(slash + 1) : tok;
  const base = file.endsWith('.exe') ? file.slice(0, -4) : file;
  return SHELL_CLI_BASE_SET.has(base);
}

function extractFallbackShellTail(seg: string, preToks?: readonly string[]): string {
  const segToks = preToks ?? tokenizeShellSegment(seg);
  const head = wrapperBase(segToks[0] ?? '').replace(CMD_WIN_EXT_RE, '').toLowerCase();
  if (head === 'pwsh' || head === 'powershell') {
    const { cmdIdx } = findPwshCommandIndex(segToks.slice(1));
    if (cmdIdx === -1) return seg;
    const tok = segToks[1 + cmdIdx] ?? '', colonIdx = tok.indexOf(':');
    const tail = colonIdx !== -1 ? [tok.slice(colonIdx + 1), ...segToks.slice(2 + cmdIdx)] : segToks.slice(2 + cmdIdx);
    return tail.length > 0 ? tail.join(' ').trimStart() : seg;
  }
  let res = findPosixShellCAndBody(segToks.slice(1), true);
  let srcToks = segToks.slice(1);
  if (res.bodyIdx === -1 && res.attachedBody === undefined) {
    srcToks = srcToks.filter(t => !((t.startsWith('$(') && t.endsWith(')')) || (t.startsWith('`') && t.length >= 2 && t.endsWith('`'))));
    res = findPosixShellCAndBody(srcToks, true);
  }
  if (res.attachedBody !== undefined) return res.attachedBody.trimStart();
  return res.bodyIdx !== -1 ? (srcToks[res.bodyIdx] ?? '').trimStart() : (extractPosixHerestringTail(seg, head, false) ?? seg);
}

function checkSegmentReplMatch(
  base: string,
  segRest: string,
  prevIsPipeOrRedir: boolean,
  hadInputRedir: boolean,
  pmUnwrapped: boolean,
  unwrappedArgs: string[] | undefined,
): string | null {
  if (!REPL_BASE_SET.has(base)) return null;
  if (prevIsPipeOrRedir || hadInputRedir || (pmUnwrapped && hasStdinRedirection(segRest))) {
    if (!pmUnwrapped) return hasPipedNonStdinDebuggerFlag(base, segRest) ? base : null;
    const restTokens = stripOutputRedirections(unwrappedArgs ?? []);
    const invs = [{ rawCmd: base, base, args: restTokens, isOuterSegmentHead: true }] as const;
    return (
      findInteractiveFlagInInvocations(invs, REPL_BASE_SET) !== null
      || findNodeInspectSubcmdInInvocations(invs) !== null
      || (base === 'lua' && hasLuaInteractiveFlag(restTokens))
      || ((base === 'bun' || base === 'deno') && isBunOrDenoRepl(restTokens))
      || hasPipedNonStdinDebuggerFlagInTokens(base, restTokens)
    ) ? base : null;
  }
  if (segRest.length === 0 || segRest === "'" || segRest === '"' || segRest === ')') return base;
  const endCode = segRest.charCodeAt(segRest.length - 1);
  const trimmedRest = (endCode === 39 || endCode === 34 || endCode === 41) ? stripTrailingCmdDelims(segRest) : segRest;
  const rawRest = unwrappedArgs ?? (trimmedRest.length === 0 ? [] : tokenizeShellSegment(trimmedRest));
  const restTokens = stripOutputRedirections(unwrappedArgs !== undefined ? rawRest : rawRest.filter(Boolean));
  return restTokens.length === 0 || isBodySegmentInteractiveRepl(base, restTokens) ? base : null;
}

function matchSegmentHeadCmd(
  body: string,
  segStart: number,
  segEnd: number,
  checkTui: boolean,
  checkRepl: boolean,
): { tuiCmd: string | null; replCmd: string | null } {
  let prevIsPipeOrRedir = false;
  if (checkRepl) {
    let prevIdx = segStart - 1;
    while (prevIdx >= 0 && (body.charCodeAt(prevIdx) === 32 || body.charCodeAt(prevIdx) === 9 || body.charCodeAt(prevIdx) === 13)) prevIdx--;
    const prevCh = prevIdx >= 0 ? body[prevIdx] : '';
    prevIsPipeOrRedir = (prevCh === '|' && (prevIdx === 0 || body[prevIdx - 1] !== '|')) || (prevCh === '&' && prevIdx > 0 && body[prevIdx - 1] === '|') || prevCh === '<';
  }
  let seg = body.slice(segStart, segEnd).trim();
  if (seg.length === 0) return { tuiCmd: null, replCmd: null };
  if (startsWithShellCliBase(seg)) {
    const peeled = peelLeadingShellWrapperText(seg);
    seg = peeled.matched ? peeled.tail : extractFallbackShellTail(seg, peeled.toks);
    if (seg.length === 0) return { tuiCmd: null, replCmd: null };
  }
  let leadStart = 0;
  while (leadStart < seg.length) {
    const ch = seg.charCodeAt(leadStart);
    if (ch === 39 || ch === 34 || ch === 40 || ch === 32 || ch === 9 || ch === 10 || ch === 13) { leadStart++; continue; }
    break;
  }
  if (leadStart > 0) seg = seg.slice(leadStart);
  if (seg.length === 0) return { tuiCmd: null, replCmd: null };
  let wsIdx = 0;
  while (wsIdx < seg.length) {
    const c = seg.charCodeAt(wsIdx);
    if (c === 32 || c === 9 || c === 13 || c === 10 || c === 62 || c === 60) break;
    wsIdx++;
  }
  const rawTok = seg.slice(0, wsIdx), lastCh = rawTok.length > 0 ? rawTok.charCodeAt(rawTok.length - 1) : 0;
  const cleanTok = normalizeShellCmdToken((lastCh === 39 || lastCh === 34 || lastCh === 41) ? stripTrailingCmdDelims(rawTok) : rawTok);
  const slash = Math.max(cleanTok.lastIndexOf('/'), cleanTok.lastIndexOf('\\')), rawBase = slash >= 0 ? cleanTok.slice(slash + 1) : cleanTok;
  let base = (rawBase.includes('.') ? rawBase.replace(CMD_WIN_EXT_RE, '') : rawBase).toLowerCase();
  if (isWinRelativeExePath(cleanTok) && !TUI_BASE_SET.has(base) && !REPL_BASE_SET.has(base)) base = cleanTok.replace(/\\(.)/g, '$1').replace(CMD_WIN_EXT_RE, '').toLowerCase();
  const origBase = base;
  if (!BODY_PM_WRAPPERS.has(origBase) && (!checkTui || !TUI_BASE_SET.has(base)) && (!checkRepl || !REPL_BASE_SET.has(base))) {
    return { tuiCmd: null, replCmd: null };
  }
  let segRest = seg.slice(wsIdx).trim();
  const origSegRest = segRest;
  let pmUnwrapped = false, unwrappedArgs: string[] | undefined, pmTokens: readonly string[] | undefined;
  if (BODY_PM_WRAPPERS.has(origBase) && segRest.length > 0) {
    const filtered: string[] = [];
    let skippingLeadingEnv = true;
    for (const tok of tokenizeShellSegment(seg)) {
      if (skippingLeadingEnv && ENV_ASSIGN_RE.test(tok)) continue;
      skippingLeadingEnv = false;
      if (tok.length > 0) filtered.push(tok);
    }
    pmTokens = stripOutputRedirections(filtered);
    let curTokens: readonly string[] = pmTokens;
    for (let hop = 0; hop < 16; hop++) {
      const pm = unwrapBodyPmWrapperTokens(curTokens);
      if (pm === null) break;
      pmUnwrapped = true; base = pm.base; unwrappedArgs = pm.args; segRest = pm.args.join(' ');
      if (!BODY_PM_WRAPPERS.has(pm.base)) break;
      curTokens = [pm.base, ...pm.args];
    }
  }
  const tuiCmd = checkTui && TUI_BASE_SET.has(base) && !isTuiNonInteractiveForm(base, unwrappedArgs ?? stripOutputRedirections(tokenizeShellSegment(segRest))) ? base : null;
  if (tuiCmd !== null || !checkRepl) return { tuiCmd, replCmd: null };
  const hadInputRedir = hasStdinRedirection(origSegRest);
  if (pmTokens !== undefined && !hadInputRedir && !prevIsPipeOrRedir && origBase === 'bun' && isBodySegmentInteractiveRepl('bun', pmTokens.slice(1))) {
    return { tuiCmd: null, replCmd: 'bun' };
  }
  return { tuiCmd: null, replCmd: checkSegmentReplMatch(base, segRest, prevIsPipeOrRedir, hadInputRedir, pmUnwrapped, unwrappedArgs) };
}

export function findBlockedTuiOrReplInBody(body: string, mode: 'tui' | 'repl', isPwsh = false): string | null {
  const res = findBlockedTuiAndReplInBody(body, mode === 'tui', mode === 'repl', 0, isPwsh);
  return mode === 'tui' ? res.tuiCmd : res.replCmd;
}

// [BOUNDARY]: Caps recursive `$(...)` shell-segment scanning at `depth < 6` and returns early on first blocked TUI command.
export function findBlockedTuiAndReplInBody(body: string, checkTui: boolean, checkRepl: boolean, depth = 0, isPwsh = false): { tuiCmd: string | null; replCmd: string | null } {
  const len = body.length;
  let segStart = 0, replCmd: string | null = null;
  for (let i = 0; i <= len; i++) {
    const ch = i < len ? body[i] : ';';
    if (ch === '&' && (body[i - 1] === '>' || body[i - 1] === '<' || body[i + 1] === '>')) continue;
    if (ch === '$' && body[i + 1] === '(' && depth < 6) {
      const subEnd = findDoubleQuotedParenSubstEnd(body, i + 2, 0, isPwsh);
      const inner = findBlockedTuiAndReplInBody(body.slice(i + 2, subEnd), checkTui, checkRepl, depth + 1, isPwsh);
      if (inner.tuiCmd !== null) return { tuiCmd: inner.tuiCmd, replCmd };
      if (replCmd === null && inner.replCmd !== null) replCmd = inner.replCmd;
      i = subEnd < len ? subEnd : len - 1; continue;
    }
    if (ch !== ';' && ch !== '\n' && ch !== '&' && ch !== '|' && ch !== '{' && ch !== '}' && ch !== '(' && ch !== ')' && (isPwsh || ch !== '`')) continue;
    if (i > segStart) {
      const hit = matchSegmentHeadCmd(body, segStart, i, checkTui, checkRepl && replCmd === null);
      if (hit.tuiCmd !== null) return { tuiCmd: hit.tuiCmd, replCmd };
      if (replCmd === null && hit.replCmd !== null) { replCmd = hit.replCmd; if (!checkTui) return { tuiCmd: null, replCmd }; }
    }
    segStart = i + 1;
  }
  return { tuiCmd: null, replCmd };
}

export const PM_WATCH_FAST_RE = /\b(?:nodemon|ts-node-dev|watch)\b/i;

export function findPmWrappedWatchInBody(body: string): string | null {
  if (!PM_WATCH_FAST_RE.test(body)) return null;
  for (const seg of splitUnquotedShellSegments(body)) {
    if (!PM_WATCH_FAST_RE.test(seg)) continue;
    const tokens = expandAttachedWrapperTokens(tokenizeShellSegment(seg));
    const cmdIdx = findUnwrappedBodyCmdIndex(tokens), rawCmd = tokens[cmdIdx];
    if (rawCmd === undefined || !BODY_PM_WRAPPERS.has(extractSlashCmdBase(rawCmd))) continue;
    let curTokens: readonly string[] = tokens.slice(cmdIdx);
    for (let hop = 0; hop < 16; hop++) {
      const pm = unwrapBodyPmWrapperTokens(curTokens);
      if (pm === null) break;
      if ((pm.base === 'nodemon' || pm.base === 'ts-node-dev') && !isPrePositionalWatchHelp(pm.args)) return pm.base;
      if (pm.base === 'watch' && pm.args.length > 0 && !isPrePositionalWatchHelp(pm.args)) return 'watch';
      if (!BODY_PM_WRAPPERS.has(pm.base)) break;
      curTokens = [pm.base, ...pm.args];
    }
  }
  return null;
}

