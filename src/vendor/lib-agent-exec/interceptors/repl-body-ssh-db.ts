// @ts-nocheck
import { type ShellProgramIR, collectProgramSegmentsRecursive } from '../shell-ir/shell-parser.js';
import {
  DB_CLIENT_BASE_NAMES,
  MONGO_VALUE_FLAGS,
  MYSQL_VALUE_FLAGS,
  PSQL_VALUE_FLAGS,
  REDIS_OPTION_WITH_ARG,
  collectSshPositionals,
  hasMongoInteractivePasswordPrompt,
  hasRedisAskpassFlag,
  hasSftpBatchFileFlag,
  hasSshQueryOrControlMode,
  inspectDbShortCluster,
  isDbNonInteractive,
  isDbPasswordPromptShortCluster,
} from './repl-db-ssh-parsers.js';
import { hasPerlDebuggerFlag } from './repl-command-classifiers.js';
import { hasLuaInteractiveFlag, hasNodeDebuggerArg, hasPythonPdbArg } from './repl-runtime-parsers.js';
import { expandAttachedWrapperTokens, normalizeShellCmdToken, tokenizeShellSegment } from './repl-shell-quote-utils.js';
import {
  DB_SSH_SUDO_FAST_RE,
  PHP_BODY_VALUE_FLAGS,
  SSH_CLIENT_BASE_NAMES,
  WIN_BIN_EXT_RE,
  WRAPPER_DIR_PREFIX_RE,
  findUnwrappedBodyCmdIndex,
  hasDbOrSshHelpFlag,
  hasInteractiveSuInTokens,
  hasInteractiveSudoOrDoasInTokens,
  stripOutputRedirections,
} from './repl-body-parsers.js';

const PIPED_PSQL_EXEC_VALUE_FLAGS: ReadonlySet<string> = new Set(['-c', '--command', '-f', '--file']);
const PIPED_MYSQL_EXEC_VALUE_FLAGS: ReadonlySet<string> = new Set(['-e', '--execute']);
const SSH_BODY_FAST_RE = /\bssh(?:\.exe)?\b/i;

function pipedSqlHasPasswordPrompt(mode: 'mysql' | 'psql', rest: readonly string[]): boolean {
  const valueFlags = mode === 'mysql' ? MYSQL_VALUE_FLAGS : PSQL_VALUE_FLAGS;
  const execValueFlags = mode === 'mysql' ? PIPED_MYSQL_EXEC_VALUE_FLAGS : PIPED_PSQL_EXEC_VALUE_FLAGS;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === undefined || a === '--') break;
    if (a === '--password' || isDbPasswordPromptShortCluster(a, mode)) return true;
    if (!a.startsWith('-')) continue;
    if (!a.startsWith('--') && inspectDbShortCluster(a, mode).consumesNext) { i++; continue; }
    if (!a.includes('=') && (valueFlags.has(a) || execValueFlags.has(a))) i++;
  }
  return false;
}

function hasPipedRedisInteractiveFlag(rest: readonly string[]): boolean {
  if (hasRedisAskpassFlag(rest)) return true;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === undefined || a === '--') break;
    if (a === '--ldb' || a === '--ldb-sync-mode') return true;
    if (a.startsWith('-')) {
      if (!a.includes('=') && (REDIS_OPTION_WITH_ARG.has(a) || a === '--eval' || a === '--rdb')) i++;
      continue;
    }
    break;
  }
  return false;
}

function hasPipedMongoInteractiveFlag(rest: readonly string[]): boolean {
  if (hasMongoInteractivePasswordPrompt(rest)) return true;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === undefined || a === '--') break;
    if (a === '--shell') return true;
    if (!a.includes('=') && (a === '-p' || a === '--password' || MONGO_VALUE_FLAGS.has(a))) i++;
  }
  return false;
}

export function hasPipedDbPasswordPrompt(base: string, rest: readonly string[]): boolean {
  if (base === 'mysql' || base === 'psql') return pipedSqlHasPasswordPrompt(base, rest);
  if (base === 'redis-cli') return hasPipedRedisInteractiveFlag(rest);
  return (base === 'mongo' || base === 'mongosh') && hasPipedMongoInteractiveFlag(rest);
}

export function extractSshBodiesFromShellBody(body: string, irOrProvider?: ShellProgramIR | (() => ShellProgramIR), isPwsh = false, onTruncated?: () => void): string[] {
  if (!SSH_BODY_FAST_RE.test(body)) return [];
  const out: string[] = [];
  const preIr = typeof irOrProvider === 'function' ? irOrProvider() : irOrProvider;
  for (const seg of collectProgramSegmentsRecursive(body, isPwsh ? 'pwsh' : 'posix', { lineContinuationsStripped: true, normalizeVariables: false }, preIr, 5, onTruncated)) {
    const rawTokens = expandAttachedWrapperTokens(seg.argv);
    const cmdIdx = findUnwrappedBodyCmdIndex(rawTokens);
    const cmdTok = rawTokens[cmdIdx];
    if (cmdTok === undefined) continue;
    const base = normalizeShellCmdToken(cmdTok).replace(/^.*[\\/]/, '').toLowerCase().replace(/\.(?:exe|cmd|bat)$/, '');
    if (base !== 'ssh') continue;
    const pos = collectSshPositionals(rawTokens.slice(cmdIdx + 1), 'ssh');
    if (pos.length >= 2) out.push(pos.slice(1).join(' '));
  }
  return out;
}

// [INTENT]: Scans shell body segments (recursion cap 5) for interactive DB/SSH/priv-esc; switches on stdin pipe/redir (or single-segment external stdin) between password prompt and non-interactive checks.
export function findInteractiveDbOrSshInBody(
  body: string,
  irOrProvider?: ShellProgramIR | (() => ShellProgramIR),
  onTruncated?: () => void,
  hasExternalStdin = false,
): string | null {
  if (!DB_SSH_SUDO_FAST_RE.test(body)) return null;
  const preIr = typeof irOrProvider === 'function' ? irOrProvider() : irOrProvider;
  const segments = collectProgramSegmentsRecursive(body, 'posix', { lineContinuationsStripped: true, normalizeVariables: false }, preIr, 5, onTruncated);
  const singleTopLevelStdin = hasExternalStdin && segments.length === 1;
  for (const seg of segments) {
    if (seg.argv.length === 0 || !DB_SSH_SUDO_FAST_RE.test(seg.rawText)) continue;
    const rawTokens = expandAttachedWrapperTokens(seg.argv);
    const cmdIdx = findUnwrappedBodyCmdIndex(rawTokens);
    const interactivePriv = hasInteractiveSudoOrDoasInTokens(rawTokens, cmdIdx);
    if (interactivePriv !== null) return interactivePriv;
    if (hasInteractiveSuInTokens(rawTokens, cmdIdx)) return 'su';
    const rawCmd = rawTokens[cmdIdx];
    if (rawCmd === undefined) continue;
    const base = normalizeShellCmdToken(rawCmd).replace(WRAPPER_DIR_PREFIX_RE, '').toLowerCase().replace(WIN_BIN_EXT_RE, '');
    const isDb = DB_CLIENT_BASE_NAMES.has(base);
    const isSsh = !isDb && SSH_CLIENT_BASE_NAMES.has(base);
    if (!isDb && !isSsh) continue;
    const rest = rawTokens.slice(cmdIdx + 1);
    if (hasDbOrSshHelpFlag(base, rest)) continue;
    const hasInputStream = singleTopLevelStdin || seg.hasUpstreamPipeStdin || seg.hasStdinRedirection;
    if (isDb && (hasInputStream ? hasPipedDbPasswordPrompt(base, rest) : !isDbNonInteractive(base, rest))) return base;
    if (isSsh && !(base === 'sftp' && hasSftpBatchFileFlag(rest)) && !(base === 'ssh' && hasSshQueryOrControlMode(rest)) && (base === 'ftp' || base === 'telnet' || collectSshPositionals(rest, base).length < 2)) return base;
  }
  return null;
}

const PYTHON_DEBUGGER_BASE_RE = /^python(?:3(?:\.\d+)?)?$/;

export function hasPipedNonStdinDebuggerFlagInTokens(base: string, tokens: readonly string[]): boolean {
  if (base === 'node' || base === 'bun' || base === 'deno' || base === 'tsx' || base === 'ts-node') {
    const mode = base === 'deno' ? 'deno' : (base === 'bun' ? 'bun' : 'none');
    return hasNodeDebuggerArg(tokens, base === 'node', mode);
  }
  if (PYTHON_DEBUGGER_BASE_RE.test(base)) return hasPythonPdbArg(tokens);
  if (base === 'lua') return hasLuaInteractiveFlag(tokens);
  if (base === 'php') {
    for (let i = 0; i < tokens.length; i++) {
      const a = tokens[i];
      if (a === undefined || a === '--') break;
      if (a === '-a' || a === '--interactive') return true;
      if (a === '-r' || a.startsWith('-r=')) break;
      if (!a.includes('=') && PHP_BODY_VALUE_FLAGS.has(a)) { i++; continue; }
      if (!a.startsWith('-')) break;
    }
    return false;
  }
  if (base === 'perl') {
    return hasPerlDebuggerFlag(tokens);
  }
  return false;
}

export function hasPipedNonStdinDebuggerFlag(base: string, segRest: string): boolean {
  return hasPipedNonStdinDebuggerFlagInTokens(base, stripOutputRedirections(tokenizeShellSegment(segRest)));
}
