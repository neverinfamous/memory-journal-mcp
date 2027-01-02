// @ts-nocheck
import { PM_WRAPPER_BASES, SYSTEM_WRAPPER_VALUE_FLAGS, parseEnvSplitFlagArg } from '../argv/tool-specs.js';
import { tryUnwrapSuCommandFlag } from '../argv/wrapper-helpers.js';
import {
  DB_CLIENT_BASE_NAMES, MYSQL_VALUE_FLAGS, PSQL_VALUE_FLAGS, REDIS_OPTION_WITH_ARG, SQLITE_TWO_ARG_FLAGS,
  SQLITE_VALUE_FLAGS, SSH_VALUE_FLAGS, collectSshPositionals, getDbHelpValueFlags, hasMongoInteractivePasswordPrompt,
  hasMongoNonInteractiveExec, hasSftpBatchFileFlag, inspectDbShortCluster, isDbNonInteractive, isDbPasswordPromptShortCluster,
} from './repl-db-ssh-parsers.js';
import {
  NODE_VALUE_FLAGS, PWSH_EXEC_FLAGS, PY_VALUE_FLAGS,
  findPwshCommandIndex, hasCmdInteractiveKSwitch, hasLuaInteractiveFlag, hasNodeDebuggerArg, hasPythonPdbArg,
  isBodyScriptingReplInteractive, isBodyWinShellOrWslInteractive, isPythonValueShortCluster, isWslNonInteractive,
} from './repl-runtime-parsers.js';
import {
  ENV_ASSIGN_RE, SHELL_BODY_BARE_REDIR_RE, SHELL_BODY_CONTROL_PREFIXES, SHELL_BODY_REDIR_RE, SHELL_BODY_WRAPPERS,
  classifyTasksetFlag, countUnclosedParamFallbacks, expandAttachedWrapperTokens, isDoasInteractiveFlag, isSshConsumingShortArg,
  isSudoInteractiveFlag, isWinRelativeExePath, isWrapperConsumingShortCluster, normalizeShellCmdToken, parseEnvSplitShortFlag, parseSuCommandShortFlag, resolveWrapperDoubleDashIndex, stripLeadingParamFallback, stripTrailingFallbackBraces, wrapperBase,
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

export const SSH_CLIENT_BASE_NAMES = new Set(['ssh', 'sftp', 'ftp', 'telnet']);
const REDIR_OP_ONLY_RE = /^(?:[0-9]*|&)?(?:>>?|<<<?|<)$/;
export const PHP_BODY_VALUE_FLAGS: ReadonlySet<string> = new Set(['-c', '-d', '-z', '--php-ini', '--define', '--zend-extension', '-r', '-R', '-B', '-E', '-F', '-f', '-S', '-t']);
const REDIR_OP_ATTACHED_RE = /^(?:[0-9]*|&)?(?:>>?|<<<?|<).+/;
const MID_REDIR_OP_RE = /^(?:>>?|<<<?|<)$/;

export const SHELL_BODY_WRAPPER_VALUE_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = SYSTEM_WRAPPER_VALUE_FLAGS;

const SHELL_COMMAND_VV_RE = /[vV]/;
export const WRAPPER_DIR_PREFIX_RE = /^.*[\\/]/;
export const WIN_BIN_EXT_RE = /\.(?:exe|cmd|bat)$/i;

function isSuTrailingCmdFlag(tokens: readonly string[], idx: number): boolean {
  const su = tryUnwrapSuCommandFlag(tokens, idx);
  return su !== null && (su.consumesNext || su.body === undefined || (tokens[idx] ?? '').endsWith('='));
}

function findFirstPreDashSuCmdIdx(
  tokens: readonly string[], allowHelp = false, startIdx = 0,
): { foundIdx: number; scanEnd: number } {
  const suFlags = SHELL_BODY_WRAPPER_VALUE_FLAGS['su'];
  for (let j = startIdx; j < tokens.length; j++) {
    const t = tokens[j] ?? '';
    if (t === '--') return { foundIdx: -1, scanEnd: j };
    if (tryUnwrapSuCommandFlag(tokens, j) !== null) return { foundIdx: j, scanEnd: j };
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

// [INTENT]: Unwrap leading wrapper commands to the body command index while tracking unclosed `${...}` fallback depth.
// [INVARIANT]: `virtualTail` probes without mutating `rawTokens`, `fbCursor` advances monotonically across skipped tokens to maintain net unclosed `fbDepth` (clamped `>= 0`), and `suScanEnd` caches pre-`--` `su -c` scans for O(N) unwrapping.
function findUnwrappedBodyCmdIndexWithDepthAndSafe(
  rawTokens: readonly string[],
  virtualTail?: string,
  startIdx = 0,
  startFbDepth = 0,
): { cmdIdx: number; fbDepth: number; safeIdx: number; safeFbDepth: number } {
  const totalLen = virtualTail !== undefined ? rawTokens.length + 1 : rawTokens.length;
  let cmdIdx = startIdx, activeWrapper: string | null = null, skippedPosArg = false, sawPidFlag = false;
  let fbCursor = startIdx, fbDepth = startFbDepth, safeIdx = startIdx, safeFbDepth = startFbDepth;
  let suScanEnd = -1, suFoundIdx = -1;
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
    if (activeWrapper === null) { safeIdx = cmdIdx; safeFbDepth = syncFbDepth(cmdIdx); }
    const rawTok = (cmdIdx === rawTokens.length ? virtualTail : rawTokens[cmdIdx]) ?? '';
    let tok = activeWrapper === null ? unwrapBodyTokWithDepth(rawTok, safeFbDepth) : rawTok;
    if (activeWrapper === null && tok.length === 0 && rawTok.startsWith('${')) { cmdIdx++; continue; }
    if (activeWrapper !== null) {
      const isWslWrap = activeWrapper === 'wsl' || activeWrapper === 'wsl.exe';
      const wrapTok = isWslWrap ? tok.toLowerCase() : tok;
      if (
        (activeWrapper === 'su' && isSuTrailingCmdFlag(rawTokens, cmdIdx)) ||
        (activeWrapper === 'env' && parseEnvSplitFlagArg(tok)?.attached === '') ||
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
      safeIdx = cmdIdx; safeFbDepth = syncFbDepth(cmdIdx);
      tok = unwrapBodyTokWithDepth(rawTok, safeFbDepth);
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
  return { cmdIdx, fbDepth: syncFbDepth(cmdIdx), safeIdx, safeFbDepth };
}

export function findUnwrappedBodyCmdIndexWithDepth(
  rawTokens: readonly string[],
  virtualTail?: string,
): { cmdIdx: number; fbDepth: number } {
  const { cmdIdx, fbDepth } = findUnwrappedBodyCmdIndexWithDepthAndSafe(rawTokens, virtualTail);
  return { cmdIdx, fbDepth };
}

export function findUnwrappedBodyCmdIndex(rawTokens: readonly string[], virtualTail?: string): number {
  return findUnwrappedBodyCmdIndexWithDepth(rawTokens, virtualTail).cmdIdx;
}

export function isAsciiWs(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 11 || code === 12;
}

const NON_SUBSHELL_STOP_SET: ReadonlySet<string> = new Set([
  'docker', 'docker-compose', 'podman', 'podman-compose', 'kubectl', 'ssh',
  ...PM_WRAPPER_BASES,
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

interface SegResumeCursor {
  idx: number;
  fbDepth: number;
  len: number;
  tok0: string;
  prevTok: string;
}

const SEG_RESUME_CURSORS = new WeakMap<string[], SegResumeCursor>();

function finishStopChunk(chunk: string, pos: number, tokens: string[]): { endsWithWs: boolean; active: boolean; cmdIdx: number } {
  SEG_RESUME_CURSORS.delete(tokens);
  const head = tokens[0] ?? '';
  if (pos >= chunk.length) return { endsWithWs: true, active: false, cmdIdx: 0 };
  const tailRes = appendSegmentChunk(chunk.slice(pos), tokens, true, false);
  const tail = tokens[0] ?? '';
  tokens.length = 0;
  tokens.push(head);
  if (!tailRes.endsWithWs && tail.length > 0) tokens.push(tail);
  return { endsWithWs: tailRes.endsWithWs, active: false, cmdIdx: 0 };
}

// [INVARIANT]: When `active=false`, retains only the trailing word (joining across chunks if `!prevEndsWithWs`); `active=true` accumulates until stop token.
export function appendSegmentChunk(
  chunk: string,
  tokens: string[],
  prevEndsWithWs: boolean,
  active: boolean,
): { endsWithWs: boolean; active: boolean; cmdIdx: number } {
  if (chunk.length === 0) return { endsWithWs: prevEndsWithWs, active, cmdIdx: -1 };
  let endsWithWs = prevEndsWithWs;
  if (!active) {
    SEG_RESUME_CURSORS.delete(tokens);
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
  const prevLen = tokens.length;
  const joinedLast = !prevEndsWithWs && prevLen > 0;
  const safePrevLen = joinedLast ? prevLen - 1 : prevLen;
  const cached = SEG_RESUME_CURSORS.get(tokens);
  const canResume = cached !== undefined
    && cached.idx > 0
    && cached.idx <= safePrevLen
    && cached.len === prevLen
    && tokens[0] === cached.tok0
    && tokens[cached.idx - 1] === cached.prevTok;
  let pos = 0, needJoin = joinedLast, checkedFirstCmd = prevLen > 0;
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
  const { cmdIdx, fbDepth, safeIdx, safeFbDepth } = findUnwrappedBodyCmdIndexWithDepthAndSafe(
    tokens,
    undefined,
    canResume ? cached.idx : 0,
    canResume ? cached.fbDepth : 0,
  );
  if (safeIdx > 0 && tokens.length > safeIdx) {
    SEG_RESUME_CURSORS.set(tokens, {
      idx: safeIdx,
      fbDepth: safeFbDepth,
      len: tokens.length,
      tok0: tokens[0] ?? '',
      prevTok: tokens[safeIdx - 1] ?? '',
    });
  } else {
    SEG_RESUME_CURSORS.delete(tokens);
  }
  const wordComplete = endsWithWs || cmdIdx < tokens.length - 1;
  if (wordComplete && cmdIdx < tokens.length && isStopCommandToken(unwrapBodyTokWithDepth(tokens[cmdIdx] ?? '', fbDepth))) {
    SEG_RESUME_CURSORS.delete(tokens);
    return { endsWithWs, active: false, cmdIdx };
  }
  return { endsWithWs, active: true, cmdIdx };
}

export function isEnvSplitCommandPrefix(tokens: readonly string[], lastTok: string | undefined): boolean {
  const splitOpt = lastTok !== undefined ? parseEnvSplitFlagArg(lastTok) : null;
  if (splitOpt === null || splitOpt.attached.length > 0) return false;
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
  if (lastTok !== undefined && isSuTrailingCmdFlag(tokens, tokens.length - 1)) {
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
    const gt = tok.indexOf('>'), lt = tok.indexOf('<');
    if (gt === -1 && lt === -1) { out?.push(tok); continue; }
    if (REDIR_OP_ONLY_RE.test(tok)) { out ??= tokens.slice(startIdx, i); i++; continue; }
    if (REDIR_OP_ATTACHED_RE.test(tok)) { out ??= tokens.slice(startIdx, i); continue; }
    const rIdx = gt === -1 ? lt : (lt === -1 ? gt : (gt < lt ? gt : lt));
    if (rIdx > 0) { out ??= tokens.slice(startIdx, i); out.push(tok.slice(0, rIdx)); if (MID_REDIR_OP_RE.test(tok.slice(rIdx))) i++; continue; }
    out?.push(tok);
  }
  return out ?? (startIdx === 0 ? tokens : tokens.slice(startIdx));
}

function stepPrefixWrapper(
  tokens: readonly string[], limit: number,
  onFlag: (active: string, tok: string) => boolean,
  onSuHead: (idx: number) => boolean,
): 'sudo' | 'doas' | 'su' | null {
  let active: string | null = null, skippedPos = false, sawPid = false;
  for (let i = 0; i < limit; i++) {
    const tok = tokens[i] ?? '', base = wrapperBase(tok);
    if (active === null) {
      if (base === 'su' && onSuHead(i)) return 'su';
      if (SHELL_BODY_WRAPPERS.has(base)) { active = base; skippedPos = false; sawPid = false; }
      continue;
    }
    if (tok === '--') { i = resolveWrapperDoubleDashIndex(active, tokens, i, skippedPos, sawPid) - 1; active = null; continue; }
    if (onFlag(active, tok)) return active === 'doas' ? 'doas' : 'sudo';
    const tsFlag = active === 'taskset' ? classifyTasksetFlag(tok) : 'none';
    if (tsFlag === 'pid' || (active === 'chrt' && (tok === '-p' || tok === '--pid'))) sawPid = true;
    else if (tsFlag === 'cpu-attached') { skippedPos = true; continue; }
    const valFlags = SHELL_BODY_WRAPPER_VALUE_FLAGS[active];
    if ((valFlags !== undefined && valFlags.has(active === 'wsl' || active === 'wsl.exe' ? tok.toLowerCase() : tok)) || isWrapperConsumingShortCluster(active, tok)) { i++; continue; }
    if (tok.startsWith('-') || ((active === 'sudo' || active === 'env') && ENV_ASSIGN_RE.test(tok))) continue;
    if (!skippedPos && (active === 'timeout' || ((active === 'taskset' || active === 'chrt') && !sawPid))) { skippedPos = true; continue; }
    active = SHELL_BODY_WRAPPERS.has(base) ? base : null; skippedPos = false; sawPid = false;
    if (active === 'su' && onSuHead(i)) return 'su';
  }
  return null;
}

export function hasInteractiveSudoOrDoasInTokens(prefixTokens: readonly string[], limit = prefixTokens.length): 'sudo' | 'doas' | null {
  const hit = stepPrefixWrapper(prefixTokens, limit, (a, t) => (a === 'sudo' && isSudoInteractiveFlag(t)) || (a === 'doas' && isDoasInteractiveFlag(t)), () => false);
  return hit === 'sudo' || hit === 'doas' ? hit : null;
}

export function hasInteractiveSuInTokens(rawTokens: readonly string[], cmdIdx: number): boolean {
  let suScanEnd = -1, suFoundIdx = -1;
  return stepPrefixWrapper(rawTokens, cmdIdx, () => false, (i) => {
    const start = i + 1;
    if (start > suScanEnd) { const res = findFirstPreDashSuCmdIdx(rawTokens, true, start); suFoundIdx = res.foundIdx; suScanEnd = res.scanEnd; }
    return suFoundIdx < start;
  }) === 'su';
}

export const DB_SSH_SUDO_FAST_RE = /\b(?:sudo|doas|su|mysql|psql|sqlite3?|redis-cli|mongo(?:sh)?|ssh|sftp|ftp|telnet)\b/i;

export function hasDbOrSshHelpFlag(base: string, rest: readonly string[]): boolean {
  const isDb = DB_CLIENT_BASE_NAMES.has(base), isSsh = SSH_CLIENT_BASE_NAMES.has(base);
  const isDbClusterCmd = base === 'psql' || base === 'mysql';
  const isSftp = base === 'sftp';
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === undefined || a === '--') break;
    if (
      a === '--help' || a === '--version' || a === '-help' || a === '-version' || a === '-V' || a === '-?'
      || (base === 'redis-cli' && a === '-v')
      || ((base === 'mongo' || base === 'mongosh' || base === 'sqlite3' || base === 'sqlite') && a === '-h')
    ) return true;
    if (isDbClusterCmd && !a.startsWith('--') && a.startsWith('-') && a.length > 1) {
      const cluster = inspectDbShortCluster(a, base);
      if (cluster.hasVersion) return true;
      if (cluster.consumesNext) { i++; continue; }
      continue;
    }
    if (isDb && ((base === 'sqlite3' || base === 'sqlite') && SQLITE_TWO_ARG_FLAGS.has(a.startsWith('--') ? a.slice(1) : a))) { i += 2; continue; }
    if (isDb && getDbHelpValueFlags(base).has(a)) { i++; continue; }
    if (isSsh && isSshConsumingShortArg(a, isSftp)) { i++; continue; }
    if ((base === 'redis-cli' || (isSsh && !isSftp)) && !a.startsWith('-')) break;
  }
  return false;
}

export {
  extractSshBodiesFromShellBody,
  findInteractiveDbOrSshInBody,
  hasPipedDbPasswordPrompt,
  hasPipedNonStdinDebuggerFlag,
  hasPipedNonStdinDebuggerFlagInTokens,
} from './repl-body-ssh-db.js';
