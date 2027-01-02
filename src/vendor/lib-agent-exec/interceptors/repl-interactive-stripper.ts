// @ts-nocheck
import {
  INTERACTIVE_STRIP_TARGET_SET, JS_RUNTIME_CLI_SET, NON_POSIX_SHORT_SHELL_SET,
  POSIX_O_CLUSTER_RE, POSIX_SHELL_CLI_SET, POSIX_SHELL_CLUSTER_C_RE, PWSH_CLI_SET, SHORT_TI_CLUSTER_RE,
  SHORT_TI_FLAGS_GLOBAL_RE, SHORT_TI_FLAGS_RE, SSH_CLIENT_SET,
} from './repl-help-flags.js';
import { PWSH_VERSION_VALUE_RE, normalizePwshFlagToken } from '../argv/tool-specs.js';
import { JS_SHORT_STOP_VAL_CHARS, NODE_VALUE_FLAGS, PHP_VALUE_FLAGS, PY_VALUE_FLAGS, isPwshValueFlag } from './repl-runtime-parsers.js';
import { isPwshCommandFlag, isPwshEncodedCommandFlag, isPwshFileFlag } from './system-command-context.js';
import { ANSI_RESET, ANSI_WARN } from '../ansi.js';

export const SHELL_VALUE_FLAGS: ReadonlySet<string> = new Set(['-o', '+o', '-O', '+O', '--rcfile', '--init-file']);
export { PHP_VALUE_FLAGS };
export const DENO_BUN_VALUE_FLAGS: ReadonlySet<string> = new Set([...NODE_VALUE_FLAGS, '-c']);

const EMPTY_STRING_SET: ReadonlySet<string> = new Set();
const JS_EVAL_PRINT_CLUSTER_RE = /^[ep]+$/;
const NODE_EVAL_PRINT_CLUSTER_RE = /^[epc]+$/;

function pushSlice(target: string[] | null, src: readonly string[], start: number): void {
  if (target === null) return;
  for (let k = start; k < src.length; k++) {
    const item = src[k];
    if (item !== undefined) target.push(item);
  }
}
const SKIP_INTERACTIVE_STRIP_SET: ReadonlySet<string> = new Set([
  ...SSH_CLIENT_SET, 'perl', 'perl.exe', 'perl.cmd', 'redis-cli', 'redis-cli.exe',
  'ruby', 'ruby.exe', 'ruby.cmd', 'mysql', 'mysql.exe', 'mysql.cmd', 'scala', 'scala.exe', 'clojure', 'clojure.exe',
  'ghci', 'ghci.exe',
]);

function stripPythonShortFlag(arg: string): { nextArg: string | null; stopAfter: boolean; stripped: boolean; consumesNext: boolean } {
  let prefix = '';
  let stripped = false;
  for (let j = 1; j < arg.length; j++) {
    const ch = arg[j] ?? '';
    if (ch === 'c' || ch === 'm' || ch === 'W' || ch === 'X') {
      return {
        nextArg: `-${prefix}${arg.slice(j)}`,
        stopAfter: ch === 'c' || ch === 'm',
        stripped,
        consumesNext: (ch === 'W' || ch === 'X') && j + 1 === arg.length,
      };
    }
    if (ch === 'i' || ch === 't') {
      stripped = true;
      continue;
    }
    prefix += ch;
  }
  return { nextArg: prefix.length > 0 ? `-${prefix}` : null, stopAfter: false, stripped, consumesNext: false };
}

/**
 * [INVARIANT]: Halts at `e`, `p`, `JS_SHORT_STOP_VAL_CHARS`, or (`isBunOrDeno && 'c'`) so trailing `i`
 * inside attached operands (e.g., `-ei`, `-ri`, `-ci`) is preserved. `consumesNext` is true for pure
 * eval/print clusters (`-ep`, `-pe`, and Node `-ec`/`-pc`/`-epc` where `-c` is boolean `--check`, NOT
 * Bun/Deno where `-c` is `--config` value flag) even when `j < arg.length - 1`, while attached-operand
 * tokens like `-e1` keep `consumesNext: false`.
 */
function stripJsShortInteractiveCluster(
  arg: string,
  isBunOrDeno: boolean,
): { nextArg: string | null; stripped: boolean; consumesNext: boolean } {
  let prefix = '';
  let stripped = false;
  for (let j = 1; j < arg.length; j++) {
    const ch = arg[j] ?? '';
    if (ch === 'e' || ch === 'p' || JS_SHORT_STOP_VAL_CHARS.has(ch) || (isBunOrDeno && ch === 'c')) {
      const rest = arg.slice(j);
      const isEvalPrintCluster =
        (ch === 'e' || ch === 'p') &&
        (isBunOrDeno ? JS_EVAL_PRINT_CLUSTER_RE : NODE_EVAL_PRINT_CLUSTER_RE).test(rest);
      return {
        nextArg: stripped ? `-${prefix}${rest}` : arg,
        stripped,
        consumesNext: j === arg.length - 1 || isEvalPrintCluster,
      };
    }
    if (ch === 'i' && !isBunOrDeno) {
      if (!stripped) prefix = arg.slice(1, j);
      stripped = true;
      continue;
    }
    if (!((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z'))) {
      return { nextArg: arg, stripped: false, consumesNext: false };
    }
    if (stripped) prefix += ch;
  }
  return { nextArg: stripped ? (prefix.length > 0 ? `-${prefix}` : null) : arg, stripped, consumesNext: false };
}

function isStopFlagForRuntime(lower: string, isPosixShell: boolean, arg: string, normPwsh: string): boolean {
  if (arg === '--') return true;
  if (normPwsh.length > 0) {
    const colonIdx = normPwsh.indexOf(':');
    const head = colonIdx !== -1 ? normPwsh.slice(0, colonIdx) : normPwsh;
    if (isPwshCommandFlag(head) || isPwshFileFlag(head) || isPwshEncodedCommandFlag(head)) return true;
    return !normPwsh.startsWith('-') && normPwsh !== '/?';
  }
  if (!arg.startsWith('-')) return !(isPosixShell && arg.startsWith('+') && arg.length > 1);
  if (isPosixShell) return arg === '-c' || arg === '--command' || arg.startsWith('--command=');
  if (lower.startsWith('python')) return arg === '-c' || arg === '-m';
  if (lower === 'php' || lower === 'php.exe') return arg === '-r';
  if (JS_RUNTIME_CLI_SET.has(lower)) return false;
  return arg === '-e' || arg === '-p' || arg === '--eval' || arg === '--print' || arg === '-c' || arg === '--command';
}

function commitStrippedArgs(
  args: string[], newArgs: string[], cmdBasename: string, silent: boolean, onSync?: () => void,
): void {
  args.length = 0;
  args.push(...newArgs);
  onSync?.();
  if (!silent) {
    console.error(`\n${ANSI_WARN}   💡 AGENT HINT: Stripping interactive/TTY flags from ${cmdBasename} to prevent hanging... (Frictionless Recovery)${ANSI_RESET}`);
  }
}

function handlePosixOCluster(
  args: readonly string[],
  i: number,
  arg: string,
  isInteractiveTarget: boolean,
  newArgs: string[] | null,
): { newArgs: string[] | null; stripped: boolean; nextIndex: number; stop: boolean } {
  let out = newArgs;
  let stripped = false;
  let idx = i;
  if (isInteractiveTarget && arg.startsWith('-') && SHORT_TI_FLAGS_RE.test(arg)) {
    stripped = true;
    out ??= args.slice(0, idx);
    const outFlag = arg.replace(SHORT_TI_FLAGS_GLOBAL_RE, '');
    if (outFlag !== '-') out.push(outFlag);
    out.push(args[++idx] ?? '');
  } else {
    const nextVal = args[++idx] ?? '';
    out?.push(arg, nextVal);
  }
  const stop = arg.includes('c');
  if (stop) pushSlice(out, args, idx + 1);
  return { newArgs: out, stripped, nextIndex: idx, stop };
}

function handlePosixClusterC(
  args: readonly string[],
  i: number,
  arg: string,
  canStrip: boolean,
  newArgs: string[] | null,
): { newArgs: string[] | null; stripped: boolean } {
  if (canStrip && SHORT_TI_CLUSTER_RE.test(arg)) {
    const out = newArgs ?? args.slice(0, i);
    out.push(arg.replace(SHORT_TI_FLAGS_GLOBAL_RE, ''));
    pushSlice(out, args, i + 1);
    return { newArgs: out, stripped: true };
  }
  pushSlice(newArgs, args, i);
  return { newArgs, stripped: false };
}

/**
 * [INTENT]: Strip interactive/TTY flags (`-i`, `-t`, `-a`, `--interactive`, `--interactive=*`, and PowerShell `-interactive`/`--interactive`) from direct runtime invocations before REPL checks.
 * [SIDE-EFFECT]: Mutates `args` in place and invokes `onSync?.()` whenever flags are stripped; logs a stderr warning when flags are stripped and `silent` is `false`.
 */
export function stripNonSshInteractiveFlags(cmdBasename: string, args: string[], silent = false, onSync?: () => void): void {
  const lower = cmdBasename.toLowerCase();
  if (SKIP_INTERACTIVE_STRIP_SET.has(lower)) return;
  const usesPosixShortFlags = !NON_POSIX_SHORT_SHELL_SET.has(lower);
  const isInteractiveTarget = INTERACTIVE_STRIP_TARGET_SET.has(lower);
  const isPosixShell = POSIX_SHELL_CLI_SET.has(lower);
  const isJsRuntime = JS_RUNTIME_CLI_SET.has(lower);
  const isBunOrDeno = lower.startsWith('bun') || lower.startsWith('deno');
  const isPhp = lower === 'php' || lower === 'php.exe';
  const valSet = isJsRuntime
    ? (isBunOrDeno ? DENO_BUN_VALUE_FLAGS : NODE_VALUE_FLAGS)
    : (isPosixShell ? SHELL_VALUE_FLAGS : (isPhp ? PHP_VALUE_FLAGS : (lower.startsWith('python') ? PY_VALUE_FLAGS : EMPTY_STRING_SET)));
  const isPwshTarget = PWSH_CLI_SET.has(lower);
  let stripped = false;
  let newArgs: string[] | null = null;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (isPosixShell && !arg.startsWith('--') && POSIX_O_CLUSTER_RE.test(arg) && i + 1 < args.length) {
      const oRes = handlePosixOCluster(args, i, arg, isInteractiveTarget, newArgs);
      newArgs = oRes.newArgs;
      if (oRes.stripped) stripped = true;
      i = oRes.nextIndex;
      if (oRes.stop) break;
      continue;
    }
    if (isJsRuntime && (arg === '-e' || arg === '-p' || arg === '--eval' || arg === '--print')) {
      newArgs?.push(arg);
      if (i + 1 < args.length) { const v = args[++i]; if (v !== undefined) newArgs?.push(v); }
      continue;
    }
    if (isJsRuntime && arg.startsWith('-') && !arg.startsWith('--') && arg.length >= 2 && !arg.includes('=')) {
      const jsRes = stripJsShortInteractiveCluster(arg, isBunOrDeno);
      if (jsRes.stripped) { newArgs ??= args.slice(0, i); stripped = true; }
      if (jsRes.nextArg !== null) newArgs?.push(jsRes.nextArg);
      if (jsRes.consumesNext && i + 1 < args.length) { const v = args[++i]; if (v !== undefined) newArgs?.push(v); }
      continue;
    }
    if (isPosixShell && !arg.startsWith('--') && POSIX_SHELL_CLUSTER_C_RE.test(arg)) {
      const cRes = handlePosixClusterC(args, i, arg, isInteractiveTarget && usesPosixShortFlags, newArgs);
      newArgs = cRes.newArgs;
      if (cRes.stripped) stripped = true;
      break;
    }
    const normPwsh = isPwshTarget ? normalizePwshFlagToken(arg.toLowerCase()) : '';
    if (isStopFlagForRuntime(lower, isPosixShell, arg, normPwsh)) { pushSlice(newArgs, args, i); break; }
    if ((!isPhp && !isBunOrDeno && arg === '-i') || arg === '--interactive' || (isJsRuntime && arg.startsWith('--interactive=')) || (isPhp && arg === '-a') || (isPwshTarget && (normPwsh === '-i' || normPwsh === '-interactive' || normPwsh === '--interactive'))) {
      newArgs ??= args.slice(0, i);
      stripped = true;
      continue;
    }
    if (lower.startsWith('python') && arg.startsWith('-') && !arg.startsWith('--') && arg.length > 1) {
      const pyRes = stripPythonShortFlag(arg);
      if (pyRes.stripped) { newArgs ??= args.slice(0, i); stripped = true; if (pyRes.nextArg !== null) newArgs.push(pyRes.nextArg); }
      else newArgs?.push(arg);
      if (pyRes.stopAfter) { pushSlice(newArgs, args, i + 1); break; }
      if (pyRes.consumesNext && i + 1 < args.length) { const v = args[++i]; if (v !== undefined) newArgs?.push(v); }
      continue;
    }
    if (isInteractiveTarget && usesPosixShortFlags && SHORT_TI_CLUSTER_RE.test(arg)) {
      newArgs ??= args.slice(0, i);
      const nextArg = arg.replace(SHORT_TI_FLAGS_GLOBAL_RE, '');
      if (nextArg !== '-') newArgs.push(nextArg);
      stripped = true;
      continue;
    }
    newArgs?.push(arg);
    const pwshConsumes = isPwshTarget && (normPwsh.length >= 2 && '-version'.startsWith(normPwsh) ? PWSH_VERSION_VALUE_RE.test(args[i + 1] ?? '') : isPwshValueFlag(normPwsh));
    const hasVal = valSet.has(isJsRuntime && arg.startsWith('--') && arg.includes('_') ? `--${arg.slice(2).replaceAll('_', '-')}` : arg);
    if ((!arg.startsWith('-') && !(isPwshTarget && normPwsh.startsWith('-'))) || (!hasVal && !pwshConsumes) || i + 1 >= args.length) continue;
    const valArg = args[++i];
    if (valArg !== undefined) newArgs?.push(valArg);
  }
  if (stripped && newArgs !== null) commitStrippedArgs(args, newArgs, cmdBasename, silent, onSync);
}
