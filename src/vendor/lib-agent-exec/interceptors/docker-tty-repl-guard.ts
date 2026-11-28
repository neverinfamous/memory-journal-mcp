// @ts-nocheck
import { AUTONOMOUS_HEALING_MSG } from '../utils.js';
import {
  BODY_BATCH_REPLS, MYSQL_VALUE_FLAGS, NODE_VALUE_FLAGS, PSQL_VALUE_FLAGS, SQLITE_TWO_ARG_FLAGS, SQLITE_VALUE_FLAGS, TUI_COMMANDS,
  hasLuaInteractiveFlag, hasMongoInteractivePasswordPrompt, hasMongoNonInteractiveExec, hasPreDashSuCommand, isBodyBatchReplInteractive,
  isContainerShellNonInteractive, isDbPasswordPromptShortCluster, unwrapShellWrapperChain,
} from './repl-tui-constants.js';
import { isContainerPwshNonInteractive } from './repl-runtime-parsers.js';
import type { ExecutionContext } from './types.js';

const CONTAINER_TUI_COMMANDS: ReadonlySet<string> = new Set(TUI_COMMANDS.map(c => c.toLowerCase().replace(/\.exe$/, '')));

export const DOCKER_VALUE_FLAGS: readonly string[] = [
  '-a', '--attach', '--index',
  '-v', '--volume', '-p', '--publish', '--name', '-e', '--env', '--env-file',
  '--build-arg', '-f', '--file', '-w', '--workdir', '-u', '--user', '--network',
  '--entrypoint', '-m', '--memory', '--memory-swap', '--memory-reservation',
  '-c', '--cpu-shares', '--cpu-quota', '--cpu-period', '--cpuset-cpus', '--cpus',
  '--pids-limit', '--oom-score-adj', '--label', '--hostname', '--add-host',
  '--dns', '--cap-add', '--cap-drop', '--device', '--log-driver', '--log-opt',
  '--restart', '--mount', '--tmpfs', '--ulimit', '--pid', '--ipc', '--uts',
  '--userns', '--cgroupns', '--runtime', '--isolation', '--security-opt',
  '--storage-opt', '--sysctl', '--link', '--health-cmd', '--health-interval',
  '--health-retries', '--health-timeout', '--health-start-period', '--stop-signal', '--stop-timeout',
  '--shm-size', '--gpus', '--ip', '--ip6', '--mac-address',
  '--platform', '--pull', '-l', '-h', '--group-add', '--expose', '--domainname',
  '--blkio-weight', '--blkio-weight-device', '--cidfile', '--cgroup-parent',
  '--detach-keys', '--volumes-from', '--label-file', '--dns-opt', '--dns-option', '--dns-search', '--annotation',
  '--net', '--network-alias', '--cpuset-mems', '--memory-swappiness', '--volume-driver', '--kernel-memory',
  '--device-read-bps', '--device-write-bps', '--device-read-iops', '--device-write-iops',
  '--device-cgroup-rule', '--cpu-rt-period', '--cpu-rt-runtime', '--link-local-ip',
  '--health-start-interval', '--env-from-file',
];

export const DOCKER_VALUE_FLAG_SET: ReadonlySet<string> = new Set(DOCKER_VALUE_FLAGS);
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
const CONTAINER_RUBY = new Set(['ruby', 'irb']);
const CONTAINER_PERL = new Set(['perl']);
const CONTAINER_PHP = new Set(['php']);
const CONTAINER_OTHER_REPLS = new Set(['ghci', 'erl', 'iex', 'scala', 'clojure', 'r', 'lua', 'su']);
const CONTAINER_DB_REPLS = new Set(['psql', 'mysql', 'sqlite3', 'mongo', 'mongosh', 'redis-cli']);
const ALL_CONTAINER_REPLS: ReadonlySet<string> = new Set([
  ...CONTAINER_SHELLS, ...CONTAINER_PWSH_SHELLS, ...CONTAINER_JS_RUNTIMES, ...CONTAINER_PYTHON, ...CONTAINER_RUBY,
  ...CONTAINER_PERL, ...CONTAINER_PHP, ...CONTAINER_OTHER_REPLS, ...CONTAINER_DB_REPLS,
]);
const DOCKER_FALSY_EQ_VAL_RE = /^(?:false|0)$/i;
const DOCKER_FALSY_EQ_SUFFIX_RE = /=(?:false|0)$/;
const DOCKER_ALPHA_CHAR_RE = /[a-zA-Z]/;
const DOCKER_SHORT_CLUSTER_RE = /^-[a-zA-Z]/;
const DOCKER_SHORT_VALUE_CHAR_SET: ReadonlySet<string> = new Set(DOCKER_VALUE_FLAGS.filter(f => f.length === 2 && f.startsWith('-') && !f.startsWith('--')).map(f => f.slice(1)));

function stripLeadingDockerTtyShortFlags(arg: string, hasStdin: boolean): string | null {
  if (arg.startsWith('--') || arg.length < 2 || !arg.startsWith('-')) return null;
  let prefix = '';
  let stripped = false;
  for (let j = 1; j < arg.length; j++) {
    const ch = arg[j] ?? '';
    if (DOCKER_SHORT_VALUE_CHAR_SET.has(ch)) return stripped ? `${prefix}${arg.slice(j)}` : null;
    if (ch === '=') {
      const prev = j > 1 ? (arg[j - 1] ?? '') : '';
      if (prev === '') return null;
      const prevStripped = prev === 't' || (!hasStdin && prev === 'i');
      if (!prevStripped) return stripped ? `${prefix}${arg.slice(j)}` : null;
      return DOCKER_FALSY_EQ_VAL_RE.test(arg.slice(j + 1)) ? (stripped ? `${prefix}${prev}${arg.slice(j)}` : null) : prefix;
    }
    if (!DOCKER_ALPHA_CHAR_RE.test(ch)) return null;
    if (ch === 't' || (!hasStdin && ch === 'i')) { stripped = true; continue; }
    prefix += ch;
  }
  return stripped ? prefix : null;
}

export function stripDockerTtyFlags(
  args: string[],
  hasStdin: boolean,
  onSync?: () => void,
  runExecIdx?: number,
): void {
  let seenRunOrExec = runExecIdx !== undefined;
  let expectFlagValue = false;
  let newArgs: string[] | null = null;
  const startIdx = runExecIdx !== undefined ? runExecIdx + 1 : 0;

  for (let i = startIdx; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (!seenRunOrExec) {
      if (arg === 'run' || arg === 'exec') seenRunOrExec = true;
      continue;
    }
    if (expectFlagValue) { expectFlagValue = false; newArgs?.push(arg); continue; }
    if (arg === '--' || !arg.startsWith('-')) {
      if (newArgs === null) return;
      newArgs.push(...args.slice(i));
      break;
    }
    if (DOCKER_VALUE_FLAG_SET.has(arg)) { expectFlagValue = true; newArgs?.push(arg); continue; }
    if (arg.length > 2 && !arg.startsWith('--') && DOCKER_SHORT_VALUE_CHAR_SET.has(arg[1] ?? '')) { newArgs?.push(arg); continue; }
    if (arg === '--tty' || arg === '-t') {
      newArgs ??= args.slice(0, i);
      continue;
    }
    if (arg === '--interactive' || arg === '-i') {
      if (hasStdin) newArgs?.push(arg);
      else newArgs ??= args.slice(0, i);
      continue;
    }
    if (arg.includes('=')) {
      const lowArg = arg.toLowerCase();
      const isFalsyEq = DOCKER_FALSY_EQ_SUFFIX_RE.test(lowArg);
      if ((lowArg.startsWith('--tty=') || arg.startsWith('-t=')) && !isFalsyEq) {
        newArgs ??= args.slice(0, i);
        continue;
      }
      if ((lowArg.startsWith('--interactive=') || arg.startsWith('-i=')) && !isFalsyEq) {
        if (hasStdin) newArgs?.push(arg);
        else newArgs ??= args.slice(0, i);
        continue;
      }
    }
    const strippedShort = DOCKER_SHORT_CLUSTER_RE.test(arg) ? stripLeadingDockerTtyShortFlags(arg, hasStdin) : null;
    if (strippedShort === '') { newArgs ??= args.slice(0, i); continue; }
    if (strippedShort !== null) {
      const kept = `-${strippedShort}`;
      if (kept !== arg) { newArgs ??= args.slice(0, i); newArgs.push(kept); } else { newArgs?.push(arg); }
      expectFlagValue = (kept.length === 2 && DOCKER_SHORT_VALUE_CHAR_SET.has(kept[1] ?? '')) || absorbsNextDockerShortValue(kept);
      continue;
    }
    newArgs?.push(arg);
    expectFlagValue = absorbsNextDockerShortValue(arg);
  }

  if (newArgs === null) return;

  args.length = 0;
  args.push(...newArgs);
  onSync?.();
  console.error(`\n   🛠️ AUTONOMOUS HEALING: You attempted to run a Docker command with a TTY flag. Because 'agent-exec.ts' uses \`shell: false\` and pipes stdio, TTY allocation is NOT supported. Automatically stripping TTY flags (-t, --tty) to prevent process hanging... (Frictionless Recovery)`);
  if (!hasStdin) {
    console.error(`   Also stripping interactive flags (-i, --interactive) since no stdin payload was provided.`);
  }
}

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

export function absorbsNextDockerShortValue(arg: string): boolean {
  if (!arg.startsWith('-') || arg.startsWith('--') || arg.length <= 2) return false;
  for (let j = 1; j < arg.length; j++) {
    if (DOCKER_SHORT_VALUE_CHAR_SET.has(arg[j] ?? '')) {
      return j === arg.length - 1;
    }
  }
  return false;
}

export function extractDockerRunExecCommand(args: readonly string[], runExecIdx?: number): { containerCmd: string; containerCmdArgs: string[] } | null {
  if (runExecIdx !== undefined && runExecIdx < 0) return null;
  let foundRunExec = runExecIdx !== undefined;
  let skipNextValue = false;
  let capturedEntrypoint: string | null = null;
  let expectingEntrypointVal = false;
  let containerName: string | null = null;
  let containerCmd: string | null = null;
  let pastDoubleDash = false;
  const containerCmdArgs: string[] = [];

  for (let i = runExecIdx !== undefined ? runExecIdx + 1 : 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (!foundRunExec) {
      if (runExecIdx !== undefined ? i === runExecIdx : (arg === 'run' || arg === 'exec')) foundRunExec = true;
      continue;
    }
    if (expectingEntrypointVal) {
      expectingEntrypointVal = false;
      if (arg.trim().length > 0) capturedEntrypoint = arg;
      continue;
    }
    if (skipNextValue) { skipNextValue = false; continue; }
    if (!pastDoubleDash && containerCmd === null && arg === '--') {
      pastDoubleDash = true;
      continue;
    }
    if (!pastDoubleDash && !containerName && (arg === '-T' || arg === '--no-TTY')) continue;
    if (!pastDoubleDash && !containerName && arg.startsWith('-')) {
      if (arg === '--entrypoint') {
        expectingEntrypointVal = true;
      } else if (arg.startsWith('--entrypoint=')) {
        const val = arg.slice('--entrypoint='.length);
        if (val.trim().length > 0) capturedEntrypoint = val;
      } else if (DOCKER_VALUE_FLAG_SET.has(arg) || (arg.startsWith('--') && arg.includes('='))) {
        if (!arg.includes('=')) skipNextValue = true;
      } else if (absorbsNextDockerShortValue(arg)) {
        skipNextValue = true;
      }
      continue;
    }
    if (!containerName) {
      containerName = arg;
      if (capturedEntrypoint !== null) containerCmd = capturedEntrypoint;
      continue;
    }
    if (!containerCmd) { containerCmd = arg; continue; }
    containerCmdArgs.push(arg);
  }

  if (containerCmd === null) return null;
  return { containerCmd, containerCmdArgs };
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

const SQLITE_OK_FLAGS = ['-cmd', '--cmd', '-batch', '--batch', '-version', '--version', '-help', '--help'] as const;
const REDIS_OK_FLAGS = ['--eval', '-v', '--version', '--help'] as const;
const PSQL_OK_FLAGS = ['-c', '--command', '-f', '--file', '-V', '--version', '--help'] as const;
const MYSQL_OK_FLAGS = ['-e', '--execute', '-V', '--version', '--help'] as const;
const JS_RUNTIME_OK_FLAGS = ['-e', '--eval', '--print', '-p', '-v', '--version', '-h', '--help'] as const;
const RUBY_OK_FLAGS = ['-e', '-v', '--version', '-h', '--help'] as const;
const PERL_OK_FLAGS = ['-e', '-E', '-v', '--version', '-h', '--help'] as const;
const PHP_OK_FLAGS = ['-r', '-f', '--file', '-v', '--version', '-h', '--help'] as const;
const GENERIC_OK_FLAGS = ['-e', '-v', '--version', '-h', '--help'] as const;
const MONGO_URI_PREFIX_RE = /^mongodb(?:\+srv)?:\/\//i;
const JS_MODULE_EXT_RE = /\.(?:[cm]?js)$/i;

function isContainerDbNonInteractive(baseCmd: string, containerCmdArgs: readonly string[]): boolean {
  if (baseCmd === 'sqlite3') {
    if (containerCmdArgs.some(a => matchesContainerFlagOrPrefix(a, SQLITE_OK_FLAGS, false))) return true;
    return collectNonConnDbPositionals(baseCmd, containerCmdArgs).length >= 2;
  }
  if (baseCmd === 'redis-cli') {
    if (containerCmdArgs.some(a => matchesContainerFlagOrPrefix(a, REDIS_OK_FLAGS, false))) return true;
    return collectNonConnDbPositionals(baseCmd, containerCmdArgs).length >= 1;
  }
  if (baseCmd === 'mongosh' || baseCmd === 'mongo') {
    if (hasMongoInteractivePasswordPrompt(containerCmdArgs)) return false;
    if (hasMongoNonInteractiveExec(containerCmdArgs, ['--version', '--help'])) return true;
    const dd = containerCmdArgs.indexOf('--');
    const preDd = dd === -1 ? containerCmdArgs : containerCmdArgs.slice(0, dd);
    if (preDd.includes('--shell')) return false;
    const mongoPos = collectNonConnDbPositionals(baseCmd, containerCmdArgs);
    return mongoPos.length >= 2 || mongoPos.some(p => !MONGO_URI_PREFIX_RE.test(p) && JS_MODULE_EXT_RE.test(p));
  }
  if (baseCmd === 'psql' || baseCmd === 'mysql') {
    const okFlags = baseCmd === 'psql' ? PSQL_OK_FLAGS : MYSQL_OK_FLAGS;
    const isMysql = baseCmd === 'mysql';
    const isPostgres = baseCmd === 'psql';
    const valFlags = isPostgres ? PSQL_VALUE_FLAGS : MYSQL_VALUE_FLAGS;
    let foundExec = false;
    for (let i = 0; i < containerCmdArgs.length; i++) {
      const a = containerCmdArgs[i];
      if (a === undefined || a === '--') break;
      if (isMysql && (isDbPasswordPromptShortCluster(a, 'mysql') || a === '--password')) return false;
      if (isPostgres && (isDbPasswordPromptShortCluster(a, 'psql') || a === '--password')) return false;
      if (!foundExec && matchesContainerFlagOrPrefix(a, okFlags)) foundExec = true;
      if (a.startsWith('-') && !a.includes('=') && valFlags.has(a)) i++;
    }
    return foundExec;
  }
  return false;
}

const JS_RUNTIME_VALUE_FLAGS = new Set([...NODE_VALUE_FLAGS, '-e', '--eval', '-p', '--print']);
const PYTHON_VALUE_FLAGS = new Set(['-W', '-X', '--check-hash-based-pycs']);
const RUBY_VALUE_FLAGS = new Set(['-r', '-I', '-C', '-E', '-K', '-F', '-0', '--encoding']);
const PERL_VALUE_FLAGS = new Set(['-I', '-M', '-m', '-C', '-x', '-0']);
const PHP_VALUE_FLAGS = new Set(['-c', '-d', '-z', '-B', '-R', '-F', '-E', '--php-ini', '--define', '--zend-extension']);
const LUA_VALUE_FLAGS = new Set(['-e', '-l']);

function hasContainerPerlDebuggerFlag(args: readonly string[]): boolean {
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

function hasContainerScriptPositional(args: readonly string[], valueFlags: ReadonlySet<string>): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined) continue;
    if (a === '--') return i + 1 < args.length;
    if (valueFlags.has(a)) { i++; continue; }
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

function isContainerCmdNonInteractive(
  baseCmd: string,
  containerCmdArgs: readonly string[],
  hasStdin: boolean,
): boolean {
  if (hasStdin) return true;
  if (containerCmdArgs.length === 0) return false;
  if (CONTAINER_SHELLS.has(baseCmd)) return isContainerShellNonInteractive(containerCmdArgs);
  if (CONTAINER_PWSH_SHELLS.has(baseCmd)) return isContainerPwshNonInteractive(containerCmdArgs);
  if (CONTAINER_JS_RUNTIMES.has(baseCmd)) {
    const ddIdx = containerCmdArgs.indexOf('--');
    const limit = ddIdx === -1 ? containerCmdArgs.length : ddIdx;
    let firstPos: string | undefined;
    let hasOkFlag = false;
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
        || (!a.startsWith('--') && a.startsWith('-') && a.slice(1).includes('i'))
      ) {
        return false;
      }
      if (!hasOkFlag && matchesContainerFlagOrPrefix(a, JS_RUNTIME_OK_FLAGS)) hasOkFlag = true;
      if (eqIdx === -1 && (JS_RUNTIME_VALUE_FLAGS.has(a) || JS_RUNTIME_VALUE_FLAGS.has(normFlag) || ((baseCmd === 'bun' || baseCmd === 'deno') && a === '-c'))) { i++; continue; }
      if (a.startsWith('-')) continue;
      if (firstPos === undefined) firstPos = a;
    }
    if ((baseCmd === 'bun' && firstPos === 'repl') || (baseCmd === 'deno' && firstPos === 'repl') || (baseCmd === 'tsx' && firstPos === 'watch') || (baseCmd === 'node' && firstPos === 'inspect')) {
      return false;
    }
    return hasOkFlag || firstPos !== undefined || (ddIdx !== -1 && ddIdx + 1 < containerCmdArgs.length);
  }
  if (CONTAINER_PYTHON.has(baseCmd)) {
    const pyFlags = scanPythonPreScriptFlags(containerCmdArgs);
    return !pyFlags.hasInteractive && !pyFlags.hasPdb && pyFlags.hasExecOrScript;
  }
  if (CONTAINER_RUBY.has(baseCmd)) return containerCmdArgs.some(a => matchesContainerFlagOrPrefix(a, RUBY_OK_FLAGS)) || hasContainerScriptPositional(containerCmdArgs, RUBY_VALUE_FLAGS);
  if (CONTAINER_PERL.has(baseCmd)) return !hasContainerPerlDebuggerFlag(containerCmdArgs) && (containerCmdArgs.some(a => matchesContainerFlagOrPrefix(a, PERL_OK_FLAGS)) || hasContainerScriptPositional(containerCmdArgs, PERL_VALUE_FLAGS));
  if (CONTAINER_PHP.has(baseCmd)) return containerCmdArgs.some(a => matchesContainerFlagOrPrefix(a, PHP_OK_FLAGS)) || hasContainerScriptPositional(containerCmdArgs, PHP_VALUE_FLAGS);
  if (CONTAINER_DB_REPLS.has(baseCmd)) return isContainerDbNonInteractive(baseCmd, containerCmdArgs);
  if (baseCmd === 'su') return hasPreDashSuCommand(containerCmdArgs, true);
  if (baseCmd === 'ghci') return containerCmdArgs.some(a => a === '-e' || a.startsWith('-e=') || a === '--eval' || a === '--version' || a === '--help' || a === '-V');
  if (baseCmd === 'iex') return containerCmdArgs.some(a => a === '--version' || a === '-v' || a === '--help' || a === '-h');
  if (baseCmd === 'erl') return containerCmdArgs.some(a => a === '-noshell' || a === '-eval' || a === '-s' || a === '-run' || a === '-version' || a === '-help');
  if (BODY_BATCH_REPLS.has(baseCmd)) return containerCmdArgs.some(a => a === '--version' || a === '-v' || a === '--help' || a === '-h') || !isBodyBatchReplInteractive(containerCmdArgs);
  if (baseCmd === 'lua') return !hasLuaInteractiveFlag(containerCmdArgs) && (containerCmdArgs.some(a => matchesContainerFlagOrPrefix(a, GENERIC_OK_FLAGS)) || hasContainerScriptPositional(containerCmdArgs, LUA_VALUE_FLAGS));
  return containerCmdArgs.some(a => matchesContainerFlagOrPrefix(a, GENERIC_OK_FLAGS)) || containerCmdArgs.some(a => !a.startsWith('-'));
}

function hasComposeNoTtyBeforeService(args: readonly string[], targetIdx: number): boolean {
  for (let i = targetIdx + 1; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    if (a === '-T' || a === '--no-TTY') return true;
    if (a.startsWith('-')) {
      if ((DOCKER_VALUE_FLAG_SET.has(a) || absorbsNextDockerShortValue(a)) && i + 1 < args.length) i++;
      continue;
    }
    break;
  }
  return false;
}

export function guardContainerCommandTarget(containerCmd: string, containerCmdArgs: readonly string[], hasStdin: boolean, label: string): void {
  const unwrapped = unwrapShellWrapperChain(containerCmd, containerCmdArgs, false);
  const baseCmd = unwrapped.cmdBasename.replace(/\.exe$/, '');
  const effectiveCmdArgs = unwrapped.args;
  if (CONTAINER_TUI_COMMANDS.has(baseCmd)) {
    const ddIdx = effectiveCmdArgs.indexOf('--');
    const preDd = ddIdx === -1 ? effectiveCmdArgs : effectiveCmdArgs.slice(0, ddIdx);
    if (!preDd.some(a => CONTAINER_META_HELP_FLAGS.has(a))) {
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

export function guardDockerTtyAndRepl(
  ctx: ExecutionContext,
  isComposeExec: boolean,
  isComposeRun: boolean,
  runExecIdx?: number,
): void {
  const { args, payload } = ctx;
  stripDockerTtyFlags(args, Boolean(payload.stdin), () => {
    if (payload.type === 'command') payload.args = args;
  }, runExecIdx);

  if (isComposeExec || isComposeRun) {
    const targetCmd = isComposeExec ? 'exec' : 'run';
    const targetIndex = runExecIdx !== undefined && runExecIdx >= 0 ? runExecIdx : args.indexOf(targetCmd);
    if (targetIndex !== -1 && !hasComposeNoTtyBeforeService(args, targetIndex)) {
      args.splice(targetIndex + 1, 0, '-T');
      if (payload.type === 'command') payload.args = args;
      console.error(`\n   🛠️ AUTONOMOUS HEALING: Automatically injecting '-T' into docker compose ${targetCmd} to forcefully disable TTY allocation... (Frictionless Recovery)`);
    }
  }

  const parsed = extractDockerRunExecCommand(args, runExecIdx);
  if (parsed !== null) {
    guardContainerCommandTarget(parsed.containerCmd, parsed.containerCmdArgs, Boolean(payload.stdin), 'docker ...');
  }
}
