// @ts-nocheck
import {
  NODE_VALUE_FLAGS, PWSH_EXEC_FLAGS, PY_VALUE_FLAGS, WSL_SESSION_VALUE_FLAGS,
  findPwshCommandIndex, hasCmdInteractiveKSwitch, hasLuaInteractiveFlag, hasNodeDebuggerArg, hasPythonPdbArg, isBodyScriptingReplInteractive, isBodyWinShellOrWslInteractive, isPythonValueShortCluster, isWslNonInteractive,
} from './repl-runtime-parsers.js';
import {
  ENV_ASSIGN_RE, SHELL_BODY_BARE_REDIR_RE, SHELL_BODY_CONTROL_PREFIXES, SHELL_BODY_REDIR_RE, SHELL_BODY_WRAPPERS,
  expandAttachedWrapperTokens, isDoasInteractiveFlag, isSshConsumingShortArg,
  isSudoInteractiveFlag, isWrapperConsumingShortCluster, normalizeShellCmdToken, parseEnvSplitShortFlag, parseSuCommandShortFlag, splitUnquotedShellSegments, tokenizeShellSegment, wrapperBase,
} from './repl-shell-quote-utils.js';

export {
  ENV_ASSIGN_RE, NODE_VALUE_FLAGS, PWSH_EXEC_FLAGS, PY_VALUE_FLAGS, SHELL_BODY_CONTROL_PREFIXES, SHELL_BODY_WRAPPERS,
  expandAttachedWrapperTokens, findPwshCommandIndex, hasCmdInteractiveKSwitch, hasLuaInteractiveFlag, hasNodeDebuggerArg, hasPythonPdbArg,
  isBodyScriptingReplInteractive, isBodyWinShellOrWslInteractive, isPythonValueShortCluster, isSshConsumingShortArg,
  isSudoInteractiveFlag, isDoasInteractiveFlag, isWslNonInteractive, isWrapperConsumingShortCluster, normalizeShellCmdToken,
  parseEnvSplitShortFlag, parseSuCommandShortFlag, wrapperBase,
};

export const REDIS_OPTION_WITH_ARG: ReadonlySet<string> = new Set([
  '-h', '-p', '-s', '-a', '-u', '--user', '--pass', '-n', '-r', '-i', '-d',
  '--sni', '--cacert', '--cacertdir', '--cert', '--key', '--ldb',
  '--pattern', '--rdb', '--count', '--intrinsic-latency', '--tls-ciphers', '--tls-ciphersuites',
]);

export const SSH_VALUE_FLAGS: ReadonlySet<string> = new Set(['-B', '-b', '-c', '-D', '-E', '-e', '-F', '-I', '-i', '-J', '-L', '-l', '-m', '-O', '-o', '-p', '-P', '-Q', '-R', '-S', '-W', '-w']);

export const DB_CLIENT_BASE_NAMES: ReadonlySet<string> = new Set(['mysql', 'psql', 'sqlite3', 'sqlite', 'redis-cli', 'mongo', 'mongosh']);

export const SQLITE_VALUE_FLAGS = new Set([
  '-separator', '-nullvalue', '-newline', '-init', '-cmd', '-vfs', '-mmap', '-maxsize', '-nonce',
]);
export const SQLITE_TWO_ARG_FLAGS = new Set(['-lookaside', '-pagecache']);
const SSH_CLIENT_BASE_NAMES = new Set(['ssh', 'sftp', 'ftp', 'telnet']);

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
const PSQL_NONINT_FLAGS = ['-c', '--command', '-f', '--file'] as const;
const MYSQL_NONINT_FLAGS = ['-e', '--execute'] as const;
const MONGO_NONINT_FLAGS = ['--eval', '-f', '--file'] as const;
const REDIS_EVAL_FLAGS = ['--eval'] as const;
const REDIR_OP_ONLY_RE = /^(?:[0-9]*|&)?(?:>>?|<<<?|<)$/;
const REDIR_OP_ATTACHED_RE = /^(?:[0-9]*|&)?(?:>>?|<<<?|<).+/;
const MID_REDIR_OP_RE = /^(?:>>?|<<<?|<)$/;

export const PSQL_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-d', '--dbname', '-h', '--host', '-p', '--port', '-U', '--username',
  '-v', '--variable', '--set', '-o', '--output', '-F', '--field-separator',
  '-R', '--record-separator', '-L', '--log-file', '-T', '--table-attr', '-P', '--pset',
]);
export const MYSQL_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-h', '--host', '-P', '--port', '-u', '--user', '-p', '--password',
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
    if (!arg.includes('=') && (arg === '--eval' || arg === '-f' || arg === '--file' || arg === '-u' || arg === '--username' || arg === '--authenticationDatabase' || arg === '--host' || arg === '--port')) {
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
    }
  }
  return foundExec;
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
    if (!foundExec && matchesFlagOrPrefix(arg, execFlags, true)) foundExec = true;
    if (arg.startsWith('-') && !arg.includes('=') && (valueFlags.has(arg) || (arg.length === 2 && valueFlags.has(arg)))) i++;
  }
  return foundExec;
}

export function isDbNonInteractive(cmd: string, args: readonly string[]): boolean {
  const base = cmd.replace(/\.exe$/, '');
  if (base === 'sqlite3' || base === 'sqlite') {
    if (args.some(arg => matchesFlagOrPrefix(arg, SQLITE_BATCH_FLAGS, false))) return true;
    return countSqlitePositionals(args) >= 2;
  }
  if (base === 'psql') return hasDbExecFlagBeforeDoubleDash(args, PSQL_NONINT_FLAGS, PSQL_VALUE_FLAGS, 'psql');
  if (base === 'mysql') return hasDbExecFlagBeforeDoubleDash(args, MYSQL_NONINT_FLAGS, MYSQL_VALUE_FLAGS, 'mysql');
  if (base === 'mongo' || base === 'mongosh') return hasMongoNonInteractiveExec(args);
  if (base === 'redis-cli') {
    if (args.some(arg => matchesFlagOrPrefix(arg, REDIS_EVAL_FLAGS, false))) return true;
    const nonOptionArgs: string[] = [];
    for (let i = 0; i < args.length; i++) {
      const curr = args[i];
      if (curr === undefined) continue;
      if (curr === '--') { nonOptionArgs.push(...args.slice(i + 1)); break; }
      if (curr.startsWith('-')) { if (!curr.includes('=') && REDIS_OPTION_WITH_ARG.has(curr) && i + 1 < args.length) i++; continue; }
      nonOptionArgs.push(curr);
    }
    return nonOptionArgs.length > 0;
  }
  return false;
}

export function collectSshPositionals(args: readonly string[], cmdBase = ''): string[] {
  const positionals: string[] = [];
  const isSftp = cmdBase === 'sftp' || cmdBase === 'sftp.exe';
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    // OpenSSH stops parsing ssh flags at the destination host so remote command flags like -f/-i/-n stay intact.
    if (positionals.length > 0 && !isSftp) { positionals.push(...args.slice(i)); break; }
    if (arg === '--') { positionals.push(...args.slice(i + 1)); break; }
    if (arg.startsWith('-')) { if ((isSshConsumingShortArg(arg) || (isSftp && arg === '-s')) && i + 1 < args.length) i++; continue; }
    positionals.push(arg);
  }
  return positionals;
}

// WSL_SESSION_VALUE_FLAGS imported from ./repl-runtime-parsers.js
export const SHELL_BODY_WRAPPER_VALUE_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
  sudo: new Set(['-u', '--user', '-g', '--group', '-h', '--host', '-p', '--prompt', '-r', '--role', '-t', '--type', '-C', '--close-from', '-D', '--chdir', '-T', '--command-timeout', '-U', '--other-user', '-R', '--chroot', '-a', '--auth-type']),
  env: new Set(['-u', '--unset', '-C', '--chdir', '-a', '--argv0']),
  su: new Set(['-s', '--shell', '-g', '--group', '-G', '--supp-group', '-w', '--whitelist-environment']),
  doas: new Set(['-u', '-C']),
  time: new Set(['-o', '--output', '-f', '--format']),
  timeout: new Set(['-k', '--kill-after', '-s', '--signal']),
  stdbuf: new Set(['-i', '--input', '-o', '--output', '-e', '--error']),
  nohup: new Set(),
  exec: new Set(['-a']),
  wsl: WSL_SESSION_VALUE_FLAGS,
  'wsl.exe': WSL_SESSION_VALUE_FLAGS,
  nice: new Set(['-n', '--adjustment']),
  ionice: new Set(['-c', '--class', '-n', '--classdata', '-p', '-P', '-u']),
  chrt: new Set(['-p', '-T', '--sched-runtime', '-P', '--sched-period', '-D', '--sched-deadline']),
  taskset: new Set(),
  setsid: new Set(),
  eval: new Set(),
};

const SHELL_COMMAND_VV_RE = /[vV]/;
const WRAPPER_DIR_PREFIX_RE = /^.*[\\/]/;
const PIPE_AMP_GLOBAL_RE = /\|&/g;
const REDIR_AMP_GLOBAL_RE = /([<>])&/g;
const SOLO_AMP_REDIR_RE = /(^|[\s;|&()])&(?=>)/g;
const SEG_DELIM_SPLIT_RE = /(?:^|&&|\|\||[;\n|&{}()`])\s*([^;\n|&{}()`]+)/g;
const WIN_BIN_EXT_RE = /\.(?:exe|cmd)$/i;

export function hasPreDashSuCommand(tokens: readonly string[], allowHelp = false, startIdx = 0): boolean {
  const suFlags = SHELL_BODY_WRAPPER_VALUE_FLAGS['su'];
  for (let j = startIdx; j < tokens.length; j++) {
    const t = tokens[j] ?? '';
    if (t === '--') return false;
    if (t === '--command' || t.startsWith('--command=') || parseSuCommandShortFlag(t) !== null) return true;
    if (allowHelp && (t === '--help' || t === '--version' || t === '-h' || t === '-V')) return true;
    if ((suFlags !== undefined && suFlags.has(t)) || isWrapperConsumingShortCluster('su', t)) j++;
  }
  return false;
}

function advanceShellBuiltinCommand(
  rawTokens: readonly string[],
  totalLen: number,
  startIdx: number,
  builtin: string,
  virtualTail?: string,
): number | null {
  let idx = startIdx + 1;
  if (builtin === 'builtin') {
    if (idx < totalLen && (idx === rawTokens.length ? virtualTail : rawTokens[idx]) === '--') idx++;
    return idx;
  }
  while (idx < totalLen) {
    const opt = (idx === rawTokens.length ? virtualTail : rawTokens[idx]) ?? '';
    if (opt === '--') return idx + 1;
    if (!opt.startsWith('-') || opt === '-') break;
    if (opt === '-v' || opt === '-V' || (!opt.startsWith('--') && SHELL_COMMAND_VV_RE.test(opt.slice(1)))) return null;
    idx++;
  }
  return idx;
}

export function findUnwrappedBodyCmdIndex(rawTokens: readonly string[], virtualTail?: string): number {
  const totalLen = virtualTail !== undefined ? rawTokens.length + 1 : rawTokens.length;
  let cmdIdx = 0;
  let activeWrapper: string | null = null;
  let skippedPosArg = false;
  let sawPidFlag = false;
  while (cmdIdx < totalLen) {
    const tok = (cmdIdx === rawTokens.length ? virtualTail : rawTokens[cmdIdx]) ?? '';
    if (activeWrapper !== null) {
      const isWslWrap = activeWrapper === 'wsl' || activeWrapper === 'wsl.exe';
      const wrapTok = isWslWrap ? tok.toLowerCase() : tok;
      if (
        (activeWrapper === 'su' && (tok === '--command' || tok === '--command=' || parseSuCommandShortFlag(tok)?.attached === '')) ||
        (activeWrapper === 'env' && (tok === '--split-string' || tok === '--split-string=' || parseEnvSplitShortFlag(tok)?.attached === '')) ||
        (isWslWrap && (wrapTok === '-e' || wrapTok === '--exec')) ||
        tok === '--'
      ) {
        cmdIdx += (tok === '--' && (activeWrapper === 'timeout' || ((activeWrapper === 'taskset' || activeWrapper === 'chrt') && !sawPidFlag)) && !skippedPosArg) ? 2 : 1;
        activeWrapper = null;
        continue;
      }
      if ((activeWrapper === 'taskset' || activeWrapper === 'chrt') && (tok === '-p' || tok === '--pid')) sawPidFlag = true;
      const wrapperFlags = SHELL_BODY_WRAPPER_VALUE_FLAGS[activeWrapper];
      if ((wrapperFlags !== undefined && wrapperFlags.has(wrapTok)) || isWrapperConsumingShortCluster(activeWrapper, tok)) { cmdIdx += 2; continue; }
      if (tok.startsWith('-')) { cmdIdx++; continue; }
      const takesPosArg = activeWrapper === 'timeout'
        || (activeWrapper === 'su' && hasPreDashSuCommand(rawTokens, false, cmdIdx + 1))
        || ((activeWrapper === 'taskset' || activeWrapper === 'chrt') && !sawPidFlag);
      if (!skippedPosArg && takesPosArg) { skippedPosArg = true; cmdIdx++; continue; }
      if ((activeWrapper === 'sudo' || activeWrapper === 'env') && ENV_ASSIGN_RE.test(tok)) { cmdIdx++; continue; }
      activeWrapper = null;
    }
    if (ENV_ASSIGN_RE.test(tok)) { cmdIdx++; continue; }
    if (SHELL_BODY_REDIR_RE.test(tok)) { cmdIdx += SHELL_BODY_BARE_REDIR_RE.test(tok) ? 2 : 1; continue; }
    if (SHELL_BODY_CONTROL_PREFIXES.has(tok)) {
      if (tok === 'command' || tok === 'builtin') {
        const nextIdx = advanceShellBuiltinCommand(rawTokens, totalLen, cmdIdx, tok, virtualTail);
        if (nextIdx === null) break;
        cmdIdx = nextIdx;
        continue;
      }
      cmdIdx++;
      continue;
    }
    const lowTok = wrapperBase(tok);
    if (SHELL_BODY_WRAPPERS.has(lowTok)) { activeWrapper = lowTok; skippedPosArg = false; sawPidFlag = false; cmdIdx++; continue; }
    break;
  }
  return cmdIdx;
}

export function isAsciiWs(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 11 || code === 12;
}

const NON_SUBSHELL_STOP_SET: ReadonlySet<string> = new Set([
  'docker', 'docker-compose', 'podman', 'podman-compose', 'kubectl', 'ssh',
  'npx', 'pnpx', 'bunx', 'npm', 'pnpm', 'yarn', 'bun',
  'bash', 'sh', 'zsh', 'ash', 'dash', 'pwsh', 'powershell', 'cmd',
]);

function isStopCommandToken(tok: string): boolean {
  if (tok === '<<<' || SHELL_BODY_REDIR_RE.test(tok) || ENV_ASSIGN_RE.test(tok) || SHELL_BODY_WRAPPERS.has(wrapperBase(tok)) || SHELL_BODY_CONTROL_PREFIXES.has(tok)) return false;
  const clean = normalizeShellCmdToken(tok.replace(/^['"]|['"]$/g, ''));
  const rPos = clean.search(/[<>]/), cmdPart = rPos > 0 ? clean.slice(0, rPos) : clean;
  const slash = cmdPart.lastIndexOf('/');
  const bslash = cmdPart.lastIndexOf('\\');
  const tail = cmdPart.slice(Math.max(slash, bslash) + 1).toLowerCase().replace(/\.exe$/, '');
  return !NON_SUBSHELL_STOP_SET.has(tail);
}

function finishStopChunk(chunk: string, pos: number, tokens: string[]): { endsWithWs: boolean; active: boolean; cmdIdx: number } {
  const head = tokens[0] ?? '';
  if (pos >= chunk.length) return { endsWithWs: true, active: false, cmdIdx: 0 };
  const tailRes = appendSegmentChunk(chunk.slice(pos), tokens, true, false);
  const tail = tokens[0] ?? '';
  tokens.length = 0;
  tokens.push(head);
  if (!tailRes.endsWithWs && tail.length > 0) tokens.push(tail);
  return { endsWithWs: tailRes.endsWithWs, active: false, cmdIdx: 0 };
}

export function appendSegmentChunk(
  chunk: string,
  tokens: string[],
  prevEndsWithWs: boolean,
  active: boolean,
): { endsWithWs: boolean; active: boolean; cmdIdx: number } {
  if (chunk.length === 0) return { endsWithWs: prevEndsWithWs, active, cmdIdx: -1 };
  let endsWithWs = prevEndsWithWs;
  if (!active) {
    let end = chunk.length;
    while (end > 0 && isAsciiWs(chunk.charCodeAt(end - 1))) end--;
    endsWithWs = end < chunk.length;
    if (end > 0) {
      let start = end - 1;
      while (start > 0 && !isAsciiWs(chunk.charCodeAt(start - 1))) start--;
      const tailWord = chunk.slice(start, end);
      const prevWasToken = !prevEndsWithWs && start === 0 && tokens.length > 0;
      const last = prevWasToken ? `${tokens[tokens.length - 1] ?? ''}${tailWord}` : tailWord;
      tokens.length = 0;
      tokens.push(last);
    }
    return { endsWithWs, active: false, cmdIdx: -1 };
  }
  let pos = 0, needJoin = !prevEndsWithWs && tokens.length > 0, checkedFirstCmd = tokens.length > 0;
  while (pos < chunk.length) {
    if (isAsciiWs(chunk.charCodeAt(pos))) {
      endsWithWs = true; needJoin = false;
      while (pos < chunk.length && isAsciiWs(chunk.charCodeAt(pos))) pos++;
      if (!checkedFirstCmd && tokens.length === 1) {
        checkedFirstCmd = true;
        if (isStopCommandToken(tokens[0] ?? '')) return finishStopChunk(chunk, pos, tokens);
      }
      continue;
    }
    const start = pos;
    while (pos < chunk.length && !isAsciiWs(chunk.charCodeAt(pos))) pos++;
    const word = chunk.slice(start, pos);
    if (needJoin) tokens[tokens.length - 1] = `${tokens[tokens.length - 1] ?? ''}${word}`; else tokens.push(word);
    endsWithWs = false; needJoin = false;
  }
  const cmdIdx = findUnwrappedBodyCmdIndex(tokens);
  const wordComplete = endsWithWs || cmdIdx < tokens.length - 1;
  if (wordComplete && cmdIdx < tokens.length && isStopCommandToken(tokens[cmdIdx] ?? '')) return { endsWithWs, active: false, cmdIdx };
  return { endsWithWs, active: true, cmdIdx };
}

export function isEnvSplitCommandPrefix(tokens: readonly string[], lastTok: string | undefined): boolean {
  return lastTok !== undefined && (lastTok === '--split-string' || lastTok === '--split-string=' || parseEnvSplitShortFlag(lastTok)?.attached === '') && tokens.some(t => wrapperBase(t) === 'env') && findUnwrappedBodyCmdIndex(tokens, '__CMD__') === tokens.length;
}

export function isSuOrEnvCommandPrefix(tokens: readonly string[], lastTok: string | undefined): boolean {
  const isSu = lastTok !== undefined && (lastTok === '--command' || lastTok === '--command=' || parseSuCommandShortFlag(lastTok)?.attached === '') && tokens.some(t => wrapperBase(t) === 'su');
  return (isSu && findUnwrappedBodyCmdIndex(tokens, '__CMD__') === tokens.length) || isEnvSplitCommandPrefix(tokens, lastTok);
}

export function stripOutputRedirections(tokens: readonly string[], startIdx = 0): readonly string[] {
  let out: string[] | null = null;
  for (let i = startIdx; i < tokens.length; i++) {
    const tok = tokens[i] ?? '';
    if (REDIR_OP_ONLY_RE.test(tok)) { out ??= tokens.slice(startIdx, i); i++; continue; }
    if (REDIR_OP_ATTACHED_RE.test(tok)) { out ??= tokens.slice(startIdx, i); continue; }
    const gt = tok.indexOf('>'), lt = tok.indexOf('<');
    const rIdx = gt === -1 ? lt : (lt === -1 ? gt : (gt < lt ? gt : lt));
    if (rIdx > 0) { out ??= tokens.slice(startIdx, i); out.push(tok.slice(0, rIdx)); if (MID_REDIR_OP_RE.test(tok.slice(rIdx))) i++; continue; }
    out?.push(tok);
  }
  return out ?? (startIdx === 0 ? tokens : tokens.slice(startIdx));
}

function hasInteractiveSudoOrDoasInTokens(prefixTokens: readonly string[], limit = prefixTokens.length): 'sudo' | 'doas' | null {
  let active: 'sudo' | 'doas' | null = null;
  for (let i = 0; i < limit; i++) {
    const tok = prefixTokens[i] ?? '';
    const base = wrapperBase(tok);
    if (active === null) {
      if (base === 'sudo' || base === 'doas') active = base;
      continue;
    }
    if (tok === '--') { active = null; continue; }
    if (active === 'sudo' ? isSudoInteractiveFlag(tok) : isDoasInteractiveFlag(tok)) return active;
    const valFlags = SHELL_BODY_WRAPPER_VALUE_FLAGS[active];
    if ((valFlags !== undefined && valFlags.has(tok)) || isWrapperConsumingShortCluster(active, tok)) { i++; continue; }
    if (tok.startsWith('-') || (active === 'sudo' && ENV_ASSIGN_RE.test(tok))) continue;
    active = base === 'sudo' || base === 'doas' ? base : null;
  }
  return null;
}

function hasInteractiveSuInTokens(rawTokens: readonly string[], cmdIdx: number): boolean {
  for (let i = 0; i < cmdIdx; i++) if (wrapperBase(rawTokens[i] ?? '') === 'su' && !hasPreDashSuCommand(rawTokens, true, i + 1)) return true;
  return false;
}

const DB_SSH_SUDO_FAST_RE = /\b(?:sudo|doas|su|mysql|psql|sqlite3?|redis-cli|mongo(?:sh)?|ssh|sftp|ftp|telnet)\b/i;

const BODY_DB_HELP_VALUE_FLAGS: ReadonlySet<string> = new Set([
  ...REDIS_OPTION_WITH_ARG, '-separator', '--separator', '-nullvalue', '--nullvalue', '-newline', '--newline',
  '-init', '--init', '-cmd', '--cmd', '-vfs', '--vfs', '-mmap', '--mmap', '-maxsize', '--maxsize', '-nonce', '--nonce',
  '-h', '-p', '-P', '-u', '-U', '-d', '-D', '--dbname', '--database', '--user', '--password', '--host', '--port',
  '-c', '--command', '-e', '--execute', '-f', '--file',
  '-o', '--output', '-F', '--field-separator', '-R', '--record-separator', '-L', '--log-file', '-T', '--table-attr', '-P', '--pset', '-v', '--variable', '--set',
]);

function hasDbOrSshHelpFlag(base: string, rest: readonly string[]): boolean {
  const isDb = DB_CLIENT_BASE_NAMES.has(base), isSsh = SSH_CLIENT_BASE_NAMES.has(base);
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === undefined || a === '--') break;
    if (a === '--help' || a === '--version' || a === '-help' || a === '-version' || a === '-V' || (base === 'redis-cli' && a === '-v')) return true;
    if (isDb && ((base === 'sqlite3' || base === 'sqlite') && SQLITE_TWO_ARG_FLAGS.has(a.startsWith('--') ? a.slice(1) : a))) { i += 2; continue; }
    if (isDb && (BODY_DB_HELP_VALUE_FLAGS.has(a) || (base === 'psql' && a === '-v'))) { i++; continue; }
    if (isSsh && (isSshConsumingShortArg(a) || (base === 'sftp' && a === '-s'))) { i++; continue; }
  }
  return false;
}

function hasPipedDbPasswordPrompt(base: string, rest: readonly string[]): boolean {
  if (base === 'mysql' || base === 'psql') return rest.some((a) => a === '--password' || isDbPasswordPromptShortCluster(a, base));
  return (base === 'mongo' || base === 'mongosh') && hasMongoInteractivePasswordPrompt(rest);
}

const SSH_BODY_FAST_RE = /\bssh(?:\.exe)?\b/i;

export function extractSshBodiesFromShellBody(body: string): string[] {
  if (!SSH_BODY_FAST_RE.test(body)) return [];
  const out: string[] = [];
  for (const seg of splitUnquotedShellSegments(body)) {
    const rawTokens = expandAttachedWrapperTokens(tokenizeShellSegment(seg));
    const cmdIdx = findUnwrappedBodyCmdIndex(rawTokens);
    const cmdTok = rawTokens[cmdIdx];
    if (cmdTok === undefined) continue;
    const base = cmdTok.replace(/^.*[\\/]/, '').toLowerCase().replace(/\.exe$/, '');
    if (base !== 'ssh') continue;
    const pos = collectSshPositionals(rawTokens.slice(cmdIdx + 1), 'ssh');
    if (pos.length >= 2) out.push(pos.slice(1).join(' '));
  }
  return out;
}

export function findInteractiveDbOrSshInBody(body: string): string | null {
  if (!DB_SSH_SUDO_FAST_RE.test(body)) return null;
  const cleanedBody = body.includes('&') ? body.replace(PIPE_AMP_GLOBAL_RE, '|').replace(REDIR_AMP_GLOBAL_RE, '$1__amp__').replace(SOLO_AMP_REDIR_RE, '$1') : body;
  for (const m of cleanedBody.matchAll(SEG_DELIM_SPLIT_RE)) {
    const trimmedLead = (m[0] ?? '').trimStart();
    const isPiped = trimmedLead.startsWith('|') && !trimmedLead.startsWith('||');
    const seg = (m[1] ?? '').trim();
    const hasInputRedir = seg.includes('<');
    if (seg.length === 0 || !DB_SSH_SUDO_FAST_RE.test(seg)) continue;
    const rawTokens = stripOutputRedirections(expandAttachedWrapperTokens(seg.split(/\s+/).filter(Boolean)));
    const cmdIdx = findUnwrappedBodyCmdIndex(rawTokens);
    const interactivePriv = hasInteractiveSudoOrDoasInTokens(rawTokens, cmdIdx);
    if (interactivePriv !== null) return interactivePriv;
    if (hasInteractiveSuInTokens(rawTokens, cmdIdx)) return 'su';
    const rawCmd = rawTokens[cmdIdx];
    if (rawCmd === undefined) continue;
    const base = normalizeShellCmdToken(rawCmd).replace(WRAPPER_DIR_PREFIX_RE, '').toLowerCase().replace(WIN_BIN_EXT_RE, '');
    const rest = rawTokens.slice(cmdIdx + 1);
    if (hasDbOrSshHelpFlag(base, rest)) continue;
    if (DB_CLIENT_BASE_NAMES.has(base) && ((isPiped || hasInputRedir) ? hasPipedDbPasswordPrompt(base, rest) : !isDbNonInteractive(base, rest))) return base;
    if (SSH_CLIENT_BASE_NAMES.has(base) && (base === 'ftp' || base === 'telnet' || collectSshPositionals(rest, base).length < 2)) return base;
  }
  return null;
}
