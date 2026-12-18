// @ts-nocheck
import {
  INTERACTIVE_STRIP_TARGET_SET, JS_RUNTIME_CLI_SET, NON_POSIX_SHORT_SHELL_SET,
  POSIX_O_CLUSTER_RE, POSIX_SHELL_CLI_SET, PWSH_CLI_SET, SHORT_TI_CLUSTER_RE,
  SHORT_TI_FLAGS_GLOBAL_RE, SHORT_TI_FLAGS_RE, SSH_CLIENT_SET,
} from './repl-help-flags.js';
import { normalizePwshFlagToken } from '../argv/tool-specs.js';
import { JS_SHORT_STOP_VAL_CHARS, isPwshValueFlag } from './repl-runtime-parsers.js';
import { NODE_VALUE_FLAGS, PY_VALUE_FLAGS } from './repl-tui-constants.js';
import { isPwshCommandFlag, isPwshEncodedCommandFlag, isPwshFileFlag } from './system-command-context.js';
import { ANSI_RESET, ANSI_WARN } from '../ansi.js';

export const SHELL_VALUE_FLAGS: ReadonlySet<string> = new Set(['-o', '+o', '-O', '+O', '--rcfile', '--init-file']);
export const PHP_VALUE_FLAGS: ReadonlySet<string> = new Set(['-d', '-c', '-z', '--php-ini', '--define', '--zend-extension']);
export const DENO_BUN_VALUE_FLAGS: ReadonlySet<string> = new Set([...NODE_VALUE_FLAGS, '-c']);

const EMPTY_STRING_SET: ReadonlySet<string> = new Set();
const PWSH_VER_NUM_RE = /^\d+(?:\.\d+)*$/;
const SKIP_INTERACTIVE_STRIP_SET: ReadonlySet<string> = new Set([
  ...SSH_CLIENT_SET, 'perl', 'perl.exe', 'perl.cmd', 'redis-cli', 'redis-cli.exe',
  'ruby', 'ruby.exe', 'ruby.cmd', 'mysql', 'mysql.exe', 'scala', 'scala.exe', 'clojure', 'clojure.exe',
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

function stripJsShortInteractiveCluster(
  arg: string,
  isBunOrDeno: boolean,
): { nextArg: string | null; stripped: boolean; consumesNext: boolean } {
  let prefix = '';
  let stripped = false;
  for (let j = 1; j < arg.length; j++) {
    const ch = arg[j] ?? '';
    if (ch === 'e' || ch === 'p' || JS_SHORT_STOP_VAL_CHARS.has(ch) || (isBunOrDeno && ch === 'c')) {
      return {
        nextArg: `-${prefix}${arg.slice(j)}`,
        stripped,
        consumesNext: ch === 'e' || ch === 'p' || j === arg.length - 1,
      };
    }
    if (ch === 'i') {
      stripped = true;
      continue;
    }
    if (!((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z'))) {
      return { nextArg: arg, stripped: false, consumesNext: false };
    }
    prefix += ch;
  }
  return { nextArg: prefix.length > 0 ? `-${prefix}` : null, stripped, consumesNext: false };
}

function isStopFlagForRuntime(lower: string, isPosixShell: boolean, arg: string): boolean {
  if (arg === '--') return true;
  if (PWSH_CLI_SET.has(lower)) {
    const low = normalizePwshFlagToken(arg.toLowerCase());
    const colonIdx = low.indexOf(':');
    const head = colonIdx !== -1 ? low.slice(0, colonIdx) : low;
    if (isPwshCommandFlag(head) || isPwshFileFlag(head) || isPwshEncodedCommandFlag(head)) return true;
    return !low.startsWith('-') && low !== '/?';
  }
  if (!arg.startsWith('-')) return !(isPosixShell && arg.startsWith('+') && arg.length > 1);
  if (isPosixShell) return arg.startsWith('--command=');
  if (lower.startsWith('python')) return arg === '-c' || arg === '-m';
  if (lower === 'php' || lower === 'php.exe') return arg === '-r';
  if ((lower === 'perl' || lower === 'perl.exe') && arg === '-E') return true;
  if (JS_RUNTIME_CLI_SET.has(lower)) return false;
  return arg === '-e' || arg === '-p' || arg === '--eval' || arg === '--print' || arg === '-c' || arg === '--command';
}

/**
 * [INTENT]: Strip interactive/TTY flags (-i, -t, -a) from direct runtime invocations before REPL checks.
 */
export function stripNonSshInteractiveFlags(cmdBasename: string, args: string[]): void {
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
      if (isInteractiveTarget && arg.startsWith('-') && SHORT_TI_FLAGS_RE.test(arg)) {
        stripped = true;
        newArgs ??= args.slice(0, i);
        const outFlag = arg.replace(SHORT_TI_FLAGS_GLOBAL_RE, '');
        if (outFlag !== '-') newArgs.push(outFlag);
        newArgs.push(args[++i] ?? '');
      } else {
        const nextVal = args[++i] ?? '';
        newArgs?.push(arg, nextVal);
      }
      continue;
    }
    if (isJsRuntime && (arg === '-e' || arg === '-p' || arg === '--eval' || arg === '--print')) {
      newArgs?.push(arg);
      const nextVal = args[i + 1];
      if (nextVal !== undefined) { i++; newArgs?.push(nextVal); }
      continue;
    }
    if (isJsRuntime && arg.startsWith('-') && !arg.startsWith('--') && arg.length >= 2 && !arg.includes('=')) {
      const jsRes = stripJsShortInteractiveCluster(arg, isBunOrDeno);
      if (jsRes.stripped) { newArgs ??= args.slice(0, i); stripped = true; }
      if (jsRes.nextArg !== null) newArgs?.push(jsRes.nextArg);
      if (jsRes.consumesNext && i + 1 < args.length) { i++; newArgs?.push(args[i] ?? ''); }
      continue;
    }
    if (isStopFlagForRuntime(lower, isPosixShell, arg)) { newArgs?.push(...args.slice(i)); break; }
    const normPwsh = isPwshTarget ? normalizePwshFlagToken(arg.toLowerCase()) : '';
    if ((!isPhp && arg === '-i') || arg === '--interactive' || (isPhp && arg === '-a') || (isPwshTarget && (normPwsh === '-i' || normPwsh === '-interactive' || normPwsh === '--interactive'))) {
      newArgs ??= args.slice(0, i);
      stripped = true;
      continue;
    }
    if (lower.startsWith('python') && arg.startsWith('-') && !arg.startsWith('--') && arg.length > 1) {
      const pyRes = stripPythonShortFlag(arg);
      if (pyRes.stripped) { newArgs ??= args.slice(0, i); stripped = true; if (pyRes.nextArg !== null) newArgs.push(pyRes.nextArg); }
      else newArgs?.push(arg);
      if (pyRes.stopAfter) { newArgs?.push(...args.slice(i + 1)); break; }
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
    const pwshConsumes = isPwshTarget && (normPwsh.length >= 2 && '-version'.startsWith(normPwsh) ? PWSH_VER_NUM_RE.test(args[i + 1] ?? '') : isPwshValueFlag(normPwsh));
    if ((!arg.startsWith('-') && !(isPwshTarget && normPwsh.startsWith('-'))) || (!valSet.has(arg) && !pwshConsumes) || i + 1 >= args.length) continue;
    const valArg = args[++i];
    if (valArg !== undefined) newArgs?.push(valArg);
  }
  if (stripped && newArgs !== null) {
    args.length = 0;
    args.push(...newArgs);
    console.error(`\n${ANSI_WARN}   💡 AGENT HINT: Stripping interactive/TTY flags from ${cmdBasename} to prevent hanging... (Frictionless Recovery)${ANSI_RESET}`);
  }
}
