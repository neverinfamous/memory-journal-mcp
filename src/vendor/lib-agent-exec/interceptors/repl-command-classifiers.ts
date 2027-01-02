// @ts-nocheck
/**
 * [INTENT]: Pure REPL, interactive flag, and debugger classifiers shared by `repl-command-guards.ts` and `repl-body-ssh-db.ts`.
 * Enforces single-SSoT Perl debugger scanning.
 */
import { PWSH_VERSION_VALUE_RE, normalizePwshFlagToken } from '../argv/tool-specs.js';
import { parseCmdExeSwitchArg } from '../path-convert.js';
import {
  DB_CLIENTS, DEBUGGABLE_JS_CLI_SET, JS_RUNTIME_CLI_SET,
  POSIX_O_CLUSTER_RE, POSIX_SHELL_CLI_SET, POSIX_SHELL_CLUSTER_C_RE, PWSH_CLI_SET, PYTHON_CLI_SET,
  RUBY_PERL_CLI_SET, SSH_CLIENT_SET,
  isHelpOrVersion, stripWinCmdExt,
} from './repl-help-flags.js';
import {
  DENO_BUN_VALUE_FLAGS, PHP_VALUE_FLAGS, SHELL_VALUE_FLAGS,
} from './repl-interactive-stripper.js';
import {
  inspectJsShortCluster, inspectPerlExecShortCluster, isNodeShortEvalCluster, isPerlDebuggerFlag, isPerlExecShortCluster,
  isPerlValueShortCluster, isPwshValueFlag, isRubyExecFlagArg, isRubyValueShortCluster,
} from './repl-runtime-parsers.js';
import {
  hasSshQueryOrControlMode,
} from './repl-db-ssh-parsers.js';
import {
  BODY_PM_WRAPPERS, NODE_VALUE_FLAGS, PWSH_EXEC_FLAGS, PY_VALUE_FLAGS, SH_SHORT_I_RE,
  collectSshPositionals, hasCmdInteractiveKSwitch, hasNodeDebuggerArg, hasSftpBatchFileFlag,
  isAdbShellInteractive, isDbNonInteractive, isPythonValueShortCluster, isWrapperOrPmCommand,
  isWslNonInteractive, unwrapBodyPmWrapperTokens, unwrapShellWrapperChain,
} from './repl-tui-constants.js';
import { isPwshCommandFlag, isPwshEncodedCommandFlag, isPwshFileFlag } from './system-command-context.js';

const EMPTY_STRING_SET: ReadonlySet<string> = new Set();
export const PY_SHORT_CM_EXEC_RE = /^-[a-bd-ln-zA-VY-Z]*[cm]/;

const EXEC_FLAG_SET_CACHE = new WeakMap<readonly string[], ReadonlySet<string>>();

function getExecFlagSet(execFlags: readonly string[]): ReadonlySet<string> {
  let set = EXEC_FLAG_SET_CACHE.get(execFlags);
  if (set === undefined) {
    set = new Set(execFlags);
    EXEC_FLAG_SET_CACHE.set(execFlags, set);
  }
  return set;
}

function matchesAttachedRuntimeExec(
  low: string,
  execFlags: readonly string[],
  useColonBoundary = false,
  noShortPrefix = false,
): boolean {
  const flagSet = getExecFlagSet(execFlags);
  if (flagSet.has(low)) return true;
  const eqIdx = low.indexOf('=');
  if (eqIdx > 0 && flagSet.has(low.slice(0, eqIdx))) return true;
  const colonIdx = useColonBoundary ? low.indexOf(':') : -1;
  if (colonIdx > 0 && flagSet.has(low.slice(0, colonIdx))) return true;
  if (noShortPrefix && (low.startsWith('-M:') || low.startsWith('-X:'))) return flagSet.has(low.slice(0, 2));
  if (useColonBoundary || noShortPrefix) return false;
  return execFlags.some((f) => !f.startsWith('--') && low.startsWith(f) && low.length > f.length);
}

// [INVARIANT]: Pass the shared `SHELL_VALUE_FLAGS` / `PWSH_EXEC_FLAGS` / `PY_VALUE_FLAGS` set references to `valueFlags` because tool-specific branches dispatch by `===` reference identity.
export function hasRuntimeExecutionArg(
  args: readonly string[],
  valueFlags: ReadonlySet<string>,
  execFlags: readonly string[],
  options: { isSlashSwitch?: boolean; normalizePwshFlags?: boolean; caseSensitiveShort?: boolean; useColonBoundary?: boolean; requireExecFlag?: boolean; noShortPrefix?: boolean; valueFlagMatcher?: (flag: string) => boolean; execFlagMatcher?: (flag: string) => boolean } = {},
): boolean {
  const { isSlashSwitch = false, normalizePwshFlags = false, caseSensitiveShort = false, useColonBoundary = false, requireExecFlag = false, noShortPrefix = false, valueFlagMatcher, execFlagMatcher } = options;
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
    const normArg = normalizePwshFlags ? normalizePwshFlagToken(arg) : arg;
    const eq = normArg.indexOf('=');
    const key = eq === -1 ? normArg : normArg.slice(0, eq);
    const lowKey = key.toLowerCase();
    const normLongKey = key.startsWith('--') ? `--${lowKey.slice(2).replaceAll('_', '-')}` : undefined;
    const isCombinedShellO = valueFlags === SHELL_VALUE_FLAGS && POSIX_O_CLUSTER_RE.test(normArg);
    if (valueFlags === SHELL_VALUE_FLAGS && !normArg.startsWith('--') && normArg.startsWith('-') && !normArg.slice(1).includes('c') && normArg.slice(1).includes('s')) {
      sawShellStdin = true;
    }
    if (valueFlags === PWSH_EXEC_FLAGS && lowKey.length >= 2 && '-version'.startsWith(lowKey)) { if (PWSH_VERSION_VALUE_RE.test(args[i + 1] ?? '')) i++; continue; }
    if (
      (eq === -1 && (valueFlags.has(key) || (normLongKey !== undefined && valueFlags.has(normLongKey)) || (!caseSensitiveShort && valueFlags.has(lowKey)) || valueFlagMatcher?.(normArg) === true)) ||
      isCombinedShellO ||
      (valueFlags === PY_VALUE_FLAGS && isPythonValueShortCluster(normArg))
    ) {
      i++;
      continue;
    }
    const candidate = caseSensitiveShort ? normArg : normArg.toLowerCase();
    if (valueFlags === PY_VALUE_FLAGS && !normArg.startsWith('--') && PY_SHORT_CM_EXEC_RE.test(normArg)) return true;
    if (matchesAttachedRuntimeExec(candidate, execFlags, useColonBoundary, noShortPrefix) || execFlagMatcher?.(candidate) === true) return true;
  }
  return false;
}

const RUBY_VALUE_FLAGS: ReadonlySet<string> = new Set(['-r', '-I', '-F', '-C', '-K', '-E', '--encoding']);
const PERL_VALUE_FLAGS: ReadonlySet<string> = new Set(['-I', '-F']);

const FTP_TELNET_CLI_SET: ReadonlySet<string> = new Set(['ftp', 'ftp.exe', 'telnet', 'telnet.exe']);
const NODE_EXEC_FLAGS = ['-e', '--eval', '-p', '--print'] as const;
const NODE_ONLY_EXEC_FLAGS = ['-e', '--eval', '-p', '--print', '--test', '--run'] as const;
const PY_EXEC_FLAGS = ['-c', '-m'] as const;
const SHELL_EXEC_FLAGS = ['-c'] as const;
const isPosixShellExecFlag = (arg: string): boolean => arg === '--command'
  || arg.startsWith('--command=')
  || (!arg.startsWith('--') && POSIX_SHELL_CLUSTER_C_RE.test(arg));
const PWSH_EXEC_ARG_FLAGS = ['-c', '-command', '-file', '-f', '-ec', '-encodedcommand', '-en'] as const;
const RUBY_EXEC_FLAGS = ['-e'] as const;
const PERL_EXEC_FLAGS = ['-e', '-E'] as const;

const isPerlExecFlagArg = (arg: string): boolean => inspectPerlExecShortCluster(arg).isExec;

const PHP_EXEC_FLAGS = ['-r', '-i', '--info', '--ini', '-m', '--modules'] as const;
const CMD_EXEC_FLAGS = ['/c', '/r'] as const;
const ALWAYS_INTERACTIVE_REPL_SET: ReadonlySet<string> = new Set(['irb', 'pry', 'iex', 'tinker', 'ghci', 'hugs']);
const LUA_VALUE_FLAGS: ReadonlySet<string> = new Set(['-l']);
const LUA_EXEC_FLAGS = ['-e'] as const;
const BATCH_SCRIPT_REPL_SET: ReadonlySet<string> = new Set(['scala', 'clojure', 'sbcl', 'kdb', 'q', 'r']);
const BATCH_SCRIPT_VALUE_FLAGS: ReadonlySet<string> = new Set(['--load', '-cp', '--classpath', '-classpath', '-encoding', '--encoding', '-i', '-T', '-A']);
const BATCH_SCRIPT_EXEC_FLAGS = ['-e', '--eval', '-c', '-f', '--file', '--script', '--batch', '--slave', '--non-interactive', '--quit', '-M', '-X'] as const;

function isPwshColonExecArg(candidate: string): boolean {
  const colonIdx = candidate.indexOf(':');
  const eqIdx = candidate.indexOf('=');
  const sepIdx = colonIdx === -1 ? eqIdx : (eqIdx === -1 ? colonIdx : Math.min(colonIdx, eqIdx));
  if (sepIdx <= 0 || sepIdx + 1 >= candidate.length) return false;
  const head = normalizePwshFlagToken(candidate.slice(0, sepIdx).toLowerCase());
  return isPwshCommandFlag(head) || isPwshFileFlag(head) || isPwshEncodedCommandFlag(head);
}

/** [INTENT]: Detect interactive Perl debugger flags (`-d`) across both direct commands and piped shell bodies. */
export function hasPerlDebuggerFlag(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    if (isPerlDebuggerFlag(a)) return true;
    if (a === '-e' || a === '-E' || isPerlExecShortCluster(a)) { i++; continue; }
    if (PERL_VALUE_FLAGS.has(a) || isPerlValueShortCluster(a)) { i++; continue; }
    if (!a.startsWith('-')) break;
  }
  return false;
}

export function getReplBlockReason(cmdBasename: string, args: readonly string[], skipDebuggerCheck = false): string | null {
  if (args.length === 0) return 'without arguments or stdin';
  const lower = cmdBasename.toLowerCase();
  if (JS_RUNTIME_CLI_SET.has(lower)) {
    const mode = lower.startsWith('deno') ? 'deno' : (lower.startsWith('bun') ? 'bun' : 'none');
    if (!skipDebuggerCheck && DEBUGGABLE_JS_CLI_SET.has(lower) && hasNodeDebuggerArg(args, lower.startsWith('node'), mode)) return 'with a debugging flag';
    const jsExecMatcher = (arg: string): boolean => isNodeShortEvalCluster(arg, mode !== 'none');
    if (hasRuntimeExecutionArg(args, mode !== 'none' ? DENO_BUN_VALUE_FLAGS : NODE_VALUE_FLAGS, lower.startsWith('node') ? NODE_ONLY_EXEC_FLAGS : NODE_EXEC_FLAGS, { caseSensitiveShort: true, noShortPrefix: true, execFlagMatcher: jsExecMatcher })) return null;
    return isHelpOrVersion(cmdBasename, args) ? null : 'with only flags and no script execution flags';
  }
  if (DB_CLIENTS.has(lower)) {
    if (isDbNonInteractive(lower, args)) return null;
    return isHelpOrVersion(cmdBasename, args) ? null : 'as a DB client without execution flags';
  }
  if (SSH_CLIENT_SET.has(lower)) {
    if ((lower === 'sftp' || lower === 'sftp.exe') && hasSftpBatchFileFlag(args)) return null;
    if (collectSshPositionals(args, lower).length >= 2) return null;
    // [INVARIANT]: ssh query/control modes (`-G` config dump, `-Q` capability query, `-O check|exit|stop` ControlMaster) never open a session.
    if ((lower === 'ssh' || lower === 'ssh.exe' || lower === 'ssh.cmd') && hasSshQueryOrControlMode(args)) return null;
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
    if (hasRuntimeExecutionArg(args, PWSH_EXEC_FLAGS, PWSH_EXEC_ARG_FLAGS, { isSlashSwitch: true, normalizePwshFlags: true, useColonBoundary: true, valueFlagMatcher: (flag: string) => isPwshValueFlag(flag.toLowerCase()), execFlagMatcher: isPwshColonExecArg })) return null;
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

export function getSecondaryReplBlockReason(lower: string, cmdBasename: string, args: readonly string[]): string | null {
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
    const ddIdx = args.indexOf('--');
    const preDd = ddIdx === -1 ? args : args.slice(0, ddIdx);
    if (preDd.some(a => a === '-noshell' || a === '-eval' || a === '-s' || a === '-run')) return null;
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


export function findWrappedJsDebuggerTarget(cmdBasename: string, args: readonly string[]): string | null {
  let curCmd = cmdBasename.toLowerCase();
  let curArgs = args;
  for (let hop = 0; hop < 16; hop++) {
    if (isWrapperOrPmCommand(curCmd, false)) {
      const nonPm = unwrapShellWrapperChain(curCmd, curArgs, false);
      curCmd = nonPm.cmdBasename;
      curArgs = nonPm.args;
    }
    if (DEBUGGABLE_JS_CLI_SET.has(curCmd)) {
      const mode = curCmd.startsWith('deno') ? 'deno' : (curCmd.startsWith('bun') ? 'bun' : 'none');
      if (hasNodeDebuggerArg(curArgs, curCmd.startsWith('node'), mode)) return curCmd;
    }
    const pmBase = stripWinCmdExt(curCmd);
    if (!BODY_PM_WRAPPERS.has(pmBase)) break;
    const pm = unwrapBodyPmWrapperTokens([curCmd, ...curArgs]);
    if (pm === null) break;
    curCmd = pm.base;
    curArgs = pm.args;
  }
  return null;
}

const JS_WRAPPER_SUBCMDS: ReadonlySet<string> = new Set(['run', 'test', 'bench', 'serve', 'task', 'eval', 'x', 'exec']);

export function hasJsPreDoubleDashInteractiveFlag(args: readonly string[], targetCmd: string): boolean {
  const isBunOrDeno = targetCmd.startsWith('bun') || targetCmd.startsWith('deno');
  const valFlags = isBunOrDeno ? DENO_BUN_VALUE_FLAGS : NODE_VALUE_FLAGS;
  let skippedSubcmd = !isBunOrDeno;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    if (a.toLowerCase() === '--interactive') return true;
    const eqIdx = a.indexOf('=');
    const shortInfo = eqIdx === -1 ? inspectJsShortCluster(a, isBunOrDeno) : null;
    if (shortInfo?.hasInteractive === true) return true;
    if (eqIdx === -1 && (valFlags.has(a) || a === '-e' || a === '--eval' || a === '-p' || a === '--print' || shortInfo?.consumesNext === true)) {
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

const PY_SHORT_I_CLUSTER_RE = /^-[a-bd-hj-ln-zA-VY-Z]*i/;

export function hasPwshInteractiveFlag(targetArgs: readonly string[]): boolean {
  for (let i = 0; i < targetArgs.length; i++) {
    const a = targetArgs[i];
    if (a === undefined || a === '--') break;
    const norm = normalizePwshFlagToken(a.toLowerCase());
    const colonIdx = norm.indexOf(':');
    const head = colonIdx !== -1 ? norm.slice(0, colonIdx) : norm;
    if (norm === '-i' || norm === '-interactive' || norm === '--interactive') return true;
    if (isPwshCommandFlag(head) || isPwshFileFlag(head) || isPwshEncodedCommandFlag(head)) break;
    if (norm.length >= 2 && '-version'.startsWith(norm)) {
      if (PWSH_VERSION_VALUE_RE.test(targetArgs[i + 1] ?? '')) i++;
      continue;
    }
    if (colonIdx === -1 && isPwshValueFlag(norm)) { i++; continue; }
    if (!norm.startsWith('-') && norm !== '/?') break;
  }
  return false;
}

export function hasWrappedNonJsInteractiveFlag(targetCmd: string, targetArgs: readonly string[]): boolean {
  if (PWSH_CLI_SET.has(targetCmd)) return hasPwshInteractiveFlag(targetArgs);
  const isPy = PYTHON_CLI_SET.has(targetCmd);
  const isSh = POSIX_SHELL_CLI_SET.has(targetCmd);
  const isPhp = targetCmd === 'php' || targetCmd === 'php.exe';
  if (!isPy && !isSh && !isPhp) return false;
  for (let i = 0; i < targetArgs.length; i++) {
    const a = targetArgs[i];
    if (a === undefined || a === '--') break;
    if (isPy) {
      if (a === '-i' || a === '--interactive' || (!a.startsWith('--') && PY_SHORT_I_CLUSTER_RE.test(a))) return true;
      if (a === '-c' || a === '-m' || (!a.startsWith('--') && PY_SHORT_CM_EXEC_RE.test(a))) break;
      if (!a.includes('=') && (PY_VALUE_FLAGS.has(a) || isPythonValueShortCluster(a))) { i++; continue; }
    } else if (isSh) {
      if (a === '--interactive' || (!a.startsWith('--') && SH_SHORT_I_RE.test(a))) return true;
      if (isPosixShellExecFlag(a)) break;
      if (!a.includes('=') && (SHELL_VALUE_FLAGS.has(a) || POSIX_O_CLUSTER_RE.test(a))) { i++; continue; }
      if (a.startsWith('+')) continue;
    } else {
      if (a === '-a' || a === '--interactive') return true;
      if (a === '-r' || a.startsWith('-r=')) break;
      if (!a.includes('=') && PHP_VALUE_FLAGS.has(a)) { i++; continue; }
    }
    if (!a.startsWith('-')) break;
  }
  return false;
}
