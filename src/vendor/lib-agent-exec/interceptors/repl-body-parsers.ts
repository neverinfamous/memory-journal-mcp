// @ts-nocheck
import { SYSTEM_WRAPPER_VALUE_FLAGS } from '../argv/tool-specs.js';
import { type ShellProgramIR, collectProgramSegmentsRecursive } from '../shell-ir/shell-parser.js';
import {
  DB_CLIENT_BASE_NAMES, MYSQL_VALUE_FLAGS, PSQL_VALUE_FLAGS, REDIS_OPTION_WITH_ARG, SQLITE_TWO_ARG_FLAGS,
  SQLITE_VALUE_FLAGS, SSH_VALUE_FLAGS, collectSshPositionals, getDbHelpValueFlags, hasMongoInteractivePasswordPrompt,
  hasMongoNonInteractiveExec, hasSftpBatchFileFlag, inspectDbShortCluster, isDbNonInteractive, isDbPasswordPromptShortCluster,
} from './repl-db-ssh-parsers.js';
import {
  NODE_VALUE_FLAGS, PWSH_EXEC_FLAGS, PY_VALUE_FLAGS,
  findPwshCommandIndex, hasCmdInteractiveKSwitch, hasLuaInteractiveFlag, hasNodeDebuggerArg, hasPythonPdbArg,
  isBodyScriptingReplInteractive, isBodyWinShellOrWslInteractive, isPerlDebuggerFlag, isPerlExecShortCluster,
  isPerlValueShortCluster, isPythonValueShortCluster, isWslNonInteractive,
} from './repl-runtime-parsers.js';
import {
  ENV_ASSIGN_RE, SHELL_BODY_BARE_REDIR_RE, SHELL_BODY_CONTROL_PREFIXES, SHELL_BODY_REDIR_RE, SHELL_BODY_WRAPPERS,
  classifyTasksetFlag, countUnclosedParamFallbacks, expandAttachedWrapperTokens, isDoasInteractiveFlag, isSshConsumingShortArg,
  isSudoInteractiveFlag, isWinRelativeExePath, isWrapperConsumingShortCluster, normalizeShellCmdToken, parseEnvSplitShortFlag, parseSuCommandShortFlag, resolveWrapperDoubleDashIndex, stripLeadingParamFallback, stripTrailingFallbackBraces, tokenizeShellSegment, wrapperBase,
} from './repl-shell-quote-utils.js';

export { countUnclosedParamFallbacks, stripLeadingParamFallback, stripTrailingFallbackBraces };

export function unwrapBodyTokWithDepth(rawTok: string, depth: number): string {
  const stripped = stripLeadingParamFallback(rawTok);
  return stripped.endsWith('}') ? stripTrailingFallbackBraces(stripped, depth) : stripped;
}

export function unwrapBodyTok(tokens: readonly string[], idx: number, rawTok = tokens[idx] ?? ''): string {
  const stripped = stripLeadingParamFallback(rawTok);
  if (!stripped.endsWith('}')) return stripped;
  let depth = 0;
  for (let j = 0; j < idx; j++) depth = Math.max(0, depth + countUnclosedParamFallbacks(tokens[j] ?? ''));
  return stripTrailingFallbackBraces(stripped, depth);
}

export {
  DB_CLIENT_BASE_NAMES, ENV_ASSIGN_RE, MYSQL_VALUE_FLAGS, NODE_VALUE_FLAGS, PSQL_VALUE_FLAGS, PWSH_EXEC_FLAGS,
  PY_VALUE_FLAGS, REDIS_OPTION_WITH_ARG, SHELL_BODY_CONTROL_PREFIXES, SHELL_BODY_WRAPPERS, SQLITE_TWO_ARG_FLAGS,
  SQLITE_VALUE_FLAGS, SSH_VALUE_FLAGS, collectSshPositionals, expandAttachedWrapperTokens, findPwshCommandIndex,
  hasCmdInteractiveKSwitch, hasLuaInteractiveFlag, hasMongoInteractivePasswordPrompt, hasMongoNonInteractiveExec,
  hasNodeDebuggerArg, hasPythonPdbArg, hasSftpBatchFileFlag, inspectDbShortCluster, isBodyScriptingReplInteractive, isBodyWinShellOrWslInteractive, isDbNonInteractive,
  isDbPasswordPromptShortCluster, isDoasInteractiveFlag, isPythonValueShortCluster, isSshConsumingShortArg,
  isSudoInteractiveFlag, isWrapperConsumingShortCluster, isWslNonInteractive, normalizeShellCmdToken,
  parseEnvSplitShortFlag, parseSuCommandShortFlag, wrapperBase,
};

const SSH_CLIENT_BASE_NAMES = new Set(['ssh', 'sftp', 'ftp', 'telnet']);
const REDIR_OP_ONLY_RE = /^(?:[0-9]*|&)?(?:>>?|<<<?|<)$/;
const PHP_BODY_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-c', '-d', '-z', '--php-ini', '--define', '--zend-extension',
  '-r', '-R', '-B', '-E', '-F', '-f', '-S', '-t',
]);
const REDIR_OP_ATTACHED_RE = /^(?:[0-9]*|&)?(?:>>?|<<<?|<).+/;
const MID_REDIR_OP_RE = /^(?:>>?|<<<?|<)$/;

export const SHELL_BODY_WRAPPER_VALUE_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = SYSTEM_WRAPPER_VALUE_FLAGS;

const SHELL_COMMAND_VV_RE = /[vV]/;
const WRAPPER_DIR_PREFIX_RE = /^.*[\\/]/;
const WIN_BIN_EXT_RE = /\.(?:exe|cmd|bat)$/i;

function findFirstPreDashSuCmdIdx(
  tokens: readonly string[],
  allowHelp = false,
  startIdx = 0,
): { foundIdx: number; scanEnd: number } {
  const suFlags = SHELL_BODY_WRAPPER_VALUE_FLAGS['su'];
  for (let j = startIdx; j < tokens.length; j++) {
    const t = tokens[j] ?? '';
    if (t === '--') return { foundIdx: -1, scanEnd: j };
    if (t === '--command' || t.startsWith('--command=') || parseSuCommandShortFlag(t) !== null) return { foundIdx: j, scanEnd: j };
    if (allowHelp && (t === '--help' || t === '--version' || t === '-h' || t === '-V')) return { foundIdx: j, scanEnd: j };
    if ((suFlags !== undefined && suFlags.has(t)) || isWrapperConsumingShortCluster('su', t)) j++;
  }
  return { foundIdx: -1, scanEnd: tokens.length };
}

export function hasPreDashSuCommand(tokens: readonly string[], allowHelp = false, startIdx = 0): boolean {
  return findFirstPreDashSuCmdIdx(tokens, allowHelp, startIdx).foundIdx !== -1;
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

export function findUnwrappedBodyCmdIndexWithDepth(
  rawTokens: readonly string[],
  virtualTail?: string,
): { cmdIdx: number; fbDepth: number } {
  const totalLen = virtualTail !== undefined ? rawTokens.length + 1 : rawTokens.length;
  let cmdIdx = 0, activeWrapper: string | null = null, skippedPosArg = false, sawPidFlag = false;
  let fbCursor = 0, fbDepth = 0, suScanEnd = -1, suFoundIdx = -1;
  const hasCachedPreDashSu = (start: number): boolean => {
    if (start > suScanEnd) {
      const res = findFirstPreDashSuCmdIdx(rawTokens, false, start);
      suFoundIdx = res.foundIdx; suScanEnd = res.scanEnd;
    }
    return suFoundIdx >= start;
  };
  const syncFbDepth = (targetIdx: number): number => {
    while (fbCursor < targetIdx && fbCursor < rawTokens.length) {
      fbDepth = Math.max(0, fbDepth + countUnclosedParamFallbacks(rawTokens[fbCursor] ?? ''));
      fbCursor++;
    }
    return fbDepth;
  };
  while (cmdIdx < totalLen) {
    const rawTok = (cmdIdx === rawTokens.length ? virtualTail : rawTokens[cmdIdx]) ?? '';
    let tok = activeWrapper === null ? unwrapBodyTokWithDepth(rawTok, syncFbDepth(cmdIdx)) : rawTok;
    if (activeWrapper === null && tok.length === 0 && rawTok.startsWith('${')) { cmdIdx++; continue; }
    if (activeWrapper !== null) {
      const isWslWrap = activeWrapper === 'wsl' || activeWrapper === 'wsl.exe';
      const wrapTok = isWslWrap ? tok.toLowerCase() : tok;
      if (
        (activeWrapper === 'su' && (tok === '--command' || tok === '--command=' || parseSuCommandShortFlag(tok)?.attached === '')) ||
        (activeWrapper === 'env' && (tok === '--split-string' || tok === '--split-string=' || parseEnvSplitShortFlag(tok)?.attached === '')) ||
        (isWslWrap && (wrapTok === '-e' || wrapTok === '--exec')) ||
        tok === '--'
      ) {
        cmdIdx = tok === '--' ? resolveWrapperDoubleDashIndex(activeWrapper, rawTokens, cmdIdx, skippedPosArg, sawPidFlag) : cmdIdx + 1;
        activeWrapper = null;
        continue;
      }
      const tsFlag = activeWrapper === 'taskset' ? classifyTasksetFlag(tok) : 'none';
      if (tsFlag === 'pid' || (activeWrapper === 'chrt' && (tok === '-p' || tok === '--pid'))) sawPidFlag = true;
      else if (tsFlag === 'cpu-attached') { skippedPosArg = true; cmdIdx++; continue; }
      const wrapperFlags = SHELL_BODY_WRAPPER_VALUE_FLAGS[activeWrapper];
      if ((wrapperFlags !== undefined && wrapperFlags.has(wrapTok)) || isWrapperConsumingShortCluster(activeWrapper, tok)) { cmdIdx += 2; continue; }
      if (tok.startsWith('-')) { cmdIdx++; continue; }
      const takesPosArg = activeWrapper === 'timeout'
        || (activeWrapper === 'su' && hasCachedPreDashSu(cmdIdx + 1))
        || ((activeWrapper === 'taskset' || activeWrapper === 'chrt') && !sawPidFlag);
      if (!skippedPosArg && takesPosArg) { skippedPosArg = true; cmdIdx++; continue; }
      if ((activeWrapper === 'sudo' || activeWrapper === 'env') && ENV_ASSIGN_RE.test(tok)) { cmdIdx++; continue; }
      activeWrapper = null;
      tok = unwrapBodyTokWithDepth(rawTok, syncFbDepth(cmdIdx));
      if (tok.length === 0 && rawTok.startsWith('${')) { cmdIdx++; continue; }
    }
    if (tok.includes('=') && ENV_ASSIGN_RE.test(tok)) { cmdIdx++; continue; }
    if ((tok.includes('<') || tok.includes('>')) && SHELL_BODY_REDIR_RE.test(tok)) { cmdIdx += SHELL_BODY_BARE_REDIR_RE.test(tok) ? 2 : 1; continue; }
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
  return { cmdIdx, fbDepth: syncFbDepth(cmdIdx) };
}

export function findUnwrappedBodyCmdIndex(rawTokens: readonly string[], virtualTail?: string): number {
  return findUnwrappedBodyCmdIndexWithDepth(rawTokens, virtualTail).cmdIdx;
}

export function isAsciiWs(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 11 || code === 12;
}

const NON_SUBSHELL_STOP_SET: ReadonlySet<string> = new Set([
  'docker', 'docker-compose', 'podman', 'podman-compose', 'kubectl', 'ssh',
  'npx', 'pnpx', 'bunx', 'npm', 'pnpm', 'yarn', 'bun',
  'bash', 'sh', 'zsh', 'ash', 'dash', 'pwsh', 'powershell', 'cmd',
]);

function isStopCommandToken(rawTok: string, tokens?: readonly string[], cmdIdx?: number): boolean {
  const tok = tokens !== undefined && cmdIdx !== undefined ? unwrapBodyTok(tokens, cmdIdx, rawTok) : stripLeadingParamFallback(rawTok);
  if (tok.length === 0 && rawTok.startsWith('${')) return false;
  if (tok === '<<<'
    || ((tok.includes('<') || tok.includes('>')) && SHELL_BODY_REDIR_RE.test(tok))
    || (tok.includes('=') && ENV_ASSIGN_RE.test(tok))
    || SHELL_BODY_WRAPPERS.has(wrapperBase(tok))
    || SHELL_BODY_CONTROL_PREFIXES.has(tok)) {
    return false;
  }
  const hasEdgeQuote = tok.length >= 2 && (tok[0] === "'" || tok[0] === '"' || tok[tok.length - 1] === "'" || tok[tok.length - 1] === '"');
  const unquoted = hasEdgeQuote ? tok.replace(/^['"]|['"]$/g, '') : tok;
  const clean = normalizeShellCmdToken(unquoted);
  const rPos = clean.includes('<') || clean.includes('>') ? clean.search(/[<>]/) : -1;
  const cmdPart = rPos > 0 ? clean.slice(0, rPos) : clean;
  const slash = cmdPart.lastIndexOf('/');
  const bslash = cmdPart.lastIndexOf('\\');
  const rawTail = cmdPart.slice(Math.max(slash, bslash) + 1).toLowerCase();
  const tail = rawTail.replace(WIN_BIN_EXT_RE, '');
  if (NON_SUBSHELL_STOP_SET.has(tail)) return false;
  if (isWinRelativeExePath(unquoted)) {
    const unescapedTail = unquoted.replace(/\\(.)/g, '$1').replace(WIN_BIN_EXT_RE, '').toLowerCase();
    if (NON_SUBSHELL_STOP_SET.has(unescapedTail)) return false;
  }
  return true;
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
  const { cmdIdx, fbDepth } = findUnwrappedBodyCmdIndexWithDepth(tokens);
  const wordComplete = endsWithWs || cmdIdx < tokens.length - 1;
  if (wordComplete && cmdIdx < tokens.length && isStopCommandToken(unwrapBodyTokWithDepth(tokens[cmdIdx] ?? '', fbDepth))) return { endsWithWs, active: false, cmdIdx };
  return { endsWithWs, active: true, cmdIdx };
}

export function isEnvSplitCommandPrefix(tokens: readonly string[], lastTok: string | undefined): boolean {
  if (lastTok === undefined || (lastTok !== '--split-string' && lastTok !== '--split-string=' && parseEnvSplitShortFlag(lastTok)?.attached !== '')) return false;
  let fbDepth = 0;
  let hasEnv = false;
  for (let i = 0; i < tokens.length; i++) {
    const raw = tokens[i] ?? '';
    if (wrapperBase(unwrapBodyTokWithDepth(raw, fbDepth)) === 'env') { hasEnv = true; break; }
    fbDepth = Math.max(0, fbDepth + countUnclosedParamFallbacks(raw));
  }
  return hasEnv && findUnwrappedBodyCmdIndex(tokens, '__CMD__') === tokens.length;
}

export function isSuOrEnvCommandPrefix(tokens: readonly string[], lastTok: string | undefined): boolean {
  let hasSu = false;
  if (lastTok !== undefined && (lastTok === '--command' || lastTok === '--command=' || parseSuCommandShortFlag(lastTok)?.attached === '')) {
    let fbDepth = 0;
    for (let i = 0; i < tokens.length; i++) {
      const raw = tokens[i] ?? '';
      if (wrapperBase(unwrapBodyTokWithDepth(raw, fbDepth)) === 'su') { hasSu = true; break; }
      fbDepth = Math.max(0, fbDepth + countUnclosedParamFallbacks(raw));
    }
  }
  return (hasSu && findUnwrappedBodyCmdIndex(tokens, '__CMD__') === tokens.length) || isEnvSplitCommandPrefix(tokens, lastTok);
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
  let suScanEnd = -1, suFoundIdx = -1;
  for (let i = 0; i < cmdIdx; i++) {
    if (wrapperBase(rawTokens[i] ?? '') !== 'su') continue;
    const start = i + 1;
    if (start > suScanEnd) {
      const res = findFirstPreDashSuCmdIdx(rawTokens, true, start);
      suFoundIdx = res.foundIdx; suScanEnd = res.scanEnd;
    }
    if (suFoundIdx < start) return true;
  }
  return false;
}

const DB_SSH_SUDO_FAST_RE = /\b(?:sudo|doas|su|mysql|psql|sqlite3?|redis-cli|mongo(?:sh)?|ssh|sftp|ftp|telnet)\b/i;

function hasDbOrSshHelpFlag(base: string, rest: readonly string[]): boolean {
  const isDb = DB_CLIENT_BASE_NAMES.has(base), isSsh = SSH_CLIENT_BASE_NAMES.has(base);
  const isDbClusterCmd = base === 'psql' || base === 'mysql';
  const isSftp = base === 'sftp';
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === undefined || a === '--') break;
    if (a === '--help' || a === '--version' || a === '-help' || a === '-version' || a === '-V' || (base === 'redis-cli' && a === '-v')) return true;
    if (isDbClusterCmd && !a.startsWith('--') && a.startsWith('-') && a.length > 1) {
      const cluster = inspectDbShortCluster(a, base);
      if (cluster.hasVersion) return true;
      if (cluster.consumesNext) { i++; continue; }
    }
    if (isDb && ((base === 'sqlite3' || base === 'sqlite') && SQLITE_TWO_ARG_FLAGS.has(a.startsWith('--') ? a.slice(1) : a))) { i += 2; continue; }
    if (isDb && (getDbHelpValueFlags(base).has(a) || (base === 'psql' && a === '-v'))) { i++; continue; }
    if (isSsh && isSshConsumingShortArg(a, isSftp)) { i++; continue; }
  }
  return false;
}

const PIPED_PSQL_EXEC_VALUE_FLAGS: ReadonlySet<string> = new Set(['-c', '--command', '-f', '--file']);
const PIPED_MYSQL_EXEC_VALUE_FLAGS: ReadonlySet<string> = new Set(['-e', '--execute']);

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

export function hasPipedDbPasswordPrompt(base: string, rest: readonly string[]): boolean {
  if (base === 'mysql' || base === 'psql') return pipedSqlHasPasswordPrompt(base, rest);
  return (base === 'mongo' || base === 'mongosh') && hasMongoInteractivePasswordPrompt(rest);
}

const SSH_BODY_FAST_RE = /\bssh(?:\.exe)?\b/i;

export function extractSshBodiesFromShellBody(body: string, irOrProvider?: ShellProgramIR | (() => ShellProgramIR)): string[] {
  if (!SSH_BODY_FAST_RE.test(body)) return [];
  const out: string[] = [];
  const preIr = typeof irOrProvider === 'function' ? irOrProvider() : irOrProvider;
  for (const seg of collectProgramSegmentsRecursive(body, 'posix', { lineContinuationsStripped: true, normalizeVariables: false }, preIr)) {
    const rawTokens = expandAttachedWrapperTokens(seg.argv);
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

export function findInteractiveDbOrSshInBody(body: string, irOrProvider?: ShellProgramIR | (() => ShellProgramIR)): string | null {
  if (!DB_SSH_SUDO_FAST_RE.test(body)) return null;
  const preIr = typeof irOrProvider === 'function' ? irOrProvider() : irOrProvider;
  for (const seg of collectProgramSegmentsRecursive(body, 'posix', { lineContinuationsStripped: true, normalizeVariables: false }, preIr)) {
    if (seg.argv.length === 0 || !DB_SSH_SUDO_FAST_RE.test(seg.rawText)) continue;
    const rawTokens = expandAttachedWrapperTokens(seg.argv);
    const cmdIdx = findUnwrappedBodyCmdIndex(rawTokens);
    const interactivePriv = hasInteractiveSudoOrDoasInTokens(rawTokens, cmdIdx);
    if (interactivePriv !== null) return interactivePriv;
    if (hasInteractiveSuInTokens(rawTokens, cmdIdx)) return 'su';
    const rawCmd = rawTokens[cmdIdx];
    if (rawCmd === undefined) continue;
    const base = normalizeShellCmdToken(rawCmd).replace(WRAPPER_DIR_PREFIX_RE, '').toLowerCase().replace(WIN_BIN_EXT_RE, '');
    const rest = rawTokens.slice(cmdIdx + 1);
    if (hasDbOrSshHelpFlag(base, rest)) continue;
    const hasInputStream = seg.hasUpstreamPipeStdin || seg.hasStdinRedirection;
    if (DB_CLIENT_BASE_NAMES.has(base) && (hasInputStream ? hasPipedDbPasswordPrompt(base, rest) : !isDbNonInteractive(base, rest))) return base;
    if (SSH_CLIENT_BASE_NAMES.has(base) && !(base === 'sftp' && hasSftpBatchFileFlag(rest)) && (base === 'ftp' || base === 'telnet' || collectSshPositionals(rest, base).length < 2)) return base;
  }
  return null;
}

export function hasPipedNonStdinDebuggerFlagInTokens(base: string, tokens: readonly string[]): boolean {
  if (base === 'node' || base === 'bun' || base === 'deno' || base === 'tsx' || base === 'ts-node') {
    const mode = base === 'deno' ? 'deno' : (base === 'bun' ? 'bun' : 'none');
    return hasNodeDebuggerArg(tokens, base === 'node', mode);
  }
  if (base === 'python' || base === 'python3') return hasPythonPdbArg(tokens);
  if (base === 'lua') return hasLuaInteractiveFlag(tokens);
  if (base === 'php') {
    for (let i = 0; i < tokens.length; i++) {
      const a = tokens[i];
      if (a === undefined || a === '--') break;
      if (a === '-a' || a === '--interactive') return true;
      if (!a.includes('=') && PHP_BODY_VALUE_FLAGS.has(a)) { i++; continue; }
      if (!a.startsWith('-')) break;
    }
    return false;
  }
  if (base === 'perl') {
    for (let i = 0; i < tokens.length; i++) {
      const a = tokens[i];
      if (a === undefined || a === '--') break;
      if (isPerlDebuggerFlag(a)) return true;
      if (a === '-I' || a === '-F' || isPerlValueShortCluster(a) || a === '-e' || a === '-E' || isPerlExecShortCluster(a)) { i++; continue; }
      if (a.startsWith('-e') || a.startsWith('-E')) continue;
      if (!a.startsWith('-')) break;
    }
  }
  return false;
}

export function hasPipedNonStdinDebuggerFlag(base: string, segRest: string): boolean {
  return hasPipedNonStdinDebuggerFlagInTokens(base, stripOutputRedirections(tokenizeShellSegment(segRest)));
}
