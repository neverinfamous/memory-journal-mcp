// @ts-nocheck
import { normalizePwshFlagToken } from '../argv/tool-specs.js';
import { parseCmdExeSwitchArg } from '../path-convert.js';
import { SQLITE_TWO_ARG_FLAGS, SSH_VALUE_FLAGS, getDbHelpValueFlags, inspectDbShortCluster } from './repl-db-ssh-parsers.js';
import { NODE_VALUE_FLAGS, isNodeShortEvalCluster, isPerlExecShortCluster, isPerlValueShortCluster, isPwshValueFlag, isPythonValueShortCluster, isRubyValueShortCluster } from './repl-runtime-parsers.js';
import { isSshConsumingShortArg } from './repl-shell-quote-utils.js';

export const SSH_CLIENT_SET: ReadonlySet<string> = new Set(['ssh', 'ssh.exe', 'sftp', 'sftp.exe']);
export const DB_CLIENTS: ReadonlySet<string> = new Set([
  'mysql', 'mysql.exe', 'psql', 'psql.exe', 'sqlite3', 'sqlite3.exe', 'sqlite', 'sqlite.exe',
  'redis-cli', 'redis-cli.exe', 'mongo', 'mongo.exe', 'mongosh', 'mongosh.exe',
]);
const SSH_TELNET_CLIENTS: ReadonlySet<string> = new Set(['ssh', 'ssh.exe', 'sftp', 'sftp.exe', 'ftp', 'ftp.exe', 'telnet', 'telnet.exe']);
const NON_V_DB_CLIENTS: ReadonlySet<string> = new Set([
  'mysql', 'mysql.exe', 'psql', 'psql.exe', 'sqlite3', 'sqlite3.exe', 'sqlite', 'sqlite.exe',
  'mongo', 'mongo.exe', 'mongosh', 'mongosh.exe',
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

export const JS_RUNTIME_CLI_SET: ReadonlySet<string> = new Set([
  'node', 'node.exe', 'node.cmd', 'bun', 'bun.exe', 'bun.cmd', 'deno', 'deno.exe', 'tsx', 'tsx.exe', 'tsx.cmd', 'ts-node', 'ts-node.exe', 'ts-node.cmd',
]);
export const DEBUGGABLE_JS_CLI_SET: ReadonlySet<string> = new Set([
  'node', 'node.exe', 'node.cmd', 'bun', 'bun.exe', 'bun.cmd', 'deno', 'deno.exe', 'tsx', 'tsx.exe', 'tsx.cmd', 'ts-node', 'ts-node.exe', 'ts-node.cmd',
]);
export const PYTHON_CLI_SET: ReadonlySet<string> = new Set(['python', 'python.exe', 'python.cmd', 'python3', 'python3.exe']);
export const POSIX_SHELL_CLI_SET: ReadonlySet<string> = new Set([
  'bash', 'bash.exe', 'sh', 'sh.exe', 'zsh', 'zsh.exe', 'ash', 'ash.exe', 'dash', 'dash.exe',
]);
export const PWSH_CLI_SET: ReadonlySet<string> = new Set(['pwsh', 'pwsh.exe', 'powershell', 'powershell.exe']);
export const NON_POSIX_SHORT_SHELL_SET: ReadonlySet<string> = new Set(['pwsh', 'pwsh.exe', 'powershell', 'powershell.exe', 'cmd', 'cmd.exe']);
export const INTERACTIVE_STRIP_TARGET_SET: ReadonlySet<string> = new Set([
  ...POSIX_SHELL_CLI_SET, ...PYTHON_CLI_SET,
]);
export const RUBY_PERL_CLI_SET: ReadonlySet<string> = new Set(['ruby', 'ruby.exe', 'ruby.cmd', 'perl', 'perl.exe', 'perl.cmd']);
const NON_V_OTHER_REPLS: ReadonlySet<string> = new Set(['ghci', 'ghci.exe', 'erl', 'erl.exe', 'r', 'r.exe']);
const HELP_LOWER_FLAG_SET: ReadonlySet<string> = new Set(['--version', '-version', '--help', '-help', '-?', '/?']);
const EMPTY_HELP_VALUE_FLAGS: ReadonlySet<string> = new Set();

function resolveHelpValueFlags(lowerCmd: string): ReadonlySet<string> {
  if (lowerCmd === 'sftp' || lowerCmd === 'sftp.exe') return EMPTY_HELP_VALUE_FLAGS;
  if (DB_CLIENTS.has(lowerCmd)) return getDbHelpValueFlags(lowerCmd);
  if (SSH_TELNET_CLIENTS.has(lowerCmd)) return SSH_VALUE_FLAGS;
  if (JS_RUNTIME_CLI_SET.has(lowerCmd)) return NODE_HELP_VALUE_FLAGS;
  if (PYTHON_CLI_SET.has(lowerCmd)) return PYTHON_HELP_VALUE_FLAGS;
  if (POSIX_SHELL_CLI_SET.has(lowerCmd)) return SHELL_HELP_VALUE_FLAGS;
  if (PWSH_CLI_SET.has(lowerCmd)) return PWSH_HELP_VALUE_FLAGS;
  return OTHER_REPL_HELP_VALUE_FLAGS;
}

export const POSIX_O_CLUSTER_RE = /^[-+][a-np-zA-NP-Z]*[oO][a-zA-Z]*$/;
const PWSH_VERSION_VAL_RE = /^\d+(?:\.\d+)*$/;
export const SHORT_TI_FLAGS_RE = /[ti]/;
export const SHORT_TI_FLAGS_GLOBAL_RE = /[ti]/g;
export const SHORT_TI_CLUSTER_RE = /^-([a-hj-su-zA-Z]*[ti][a-zA-Z]*)$/;

function isShellOptionWithArg(lowerCmd: string, arg: string): boolean {
  return POSIX_SHELL_CLI_SET.has(lowerCmd) && POSIX_O_CLUSTER_RE.test(arg);
}

export function isHelpOrVersion(cmdBasename: string, args: readonly string[]): boolean {
  const lowerCmd = cmdBasename.toLowerCase();
  const isDb = DB_CLIENTS.has(lowerCmd);
  const isCmdShell = lowerCmd === 'cmd' || lowerCmd === 'cmd.exe';
  const isPwshCmd = PWSH_CLI_SET.has(lowerCmd);
  const isPosixShell = POSIX_SHELL_CLI_SET.has(lowerCmd);
  const isPhp = lowerCmd === 'php' || lowerCmd === 'php.exe';
  const isLua = lowerCmd === 'lua' || lowerCmd === 'lua.exe';
  const isSftp = lowerCmd === 'sftp' || lowerCmd === 'sftp.exe';
  const isSqlite = lowerCmd === 'sqlite3' || lowerCmd === 'sqlite3.exe' || lowerCmd === 'sqlite' || lowerCmd === 'sqlite.exe';
  const dbClusterMode = (lowerCmd === 'psql' || lowerCmd === 'psql.exe')
    ? 'psql'
    : ((lowerCmd === 'mysql' || lowerCmd === 'mysql.exe') ? 'mysql' : null);
  const stopsAtPositional = isPosixShell || PYTHON_CLI_SET.has(lowerCmd) || RUBY_PERL_CLI_SET.has(lowerCmd)
    || isPhp || isLua || lowerCmd === 'node' || lowerCmd === 'node.exe' || lowerCmd === 'node.cmd';
  const valueFlags = resolveHelpValueFlags(lowerCmd);
  const vMeansVersion = !isPosixShell && !isPwshCmd && !PYTHON_CLI_SET.has(lowerCmd)
    && !SSH_TELNET_CLIENTS.has(lowerCmd)
    && !NON_V_DB_CLIENTS.has(lowerCmd)
    && !NON_V_OTHER_REPLS.has(lowerCmd);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined || arg === '--') break;
    const rawLower = arg.toLowerCase();
    const lower = isPwshCmd ? normalizePwshFlagToken(rawLower) : rawLower;
    if (isCmdShell) {
      if (parseCmdExeSwitchArg(arg) !== null) break;
      if (lower === '/?') return true;
      continue;
    }
    if (isPwshCmd && lower.length >= 2 && '-version'.startsWith(lower)) {
      if (PWSH_VERSION_VAL_RE.test(args[i + 1] ?? '')) { i++; continue; }
      if (lower === '-v' && (lowerCmd === 'pwsh' || lowerCmd === 'pwsh.exe') && i === args.length - 1) return true;
    }
    if (HELP_LOWER_FLAG_SET.has(lower) || (!isPosixShell && (arg === '-V' || arg === '-VV'))) return true;
    if ((arg === '-h' || (isPwshCmd && lower === '-h')) && !isDb && !isPosixShell) return true;
    if (lower === '-v' && vMeansVersion) return true;
    if (isSqlite && SQLITE_TWO_ARG_FLAGS.has(arg.startsWith('--') ? arg.slice(1) : arg)) { i += 2; continue; }
    if (dbClusterMode !== null && !arg.startsWith('--') && arg.startsWith('-') && arg.length > 1) {
      const dbCluster = inspectDbShortCluster(arg, dbClusterMode);
      if (dbCluster.hasVersion) return true;
      if (dbCluster.consumesNext) { i++; continue; }
    }
    const checkArg = isPwshCmd ? lower : arg;
    const isExtraOtherValueFlag = (isLua && arg === '-l')
      || (isPhp && (arg === '-d' || arg === '-z' || arg === '--php-ini' || arg === '--define' || arg === '--zend-extension'))
      || ((lowerCmd.startsWith('ruby')) && (arg === '-E' || arg === '--encoding' || arg === '-K'));
    if (
      valueFlags.has(checkArg) ||
      isExtraOtherValueFlag ||
      (isPwshCmd && !(lower.length >= 2 && '-version'.startsWith(lower)) && isPwshValueFlag(lower)) ||
      isShellOptionWithArg(lowerCmd, arg) ||
      (isDb && arg === '-h') ||
      (dbClusterMode === 'psql' && arg === '-v') ||
      (JS_RUNTIME_CLI_SET.has(lowerCmd) && isNodeShortEvalCluster(arg, lowerCmd.startsWith('bun') || lowerCmd.startsWith('deno'))) ||
      (lowerCmd.startsWith('perl') && (isPerlExecShortCluster(arg) || isPerlValueShortCluster(arg))) ||
      (lowerCmd.startsWith('ruby') && isRubyValueShortCluster(arg)) ||
      (lowerCmd.startsWith('python') && isPythonValueShortCluster(arg)) ||
      (SSH_TELNET_CLIENTS.has(lowerCmd) && isSshConsumingShortArg(arg, isSftp))
    ) {
      i++;
      continue;
    }
    if (stopsAtPositional && !arg.startsWith('-') && !(isPosixShell && arg.startsWith('+'))) break;
  }
  return false;
}
