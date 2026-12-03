// @ts-nocheck
import { AUTONOMOUS_HEALING_MSG } from '../utils.js';
import {
  BODY_BATCH_REPLS, MYSQL_VALUE_FLAGS, NODE_VALUE_FLAGS, PSQL_VALUE_FLAGS, SQLITE_TWO_ARG_FLAGS, SQLITE_VALUE_FLAGS, TUI_COMMANDS,
  hasLuaInteractiveFlag, hasMongoInteractivePasswordPrompt, hasMongoNonInteractiveExec, hasPreDashSuCommand, inspectDbShortCluster,
  isBodyBatchReplInteractive, isContainerShellNonInteractive, isDbPasswordPromptShortCluster, isWrapperOrPmCommand, unwrapShellWrapperChain,
} from './repl-tui-constants.js';
import { isContainerPwshNonInteractive, isNodeShortEvalCluster, isPerlDebuggerFlag, isPerlExecShortCluster, isPerlValueShortCluster, isRubyValueShortCluster } from './repl-runtime-parsers.js';

const CONTAINER_TUI_COMMANDS: ReadonlySet<string> = new Set(TUI_COMMANDS.map(c => c.toLowerCase().replace(/\.exe$/, '')));
const CONTAINER_META_HELP_FLAGS: ReadonlySet<string> = new Set(['--help', '-h', '--version', '-V']);
const DEFAULT_DB_CONN_VALUE_FLAGS: ReadonlySet<string> = new Set(['-h', '-p', '-a', '-n', '-u', '-P', '-D', '-U', '-d', '--host', '--port', '--user', '--socket', '--database', '--dbname']);
const MONGO_CONN_VALUE_FLAGS: ReadonlySet<string> = new Set([...DEFAULT_DB_CONN_VALUE_FLAGS, '--username', '--password', '--authenticationDatabase', '--authenticationMechanism', '--tlsCAFile', '--tlsCertificateKeyFile']);
const DB_CONN_VALUE_FLAGS_BY_CMD: Readonly<Record<string, ReadonlySet<string>>> = {
  sqlite3: SQLITE_VALUE_FLAGS,
  'redis-cli': new Set(['-h', '-p', '-s', '-a', '-u', '--user', '--pass', '-n', '-r', '-i', '-d', '--ldb', '--cacert', '--cacertdir', '--cert', '--key', '--sni', '--pattern', '--rdb', '--count', '--intrinsic-latency', '--tls-ciphers', '--tls-ciphersuites']),
  mongosh: MONGO_CONN_VALUE_FLAGS,
  mongo: MONGO_CONN_VALUE_FLAGS,
};

const CONTAINER_SHELLS = new Set(['bash', 'sh', 'zsh', 'ash', 'dash', 'fish', 'csh', 'tcsh', 'ksh']);
const CONTAINER_PWSH_SHELLS = new Set(['pwsh', 'powershell']);
const CONTAINER_JS_RUNTIMES = new Set(['node', 'bun', 'deno', 'tsx', 'ts-node']);
const CONTAINER_PYTHON = new Set(['python', 'python3', 'pypy', 'pypy3']);
const CONTAINER_RUBY = new Set(['ruby']);
const CONTAINER_PERL = new Set(['perl']);
const CONTAINER_PHP = new Set(['php']);
const CONTAINER_OTHER_REPLS = new Set(['ghci', 'erl', 'iex', 'irb', 'scala', 'clojure', 'r', 'lua', 'su']);
const CONTAINER_DB_REPLS = new Set(['psql', 'mysql', 'sqlite3', 'mongo', 'mongosh', 'redis-cli']);
const ALL_CONTAINER_REPLS: ReadonlySet<string> = new Set([
  ...CONTAINER_SHELLS, ...CONTAINER_PWSH_SHELLS, ...CONTAINER_JS_RUNTIMES, ...CONTAINER_PYTHON, ...CONTAINER_RUBY,
  ...CONTAINER_PERL, ...CONTAINER_PHP, ...CONTAINER_OTHER_REPLS, ...CONTAINER_DB_REPLS,
]);

const SQLITE_OK_FLAGS = ['-cmd', '--cmd', '-batch', '--batch', '-version', '--version', '-help', '--help'] as const;
const REDIS_OK_FLAGS = ['--eval', '-v', '--version', '--help'] as const;
const PSQL_OK_FLAGS = ['-c', '--command', '-f', '--file', '-V', '--version', '--help'] as const;
const MYSQL_OK_FLAGS = ['-e', '--execute', '-V', '--version', '--help'] as const;
const JS_RUNTIME_OK_FLAGS = ['-e', '--eval', '--print', '-p', '-v', '--version', '-h', '--help'] as const;
const RUBY_OK_FLAGS = ['-e', '-v', '--version', '-h', '--help'] as const;
const PERL_OK_FLAGS = ['-e', '-E', '-v', '--version', '-h', '--help'] as const;
const PHP_OK_FLAGS = ['-r', '-f', '--file', '-v', '--version', '--ini', '-h', '--help'] as const;
const GENERIC_OK_FLAGS = ['-e', '-v', '--version', '-h', '--help'] as const;
const MONGO_URI_PREFIX_RE = /^mongodb(?:\+srv)?:\/\//i;
const JS_MODULE_EXT_RE = /\.(?:[cm]?js)$/i;

const JS_RUNTIME_VALUE_FLAGS = new Set([...NODE_VALUE_FLAGS, '-e', '--eval', '-p', '--print']);
const JS_SHORT_VALUE_CHARS: ReadonlySet<string> = new Set(['e', 'p', 'r', 'C', 'L']);
const PYTHON_VALUE_FLAGS = new Set(['-W', '-X', '--check-hash-based-pycs']);
const RUBY_VALUE_FLAGS = new Set(['-r', '-I', '-C', '-E', '-K', '-F', '-0', '--encoding']);
const PERL_VALUE_FLAGS = new Set(['-I', '-F']);
const PHP_VALUE_FLAGS = new Set(['-c', '-d', '-z', '-B', '-R', '-F', '-E', '--php-ini', '--define', '--zend-extension']);
const LUA_VALUE_FLAGS = new Set(['-e', '-l']);

function collectNonConnDbPositionals(baseCmd: string, args: readonly string[]): string[] {
  const connValueFlags = Object.hasOwn(DB_CONN_VALUE_FLAGS_BY_CMD, baseCmd)
    ? (DB_CONN_VALUE_FLAGS_BY_CMD[baseCmd] ?? DEFAULT_DB_CONN_VALUE_FLAGS)
    : DEFAULT_DB_CONN_VALUE_FLAGS;
  const pos: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined) continue;
    if (a === '--') {
      pos.push(...args.slice(i + 1));
      break;
    }
    if (a.startsWith('-')) {
      const norm = baseCmd === 'sqlite3' && a.startsWith('--') ? a.slice(1) : a;
      if (baseCmd === 'sqlite3' && !a.includes('=')) {
        if (SQLITE_TWO_ARG_FLAGS.has(norm) && i + 2 < args.length) i += 2;
        else if (SQLITE_VALUE_FLAGS.has(norm) && i + 1 < args.length) i += 1;
      } else if (baseCmd !== 'sqlite3' && connValueFlags.has(a) && i + 1 < args.length) {
        i++;
      }
      continue;
    }
    pos.push(a);
  }
  return pos;
}

function matchesContainerFlagOrPrefix(arg: string, exactFlags: readonly string[], allowShortPrefix = true): boolean {
  if (!arg.startsWith('-')) return false;
  for (const flag of exactFlags) {
    if (arg === flag) return true;
    if (arg.length > flag.length && arg.startsWith(flag)) {
      if (arg[flag.length] === '=') return true;
      if (allowShortPrefix && flag.length === 2 && !flag.startsWith('--')) return true;
    }
  }
  return false;
}

const EMPTY_FLAG_SET: ReadonlySet<string> = new Set();
const REDIS_OK_VALUE_FLAGS: ReadonlySet<string> = new Set([...(DB_CONN_VALUE_FLAGS_BY_CMD['redis-cli'] ?? []), '--eval']);

function hasDbOkFlagBeforeDash(
  args: readonly string[],
  okFlags: readonly string[],
  valueFlags: ReadonlySet<string>,
  twoArgFlags: ReadonlySet<string>,
  normalizeLongDash = false,
): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    if (matchesContainerFlagOrPrefix(a, okFlags, false)) return true;
    if (a.startsWith('-') && !a.includes('=')) {
      const norm = normalizeLongDash && a.startsWith('--') ? a.slice(1) : a;
      if (twoArgFlags.has(norm)) i += 2;
      else if (valueFlags.has(norm)) i += 1;
    }
  }
  return false;
}

function isContainerDbNonInteractive(baseCmd: string, containerCmdArgs: readonly string[], hasStdin: boolean): boolean {
  if (baseCmd === 'sqlite3') {
    if (hasStdin || hasDbOkFlagBeforeDash(containerCmdArgs, SQLITE_OK_FLAGS, SQLITE_VALUE_FLAGS, SQLITE_TWO_ARG_FLAGS, true)) return true;
    return collectNonConnDbPositionals(baseCmd, containerCmdArgs).length >= 2;
  }
  if (baseCmd === 'redis-cli') {
    if (hasStdin || hasDbOkFlagBeforeDash(containerCmdArgs, REDIS_OK_FLAGS, REDIS_OK_VALUE_FLAGS, EMPTY_FLAG_SET)) return true;
    return collectNonConnDbPositionals(baseCmd, containerCmdArgs).length >= 1;
  }
  if (baseCmd === 'mongosh' || baseCmd === 'mongo') {
    if (hasMongoInteractivePasswordPrompt(containerCmdArgs)) return false;
    if (hasMongoNonInteractiveExec(containerCmdArgs, ['--version', '--help'])) return true;
    const dd = containerCmdArgs.indexOf('--');
    const preDd = dd === -1 ? containerCmdArgs : containerCmdArgs.slice(0, dd);
    if (preDd.includes('--shell')) return false;
    if (hasStdin) return true;
    const mongoPos = collectNonConnDbPositionals(baseCmd, containerCmdArgs);
    return mongoPos.length >= 2 || mongoPos.some(p => !MONGO_URI_PREFIX_RE.test(p) && JS_MODULE_EXT_RE.test(p));
  }
  if (baseCmd === 'psql' || baseCmd === 'mysql') {
    const okFlags = baseCmd === 'psql' ? PSQL_OK_FLAGS : MYSQL_OK_FLAGS;
    const dbMode = baseCmd === 'psql' ? 'psql' : 'mysql';
    const valFlags = baseCmd === 'psql' ? PSQL_VALUE_FLAGS : MYSQL_VALUE_FLAGS;
    const execValFlags = baseCmd === 'psql' ? PSQL_EXEC_VALUE_FLAGS : MYSQL_EXEC_VALUE_FLAGS;
    let foundExec = false;
    for (let i = 0; i < containerCmdArgs.length; i++) {
      const a = containerCmdArgs[i];
      if (a === undefined || a === '--') break;
      if (isDbPasswordPromptShortCluster(a, dbMode) || a === '--password') return false;
      if (!a.startsWith('--') && a.startsWith('-') && a.length > 1) {
        const cluster = inspectDbShortCluster(a, dbMode);
        if (cluster.hasExec || cluster.hasVersion) foundExec = true;
        if (cluster.consumesNext) i++;
        continue;
      }
      if (!foundExec && matchesContainerFlagOrPrefix(a, okFlags)) foundExec = true;
      if (a.startsWith('-') && !a.includes('=') && (valFlags.has(a) || execValFlags.has(a))) i++;
    }
    return foundExec || hasStdin;
  }
  return false;
}

const PSQL_EXEC_VALUE_FLAGS: ReadonlySet<string> = new Set(['-c', '--command', '-f', '--file']);
const MYSQL_EXEC_VALUE_FLAGS: ReadonlySet<string> = new Set(['-e', '--execute']);

function hasContainerPerlDebuggerFlag(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    if (isPerlDebuggerFlag(a)) return true;
    if (PERL_VALUE_FLAGS.has(a) || a === '-e' || a === '-E' || isPerlValueShortCluster(a) || isPerlExecShortCluster(a)) { i++; continue; }
    if (a.startsWith('-e') || a.startsWith('-E')) continue;
    if (!a.startsWith('-')) break;
  }
  return false;
}

function hasContainerScriptPositional(
  args: readonly string[],
  valueFlags: ReadonlySet<string>,
  shortValueClusterMatcher?: (arg: string) => boolean,
): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined) continue;
    if (a === '--') return i + 1 < args.length;
    if (valueFlags.has(a) || shortValueClusterMatcher?.(a) === true) { i++; continue; }
    if (a.startsWith('-')) continue;
    return true;
  }
  return false;
}

function scanPythonPreScriptFlags(args: readonly string[]): { hasInteractive: boolean; hasPdb: boolean; hasExecOrScript: boolean } {
  let hasInteractive = false;
  let hasVersionOrHelp = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined) continue;
    if (a === '--') return { hasInteractive, hasPdb: false, hasExecOrScript: i + 1 < args.length || hasVersionOrHelp };
    if (PYTHON_VALUE_FLAGS.has(a)) { i++; continue; }
    if (!a.startsWith('-')) return { hasInteractive, hasPdb: false, hasExecOrScript: true };
    if (a === '--version' || a === '--help' || a.startsWith('--help=')) { hasVersionOrHelp = true; continue; }
    if (a.startsWith('--')) continue;
    for (let j = 1; j < a.length; j++) {
      const ch = a[j] ?? '';
      if (ch === 'c') return { hasInteractive, hasPdb: false, hasExecOrScript: j + 1 < a.length || i + 1 < args.length };
      if (ch === 'm') {
        const rest = a.slice(j + 1);
        const mod = rest.length > 0 ? rest : (args[i + 1] ?? '');
        return { hasInteractive, hasPdb: mod === 'pdb', hasExecOrScript: mod.length > 0 };
      }
      if (ch === 'W' || ch === 'X') {
        if (j + 1 === a.length) i++;
        break;
      }
      if (ch === 'i') hasInteractive = true;
      if (ch === 'V' || ch === 'h') hasVersionOrHelp = true;
    }
  }
  return { hasInteractive, hasPdb: false, hasExecOrScript: hasVersionOrHelp };
}

function hasJsShortInteractiveFlag(arg: string, baseCmd: string): boolean {
  if (arg.startsWith('--') || !arg.startsWith('-') || arg.length < 2) return false;
  const isBunOrDeno = baseCmd === 'bun' || baseCmd === 'deno';
  for (let j = 1; j < arg.length; j++) {
    const ch = arg[j] ?? '';
    if (ch === 'i') return true;
    // Stop scanning short-flag clusters once a value-taking flag or '=' begins its payload.
    if (ch === '=' || JS_SHORT_VALUE_CHARS.has(ch) || (isBunOrDeno && ch === 'c')) return false;
  }
  return false;
}

const CONTAINER_JS_SUBCMDS: ReadonlySet<string> = new Set(['run', 'test', 'dev', 'build', 'x', 'task', 'serve', 'watch', 'repl', 'eval', 'bench', 'exec']);

function jsShortClusterConsumesNext(arg: string, baseCmd: string): boolean {
  if (!arg.startsWith('-') || arg.startsWith('--') || arg.length < 3 || arg.includes('=')) return false;
  const isBunOrDeno = baseCmd === 'bun' || baseCmd === 'deno';
  for (let j = 1; j < arg.length; j++) {
    const ch = arg[j] ?? '';
    if ((ch !== 'p' && JS_SHORT_VALUE_CHARS.has(ch)) || (isBunOrDeno && ch === 'c')) return j === arg.length - 1;
    if (ch === 'p' && j === arg.length - 1) return true;
  }
  return false;
}

function hasContainerPhpInteractiveFlag(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    if (a === '-a' || a === '--interactive') return true;
    if (PHP_VALUE_FLAGS.has(a)) { i++; continue; }
    if (!a.startsWith('-')) break;
  }
  return false;
}

function isContainerJsRuntimeNonInteractive(baseCmd: string, containerCmdArgs: readonly string[], hasStdin: boolean): boolean {
  const ddIdx = containerCmdArgs.indexOf('--');
  const limit = ddIdx === -1 ? containerCmdArgs.length : ddIdx;
  let firstPos: string | undefined;
  let hasOkFlag = false;
  let sawEvalFlag = false;
  for (let i = 0; i < limit; i++) {
    const a = containerCmdArgs[i];
    if (a === undefined) continue;
    const eqIdx = a.indexOf('=');
    const rawFlag = (eqIdx === -1 ? a : a.slice(0, eqIdx)).toLowerCase();
    const normFlag = rawFlag.startsWith('--') ? `--${rawFlag.slice(2).replaceAll('_', '-')}` : rawFlag;
    const eqVal = eqIdx === -1 ? '' : a.slice(eqIdx + 1).toLowerCase();
    const watchEnabled = eqIdx === -1 || (eqVal !== 'false' && eqVal !== '0' && eqVal !== 'no' && eqVal !== 'off');
    if (
      (watchEnabled && (normFlag === '--watch' || normFlag === '--watch-path' || normFlag === '--watch-hmr' || normFlag === '--watchall' || normFlag === '--hot'))
      || normFlag === '--debug-port'
      || normFlag === '--inspect' || normFlag === '--inspect-brk'
      || normFlag === '--inspect-wait' || normFlag === '--inspect-port'
      || normFlag === '-i' || normFlag === '--interactive'
      || hasJsShortInteractiveFlag(a, baseCmd)
    ) {
      return false;
    }
    if (!sawEvalFlag && (rawFlag === '-e' || rawFlag === '-p' || normFlag === '--eval' || normFlag === '--print' || isNodeShortEvalCluster(a))) {
      sawEvalFlag = true;
    }
    if (!hasOkFlag && matchesContainerFlagOrPrefix(a, JS_RUNTIME_OK_FLAGS)) hasOkFlag = true;
    if (eqIdx === -1 && (JS_RUNTIME_VALUE_FLAGS.has(a) || JS_RUNTIME_VALUE_FLAGS.has(normFlag) || ((baseCmd === 'bun' || baseCmd === 'deno') && a === '-c') || jsShortClusterConsumesNext(a, baseCmd))) { i++; continue; }
    if (a.startsWith('-')) continue;
    if (firstPos === undefined) {
      firstPos = a;
      if ((baseCmd === 'node' && firstPos !== 'inspect') || (baseCmd !== 'node' && !CONTAINER_JS_SUBCMDS.has(firstPos))) {
        break;
      }
    }
  }
  if (!sawEvalFlag && ((baseCmd === 'bun' && firstPos === 'repl') || (baseCmd === 'deno' && firstPos === 'repl') || (baseCmd === 'tsx' && firstPos === 'watch') || (baseCmd === 'node' && firstPos === 'inspect'))) {
    return false;
  }
  return hasOkFlag || firstPos !== undefined || (ddIdx !== -1 && ddIdx + 1 < containerCmdArgs.length) || hasStdin;
}

function hasContainerOkFlagBeforeDash(
  args: readonly string[],
  okFlags: readonly string[],
  valueFlags: ReadonlySet<string>,
  shortValueClusterMatcher?: (arg: string) => boolean,
): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    if (matchesContainerFlagOrPrefix(a, okFlags)) return true;
    if (!a.includes('=') && (valueFlags.has(a) || shortValueClusterMatcher?.(a) === true)) { i++; continue; }
    if (!a.startsWith('-')) break;
  }
  return false;
}

export function isContainerCmdNonInteractive(
  baseCmd: string,
  containerCmdArgs: readonly string[],
  hasStdin: boolean,
): boolean {
  if (containerCmdArgs.length === 0) return hasStdin;
  if (CONTAINER_SHELLS.has(baseCmd)) return isContainerShellNonInteractive(containerCmdArgs, hasStdin);
  if (CONTAINER_PWSH_SHELLS.has(baseCmd)) return isContainerPwshNonInteractive(containerCmdArgs, hasStdin);
  if (CONTAINER_JS_RUNTIMES.has(baseCmd)) return isContainerJsRuntimeNonInteractive(baseCmd, containerCmdArgs, hasStdin);
  if (CONTAINER_PYTHON.has(baseCmd)) {
    const pyFlags = scanPythonPreScriptFlags(containerCmdArgs);
    return !pyFlags.hasInteractive && !pyFlags.hasPdb && (pyFlags.hasExecOrScript || hasStdin);
  }
  if (CONTAINER_RUBY.has(baseCmd)) return hasStdin || hasContainerOkFlagBeforeDash(containerCmdArgs, RUBY_OK_FLAGS, RUBY_VALUE_FLAGS, isRubyValueShortCluster) || hasContainerScriptPositional(containerCmdArgs, RUBY_VALUE_FLAGS, isRubyValueShortCluster);
  if (CONTAINER_PERL.has(baseCmd)) return !hasContainerPerlDebuggerFlag(containerCmdArgs) && (hasStdin || hasContainerOkFlagBeforeDash(containerCmdArgs, PERL_OK_FLAGS, PERL_VALUE_FLAGS, isPerlValueShortCluster) || hasContainerScriptPositional(containerCmdArgs, PERL_VALUE_FLAGS, isPerlValueShortCluster));
  if (CONTAINER_PHP.has(baseCmd)) return !hasContainerPhpInteractiveFlag(containerCmdArgs) && (hasStdin || hasContainerOkFlagBeforeDash(containerCmdArgs, PHP_OK_FLAGS, PHP_VALUE_FLAGS) || hasContainerScriptPositional(containerCmdArgs, PHP_VALUE_FLAGS));
  if (CONTAINER_DB_REPLS.has(baseCmd)) return isContainerDbNonInteractive(baseCmd, containerCmdArgs, hasStdin);
  if (baseCmd === 'su') return hasStdin || hasPreDashSuCommand(containerCmdArgs, true);
  const ddIdx = containerCmdArgs.indexOf('--');
  const preDd = ddIdx === -1 ? containerCmdArgs : containerCmdArgs.slice(0, ddIdx);
  if (baseCmd === 'ghci') return hasStdin || preDd.some(a => a === '-e' || a.startsWith('-e=') || a === '--eval' || a === '--version' || a === '--help' || a === '-V');
  if (baseCmd === 'iex' || baseCmd === 'irb') return hasStdin || preDd.some(a => a === '--version' || a === '-v' || a === '--help' || a === '-h');
  if (baseCmd === 'erl') return hasStdin || preDd.some(a => a === '-noshell' || a === '-eval' || a === '-s' || a === '-run' || a === '-version' || a === '-help');
  if (BODY_BATCH_REPLS.has(baseCmd)) return hasStdin || preDd.some(a => a === '--version' || a === '-v' || a === '--help' || a === '-h') || !isBodyBatchReplInteractive(containerCmdArgs);
  if (baseCmd === 'lua') return !hasLuaInteractiveFlag(containerCmdArgs) && (hasStdin || hasContainerOkFlagBeforeDash(containerCmdArgs, GENERIC_OK_FLAGS, LUA_VALUE_FLAGS) || hasContainerScriptPositional(containerCmdArgs, LUA_VALUE_FLAGS));
  return hasStdin || containerCmdArgs.some(a => matchesContainerFlagOrPrefix(a, GENERIC_OK_FLAGS)) || containerCmdArgs.some(a => !a.startsWith('-'));
}

export function guardContainerCommandTarget(containerCmd: string, containerCmdArgs: readonly string[], hasStdin: boolean, label: string): void {
  const unwrapped = isWrapperOrPmCommand(containerCmd, false)
    ? unwrapShellWrapperChain(containerCmd, containerCmdArgs, false)
    : undefined;
  const baseCmd = (unwrapped !== undefined ? unwrapped.cmdBasename : containerCmd).replace(/\.exe$/, '');
  const effectiveCmdArgs = unwrapped !== undefined ? unwrapped.args : containerCmdArgs;
  if (CONTAINER_TUI_COMMANDS.has(baseCmd)) {
    const ddIdx = effectiveCmdArgs.indexOf('--');
    const preDd = ddIdx === -1 ? effectiveCmdArgs : effectiveCmdArgs.slice(0, ddIdx);
    if (!preDd.some(a => CONTAINER_META_HELP_FLAGS.has(a) && !(a === '-h' && (baseCmd === 'less' || baseCmd === 'screen')))) {
      console.error(`\n   💡 AGENT HINT: '${label} ${containerCmd}' launches an interactive TUI application inside the container.\n${AUTONOMOUS_HEALING_MSG}`);
      console.error(`   Because 'agent-exec.ts' is non-interactive, this will hang indefinitely.`);
      process.exit(1);
    }
    return;
  }
  if (ALL_CONTAINER_REPLS.has(baseCmd) && !isContainerCmdNonInteractive(baseCmd, effectiveCmdArgs, hasStdin)) {
    console.error(`\n   💡 AGENT HINT: '${label} ${containerCmd}' targets an interactive shell/REPL inside the container.\n${AUTONOMOUS_HEALING_MSG}`);
    console.error(`   Without execution flags (e.g., -c 'command') or a script file or stdin, it will hang indefinitely.`);
    console.error(`   Please provide a command or script to execute: e.g., ${label} <target> ${containerCmd} -c 'your command'`);
    process.exit(1);
  }
}
