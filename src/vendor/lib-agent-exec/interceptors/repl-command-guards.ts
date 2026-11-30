// @ts-nocheck
import { parseCmdExeSwitchArg } from '../path-convert.js';
import {
  DB_CLIENTS, DEBUGGABLE_JS_CLI_SET, INTERACTIVE_STRIP_TARGET_SET, JS_RUNTIME_CLI_SET,
  NON_POSIX_SHORT_SHELL_SET, POSIX_O_CLUSTER_RE, POSIX_SHELL_CLI_SET, PWSH_CLI_SET, PYTHON_CLI_SET,
  RUBY_PERL_CLI_SET, SHORT_TI_CLUSTER_RE, SHORT_TI_FLAGS_GLOBAL_RE, SHORT_TI_FLAGS_RE, SSH_CLIENT_SET,
  isHelpOrVersion,
} from './repl-help-flags.js';
import { isNodeShortEvalCluster, isPerlDebuggerFlag, isPerlExecShortCluster, isPerlValueShortCluster, isPwshValueFlag, isRubyExecFlagArg, isRubyValueShortCluster } from './repl-runtime-parsers.js';
import {
  BODY_PM_WRAPPERS, NODE_VALUE_FLAGS, PWSH_EXEC_FLAGS, PY_VALUE_FLAGS, REPL_COMMANDS, TUI_COMMANDS, collectSshPositionals,
  hasCmdInteractiveKSwitch, hasLuaInteractiveFlag, hasNodeDebuggerArg, hasPythonPdbArg, hasSftpBatchFileFlag,
  isAdbShellInteractive, isDbNonInteractive, isPythonValueShortCluster, isWslNonInteractive,
  unwrapBodyPmWrapperTokens, unwrapShellWrapperChain,
} from './repl-tui-constants.js';
import { checkPriorityWatchAndShellGuards, encodeInlinePwshInvocation } from './repl-watch-pwsh-guards.js';
import { isPwshCommandFlag, isPwshEncodedCommandFlag, isPwshFileFlag } from './system-command-context.js';
import type { ExecutionContext } from './types.js';
import { getAgentExecReadmeUrl } from './utils.js';

export { isHelpOrVersion };

const REPL_COMMAND_SET: ReadonlySet<string> = new Set(REPL_COMMANDS);
const TUI_COMMAND_SET: ReadonlySet<string> = new Set(TUI_COMMANDS);
const EMPTY_STRING_SET: ReadonlySet<string> = new Set();

function blockExecution(hint: string, details: readonly string[] = []): never {
  console.error(`\n   💡 AGENT HINT: ${hint}\n\x1b[38;5;208m   🛠️ AUTONOMOUS HEALING: Execution blocked. Fix parameters or invoke the appropriate native tool (logged for CMS-03). Ref: [AGENT_README.md](${getAgentExecReadmeUrl()})\x1b[0m`);
  for (const line of details) console.error(`   ${line}`);
  process.exit(1);
}

const SKIP_INTERACTIVE_STRIP_SET: ReadonlySet<string> = new Set([
  ...SSH_CLIENT_SET, 'perl', 'perl.exe', 'perl.cmd', 'redis-cli', 'redis-cli.exe',
  'ruby', 'ruby.exe', 'ruby.cmd', 'mysql', 'mysql.exe', 'scala', 'scala.exe',
]);
const INTERP_VALUE_FLAGS_STRIP: ReadonlySet<string> = new Set([
  ...NODE_VALUE_FLAGS, '-W', '-X', '--check-hash-based-pycs', '--rcfile', '--init-file',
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

const PWSH_STOP_FLAG_SET: ReadonlySet<string> = new Set(['-c', '-command', '-f', '-file', '-ec', '-encodedcommand', '-en']);

function isStopFlagForRuntime(lower: string, isPosixShell: boolean, arg: string): boolean {
  if (arg === '--') return true;
  if (!arg.startsWith('-')) return !(isPosixShell && arg.startsWith('+') && arg.length > 1);
  if (isPosixShell) return arg === '-c' || arg === '--command';
  if (lower.startsWith('python')) return arg === '-c' || arg === '-m';
  if (lower === 'php' || lower === 'php.exe') return arg === '-r';
  if (PWSH_CLI_SET.has(lower)) {
    const low = arg.toLowerCase();
    const colonIdx = low.indexOf(':');
    const head = colonIdx !== -1 ? low.slice(0, colonIdx) : low;
    return PWSH_STOP_FLAG_SET.has(head);
  }
  if ((lower === 'perl' || lower === 'perl.exe') && arg === '-E') return true;
  if (JS_RUNTIME_CLI_SET.has(lower)) return false;
  return arg === '-e' || arg === '-p' || arg === '--eval' || arg === '--print' || arg === '-c' || arg === '--command';
}

function stripNonSshInteractiveFlags(cmdBasename: string, args: string[]): void {
  const lower = cmdBasename.toLowerCase();
  if (SKIP_INTERACTIVE_STRIP_SET.has(lower)) return;
  const usesPosixShortFlags = !NON_POSIX_SHORT_SHELL_SET.has(lower);
  const isInteractiveTarget = INTERACTIVE_STRIP_TARGET_SET.has(lower);
  const isPosixShell = POSIX_SHELL_CLI_SET.has(lower);
  const isJsRuntime = JS_RUNTIME_CLI_SET.has(lower);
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
      if (arg.startsWith('-') && arg.slice(1).includes('c')) { newArgs?.push(...args.slice(i + 1)); break; }
      continue;
    }
    if (isJsRuntime && (arg === '-e' || arg === '-p' || arg === '--eval' || arg === '--print' || isNodeShortEvalCluster(arg))) {
      newArgs?.push(arg);
      if (i + 1 < args.length) { const nextVal = args[++i]; if (nextVal !== undefined) newArgs?.push(nextVal); }
      continue;
    }
    if (isStopFlagForRuntime(lower, isPosixShell, arg)) { newArgs?.push(...args.slice(i)); break; }
    const isPhp = lower === 'php' || lower === 'php.exe';
    if ((!isPhp && arg === '-i') || arg === '--interactive' || (isPhp && arg === '-a')) {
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
    if (!arg.startsWith('-') || !INTERP_VALUE_FLAGS_STRIP.has(arg) || i + 1 >= args.length) continue;
    const valArg = args[++i];
    if (valArg !== undefined) newArgs?.push(valArg);
  }
  if (stripped && newArgs !== null) {
    args.length = 0;
    args.push(...newArgs);
    console.error(`\n   💡 AGENT HINT: Stripping interactive/TTY flags from ${cmdBasename} to prevent hanging... (Frictionless Recovery)`);
  }
}

const PY_SHORT_CM_EXEC_RE = /^-[a-bd-ln-zA-VY-Z]*[cm]/;

function matchesAttachedRuntimeExec(
  low: string,
  execFlags: readonly string[],
  useColonBoundary = false,
  noShortPrefix = false,
): boolean {
  return execFlags.some((f) => {
    if (low === f) return true;
    if (f.startsWith('--') || useColonBoundary) return low.startsWith(`${f}=`) || (useColonBoundary && low.startsWith(`${f}:`));
    if (noShortPrefix) return low.startsWith(`${f}=`) || ((f === '-M' || f === '-X') && low.startsWith(`${f}:`));
    return low.startsWith(f) && low.length > f.length;
  });
}

function hasRuntimeExecutionArg(
  args: readonly string[],
  valueFlags: ReadonlySet<string>,
  execFlags: readonly string[],
  options: { isSlashSwitch?: boolean; caseSensitiveShort?: boolean; useColonBoundary?: boolean; requireExecFlag?: boolean; noShortPrefix?: boolean; valueFlagMatcher?: (flag: string) => boolean; execFlagMatcher?: (flag: string) => boolean } = {},
): boolean {
  const { isSlashSwitch = false, caseSensitiveShort = false, useColonBoundary = false, requireExecFlag = false, noShortPrefix = false, valueFlagMatcher, execFlagMatcher } = options;
  let sawShellStdin = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (arg === '--') return !sawShellStdin && !requireExecFlag && i + 1 < args.length;
    if (
      !requireExecFlag &&
      !sawShellStdin &&
      !arg.startsWith('-') &&
      !(isSlashSwitch && arg.startsWith('/')) &&
      !(valueFlags === SHELL_VALUE_FLAGS && arg.startsWith('+') && arg.length > 1)
    ) {
      return true;
    }
    const eq = arg.indexOf('=');
    const key = eq === -1 ? arg : arg.slice(0, eq);
    const lowKey = key.toLowerCase();
    const normLongKey = key.startsWith('--') ? `--${lowKey.slice(2).replaceAll('_', '-')}` : undefined;
    const isCombinedShellO = valueFlags === SHELL_VALUE_FLAGS
      && POSIX_O_CLUSTER_RE.test(arg)
      && !(arg.startsWith('-') && arg.slice(1).includes('c'));
    if (valueFlags === SHELL_VALUE_FLAGS && !arg.startsWith('--') && arg.startsWith('-') && !arg.slice(1).includes('c') && arg.slice(1).includes('s')) {
      sawShellStdin = true;
    }
    if (
      (eq === -1 && (valueFlags.has(key) || (normLongKey !== undefined && valueFlags.has(normLongKey)) || (!caseSensitiveShort && valueFlags.has(lowKey)) || valueFlagMatcher?.(arg) === true)) ||
      isCombinedShellO ||
      (valueFlags === PY_VALUE_FLAGS && isPythonValueShortCluster(arg))
    ) {
      i++;
      continue;
    }
    const candidate = caseSensitiveShort ? arg : arg.toLowerCase();
    if (valueFlags === PY_VALUE_FLAGS && !arg.startsWith('--') && PY_SHORT_CM_EXEC_RE.test(arg)) return true;
    if (matchesAttachedRuntimeExec(candidate, execFlags, useColonBoundary, noShortPrefix) || execFlagMatcher?.(candidate) === true) return true;
  }
  return false;
}

const SHELL_VALUE_FLAGS: ReadonlySet<string> = new Set(['-o', '+o', '-O', '+O', '--rcfile', '--init-file']);
const RUBY_VALUE_FLAGS: ReadonlySet<string> = new Set(['-r', '-I', '-F', '-C', '-K', '-E', '--encoding']);
const PERL_VALUE_FLAGS: ReadonlySet<string> = new Set(['-I', '-F']);
const PHP_VALUE_FLAGS: ReadonlySet<string> = new Set(['-d', '-c', '-z', '--php-ini', '--define', '--zend-extension']);

const FTP_TELNET_CLI_SET: ReadonlySet<string> = new Set(['ftp', 'ftp.exe', 'telnet', 'telnet.exe']);
const NODE_EXEC_FLAGS = ['-e', '--eval', '-p', '--print'] as const;
const PY_EXEC_FLAGS = ['-c', '-m'] as const;
const SHELL_EXEC_FLAGS = ['-c'] as const;
const POSIX_SHELL_CLUSTER_C_RE = /^-[a-np-zA-NP-Z]*c/;
const isPosixShellExecFlag = (arg: string): boolean => arg === '--command'
  || arg.startsWith('--command=')
  || (!arg.startsWith('--') && POSIX_SHELL_CLUSTER_C_RE.test(arg));
const PWSH_EXEC_ARG_FLAGS = ['-c', '-command', '-file', '-f', '-ec', '-encodedcommand', '-en'] as const;
const RUBY_EXEC_FLAGS = ['-e'] as const;
const PERL_EXEC_FLAGS = ['-e', '-E'] as const;
const PERL_NON_EXEC_VALUE_CHARS: ReadonlySet<string> = new Set(['I', 'F', 'M', 'm', 'i', 'x', 'C']);
function isPerlExecFlagArg(arg: string): boolean {
  if (arg === '-e' || arg === '-E') return true;
  if (arg.startsWith('--') || !arg.startsWith('-') || arg.length < 2) return false;
  for (let i = 1; i < arg.length; i++) {
    const ch = arg[i] ?? '';
    if (ch === 'e' || ch === 'E') return true;
    if (PERL_NON_EXEC_VALUE_CHARS.has(ch)) return false;
  }
  return false;
}
const PHP_EXEC_FLAGS = ['-r', '-i', '--info', '--ini', '-m', '--modules'] as const;
const CMD_EXEC_FLAGS = ['/c', '/r'] as const;
const ALWAYS_INTERACTIVE_REPL_SET: ReadonlySet<string> = new Set(['irb', 'pry', 'iex', 'tinker', 'ghci', 'hugs']);
const LUA_VALUE_FLAGS: ReadonlySet<string> = new Set(['-l']);
const LUA_EXEC_FLAGS = ['-e'] as const;
const BATCH_SCRIPT_REPL_SET: ReadonlySet<string> = new Set(['scala', 'clojure', 'sbcl', 'kdb', 'q', 'r']);
const BATCH_SCRIPT_VALUE_FLAGS: ReadonlySet<string> = new Set(['--load', '-cp', '--classpath', '-classpath', '-encoding', '--encoding', '-i', '-T', '-A']);
const BATCH_SCRIPT_EXEC_FLAGS = ['-e', '--eval', '-c', '-f', '--file', '--script', '--batch', '--slave', '-M', '-X'] as const;

const DENO_BUN_VALUE_FLAGS: ReadonlySet<string> = new Set([...NODE_VALUE_FLAGS, '-c']);

function isPwshColonExecArg(candidate: string): boolean {
  const sepIdx = candidate.search(/[:=]/);
  if (sepIdx <= 0 || sepIdx + 1 >= candidate.length) return false;
  const head = candidate.slice(0, sepIdx);
  return isPwshCommandFlag(head) || isPwshFileFlag(head) || isPwshEncodedCommandFlag(head);
}

function hasPerlDebuggerFlag(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    if (isPerlDebuggerFlag(a)) return true;
    if (PERL_VALUE_FLAGS.has(a) || isPerlValueShortCluster(a) || a === '-e' || a === '-E' || isPerlExecShortCluster(a)) { i++; continue; }
    if (a.startsWith('-e') || a.startsWith('-E')) continue;
    if (!a.startsWith('-')) break;
  }
  return false;
}

function getReplBlockReason(cmdBasename: string, args: readonly string[], skipDebuggerCheck = false): string | null {
  if (args.length === 0) return 'without arguments or stdin';
  const lower = cmdBasename.toLowerCase();
  if (JS_RUNTIME_CLI_SET.has(lower)) {
    const mode = lower.startsWith('deno') ? 'deno' : (lower.startsWith('bun') ? 'bun' : 'none');
    if (!skipDebuggerCheck && DEBUGGABLE_JS_CLI_SET.has(lower) && hasNodeDebuggerArg(args, lower.startsWith('node'), mode)) return 'with a debugging flag';
    if (hasRuntimeExecutionArg(args, mode !== 'none' ? DENO_BUN_VALUE_FLAGS : NODE_VALUE_FLAGS, NODE_EXEC_FLAGS, { caseSensitiveShort: true, noShortPrefix: true, execFlagMatcher: isNodeShortEvalCluster })) return null;
    return isHelpOrVersion(cmdBasename, args) ? null : 'with only flags and no script execution flags';
  }
  if (DB_CLIENTS.has(lower)) {
    if (isDbNonInteractive(lower, args)) return null;
    return isHelpOrVersion(cmdBasename, args) ? null : 'as a DB client without execution flags';
  }
  if (SSH_CLIENT_SET.has(lower)) {
    if ((lower === 'sftp' || lower === 'sftp.exe') && hasSftpBatchFileFlag(args)) return null;
    if (collectSshPositionals(args, lower).length >= 2) return null;
    return isHelpOrVersion(cmdBasename, args) ? null : 'as a naked shell/connection without commands';
  }
  if (FTP_TELNET_CLI_SET.has(lower)) return isHelpOrVersion(cmdBasename, args) ? null : 'as a naked shell/connection without commands';
  if (PYTHON_CLI_SET.has(lower)) {
    if (hasRuntimeExecutionArg(args, PY_VALUE_FLAGS, PY_EXEC_FLAGS)) return null;
    return isHelpOrVersion(cmdBasename, args) ? null : 'with only flags and no script execution flags';
  }
  if (POSIX_SHELL_CLI_SET.has(lower)) {
    if (hasRuntimeExecutionArg(args, SHELL_VALUE_FLAGS, SHELL_EXEC_FLAGS, { caseSensitiveShort: true, execFlagMatcher: isPosixShellExecFlag })) return null;
    return isHelpOrVersion(cmdBasename, args) ? null : 'with only flags and no script execution flags';
  }
  if (PWSH_CLI_SET.has(lower)) {
    if (hasRuntimeExecutionArg(args, PWSH_EXEC_FLAGS, PWSH_EXEC_ARG_FLAGS, { useColonBoundary: true, valueFlagMatcher: isPwshValueFlag, execFlagMatcher: isPwshColonExecArg })) return null;
    return isHelpOrVersion(cmdBasename, args) ? null : 'with only flags and no script execution flags';
  }
  if (RUBY_PERL_CLI_SET.has(lower)) {
    const isPerl = lower.startsWith('perl');
    if (isPerl && !isHelpOrVersion(cmdBasename, args) && hasPerlDebuggerFlag(args)) return 'with interactive debugger flag (-d)';
    if (hasRuntimeExecutionArg(args, isPerl ? PERL_VALUE_FLAGS : RUBY_VALUE_FLAGS, isPerl ? PERL_EXEC_FLAGS : RUBY_EXEC_FLAGS, { caseSensitiveShort: true, execFlagMatcher: isPerl ? isPerlExecFlagArg : isRubyExecFlagArg, valueFlagMatcher: isPerl ? isPerlValueShortCluster : isRubyValueShortCluster })) return null;
    return isHelpOrVersion(cmdBasename, args) ? null : 'with only flags and no script execution flags';
  }
  if (lower === 'php' || lower === 'php.exe') {
    if (hasRuntimeExecutionArg(args, PHP_VALUE_FLAGS, PHP_EXEC_FLAGS, { caseSensitiveShort: true })) return null;
    return isHelpOrVersion(cmdBasename, args) ? null : 'with only flags and no script execution flags';
  }
  if (lower === 'cmd' || lower === 'cmd.exe') {
    if (hasCmdInteractiveKSwitch(args)) return isHelpOrVersion(cmdBasename, args) ? null : 'with interactive /k switch';
    const hasCmdSwitch = args.some((a) => {
      const parsed = parseCmdExeSwitchArg(a);
      return parsed !== null && parsed.kind === 'c';
    });
    if (hasCmdSwitch || hasRuntimeExecutionArg(args, EMPTY_STRING_SET, CMD_EXEC_FLAGS, { isSlashSwitch: true, useColonBoundary: true, requireExecFlag: true })) return null;
    return isHelpOrVersion(cmdBasename, args) ? null : 'with only flags and no script execution flags';
  }
  if (lower === 'wsl' || lower === 'wsl.exe') {
    if (isWslNonInteractive(args)) return null;
    return isHelpOrVersion(cmdBasename, args) ? null : 'with only session flags and no command';
  }
  if (lower === 'adb' || lower === 'adb.exe') {
    if (isAdbShellInteractive(args)) return isHelpOrVersion(cmdBasename, args) ? null : 'as interactive adb shell without command';
    return null;
  }
  return getSecondaryReplBlockReason(lower, cmdBasename, args);
}

function getSecondaryReplBlockReason(lower: string, cmdBasename: string, args: readonly string[]): string | null {
  const baseNoExt = lower.endsWith('.exe') ? lower.slice(0, -4) : lower;
  if (baseNoExt === 'lua') {
    if (hasRuntimeExecutionArg(args, LUA_VALUE_FLAGS, LUA_EXEC_FLAGS, { caseSensitiveShort: true })) return null;
    return isHelpOrVersion(cmdBasename, args) ? null : 'with only flags and no script execution flags';
  }
  if (ALWAYS_INTERACTIVE_REPL_SET.has(baseNoExt)) {
    if (baseNoExt === 'ghci') {
      const ddIdx = args.indexOf('--');
      const preDd = ddIdx === -1 ? args : args.slice(0, ddIdx);
      if (preDd.some(a => a === '-e' || a.startsWith('-e=') || a === '--eval')) return null;
    }
    return isHelpOrVersion(cmdBasename, args) ? null : 'as an interactive REPL';
  }
  if (baseNoExt === 'erl') {
    if (args.some(a => a === '-noshell' || a === '-eval' || a === '-s' || a === '-run')) return null;
    return isHelpOrVersion(cmdBasename, args) ? null : 'as an interactive Erlang shell';
  }
  if (BATCH_SCRIPT_REPL_SET.has(baseNoExt)) {
    if (hasRuntimeExecutionArg(args, BATCH_SCRIPT_VALUE_FLAGS, BATCH_SCRIPT_EXEC_FLAGS, { caseSensitiveShort: true, noShortPrefix: true })) return null;
    return isHelpOrVersion(cmdBasename, args) ? null : 'with only flags and no script execution flags';
  }
  if (baseNoExt === 'openssl') {
    if (args.some(a => !a.startsWith('-'))) return null;
    return isHelpOrVersion(cmdBasename, args) ? null : 'without subcommand';
  }
  return null;
}

function findWrappedJsDebuggerTarget(cmdBasename: string, args: readonly string[]): string | null {
  let curCmd = cmdBasename;
  let curArgs = args;
  for (let hop = 0; hop < 4; hop++) {
    const nonPm = unwrapShellWrapperChain(curCmd, curArgs, false);
    curCmd = nonPm.cmdBasename;
    curArgs = nonPm.args;
    if (DEBUGGABLE_JS_CLI_SET.has(curCmd)) {
      const mode = curCmd.startsWith('deno') ? 'deno' : (curCmd.startsWith('bun') ? 'bun' : 'none');
      if (hasNodeDebuggerArg(curArgs, curCmd.startsWith('node'), mode)) return curCmd;
    }
    const pmBase = curCmd.replace(/\.(?:exe|cmd)$/i, '');
    if (!BODY_PM_WRAPPERS.has(pmBase)) break;
    const pm = unwrapBodyPmWrapperTokens([curCmd, ...curArgs]);
    if (pm === null) break;
    curCmd = pm.base;
    curArgs = pm.args;
  }
  return null;
}

const JS_WRAPPER_SUBCMDS: ReadonlySet<string> = new Set(['run', 'test', 'bench', 'serve', 'task', 'eval', 'x', 'exec']);

function hasJsPreDoubleDashInteractiveFlag(args: readonly string[], targetCmd: string): boolean {
  const isBunOrDeno = targetCmd.startsWith('bun') || targetCmd.startsWith('deno');
  const valFlags = isBunOrDeno ? DENO_BUN_VALUE_FLAGS : NODE_VALUE_FLAGS;
  let skippedSubcmd = !isBunOrDeno;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    if (a === '-i' || a.toLowerCase() === '--interactive') return true;
    if (!a.includes('=') && (valFlags.has(a) || a === '-e' || a === '--eval' || a === '-p' || a === '--print' || isNodeShortEvalCluster(a))) {
      i++;
      continue;
    }
    if (!a.startsWith('-')) {
      if (!skippedSubcmd && JS_WRAPPER_SUBCMDS.has(a)) { skippedSubcmd = true; continue; }
      break;
    }
  }
  return false;
}

function checkDirectOrWrappedJsDebugger(
  cmdBasename: string,
  args: readonly string[],
  targetCmd: string,
  targetArgs: readonly string[],
  isDirectCommand: boolean,
): void {
  const debuggedCmd = isDirectCommand
    ? findWrappedJsDebuggerTarget(cmdBasename, args)
    : (DEBUGGABLE_JS_CLI_SET.has(targetCmd) && hasNodeDebuggerArg(targetArgs, targetCmd.startsWith('node'), targetCmd.startsWith('deno') ? 'deno' : (targetCmd.startsWith('bun') ? 'bun' : 'none')) ? targetCmd : null);
  if (debuggedCmd !== null) {
    blockExecution(`You attempted to start ${debuggedCmd} with a debugging flag.`, [`Because 'agent-exec.ts' is non-interactive, this will hang indefinitely.`]);
  }
}

export function guardDirectCommandMode(ctx: ExecutionContext): void {
  checkPriorityWatchAndShellGuards(ctx);
  const { cmdBasename, args, payload } = ctx;
  const unwrapped = payload.type === 'command' ? unwrapShellWrapperChain(cmdBasename, args, true) : { cmdBasename: cmdBasename.toLowerCase(), args };
  const targetCmd = unwrapped.cmdBasename;
  const targetArgs = unwrapped.args;
  const isDirectTarget = targetCmd === cmdBasename.toLowerCase();
  if (!isDirectTarget) checkPriorityWatchAndShellGuards({ ...ctx, cmdBasename: targetCmd, args: targetArgs });

  if (TUI_COMMAND_SET.has(targetCmd)) {
    blockExecution(`You attempted to start an interactive TUI application (${targetCmd}).`, [
      `Because 'agent-exec.ts' is non-interactive, this will hang indefinitely.`,
      `Please use standard terminal commands (e.g. cat, grep, list_dir, view_file) instead.`,
    ]);
  }
  const checkCommandOrOverride = payload.type === 'command' || (payload.type === 'script' && payload.templateOverride !== undefined);
  if (checkCommandOrOverride) {
    const canBeDebugged = !isDirectTarget || DEBUGGABLE_JS_CLI_SET.has(targetCmd) || BODY_PM_WRAPPERS.has(targetCmd.replace(/\.(?:exe|cmd)$/i, ''));
    if (canBeDebugged) {
      checkDirectOrWrappedJsDebugger(cmdBasename, args, targetCmd, targetArgs, payload.type === 'command');
    }
  }
  if (checkCommandOrOverride && PYTHON_CLI_SET.has(targetCmd) && hasPythonPdbArg(targetArgs)) {
    blockExecution(`You attempted to start Python with a debugger (-m pdb).`, [`Because 'agent-exec.ts' is non-interactive, this will hang indefinitely.`]);
  }
  const isReplCmd = REPL_COMMAND_SET.has(targetCmd);
  if (!checkCommandOrOverride || payload.stdin || !isReplCmd) return;

  if ((targetCmd === 'lua' || targetCmd === 'lua.exe') && hasLuaInteractiveFlag(targetArgs)) {
    blockExecution(`You attempted to start ${targetCmd} with interactive flag (-i/--interactive).`, [`Because 'agent-exec.ts' is non-interactive, this will hang indefinitely.`]);
  }
  if (isDirectTarget) {
    stripNonSshInteractiveFlags(cmdBasename, args);
    payload.args = args;
  } else if (JS_RUNTIME_CLI_SET.has(targetCmd) && hasJsPreDoubleDashInteractiveFlag(targetArgs, targetCmd)) {
    blockExecution(`You attempted to start ${targetCmd} with interactive flag (-i/--interactive).`, [`Because 'agent-exec.ts' is non-interactive, this will hang indefinitely.`]);
  }
  const evalArgs = isDirectTarget ? args : targetArgs;
  const blockReason = getReplBlockReason(targetCmd, evalArgs, true);
  if (blockReason !== null) {
    blockExecution(`You attempted to start an interactive REPL (${targetCmd} ${blockReason}).`, [
      `Because 'agent-exec.ts' is non-interactive, this will hang indefinitely.`,
      `If you meant to execute code, use the 'eval' payload type, provide a script, or pass 'stdin'.`,
    ]);
  }
}

export { encodeInlinePwshInvocation };
