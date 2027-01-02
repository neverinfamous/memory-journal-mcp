// @ts-nocheck
import { parseCmdExeSwitchArg } from '../path-convert.js';
import {
  type PreHereCacheEntry,
  collectUnquotedHerestringBodies, extractPosixHerestringTail, extractPreCmdHerestringBody, slicePreHereRawPrefix,
} from './repl-herestring-parsers.js';
import { isKnownPwshBoolPrefix, parsePwshShellInvocation } from '../argv/shell-cli-parsers.js';
import { PWSH_EXEC_FLAGS, PWSH_VERSION_VALUE_RE, WSL_SESSION_VALUE_FLAG_SET, isPwshCommandFlag, isPwshEncodedCommandFlag, isPwshFileFlag, isPwshValueFlag, normalizePwshFlagToken, shouldSkipPwshValueOperand } from '../argv/tool-specs.js';

export { type PreHereCacheEntry, collectUnquotedHerestringBodies, extractPosixHerestringTail, extractPreCmdHerestringBody, slicePreHereRawPrefix };
import { stripPwshLineContinuations } from '../shell-ir/shell-heredoc.js';
import { extractDoubleQuotedCommandSubstitutions } from '../shell-ir/shell-subst.js';
import { resolveShellBodySpans } from './repl-quote-decoder.js';
export { normalizePosixParamExpansions } from './repl-quote-decoder.js';

const PWSH_BACKTICK_ESC_RE = /`(?![0abefnrtv\r\n])([^\r\n])/g;
const PWSH_UNQUOTED_BACKTICK_ESC_RE = /`([^\r\n])/g;
const PWSH_NON_DELIM_BACKTICK_ESC_RE = /`(?![0abefnrtv\r\n"'`;|&$])([^\r\n])/g;
const CONTAINER_PWSH_UI_RE = /\b(?:Get-Credential|Show-Command|Out-GridView|Read-Host|PromptForChoice)\b/i;

export function stripPwshBacktickEscapes(text: string, unquotedOnly = false): string {
  if (!text.includes('`')) return text;
  return text.replace(unquotedOnly ? PWSH_UNQUOTED_BACKTICK_ESC_RE : PWSH_BACKTICK_ESC_RE, '$1');
}
export function stripPwshNonDelimBacktickEscapes(text: string): string { return text.includes('`') ? text.replace(PWSH_NON_DELIM_BACKTICK_ESC_RE, '$1') : text; }

const PWSH_HELP_SWITCHES: ReadonlySet<string> = new Set(['-h', '-help', '--help', '-?', '/?', '--version']);

function hasContainerPwshUiCmdlet(body: string, depth = 0): boolean {
  if (!CONTAINER_PWSH_UI_RE.test(stripPwshBacktickEscapes(body))) return false;
  const contFree = stripPwshLineContinuations(body);
  const spans = resolveShellBodySpans(contFree, true);
  if (spans.length === 0) return true;
  let stripped = '';
  let last = 0;
  for (const span of spans) {
    if (span.start > last) stripped += contFree.slice(last, span.start);
    if (contFree[span.start] === '"' && span.end > span.start + 1) {
      const inner = contFree.slice(span.start + 1, contFree[span.end - 1] === '"' ? span.end - 1 : span.end);
      // [INVARIANT]: Fail closed at max recursion depth when a double-quoted span still contains a candidate UI cmdlet.
      if (depth >= 4 && CONTAINER_PWSH_UI_RE.test(stripPwshBacktickEscapes(inner))) return true;
      if (depth < 4 && extractDoubleQuotedCommandSubstitutions(inner, true).some((sub) => hasContainerPwshUiCmdlet(sub, depth + 1))) return true;
    }
    stripped += ' ';
    last = span.end;
  }
  if (last < contFree.length) stripped += contFree.slice(last);
  return CONTAINER_PWSH_UI_RE.test(stripPwshBacktickEscapes(stripped));
}

export function isContainerPwshNonInteractive(args: readonly string[], hasStdin = false): boolean {
  const { cmdIdx, boundary } = findPwshCommandIndex(args);
  let sawHelpOrBareV = false;
  for (let i = 0; i < boundary; i++) {
    const a = normalizePwshFlagToken((args[i] ?? '').toLowerCase());
    const colonIdx = a.indexOf(':');
    const head = colonIdx !== -1 ? a.slice(0, colonIdx) : a;
    const val = colonIdx !== -1 ? a.slice(colonIdx + 1) : '';
    if (head.length >= 4 && '-noexit'.startsWith(head) && val !== 'false' && val !== '$false' && val !== '0') return false;
    if (a === '-i' || a === '-interactive' || a === '--interactive') return false;
    if (PWSH_HELP_SWITCHES.has(a)) sawHelpOrBareV = true;
    else if (a.length >= 2 && '-version'.startsWith(a)) {
      if (PWSH_VERSION_VALUE_RE.test(args[i + 1] ?? '')) i++;
      else if (a !== '-v' || i === boundary - 1) sawHelpOrBareV = true;
    } else if (isPwshValueFlag(a)) i++;
  }
  const bLow = normalizePwshFlagToken((args[boundary] ?? '').toLowerCase());
  const bHead = bLow.includes(':') ? bLow.slice(0, bLow.indexOf(':')) : bLow;
  if (cmdIdx === -1) {
    if (hasStdin || sawHelpOrBareV || isPwshFileFlag(bHead) || isPwshEncodedCommandFlag(bHead)) return true;
    if (boundary < args.length && bHead !== '--' && !bHead.startsWith('-')) {
      return !hasContainerPwshUiCmdlet(args.slice(boundary).join(' '));
    }
    return false;
  }
  const cmdTok = args[cmdIdx] ?? '';
  const body = cmdTok.includes(':') ? [cmdTok.slice(cmdTok.indexOf(':') + 1), ...args.slice(cmdIdx + 1)].join(' ') : args.slice(cmdIdx + 1).join(' ');
  if (body.trim() === '-') return hasStdin;
  return !hasContainerPwshUiCmdlet(body);
}

export function extractGluedHerestringPrefix(
  segTokens: readonly string[],
  isNestedPrefixFn: (tokens: readonly string[], cmdIdx: number) => boolean,
): string | null {
  const lastTok = segTokens[segTokens.length - 1] ?? '';
  const hereIdx = lastTok.indexOf('<<<');
  if (hereIdx === -1) return null;
  const prefixTokens = [...segTokens.slice(0, -1), lastTok.slice(0, hereIdx + 3)];
  return isNestedPrefixFn(prefixTokens, prefixTokens.length === 1 ? 0 : -1) ? lastTok.slice(hereIdx + 3) : null;
}

export const NODE_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-r', '--require', '--import', '--loader', '--experimental-loader',
  '-C', '--conditions', '--input-type', '--env-file', '--env-file-if-exists',
  '--watch-path', '--redirect-warnings', '--diagnostic-dir', '--heapsnapshot-signal',
  '--heapsnapshot-near-heap-limit', '--max-semi-space-size', '--cpu-prof-interval',
  '--openssl-config', '--icu-data-dir', '--title', '--max-old-space-size',
  '--report-directory', '--report-filename', '--report-signal',
  '--dns-result-order', '--disable-warning', '--max-http-header-size',
  '--tls-cipher-list', '--cpu-prof-dir', '--cpu-prof-name', '--heap-prof-dir',
  '--heap-prof-name', '--heap-prof-interval', '--secure-heap', '--secure-heap-min',
  '--trace-event-categories', '--trace-event-file-pattern', '--config-file', '--config', '--tsconfig', '--tsconfig-override',
  '--preload', '-d', '--define', '-l', '--shell', '--elide-lines', '--watch-kill-signal', '--cwd',
  '--debug-port', '--unhandled-rejections', '--report-dir', '--localstorage-file', '--process-timeout', '--v8-pool-size', '--max-old-space-size-percentage',
  '--import-map', '--lock', '--cert', '--ext', '--location', '--seed', '--log-level', '--v8-flags', '--filter', '-F', '-P', '--project',
]);

export const WSL_SESSION_VALUE_FLAGS: ReadonlySet<string> = WSL_SESSION_VALUE_FLAG_SET;

export { PWSH_EXEC_FLAGS, isPwshValueFlag };

export const PY_VALUE_FLAGS: ReadonlySet<string> = new Set(['-W', '-X', '--check-hash-based-pycs']);

const PYTHON_SHORT_WX_RE = /^-[a-zA-Z]*[WX]$/;
const PYTHON_CMWX_RE = /[cmWX]/;
const PY_SHORT_M_PDB_RE = /^-[a-bd-ln-zA-VY-Z]*mpdb$/;
const PY_SHORT_M_ONLY_RE = /^-[a-bd-ln-zA-VY-Z]*m$/;
const PY_SHORT_M_ATTACHED_RE = /^-[a-bd-ln-zA-VY-Z]*m(.+)$/;
const PY_SHORT_I_RE = /^-[a-bd-hj-ln-zA-VY-Z]*i/;

const PY_SHORT_C_HEAD_RE = /^-[a-bd-ln-zA-VY-Z]*c/;

export function checkBodyPythonInteractiveArg(rawKey: string, normKey: string, a: string, eq: number, nextArg: string | undefined): boolean | null {
  if (normKey === '--interactive' || (!rawKey.startsWith('--') && PY_SHORT_I_RE.test(rawKey))) return true;
  if (rawKey === '-c' || (rawKey.startsWith('-') && !rawKey.startsWith('--') && PY_SHORT_C_HEAD_RE.test(rawKey))) return false;
  const attachedM = rawKey.startsWith('-') && !rawKey.startsWith('--') ? PY_SHORT_M_ATTACHED_RE.exec(rawKey) : null;
  if (rawKey === '-m' || PY_SHORT_M_ONLY_RE.test(rawKey) || attachedM !== null) {
    const modVal = attachedM !== null ? attachedM[1] : (eq !== -1 ? a.slice(eq + 1) : nextArg);
    return modVal === 'pdb';
  }
  return null;
}

const DENO_SUBCMD_SET: ReadonlySet<string> = new Set(['run', 'test', 'bench', 'serve', 'task', 'eval']);
const BUN_SUBCMD_SET: ReadonlySet<string> = new Set(['run', 'test', 'x', 'exec']);

export function findPwshCommandIndex(args: readonly string[]): { cmdIdx: number; boundary: number } {
  for (let i = 0; i < args.length; i++) {
    const low = normalizePwshFlagToken((args[i] ?? '').toLowerCase());
    const colonIdx = low.indexOf(':');
    const head = colonIdx !== -1 ? low.slice(0, colonIdx) : low;
    if (head === '--' || isPwshFileFlag(head) || isPwshEncodedCommandFlag(head)) return { cmdIdx: -1, boundary: i };
    if (isPwshCommandFlag(head)) return { cmdIdx: i, boundary: i };
    if (PWSH_HELP_SWITCHES.has(head)) continue;
    if (head.length >= 2 && '-version'.startsWith(head)) {
      if (colonIdx === -1 && PWSH_VERSION_VALUE_RE.test(args[i + 1] ?? '')) i++;
      continue;
    }
    if (colonIdx === -1 && isPwshValueFlag(head)) { i++; continue; }
    if (isKnownPwshBoolPrefix(head) || low.startsWith('-')) continue;
    return { cmdIdx: -1, boundary: i };
  }
  return { cmdIdx: -1, boundary: args.length };
}

export function isPythonValueShortCluster(arg: string): boolean {
  return !arg.startsWith('--') && PYTHON_SHORT_WX_RE.test(arg) && !PYTHON_CMWX_RE.test(arg.slice(1, -1));
}

export type JsRuntimeSubcmdMode = 'deno' | 'bun' | 'none' | boolean;

/**
 * [INTENT]: Detect Node/Bun/Deno JS debugger flags and subcommands (`node inspect`) across top-level and unwrapped commands.
 */
export function hasNodeDebuggerArg(args: readonly string[], allowInspectSubcmd = true, subcmdMode: JsRuntimeSubcmdMode = false): boolean {
  const mode = subcmdMode === true ? 'deno' : (subcmdMode === false ? 'none' : subcmdMode);
  const subcmdSet = mode === 'deno' ? DENO_SUBCMD_SET : (mode === 'bun' ? BUN_SUBCMD_SET : null);
  let canInspectSubcmd = allowInspectSubcmd;
  let skippedSubcmd = subcmdSet === null;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined || arg === '--') return false;
    const eqIdx = arg.indexOf('=');
    const rawFlag = (eqIdx === -1 ? arg : arg.slice(0, eqIdx)).toLowerCase();
    const normFlag = rawFlag.startsWith('--') ? `--${rawFlag.slice(2).replaceAll('_', '-')}` : rawFlag;
    const isBunOrDeno = mode === 'deno' || mode === 'bun';
    const shortCluster = arg.startsWith('-') && !arg.startsWith('--') && arg.length >= 2 && eqIdx === -1
      ? inspectJsShortCluster(arg, isBunOrDeno)
      : null;
    if (arg === '-e' || arg === '-p' || normFlag === '--eval' || normFlag === '--print' || (mode === 'none' && normFlag === '--run') || shortCluster?.hasEval === true) {
      canInspectSubcmd = false;
      if (eqIdx === -1) i++;
      continue;
    }
    if (normFlag === '--inspect' || normFlag === '--inspect-brk' || normFlag === '--inspect-wait' || normFlag === '--inspect-port' || normFlag === '--debug-port') {
      return true;
    }
    if (arg.startsWith('-')) {
      if (eqIdx === -1 && (NODE_VALUE_FLAGS.has(arg) || NODE_VALUE_FLAGS.has(normFlag) || (isBunOrDeno && arg === '-c') || shortCluster?.consumesNext === true)) i++;
      continue;
    }
    if (!skippedSubcmd && subcmdSet !== null && subcmdSet.has(arg)) {
      skippedSubcmd = true;
      continue;
    }
    return canInspectSubcmd && arg === 'inspect';
  }
  return false;
}

export function hasCmdInteractiveKSwitch(args: readonly string[]): boolean {
  for (const arg of args) {
    const parsed = parseCmdExeSwitchArg(arg);
    if (parsed === null) continue;
    if (parsed.kind === 'c') return false;
    if (parsed.kind === 'k') return true;
  }
  return false;
}

export function hasPythonPdbArg(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--' || (!a.startsWith('--') && PY_SHORT_C_HEAD_RE.test(a))) return false;
    if (!a.startsWith('--') && PY_SHORT_M_PDB_RE.test(a)) return true;
    if (!a.startsWith('--') && PY_SHORT_M_ONLY_RE.test(a)) return args[i + 1] === 'pdb';
    if (!a.startsWith('--') && PY_SHORT_M_ATTACHED_RE.test(a)) return false;
    if (PY_VALUE_FLAGS.has(a) || isPythonValueShortCluster(a)) { i++; continue; }
    if (!a.startsWith('-')) return false;
  }
  return false;
}

const WSL_MANAGEMENT_FLAGS: ReadonlySet<string> = new Set([
  '-l', '--list', '--status', '--shutdown', '-t', '--terminate', '--unregister', '--export', '--import', '--import-in-place',
  '-s', '--set-default', '--set-version', '--set-default-version', '--update', '--install', '--mount', '--unmount', '--manage',
]);

export function isWslNonInteractive(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined) continue;
    const low = a.toLowerCase();
    if (low === '--' || low === '-e' || low === '--exec') return i + 1 < args.length;
    if (WSL_MANAGEMENT_FLAGS.has(low) || low.startsWith('--install=') || low.startsWith('--mount=')) return true;
    if (WSL_SESSION_VALUE_FLAGS.has(low)) { i++; continue; }
    if (low.startsWith('-')) continue;
    return true;
  }
  return false;
}

export function isBodyWinShellOrWslInteractive(base: string, restArgs: readonly string[]): boolean {
  if (base === 'wsl') return !isWslNonInteractive(restArgs);
  if (base === 'cmd') return hasCmdInteractiveKSwitch(restArgs) || (!restArgs.includes('/?') && !restArgs.some(a => parseCmdExeSwitchArg(a)?.kind === 'c'));
  if (base !== 'pwsh' && base !== 'powershell') return false;
  for (let i = 0; i < restArgs.length; i++) {
    const a = restArgs[i];
    if (a === undefined || a === '--') break;
    const norm = normalizePwshFlagToken(a.toLowerCase());
    const colonIdx = norm.indexOf(':');
    const head = colonIdx !== -1 ? norm.slice(0, colonIdx) : norm;
    if (norm === '-i' || norm === '-interactive' || norm === '--interactive') return true;
    if (isPwshCommandFlag(head) || isPwshFileFlag(head) || isPwshEncodedCommandFlag(head)) break;
    if (shouldSkipPwshValueOperand(head, colonIdx !== -1, restArgs[i + 1])) { i++; continue; }
    if (!norm.startsWith('-') && norm !== '/?') break;
  }
  const parsed = parsePwshShellInvocation(restArgs);
  return parsed.kind === 'bare' || parsed.hasNoExit || (parsed.kind === 'inline-cmd' && !parsed.hasInlineOperand);
}

export const PHP_VALUE_FLAGS: ReadonlySet<string> = new Set(['-c', '-d', '-z', '--php-ini', '--define', '--zend-extension']);
const PHP_NON_INT_FLAGS: ReadonlySet<string> = new Set(['-v', '--version', '-h', '--help', '-i', '--info', '--ini', '-m', '--modules', '-r', '-f', '-l', '-B', '-R', '-F', '-E']);
const LUA_SHORT_INTERACTIVE_RE = /^-[^el]*i/;

export function hasLuaInteractiveFlag(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    if (a === '-e' || a === '-l') { i++; continue; }
    if (a.startsWith('-e') || a.startsWith('-l')) continue;
    if (a === '-i' || (!a.startsWith('--') && LUA_SHORT_INTERACTIVE_RE.test(a))) return true;
    if (!a.startsWith('-')) break;
  }
  return false;
}

const PERL_BODY_VALUE_FLAGS: ReadonlySet<string> = new Set(['-I', '-F']);
const RUBY_BODY_VALUE_FLAGS: ReadonlySet<string> = new Set(['-I', '-r', '-C', '-F', '-K', '-E', '--encoding']);
const RUBY_NON_EXEC_VALUE_CHARS: ReadonlySet<string> = new Set(['I', 'r', 'C', 'F', 'K', 'E']);
const RUBY_EXEC_STOP_CHARS: ReadonlySet<string> = new Set(['e']);
const PERL_SHORT_VALUE_CHARS: ReadonlySet<string> = new Set(['I', 'F', 'M', 'm', 'i', 'x', 'C', 'e', 'E']);
const PERL_TRAILING_VAL_CHARS: ReadonlySet<string> = new Set(['I', 'F']);
export const JS_SHORT_STOP_VAL_CHARS: ReadonlySet<string> = new Set(['r', 'C', 'L', 'd', 'l', 'F', 'P']);

export interface JsShortClusterInfo {
  readonly hasInteractive: boolean;
  readonly hasEval: boolean;
  readonly consumesNext: boolean;
}

/**
 * [INTENT]: Classify single-dash JS runtime short-flag clusters (`-ie`, `-pe`, `-ep`, `-ei`, `-ir`, `-ri`, `-ce`).
 * Short flags before `'e'`/`'p'` can combine `-i`; once `'e'`/`'p'` or a stop-value flag (`JS_SHORT_STOP_VAL_CHARS` or `bun`/`deno -c`) is
 * reached, trailing characters belong to attached operands so `'i'` after them (e.g., `-ei`, `-ri`) is not treated
 * as interactive. `'e'`/`'p'` clusters intentionally set `consumesNext = true` because Node/Bun still consume the next argv token as the eval operand.
 */
export function inspectJsShortCluster(arg: string, isBunOrDeno = false): JsShortClusterInfo | null {
  if (!arg.startsWith('-') || arg.startsWith('--') || arg.length < 2 || arg.includes('=')) return null;
  let hasInteractive = false;
  let hasEval = false;
  let consumesNext = false;
  for (let i = 1; i < arg.length; i++) {
    const ch = arg.charAt(i);
    if (ch === 'e' || ch === 'p') {
      hasEval = true;
      consumesNext = true;
      break;
    }
    if (JS_SHORT_STOP_VAL_CHARS.has(ch) || (isBunOrDeno && ch === 'c')) {
      consumesNext = i === arg.length - 1;
      break;
    }
    if (!((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z'))) return null;
    // [INVARIANT]: Bun `-i` means `--install=fallback` (auto-install) and Deno has no `-i` REPL flag; only Node-style runtimes treat `-i` as interactive.
    if (ch === 'i' && !isBunOrDeno) hasInteractive = true;
  }
  return { hasInteractive, hasEval, consumesNext };
}

export function isNodeShortEvalCluster(arg: string, isBunOrDeno = false): boolean {
  if (arg.length < 3) return false;
  return inspectJsShortCluster(arg, isBunOrDeno)?.hasEval === true;
}

function matchesTrailingShortChar(arg: string, endChars: ReadonlySet<string>, stopChars: ReadonlySet<string>): boolean {
  if (arg.startsWith('--') || !arg.startsWith('-') || arg.length < 3) return false;
  for (let i = 1; i < arg.length; i++) {
    const ch = arg[i] ?? '';
    if (endChars.has(ch)) return i === arg.length - 1;
    if (stopChars.has(ch)) return false;
  }
  return false;
}

export const isPerlValueShortCluster = (arg: string): boolean => matchesTrailingShortChar(arg, PERL_TRAILING_VAL_CHARS, PERL_SHORT_VALUE_CHARS);
export const isRubyValueShortCluster = (arg: string): boolean => matchesTrailingShortChar(arg, RUBY_NON_EXEC_VALUE_CHARS, RUBY_EXEC_STOP_CHARS);

export function isRubyExecFlagArg(arg: string): boolean {
  if (arg === '-e') return true;
  if (arg.startsWith('--') || !arg.startsWith('-') || arg.length < 2) return false;
  for (let i = 1; i < arg.length; i++) {
    const ch = arg[i] ?? '';
    if (ch === 'e') return true;
    if (RUBY_NON_EXEC_VALUE_CHARS.has(ch)) return false;
  }
  return false;
}

export interface PerlExecShortClusterInfo {
  readonly isExec: boolean;
  readonly consumesNext: boolean;
}

const PERL_EXEC_NONE: PerlExecShortClusterInfo = Object.freeze({ isExec: false, consumesNext: false });
const PERL_EXEC_ATTACHED: PerlExecShortClusterInfo = Object.freeze({ isExec: true, consumesNext: false });
const PERL_EXEC_NEXT: PerlExecShortClusterInfo = Object.freeze({ isExec: true, consumesNext: true });

export function inspectPerlExecShortCluster(arg: string): PerlExecShortClusterInfo {
  if (arg.startsWith('--') || !arg.startsWith('-') || arg.length < 2) return PERL_EXEC_NONE;
  for (let i = 1; i < arg.length; i++) {
    const ch = arg[i] ?? '';
    if (ch === 'e' || ch === 'E') return i === arg.length - 1 ? PERL_EXEC_NEXT : PERL_EXEC_ATTACHED;
    if (PERL_SHORT_VALUE_CHARS.has(ch)) return PERL_EXEC_NONE;
  }
  return PERL_EXEC_NONE;
}

export function isPerlExecShortCluster(arg: string): boolean {
  const res = inspectPerlExecShortCluster(arg);
  return res.isExec && res.consumesNext;
}

export function isPerlDebuggerFlag(arg: string): boolean {
  if (arg === '-d') return true;
  if (arg.startsWith('--') || !arg.startsWith('-') || arg.length < 2) return false;
  for (let i = 1; i < arg.length; i++) {
    const ch = arg[i] ?? '';
    if (PERL_SHORT_VALUE_CHARS.has(ch)) return false;
    if (ch === 'd') return arg[i + 1] !== ':';
  }
  return false;
}

export function isBodyScriptingReplInteractive(base: string, restArgs: readonly string[]): boolean {
  const isPhp = base === 'php';
  const isPerl = base === 'perl';
  let sawPerlExec = false;
  for (let i = 0; i < restArgs.length; i++) {
    const a = restArgs[i] ?? '';
    if (a === '--') return isPerl && sawPerlExec ? false : i + 1 >= restArgs.length;
    if (isPhp && (a === '-a' || a === '--interactive')) return true;
    if (isPerl && isPerlDebuggerFlag(a)) return true;
    if (a === '-v' || a === '-V' || a === '--version' || a === '-h' || a === '--help') return false;
    if (isPerl) {
      if (a.startsWith('-e') || a.startsWith('-E')) {
        sawPerlExec = true;
        if (a === '-e' || a === '-E') i++;
        continue;
      }
      const perlExec = inspectPerlExecShortCluster(a);
      if (perlExec.isExec) {
        sawPerlExec = true;
        if (perlExec.consumesNext) i++;
        continue;
      }
    }
    const isExec = isPhp ? (PHP_NON_INT_FLAGS.has(a) || a.startsWith('-r') || a.startsWith('-f')) : (!isPerl && isRubyExecFlagArg(a));
    if (isExec) return false;
    if (isPhp ? PHP_VALUE_FLAGS.has(a) : (isPerl ? (PERL_BODY_VALUE_FLAGS.has(a) || isPerlValueShortCluster(a)) : (RUBY_BODY_VALUE_FLAGS.has(a) || isRubyValueShortCluster(a)))) { i++; continue; }
    if (a.startsWith('-')) continue;
    return false;
  }
  return !(isPerl && sawPerlExec);
}
