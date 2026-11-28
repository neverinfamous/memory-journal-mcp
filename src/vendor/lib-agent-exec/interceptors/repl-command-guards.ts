// @ts-nocheck
import { parseCmdExeSwitchArg } from '../path-convert.js';
import { isPwshValueFlag } from './repl-runtime-parsers.js';
import {
  NODE_VALUE_FLAGS, PWSH_EXEC_FLAGS, PY_VALUE_FLAGS, REDIS_OPTION_WITH_ARG, REPL_COMMANDS,
  SSH_VALUE_FLAGS, TUI_COMMANDS, collectSshPositionals,
  hasCmdInteractiveKSwitch, hasLuaInteractiveFlag, hasNodeDebuggerArg, hasPythonPdbArg, isAdbShellInteractive,
  isDbNonInteractive, isPythonValueShortCluster,
  isSshConsumingShortArg, isWslNonInteractive, unwrapBodyPmWrapperTokens, unwrapShellWrapperChain,
} from './repl-tui-constants.js';
import { checkPriorityWatchAndShellGuards, encodeInlinePwshInvocation } from './repl-watch-pwsh-guards.js';
import type { ExecutionContext } from './types.js';
import { getAgentExecReadmeUrl } from './utils.js';

const REPL_COMMAND_SET: ReadonlySet<string> = new Set(REPL_COMMANDS);
const TUI_COMMAND_SET: ReadonlySet<string> = new Set(TUI_COMMANDS);
const SSH_CLIENT_SET: ReadonlySet<string> = new Set(['ssh', 'ssh.exe', 'sftp', 'sftp.exe']);

function blockExecution(hint: string, details: readonly string[] = []): never {
  console.error(`\n   💡 AGENT HINT: ${hint}\n\x1b[38;5;208m   🛠️ AUTONOMOUS HEALING: Execution blocked. Fix parameters or invoke the appropriate native tool (logged for CMS-03). Ref: [AGENT_README.md](${getAgentExecReadmeUrl()})\x1b[0m`);
  for (const line of details) console.error(`   ${line}`);
  process.exit(1);
}

const DB_CLIENTS: ReadonlySet<string> = new Set([
  'mysql', 'mysql.exe', 'psql', 'psql.exe', 'sqlite3', 'sqlite3.exe', 'sqlite', 'sqlite.exe',
  'redis-cli', 'redis-cli.exe', 'mongo', 'mongo.exe', 'mongosh', 'mongosh.exe',
]);
const SSH_TELNET_CLIENTS: ReadonlySet<string> = new Set(['ssh', 'ssh.exe', 'sftp', 'sftp.exe', 'ftp', 'ftp.exe', 'telnet', 'telnet.exe']);
const NON_V_DB_CLIENTS: ReadonlySet<string> = new Set([
  'mysql', 'mysql.exe', 'psql', 'psql.exe', 'sqlite3', 'sqlite3.exe', 'sqlite', 'sqlite.exe',
  'mongo', 'mongo.exe', 'mongosh', 'mongosh.exe',
]);
const DB_HELP_VALUE_FLAGS: ReadonlySet<string> = new Set([
  ...REDIS_OPTION_WITH_ARG, '-separator', '-nullvalue', '-newline', '-init', '-cmd',
  '-h', '-p', '-P', '-u', '-U', '-d', '-D', '--dbname', '--database', '--user', '--password', '--host', '--port',
  '-c', '--command', '-e', '--execute', '-f', '--file',
  '-o', '--output', '-F', '--field-separator', '-R', '--record-separator', '-L', '--log-file', '-T', '--table-attr', '--pset', '-v', '--variable', '--set',
]);
const NODE_HELP_VALUE_FLAGS: ReadonlySet<string> = new Set([...NODE_VALUE_FLAGS, '-e', '--eval', '-p', '--print']);
const PYTHON_HELP_VALUE_FLAGS: ReadonlySet<string> = new Set(['-c', '-m', '-W', '-X', '-Q']);
const SHELL_HELP_VALUE_FLAGS: ReadonlySet<string> = new Set(['-c', '-o', '+o', '-O', '+O', '--rcfile', '--init-file']);
const PWSH_HELP_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-executionpolicy', '-ep', '-workingdirectory', '-wd', '-command', '-c', '-file', '-f',
  '-encodedcommand', '-ec', '-en', '-configurationname', '-configurationfile', '-settingsfile',
  '-custompipename', '-inputformat', '-if', '-outputformat', '-of', '-windowstyle', '-w',
]);
const OTHER_REPL_HELP_VALUE_FLAGS: ReadonlySet<string> = new Set(['-e', '-E', '-r', '-I', '-C', '-F', '-c', '--command', '--eval', '-f', '--file']);

const JS_RUNTIME_CLI_SET: ReadonlySet<string> = new Set([
  'node', 'node.exe', 'node.cmd', 'bun', 'bun.exe', 'bun.cmd', 'deno', 'deno.exe', 'tsx', 'tsx.exe', 'tsx.cmd', 'ts-node', 'ts-node.exe', 'ts-node.cmd',
]);
const DEBUGGABLE_JS_CLI_SET: ReadonlySet<string> = new Set([
  'node', 'node.exe', 'node.cmd', 'bun', 'bun.exe', 'bun.cmd', 'deno', 'deno.exe', 'tsx', 'tsx.exe', 'tsx.cmd', 'ts-node', 'ts-node.exe', 'ts-node.cmd',
]);
const PYTHON_CLI_SET: ReadonlySet<string> = new Set(['python', 'python.exe', 'python.cmd', 'python3', 'python3.exe']);
const POSIX_SHELL_CLI_SET: ReadonlySet<string> = new Set([
  'bash', 'bash.exe', 'sh', 'sh.exe', 'zsh', 'zsh.exe', 'ash', 'ash.exe', 'dash', 'dash.exe',
]);
const PWSH_CLI_SET: ReadonlySet<string> = new Set(['pwsh', 'pwsh.exe', 'powershell', 'powershell.exe']);
const NON_POSIX_SHORT_SHELL_SET: ReadonlySet<string> = new Set(['pwsh', 'pwsh.exe', 'powershell', 'powershell.exe', 'cmd', 'cmd.exe']);
const INTERACTIVE_STRIP_TARGET_SET: ReadonlySet<string> = new Set([
  ...POSIX_SHELL_CLI_SET, ...PYTHON_CLI_SET,
]);
const RUBY_PERL_CLI_SET: ReadonlySet<string> = new Set(['ruby', 'ruby.exe', 'ruby.cmd', 'perl', 'perl.exe', 'perl.cmd']);
const NON_V_OTHER_REPLS: ReadonlySet<string> = new Set(['ghci', 'ghci.exe', 'erl', 'erl.exe', 'r', 'r.exe']);
const HELP_LOWER_FLAG_SET: ReadonlySet<string> = new Set(['--version', '-version', '--help', '-help', '-?', '/?']);
const EMPTY_STRING_SET: ReadonlySet<string> = new Set();

function resolveHelpValueFlags(lowerCmd: string): ReadonlySet<string> {
  if (DB_CLIENTS.has(lowerCmd)) return DB_HELP_VALUE_FLAGS;
  if (SSH_TELNET_CLIENTS.has(lowerCmd)) return SSH_VALUE_FLAGS;
  if (JS_RUNTIME_CLI_SET.has(lowerCmd)) return NODE_HELP_VALUE_FLAGS;
  if (PYTHON_CLI_SET.has(lowerCmd)) return PYTHON_HELP_VALUE_FLAGS;
  if (POSIX_SHELL_CLI_SET.has(lowerCmd)) return SHELL_HELP_VALUE_FLAGS;
  if (PWSH_CLI_SET.has(lowerCmd)) return PWSH_HELP_VALUE_FLAGS;
  return OTHER_REPL_HELP_VALUE_FLAGS;
}

const POSIX_O_CLUSTER_RE = /^[-+][a-zA-Z]*[oO][a-zA-Z]*$/;
const CMD_SLASH_CK_RE = /^(?:\/(?:[daquse]|f:(?:on|off)|e:(?:on|off)|v:(?:on|off)|t:[0-9a-f]{2}))*\/[ckr](?:$|[=:])/;
const PWSH_VERSION_VAL_RE = /^\d+(?:\.\d+)*$/;
const SHORT_TI_FLAGS_RE = /[ti]/;
const SHORT_TI_FLAGS_GLOBAL_RE = /[ti]/g;
const SHORT_TI_CLUSTER_RE = /^-([a-zA-Z]*[ti][a-zA-Z]*)$/;

function isShellOptionWithArg(lowerCmd: string, arg: string): boolean {
  return POSIX_SHELL_CLI_SET.has(lowerCmd) && POSIX_O_CLUSTER_RE.test(arg);
}

function isHelpOrVersion(cmdBasename: string, args: readonly string[]): boolean {
  const lowerCmd = cmdBasename.toLowerCase();
  const isDb = DB_CLIENTS.has(lowerCmd);
  const isCmdShell = lowerCmd === 'cmd' || lowerCmd === 'cmd.exe';
  const isPwshCmd = PWSH_CLI_SET.has(lowerCmd);
  const isPosixShell = POSIX_SHELL_CLI_SET.has(lowerCmd);
  const valueFlags = resolveHelpValueFlags(lowerCmd);
  const vMeansVersion = !isPosixShell && !isPwshCmd && !PYTHON_CLI_SET.has(lowerCmd)
    && !SSH_TELNET_CLIENTS.has(lowerCmd)
    && !NON_V_DB_CLIENTS.has(lowerCmd)
    && !NON_V_OTHER_REPLS.has(lowerCmd);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined || arg === '--') break;
    const lower = arg.toLowerCase();
    if (isCmdShell) {
      if (CMD_SLASH_CK_RE.test(lower)) break;
      if (lower === '/?') return true;
      continue;
    }
    if (isPwshCmd && lower.length >= 2 && '-version'.startsWith(lower)) {
      if (PWSH_VERSION_VAL_RE.test(args[i + 1] ?? '')) { i++; continue; }
      if (lower === '-v' && (lowerCmd === 'pwsh' || lowerCmd === 'pwsh.exe') && i === args.length - 1) return true;
    }
    if (HELP_LOWER_FLAG_SET.has(lower) || arg === '-V' || arg === '-VV') return true;
    if (arg === '-h' && !isDb && !isPosixShell) return true;
    if (lower === '-v' && vMeansVersion) return true;
    const checkArg = isPwshCmd ? lower : arg;
    if (
      valueFlags.has(checkArg) ||
      (isPwshCmd && isPwshValueFlag(lower)) ||
      isShellOptionWithArg(lowerCmd, arg) ||
      (isDb && arg === '-h') ||
      ((lowerCmd === 'psql' || lowerCmd === 'psql.exe') && arg === '-v') ||
      ((lowerCmd === 'sftp' || lowerCmd === 'sftp.exe') && arg === '-s') ||
      (lowerCmd.startsWith('python') && isPythonValueShortCluster(arg)) ||
      (SSH_TELNET_CLIENTS.has(lowerCmd) && isSshConsumingShortArg(arg))
    ) {
      i++;
    }
  }
  return false;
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
    if (isJsRuntime && (arg === '-e' || arg === '-p' || arg === '--eval' || arg === '--print')) {
      newArgs?.push(arg);
      if (i + 1 < args.length) { const nextVal = args[++i]; if (nextVal !== undefined) newArgs?.push(nextVal); }
      continue;
    }
    if (isStopFlagForRuntime(lower, isPosixShell, arg)) { newArgs?.push(...args.slice(i)); break; }
    if (arg === '-i' || arg === '--interactive' || ((lower === 'php' || lower === 'php.exe') && arg === '-a')) {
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
  options: { isSlashSwitch?: boolean; caseSensitiveShort?: boolean; useColonBoundary?: boolean; requireExecFlag?: boolean; noShortPrefix?: boolean; valueFlagMatcher?: (flag: string) => boolean } = {},
): boolean {
  const { isSlashSwitch = false, caseSensitiveShort = false, useColonBoundary = false, requireExecFlag = false, noShortPrefix = false, valueFlagMatcher } = options;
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
    if (valueFlags === SHELL_VALUE_FLAGS && !arg.startsWith('--') && arg.startsWith('-') && !isCombinedShellO && !arg.slice(1).includes('c') && arg.slice(1).includes('s')) {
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
    if (matchesAttachedRuntimeExec(candidate, execFlags, useColonBoundary, noShortPrefix)) return true;
  }
  return false;
}

const SHELL_VALUE_FLAGS: ReadonlySet<string> = new Set(['-o', '+o', '-O', '+O', '--rcfile', '--init-file']);
const RUBY_VALUE_FLAGS: ReadonlySet<string> = new Set(['-r', '-I', '-F', '-C', '-K', '-E', '--encoding']);
const PERL_VALUE_FLAGS: ReadonlySet<string> = new Set(['-r', '-I', '-F', '-C', '-K', '-x']);
const PHP_VALUE_FLAGS: ReadonlySet<string> = new Set(['-d', '-c', '-z', '--php-ini', '--define', '--zend-extension']);

const FTP_TELNET_CLI_SET: ReadonlySet<string> = new Set(['ftp', 'ftp.exe', 'telnet', 'telnet.exe']);
const NODE_EXEC_FLAGS = ['-e', '--eval', '-p', '--print'] as const;
const PY_EXEC_FLAGS = ['-c', '-m'] as const;
const SHELL_EXEC_FLAGS = ['-c'] as const;
const PWSH_EXEC_ARG_FLAGS = ['-c', '-command', '-file', '-f', '-ec', '-encodedcommand', '-en'] as const;
const RUBY_EXEC_FLAGS = ['-e'] as const;
const PERL_EXEC_FLAGS = ['-e', '-E'] as const;
const PHP_EXEC_FLAGS = ['-r'] as const;
const CMD_EXEC_FLAGS = ['/c', '/r'] as const;
const ALWAYS_INTERACTIVE_REPL_SET: ReadonlySet<string> = new Set(['irb', 'pry', 'iex', 'tinker', 'ghci', 'hugs']);
const LUA_VALUE_FLAGS: ReadonlySet<string> = new Set(['-l']);
const LUA_EXEC_FLAGS = ['-e'] as const;
const BATCH_SCRIPT_REPL_SET: ReadonlySet<string> = new Set(['scala', 'clojure', 'sbcl', 'kdb', 'q', 'r']);
const BATCH_SCRIPT_VALUE_FLAGS: ReadonlySet<string> = new Set(['-e', '--eval', '-f', '--file', '--script', '--load', '-cp', '--classpath', '-classpath', '-encoding', '--encoding', '-i', '-M', '-X', '-T', '-A']);
const BATCH_SCRIPT_EXEC_FLAGS = ['-e', '--eval', '-c', '-f', '--file', '--script', '--batch', '--slave', '-M', '-X'] as const;

const DENO_BUN_VALUE_FLAGS: ReadonlySet<string> = new Set([...NODE_VALUE_FLAGS, '-c']);

function hasPerlDebuggerFlag(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    if (PERL_VALUE_FLAGS.has(a) || a === '-e' || a === '-E') { i++; continue; }
    if (a.startsWith('-e') || a.startsWith('-E')) continue;
    if (a === '-d' || (!a.startsWith('--') && a.startsWith('-') && !a.includes(':') && /^-[a-zA-Z]*d/.test(a))) return true;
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
    if (hasRuntimeExecutionArg(args, mode !== 'none' ? DENO_BUN_VALUE_FLAGS : NODE_VALUE_FLAGS, NODE_EXEC_FLAGS, { caseSensitiveShort: true, noShortPrefix: true })) return null;
    return isHelpOrVersion(cmdBasename, args) ? null : 'with only flags and no script execution flags';
  }
  if (DB_CLIENTS.has(lower)) {
    if (isDbNonInteractive(lower, args)) return null;
    return isHelpOrVersion(cmdBasename, args) ? null : 'as a DB client without execution flags';
  }
  if (SSH_CLIENT_SET.has(lower)) {
    if (collectSshPositionals(args, lower).length >= 2) return null;
    return isHelpOrVersion(cmdBasename, args) ? null : 'as a naked shell/connection without commands';
  }
  if (FTP_TELNET_CLI_SET.has(lower)) return isHelpOrVersion(cmdBasename, args) ? null : 'as a naked shell/connection without commands';
  if (PYTHON_CLI_SET.has(lower)) {
    if (hasRuntimeExecutionArg(args, PY_VALUE_FLAGS, PY_EXEC_FLAGS)) return null;
    return isHelpOrVersion(cmdBasename, args) ? null : 'with only flags and no script execution flags';
  }
  if (POSIX_SHELL_CLI_SET.has(lower)) {
    if (hasRuntimeExecutionArg(args, SHELL_VALUE_FLAGS, SHELL_EXEC_FLAGS, { caseSensitiveShort: true })) return null;
    return isHelpOrVersion(cmdBasename, args) ? null : 'with only flags and no script execution flags';
  }
  if (PWSH_CLI_SET.has(lower)) {
    if (hasRuntimeExecutionArg(args, PWSH_EXEC_FLAGS, PWSH_EXEC_ARG_FLAGS, { useColonBoundary: true, valueFlagMatcher: isPwshValueFlag })) return null;
    return isHelpOrVersion(cmdBasename, args) ? null : 'with only flags and no script execution flags';
  }
  if (RUBY_PERL_CLI_SET.has(lower)) {
    const isPerl = lower.startsWith('perl');
    if (isPerl && !isHelpOrVersion(cmdBasename, args) && hasPerlDebuggerFlag(args)) return 'with interactive debugger flag (-d)';
    if (hasRuntimeExecutionArg(args, isPerl ? PERL_VALUE_FLAGS : RUBY_VALUE_FLAGS, isPerl ? PERL_EXEC_FLAGS : RUBY_EXEC_FLAGS, { caseSensitiveShort: true })) return null;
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
  const baseNoExt = lower.endsWith('.exe') ? lower.slice(0, -4) : lower;
  if (baseNoExt === 'lua') {
    if (hasRuntimeExecutionArg(args, LUA_VALUE_FLAGS, LUA_EXEC_FLAGS, { caseSensitiveShort: true })) return null;
    return isHelpOrVersion(cmdBasename, args) ? null : 'with only flags and no script execution flags';
  }
  if (ALWAYS_INTERACTIVE_REPL_SET.has(baseNoExt)) {
    if (baseNoExt === 'ghci' && args.some(a => a === '-e' || a.startsWith('-e=') || a === '--eval')) return null;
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
    const pm = unwrapBodyPmWrapperTokens([curCmd, ...curArgs]);
    if (pm === null) break;
    curCmd = pm.base;
    curArgs = pm.args;
  }
  return null;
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
    const debuggedCmd = payload.type === 'command'
      ? findWrappedJsDebuggerTarget(cmdBasename, args)
      : (DEBUGGABLE_JS_CLI_SET.has(targetCmd) && hasNodeDebuggerArg(targetArgs, targetCmd.startsWith('node'), targetCmd.startsWith('deno') ? 'deno' : (targetCmd.startsWith('bun') ? 'bun' : 'none')) ? targetCmd : null);
    if (debuggedCmd !== null) {
      blockExecution(`You attempted to start ${debuggedCmd} with a debugging flag.`, [`Because 'agent-exec.ts' is non-interactive, this will hang indefinitely.`]);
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
  } else if (JS_RUNTIME_CLI_SET.has(targetCmd) && targetArgs.some((a, idx) => {
    const ddIdx = targetArgs.indexOf('--');
    return (ddIdx === -1 || idx < ddIdx) && (a === '-i' || a.toLowerCase() === '--interactive');
  })) {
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
