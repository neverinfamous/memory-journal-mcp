// @ts-nocheck
import { isSshConsumingShortArg } from './repl-shell-quote-utils.js';

export const REDIS_OPTION_WITH_ARG: ReadonlySet<string> = new Set([
  '-h', '-p', '-s', '-a', '-u', '--user', '--pass', '-n', '-r', '-i', '-d',
  '--sni', '--cacert', '--cacertdir', '--cert', '--key',
  '--pattern', '--rdb', '--count', '--intrinsic-latency', '--tls-ciphers', '--tls-ciphersuites',
]);

export const SSH_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-B', '-b', '-c', '-D', '-E', '-e', '-F', '-I', '-i', '-J', '-L', '-l', '-m',
  '-O', '-o', '-p', '-P', '-Q', '-R', '-S', '-W', '-w',
]);

export const DB_CLIENT_BASE_NAMES: ReadonlySet<string> = new Set([
  'mysql', 'psql', 'sqlite3', 'sqlite', 'redis-cli', 'mongo', 'mongosh',
]);

export const SQLITE_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-separator', '-nullvalue', '-newline', '-init', '-cmd', '-vfs', '-mmap', '-maxsize', '-nonce',
]);
export const SQLITE_TWO_ARG_FLAGS: ReadonlySet<string> = new Set(['-lookaside', '-pagecache']);

function matchesFlagOrPrefix(arg: string, exactFlags: readonly string[], allowShortPrefix = false): boolean {
  for (const flag of exactFlags) {
    if (arg === flag || arg.startsWith(`${flag}=`)) return true;
    if (allowShortPrefix && flag.length === 2 && flag.startsWith('-') && !flag.startsWith('--') && arg.startsWith(flag) && arg.length > 2) return true;
  }
  return false;
}

function countSqlitePositionals(args: readonly string[]): number {
  let count = 0;
  let seenDoubleDash = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined) continue;
    if (!seenDoubleDash && a === '--') { seenDoubleDash = true; continue; }
    if (!seenDoubleDash && a.startsWith('-')) {
      const norm = a.startsWith('--') ? a.slice(1) : a;
      if (!a.includes('=')) {
        if (SQLITE_TWO_ARG_FLAGS.has(norm)) i += 2;
        else if (SQLITE_VALUE_FLAGS.has(norm)) i += 1;
      }
      continue;
    }
    count++;
  }
  return count;
}

const SQLITE_BATCH_FLAGS = ['-cmd', '--cmd', '-batch', '--batch'] as const;
const PSQL_NONINT_FLAGS = ['-c', '--command', '-f', '--file', '-l', '--list'] as const;
const MYSQL_NONINT_FLAGS = ['-e', '--execute'] as const;
const MONGO_NONINT_FLAGS = ['--eval', '-f', '--file'] as const;
const REDIS_EVAL_FLAGS = ['--eval', '--scan', '--bigkeys', '--memkeys', '--hotkeys', '--rdb'] as const;

export const PSQL_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-d', '--dbname', '-h', '--host', '-p', '--port', '-U', '--username',
  '-v', '--variable', '--set', '-o', '--output', '-F', '--field-separator',
  '-R', '--record-separator', '-L', '--log-file', '-T', '--table-attr', '-P', '--pset',
]);
export const MYSQL_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-h', '--host', '-P', '--port', '-u', '--user',
  '-D', '--database', '-S', '--socket', '--protocol', '--defaults-file',
  '--defaults-extra-file', '--default-character-set', '--ssl-ca', '--ssl-cert', '--ssl-key',
]);

const MYSQL_SHORT_VAL_CHARS = 'hPuDSe';
const PSQL_SHORT_VAL_CHARS = 'dhpUvoFRLTPcf';

export function isDbPasswordPromptShortCluster(arg: string, mode: 'mysql' | 'psql'): boolean {
  if (!arg.startsWith('-') || arg.startsWith('--') || arg.length < 2) return false;
  if (mode === 'mysql') {
    for (let i = 1; i < arg.length; i++) {
      const ch = arg[i] ?? '';
      if (ch === 'p') return i === arg.length - 1;
      if (MYSQL_SHORT_VAL_CHARS.includes(ch)) return false;
    }
    return false;
  }
  for (let i = 1; i < arg.length; i++) {
    const ch = arg[i] ?? '';
    if (ch === 'W') return true;
    if (PSQL_SHORT_VAL_CHARS.includes(ch)) return false;
  }
  return false;
}

export const MONGO_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--eval', '-f', '--file', '-u', '--username', '--authenticationDatabase', '--host', '--port',
]);

const PSQL_HELP_VALUE_FLAGS: ReadonlySet<string> = new Set([
  ...PSQL_VALUE_FLAGS, '-c', '--command', '-f', '--file',
]);
const MYSQL_HELP_VALUE_FLAGS: ReadonlySet<string> = new Set([
  ...MYSQL_VALUE_FLAGS, '-e', '--execute',
]);
const MONGO_HELP_VALUE_FLAGS: ReadonlySet<string> = new Set([
  ...MONGO_VALUE_FLAGS, '-p', '--password',
]);
const REDIS_HELP_VALUE_FLAGS: ReadonlySet<string> = new Set([
  ...REDIS_OPTION_WITH_ARG, '--eval',
]);
const SQLITE_HELP_VALUE_FLAGS: ReadonlySet<string> = new Set(
  [...SQLITE_VALUE_FLAGS].flatMap(f => [f, `-${f}`]),
);
const EMPTY_DB_HELP_VALUE_FLAGS: ReadonlySet<string> = new Set();

export function getDbHelpValueFlags(cmd: string): ReadonlySet<string> {
  const base = cmd.toLowerCase().replace(/\.(?:exe|cmd)$/, '');
  if (base === 'psql') return PSQL_HELP_VALUE_FLAGS;
  if (base === 'mysql') return MYSQL_HELP_VALUE_FLAGS;
  if (base === 'mongo' || base === 'mongosh') return MONGO_HELP_VALUE_FLAGS;
  if (base === 'redis-cli') return REDIS_HELP_VALUE_FLAGS;
  if (base === 'sqlite3' || base === 'sqlite') return SQLITE_HELP_VALUE_FLAGS;
  return EMPTY_DB_HELP_VALUE_FLAGS;
}

export function hasMongoInteractivePasswordPrompt(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined || arg === '--') break;
    if (arg === '-p' || arg === '--password') {
      const next = args[i + 1];
      if (next === undefined || next === '--' || next.startsWith('-')) return true;
      i++;
      continue;
    }
    if (!arg.includes('=') && MONGO_VALUE_FLAGS.has(arg)) {
      i++;
    }
  }
  return false;
}

export function hasMongoNonInteractiveExec(args: readonly string[], extraOkFlags: readonly string[] = []): boolean {
  if (hasMongoInteractivePasswordPrompt(args)) return false;
  let foundExec = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined || arg === '--') break;
    if (arg === '--shell') return false;
    if (matchesFlagOrPrefix(arg, MONGO_NONINT_FLAGS, false) || matchesFlagOrPrefix(arg, extraOkFlags, false)) {
      foundExec = true;
      if (!arg.includes('=') && (arg === '--eval' || arg === '-f' || arg === '--file')) i++;
      continue;
    }
    if (!arg.includes('=') && (arg === '-p' || arg === '--password' || MONGO_VALUE_FLAGS.has(arg))) {
      i++;
    }
  }
  return foundExec;
}

const DB_EXEC_VALUE_FLAGS: ReadonlySet<string> = new Set(['-c', '--command', '-f', '--file', '-e', '--execute']);

export function inspectDbShortCluster(arg: string, mode: 'mysql' | 'psql'): { hasExec: boolean; hasVersion: boolean; consumesNext: boolean } {
  const valChars = mode === 'mysql' ? MYSQL_SHORT_VAL_CHARS : PSQL_SHORT_VAL_CHARS;
  let hasExec = false;
  for (let i = 1; i < arg.length; i++) {
    const ch = arg[i] ?? '';
    if (ch === 'V') return { hasExec, hasVersion: true, consumesNext: false };
    if (mode === 'psql' && ch === 'l') {
      hasExec = true;
      continue;
    }
    if ((mode === 'mysql' && ch === 'e') || (mode === 'psql' && (ch === 'c' || ch === 'f'))) {
      return { hasExec: true, hasVersion: false, consumesNext: i === arg.length - 1 };
    }
    if (valChars.includes(ch)) {
      return { hasExec, hasVersion: false, consumesNext: i === arg.length - 1 };
    }
    if (mode === 'mysql' && ch === 'p') {
      // [INVARIANT]: MySQL `-p` only accepts an attached password (never a separate next argv token).
      return { hasExec, hasVersion: false, consumesNext: false };
    }
  }
  return { hasExec, hasVersion: false, consumesNext: false };
}

function hasDbExecFlagBeforeDoubleDash(
  args: readonly string[],
  execFlags: readonly string[],
  valueFlags: ReadonlySet<string>,
  promptMode: 'mysql' | 'psql' | null = null,
): boolean {
  let foundExec = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined || arg === '--') break;
    if (promptMode === 'mysql' && (isDbPasswordPromptShortCluster(arg, 'mysql') || arg === '--password')) return false;
    if (promptMode === 'psql' && (isDbPasswordPromptShortCluster(arg, 'psql') || arg === '--password')) return false;
    if (promptMode !== null && arg.startsWith('-') && !arg.startsWith('--') && arg.length > 1) {
      const cluster = inspectDbShortCluster(arg, promptMode);
      if (cluster.hasExec) foundExec = true;
      if (cluster.consumesNext) i++;
      continue;
    }
    if (!foundExec && matchesFlagOrPrefix(arg, execFlags, true)) foundExec = true;
    if (arg.startsWith('-') && !arg.includes('=') && (valueFlags.has(arg) || (DB_EXEC_VALUE_FLAGS.has(arg) && execFlags.includes(arg)))) i++;
  }
  return foundExec;
}

function hasSqliteBatchFlag(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    if (!a.startsWith('-')) continue;
    if (matchesFlagOrPrefix(a, SQLITE_BATCH_FLAGS, false)) return true;
    const norm = a.startsWith('--') ? a.slice(1) : a;
    if (!a.includes('=')) {
      if (SQLITE_TWO_ARG_FLAGS.has(norm)) i += 2;
      else if (SQLITE_VALUE_FLAGS.has(norm)) i += 1;
    }
  }
  return false;
}

export function hasRedisAskpassFlag(rest: readonly string[]): boolean {
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === undefined || a === '--') break;
    if (a === '--askpass') return true;
    if (a.startsWith('-')) {
      if (!a.includes('=') && (REDIS_OPTION_WITH_ARG.has(a) || a === '--eval' || a === '--rdb')) i++;
      continue;
    }
    return false;
  }
  return false;
}

export function isDbNonInteractive(cmd: string, args: readonly string[]): boolean {
  const base = cmd.replace(/\.(?:exe|cmd)$/, '');
  if (base === 'sqlite3' || base === 'sqlite') {
    if (hasSqliteBatchFlag(args)) return true;
    return countSqlitePositionals(args) >= 2;
  }
  if (base === 'psql') return hasDbExecFlagBeforeDoubleDash(args, PSQL_NONINT_FLAGS, PSQL_VALUE_FLAGS, 'psql');
  if (base === 'mysql') return hasDbExecFlagBeforeDoubleDash(args, MYSQL_NONINT_FLAGS, MYSQL_VALUE_FLAGS, 'mysql');
  if (base === 'mongo' || base === 'mongosh') return hasMongoNonInteractiveExec(args);
  if (base === 'redis-cli') {
    let foundNonInt = false;
    for (let i = 0; i < args.length; i++) {
      const curr = args[i];
      if (curr === undefined) continue;
      if (curr === '--') return foundNonInt || i + 1 < args.length;
      if (curr === '--askpass' || curr === '--ldb' || curr === '--ldb-sync-mode') return false;
      if (matchesFlagOrPrefix(curr, REDIS_EVAL_FLAGS, false)) {
        foundNonInt = true;
        if (!curr.includes('=') && (curr === '--eval' || curr === '--rdb') && i + 1 < args.length) i++;
        continue;
      }
      if (curr.startsWith('-')) { if (!curr.includes('=') && REDIS_OPTION_WITH_ARG.has(curr) && i + 1 < args.length) i++; continue; }
      return true;
    }
    return foundNonInt;
  }
  return false;
}

const SSH_QUERY_CONTROL_VALUE_CHARS: ReadonlySet<string> = new Set([
  'B', 'b', 'c', 'D', 'E', 'e', 'F', 'I', 'i', 'J', 'L', 'l', 'm', 'O', 'o', 'p', 'Q', 'R', 'S', 'W', 'w',
]);

/**
 * [INTENT]: Detect non-interactive OpenSSH query/control modes (`-G` config dump, `-Q` capability query, `-O` ControlMaster control) before `--` and the destination host.
 * [INVARIANT]: Skips SSH value-flag operands so `ssh -i -G user@host` and `ssh -- -G` remain treated as normal SSH sessions.
 */
export function hasSshQueryOrControlMode(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined || arg === '--' || !arg.startsWith('-') || arg === '-') return false;
    if (arg.startsWith('--')) continue;
    for (let k = 1; k < arg.length; k++) {
      const ch = arg[k] ?? '';
      if (ch === 'G' || ch === 'Q' || ch === 'O') return true;
      if (SSH_QUERY_CONTROL_VALUE_CHARS.has(ch)) {
        if (k === arg.length - 1) i++;
        break;
      }
    }
  }
  return false;
}

export function collectSshPositionals(args: readonly string[], cmdBase = ''): string[] {
  const positionals: string[] = [];
  const isSftp = cmdBase === 'sftp' || cmdBase === 'sftp.exe';
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    // [INVARIANT]: OpenSSH stops parsing ssh flags at the destination host so remote command flags like -f/-i/-n stay intact.
    if (positionals.length > 0 && !isSftp) { positionals.push(...args.slice(i)); break; }
    if (arg === '--') { positionals.push(...args.slice(i + 1)); break; }
    if (arg.startsWith('-')) { if (isSshConsumingShortArg(arg, isSftp) && i + 1 < args.length) i++; continue; }
    positionals.push(arg);
  }
  return positionals;
}

const SFTP_NON_BATCH_VALUE_CHARS: ReadonlySet<string> = new Set([
  'B', 'c', 'D', 'E', 'e', 'F', 'I', 'i', 'J', 'L', 'l', 'm', 'O', 'o', 'P', 'Q', 'R', 'S', 's', 'W', 'w',
]);

export function hasSftpBatchFileFlag(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined || arg === '--') break;
    if (!arg.startsWith('-') || arg.startsWith('--') || arg.length < 2) continue;
    for (let k = 1; k < arg.length; k++) {
      const ch = arg[k] ?? '';
      if (ch === 'b') {
        if (k < arg.length - 1) return arg.slice(k + 1) !== '-';
        const next = args[i + 1];
        return next !== undefined && next.length > 0 && next !== '-' && next !== '--';
      }
      if (SFTP_NON_BATCH_VALUE_CHARS.has(ch)) {
        if (k === arg.length - 1) i++;
        break;
      }
    }
  }
  return false;
}

const SSH_KEYGEN_NON_KEYGEN_MODES: ReadonlySet<string> = new Set(['l', 'F', 'R', 'H', 'B', 'G', 'T', 'Y', '?']);
const SSH_KEYGEN_OTHER_VALUE_CHARS: ReadonlySet<string> = new Set(['b', 'C', 'D', 'E', 'I', 'M', 'm', 'n', 'O', 'r', 't', 'V', 'Z', 'z']);

/** [INTENT]: Verify `ssh-keygen` uses non-interactive mode flags or required passphrase/file args before `--`. */
export function hasSshKeygenNonInteractiveFlags(args: readonly string[]): boolean {
  let hasF = false;
  let hasN = false;
  let hasLowerP = false;
  let hasUpperP = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    if (a === '--help') return true;
    if (!a.startsWith('-') || a.startsWith('--')) continue;
    const shortBody = a.slice(1);
    for (let k = 0; k < shortBody.length; k++) {
      const ch = shortBody[k] ?? '';
      if (SSH_KEYGEN_NON_KEYGEN_MODES.has(ch)) return true;
      if (ch === 'p') { hasLowerP = true; continue; }
      if (ch === 'f' || ch === 'N' || ch === 'P') {
        if (ch === 'f') hasF = true;
        else if (ch === 'N') hasN = true;
        else hasUpperP = true;
        if (k === shortBody.length - 1) i++;
        break;
      }
      if (SSH_KEYGEN_OTHER_VALUE_CHARS.has(ch)) {
        if (k === shortBody.length - 1) i++;
        break;
      }
    }
  }
  return hasF && hasN && (!hasLowerP || hasUpperP);
}
