// @ts-nocheck
import {
  PM_CALL_PREFIX_RE,
  PM_DOUBLE_DASH_RE,
  appendEvalPart,
  decodeAnsiCString,
  decodeShellQuoteSpan,
  extractDoubleQuotedCommandSubstitutions,
  findDoubleQuotedParenSubstEnd,
  flushEvalParts,
  flushPendingNested,
  glueTrailingNestedText,
  resolveGluedSpanPrefix,
  rewritePmEvalTail,
  splitUnquotedShellSegments,
  tokenizeShellSegment,
  unescapeDoubleQuotedInner,
} from './repl-quote-decoder.js';

export {
  PM_CALL_PREFIX_RE,
  PM_DOUBLE_DASH_RE,
  appendEvalPart,
  decodeAnsiCString,
  decodeShellQuoteSpan,
  extractDoubleQuotedCommandSubstitutions,
  findDoubleQuotedParenSubstEnd,
  flushEvalParts,
  flushPendingNested,
  glueTrailingNestedText,
  resolveGluedSpanPrefix,
  rewritePmEvalTail,
  splitUnquotedShellSegments,
  tokenizeShellSegment,
  unescapeDoubleQuotedInner,
};

import { ENV_ASSIGN_RE, SYSTEM_WRAPPER_CHAIN_SET, SYSTEM_WRAPPER_SHORT_VALUE_CHARS, SYSTEM_WRAPPER_VALUE_FLAGS, isEnvSplitLongFlagHead, parseEnvSplitFlagArg, parseEnvSplitShortFlag, readEnvSplitFlagValue } from '../argv/tool-specs.js';
import {
  classifyTasksetFlag,
  isDoasInteractiveFlag,
  isShortClusterConsumingNext,
  isSudoInteractiveFlag,
  isWrapperConsumingShortCluster,
  parseSuCommandShortFlag,
  resolveWrapperDoubleDashIndex,
  skipLeadingEnvOptionsAndAssigns,
} from '../argv/wrapper-helpers.js';
export {
  ENV_ASSIGN_RE,
  classifyTasksetFlag,
  isDoasInteractiveFlag,
  isEnvSplitLongFlagHead,
  isSudoInteractiveFlag,
  isWrapperConsumingShortCluster,
  parseEnvSplitFlagArg,
  parseEnvSplitShortFlag,
  parseSuCommandShortFlag,
  readEnvSplitFlagValue,
  resolveWrapperDoubleDashIndex,
  skipLeadingEnvOptionsAndAssigns,
};
const WRAPPER_DIR_PREFIX_RE = /^.*[\\/]/;
export const SHELL_BODY_WRAPPERS: ReadonlySet<string> = new Set([...SYSTEM_WRAPPER_CHAIN_SET, 'eval']);
export const SHELL_BODY_CONTROL_PREFIXES: ReadonlySet<string> = new Set(['if', 'then', 'elif', 'else', 'do', 'while', 'until', '!', 'command', 'builtin']);
export const SHELL_BODY_REDIR_RE = /^(?:[0-9]+|&)?(?:>>?|<>|<&|>&|<<<?|<(?!\())\S*$/;
export const SHELL_BODY_BARE_REDIR_RE = /^(?:[0-9]+|&)?(?:>>?|<>|<&|>&|<<<?|<)$/;

// [BOUNDARY]: Treats '<', '<<', '<<<', and '0<' as stdin redirection while ignoring '<(' process substitutions and non-zero fd prefixes.
export function hasStdinRedirection(seg: string): boolean {
  if (!seg.includes('<')) return false;
  for (let idx = seg.indexOf('<'); idx !== -1; idx = seg.indexOf('<', idx + 1)) {
    if (idx > 0 && seg[idx - 1] === '<') continue;
    if (seg[idx + 1] === '(') continue;
    let d = idx - 1;
    while (d >= 0 && seg.charCodeAt(d) >= 48 && seg.charCodeAt(d) <= 57) d--;
    const hasDigits = d < idx - 1;
    const prevCh = d >= 0 ? (seg[d] ?? '') : '';
    const isFdBoundary = d < 0 || prevCh === ' ' || prevCh === '\t' || prevCh === '\n' || prevCh === ';' || prevCh === '|' || prevCh === '&' || prevCh === '(';
    if (hasDigits && isFdBoundary && Number(seg.slice(d + 1, idx)) !== 0) continue;
    return true;
  }
  return false;
}
const WIN_BS_PATH_RE = /^(?:[A-Za-z]:\\|\\\\|\.\.?\\|[^-\s][^\\\s]*(?:\\[^\\\s]*)+\.(?:exe|cmd|bat)$)/i;
const WIN_ANCHORED_BS_RE = /^(?:[A-Za-z]:\\|\\\\|\.\.?\\)/i;
const LEADING_PARAM_FALLBACK_RE = /^\$\{(?:!?[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?|\d+|[@*?#$!-]):?[-+=?]\s*/;

export function isWinRelativeExePath(tok: string): boolean {
  return !WIN_ANCHORED_BS_RE.test(tok) && WIN_BS_PATH_RE.test(tok);
}

export function stripLeadingParamFallback(tok: string): string {
  let cur = tok;
  let stripped = 0;
  for (let iter = 0; iter < 4 && cur.startsWith('${'); iter++) {
    const next = cur.replace(LEADING_PARAM_FALLBACK_RE, '');
    if (next === cur) break;
    cur = next;
    stripped++;
  }
  while (stripped > 0 && cur.endsWith('}')) {
    cur = cur.slice(0, -1);
    stripped--;
  }
  return cur;
}

export function countUnclosedParamFallbacks(tok: string): number {
  let cur = tok;
  let opens = 0;
  for (let iter = 0; iter < 4 && cur.startsWith('${'); iter++) {
    const next = cur.replace(LEADING_PARAM_FALLBACK_RE, '');
    if (next === cur) break;
    cur = next;
    opens++;
  }
  let closes = 0;
  while (closes < cur.length && cur[cur.length - 1 - closes] === '}') closes++;
  return opens - closes;
}

export function stripTrailingFallbackBraces(tok: string, openDepth: number): string {
  let rem = openDepth;
  let out = tok;
  while (rem > 0 && out.endsWith('}')) { out = out.slice(0, -1); rem--; }
  return out;
}
const SSH_SHORT_VALUE_CHARS: ReadonlySet<string> = new Set(['B', 'b', 'c', 'D', 'E', 'e', 'F', 'I', 'i', 'J', 'L', 'l', 'm', 'O', 'o', 'p', 'P', 'Q', 'R', 'S', 'W', 'w']);
const SFTP_SHORT_VALUE_CHARS: ReadonlySet<string> = new Set(['B', 'b', 'c', 'D', 'E', 'e', 'F', 'I', 'i', 'J', 'L', 'l', 'm', 'O', 'o', 'P', 'Q', 'R', 'S', 's', 'W', 'w']);

const ENV_SHORT_VALUE_CHARS: ReadonlySet<string> = SYSTEM_WRAPPER_SHORT_VALUE_CHARS['env'] ?? new Set();
const CHRT_SHORT_VALUE_CHARS: ReadonlySet<string> = SYSTEM_WRAPPER_SHORT_VALUE_CHARS['chrt'] ?? new Set();

export const isSshConsumingShortArg = (arg: string, isSftp = false): boolean =>
  isShortClusterConsumingNext(arg, isSftp ? SFTP_SHORT_VALUE_CHARS : SSH_SHORT_VALUE_CHARS, 2);
export const isSudoConsumingShortCluster = (arg: string): boolean => isWrapperConsumingShortCluster('sudo', arg);
export const isEnvConsumingShortCluster = (arg: string): boolean => isShortClusterConsumingNext(arg, ENV_SHORT_VALUE_CHARS, 3);
export const isDoasConsumingShortCluster = (arg: string): boolean => isWrapperConsumingShortCluster('doas', arg);
export const isChrtConsumingShortCluster = (arg: string): boolean => isShortClusterConsumingNext(arg, CHRT_SHORT_VALUE_CHARS, 3);

export function normalizeShellCmdToken(tok: string): string {
  return !tok.includes('\\') || WIN_BS_PATH_RE.test(tok) ? tok : tok.replace(/\\(.)/g, '$1');
}

const QUOTED_SAFE_FLAG_RE = /^(?:--?[A-Za-z0-9][A-Za-z0-9_:=./-]*|\+[a-zA-Z]+)$/;
const QUOTED_SUBCMD_WORDS: ReadonlySet<string> = new Set(['watch', 'repl', 'inspect', 'logs', 'exec', 'run', 'monit', 'dash', 'pdb', 'shell']);
const QUOTED_FLAG_HEAD_CMDS: ReadonlySet<string> = new Set([
  'bash', 'sh', 'zsh', 'ash', 'dash', 'python', 'python3', 'php', 'perl', 'ruby', 'adb',
  'node', 'bun', 'deno', 'tsx', 'vitest', 'jest', 'ts-node',
  'npx', 'pnpx', 'bunx', 'npm', 'pnpm', 'yarn', 'pm2', 'pwsh', 'powershell', 'cmd',
  'tail', 'journalctl', 'mysql', 'psql', 'mongo', 'mongosh', 'sqlite3', 'sqlite', 'redis-cli',
  'ssh', 'sftp', 'sudo', 'su', 'docker', 'docker-compose', 'podman', 'podman-compose', 'kubectl',
  'lua', 'r', 'scala', 'clojure', 'sbcl', 'kdb', 'q', 'erl', 'ghci', 'iex', 'irssi', 'pry', 'tinker', 'hugs', 'openssl',
]);

export function isQuotedFlagHeadCmd(segHeadBase: string): boolean {
  return QUOTED_FLAG_HEAD_CMDS.has(segHeadBase);
}

function isSafeGluedTrailingCode(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || (code >= 48 && code <= 57)
    || code === 95 || code === 58 || code === 61 || code === 46 || code === 47 || code === 43 || code === 45;
}

export function readTrailingShellWord(body: string, start: number, maxOutLen = 64): string | null {
  let out: string | null = null;
  let outLen = 0;
  let segStart = start;
  let i = start;
  const scanLimit = Math.min(body.length, start + maxOutLen * 2 + 16);
  for (; i < scanLimit; i++) {
    const code = body.charCodeAt(i);
    if (code === 39 || code === 34) {
      const piece = body.slice(segStart, i);
      outLen += piece.length;
      if (outLen > maxOutLen) return null;
      out = (out ?? '') + piece;
      segStart = i + 1;
      continue;
    }
    if (!isSafeGluedTrailingCode(code)) {
      const tail = body.slice(segStart, i);
      if (outLen + tail.length > maxOutLen) return null;
      return out === null ? tail : out + tail;
    }
  }
  if (i < body.length) return null;
  const tail = body.slice(segStart, i);
  if (outLen + tail.length > maxOutLen) return null;
  return out === null ? tail : out + tail;
}

export function shouldUnwrapQuotedFlagOrSubcmd(
  segActive: boolean, segHeadBase: string, rawInner: string, gluedPrev = '', gluedNext: string | null = '',
): boolean {
  if (gluedNext === null || (!segActive && !QUOTED_FLAG_HEAD_CMDS.has(segHeadBase))) return false;
  const totalLen = gluedPrev.length + rawInner.length + gluedNext.length;
  if (totalLen === 0 || totalLen > 64) return false;
  const combined = gluedPrev.length > 0 || gluedNext.length > 0 ? `${gluedPrev}${rawInner}${gluedNext}` : rawInner;
  return QUOTED_SAFE_FLAG_RE.test(combined) || QUOTED_SUBCMD_WORDS.has(combined.toLowerCase()) || (segHeadBase === 'sftp' && combined === '-');
}

export const wrapperBase = (tok: string): string => {
  const norm = normalizeShellCmdToken(tok);
  return !norm.includes('/') && !norm.includes('\\') ? norm.toLowerCase() : norm.replace(WRAPPER_DIR_PREFIX_RE, '').toLowerCase();
};

const WRAP_POS_OPERAND_BASES: ReadonlySet<string> = new Set(['su', 'timeout', 'chrt', 'taskset']);

function tryExpandWrapperTok(
  activeWrap: string, tok: string,
): { expanded: [string, string]; consumesNext: boolean; stop: boolean } | null {
  if (activeWrap === 'su') {
    const eqIdx = tok.indexOf('=');
    if (eqIdx >= 4 && tok.startsWith('--') && eqIdx + 1 < tok.length) {
      const head = tok.slice(0, eqIdx);
      if ((head.startsWith('--co') && '--command'.startsWith(head)) || (head.startsWith('--se') && '--session-command'.startsWith(head))) {
        return { expanded: [head.startsWith('--se') ? '--session-command' : '--command', tok.slice(eqIdx + 1)], consumesNext: false, stop: true };
      }
    }
    const suFlag = parseSuCommandShortFlag(tok);
    if (suFlag !== null && suFlag.attached.length > 0) return { expanded: ['-c', suFlag.attached], consumesNext: false, stop: true };
  } else if (activeWrap === 'env') {
    const envFlag = parseEnvSplitFlagArg(tok);
    if (envFlag !== null && envFlag.attached.length > 0) {
      return { expanded: [envFlag.kind === 'long' ? '--split-string' : '-S', envFlag.attached], consumesNext: false, stop: true };
    }
  }
  return null;
}

const WRAP_WIN_EXE_EXT_RE = /\.(?:exe|cmd|bat)$/i;

function skipCommandControlOptions(tokens: readonly string[], startIdx: number, out: string[] | null): number {
  let i = startIdx;
  while (i + 1 < tokens.length) {
    const opt = tokens[i + 1] ?? '';
    if (opt === '--') { i++; out?.push(opt); break; }
    if (opt.startsWith('-') && opt.length > 1) { i++; out?.push(opt); continue; }
    break;
  }
  return i;
}

/**
 * [INTENT]: Expand attached `su -c...`/`--command=...` and `env -S...`/`--sp=...` wrapper flags
 * strictly within the active wrapper prefix before `--` or the inner command boundary.
 */
export function expandAttachedWrapperTokens(tokens: readonly string[]): readonly string[] {
  let out: string[] | null = null;
  let activeWrap: string | null = null;
  let skipNextVal = false;
  let skippedWrapPos = false;
  let sawPid = false;
  let stoppedAtInner = false;
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i] ?? '';
    if (stoppedAtInner || skipNextVal) { skipNextVal = false; out?.push(tok); continue; }
    if (activeWrap !== null) {
      const hit = tryExpandWrapperTok(activeWrap, tok);
      if (hit !== null) { out ??= tokens.slice(0, i); out.push(hit.expanded[0], hit.expanded[1]); stoppedAtInner = hit.stop; continue; }
      if (tok === '--') {
        const nextIdx = resolveWrapperDoubleDashIndex(activeWrap, tokens, i, skippedWrapPos, sawPid);
        out?.push(...tokens.slice(i, Math.min(nextIdx, tokens.length)));
        i = nextIdx - 1;
        activeWrap = null;
        skippedWrapPos = false;
        sawPid = false;
        continue;
      }
      const isSuCmdFlag = activeWrap === 'su' && (
        tok === '-c' || parseSuCommandShortFlag(tok)?.attached === ''
        || (tok.startsWith('--') && !tok.includes('=') && ((tok.startsWith('--co') && '--command'.startsWith(tok)) || (tok.startsWith('--se') && '--session-command'.startsWith(tok))))
      );
      if (isSuCmdFlag) { out?.push(tok); skipNextVal = true; stoppedAtInner = true; continue; }
      const envOpt = activeWrap === 'env' ? parseEnvSplitFlagArg(tok) : null;
      if (envOpt !== null && envOpt.attached.length === 0) {
        out?.push(tok); skipNextVal = !envOpt.hasEq; if (!envOpt.hasEq) stoppedAtInner = true; continue;
      }
      if (tok.startsWith('-')) {
        const tsFlag = activeWrap === 'taskset' ? classifyTasksetFlag(tok) : 'none';
        if (tsFlag === 'pid' || (activeWrap === 'chrt' && (tok === '-p' || tok === '--pid'))) sawPid = true;
        else if (tsFlag === 'cpu-attached') { skippedWrapPos = true; out?.push(tok); continue; }
        const valFlags = SYSTEM_WRAPPER_VALUE_FLAGS[activeWrap];
        const lookupTok = activeWrap === 'wsl' ? tok.toLowerCase() : tok;
        if (!tok.includes('=') && (valFlags?.has(lookupTok) === true || isWrapperConsumingShortCluster(activeWrap, tok))) skipNextVal = true;
        out?.push(tok); continue;
      }
    }
    out?.push(tok);
    if (ENV_ASSIGN_RE.test(tok)) continue;
    const base = wrapperBase(tok);
    if (SYSTEM_WRAPPER_CHAIN_SET.has(base)) {
      const noExt = SYSTEM_WRAPPER_VALUE_FLAGS[base] !== undefined ? base : (base.includes('.') ? base.replace(WRAP_WIN_EXE_EXT_RE, '') : base);
      activeWrap = noExt;
      skippedWrapPos = false;
      sawPid = false;
    } else if (activeWrap === null && SHELL_BODY_CONTROL_PREFIXES.has(base)) {
      if (base === 'command' || base === 'builtin') i = skipCommandControlOptions(tokens, i, out);
    } else if (activeWrap === null && SHELL_BODY_REDIR_RE.test(tok)) {
      if (SHELL_BODY_BARE_REDIR_RE.test(tok)) skipNextVal = true;
    } else if (activeWrap !== null && !skippedWrapPos && WRAP_POS_OPERAND_BASES.has(activeWrap) && (activeWrap === 'timeout' || !sawPid)) {
      skippedWrapPos = true;
    } else {
      stoppedAtInner = true;
    }
  }
  return out ?? tokens;
}

const UNWRAP_PREFIX_FAST_RE = /(?:(?:^|[;\n&|{}()`\s])(?:[A-Za-z_][A-Za-z0-9_]*=[^\s;\n&|{}()`]*[ \t]+[^\s;\n&|{}()`]|![ \t]|(?:[0-9]+|&)?(?:>>?|<>|<&|>&|<<<?|<(?!\()))|\b(?:sudo|env|su|doas|time|timeout|stdbuf|nohup|exec|wsl|nice|ionice|setsid|eval|chrt|taskset|if|then|elif|else|do|while|until|command|builtin)\b)/i;
const LEADING_WS_RE = /^[ \t]*/;
const FIRST_WS_RE = /\s/;
const SPLIT_WS_RE = /\s+/;

function isSegSepCode(text: string, idx: number): boolean {
  const code = text.charCodeAt(idx);
  if (code === 59 || code === 10 || code === 124 || code === 123 || code === 125 || code === 40 || code === 41 || code === 96) return true;
  if (code !== 38) return false;
  const prev = idx > 0 ? text.charCodeAt(idx - 1) : 0;
  const next = idx + 1 < text.length ? text.charCodeAt(idx + 1) : 0;
  return prev !== 60 && prev !== 62 && next !== 62;
}

function rewriteSingleUnwrapSegment(
  seg: string,
  findCmdIdx: (tokens: readonly string[]) => number,
  preserveBackslashes: boolean,
  preserveLeadingStdinRedir: boolean,
): string | null {
  const trimmed = seg.trim();
  const hasBs = !preserveBackslashes && trimmed.includes('\\');
  const sp = trimmed.search(FIRST_WS_RE);
  if (trimmed.length === 0 || (sp === -1 && !hasBs)) return null;
  const firstTok = sp === -1 ? trimmed : trimmed.slice(0, sp);
  if (!hasBs && !(firstTok.includes('=') && ENV_ASSIGN_RE.test(firstTok)) && !SHELL_BODY_WRAPPERS.has(wrapperBase(firstTok)) && !SHELL_BODY_CONTROL_PREFIXES.has(firstTok) && !SHELL_BODY_REDIR_RE.test(firstTok)) return null;
  const lead = LEADING_WS_RE.exec(seg)?.[0] ?? '';
  const tokens = expandAttachedWrapperTokens(trimmed.split(SPLIT_WS_RE).filter(Boolean));
  const cmdIdx = findCmdIdx(tokens);
  if (cmdIdx >= tokens.length) return null;
  const tailTokens = hasBs ? tokens.slice(cmdIdx).map(normalizeShellCmdToken) : tokens.slice(cmdIdx);
  if (cmdIdx === 0 && (!hasBs || tailTokens.every((t, i) => t === tokens[i]))) return null;
  const redirMarker = preserveLeadingStdinRedir && cmdIdx > 0 && hasStdinRedirection(tokens.slice(0, cmdIdx).join(' ')) ? ' <' : '';
  return `${lead}${tailTokens.join(' ')}${redirMarker}`;
}

export function unwrapSegmentPrefixes(
  text: string,
  findCmdIdx: (tokens: readonly string[]) => number,
  preserveBackslashes = false,
  preserveLeadingStdinRedir = false,
): string {
  if (!UNWRAP_PREFIX_FAST_RE.test(text) && (preserveBackslashes || !text.includes('\\'))) return text;
  const len = text.length;
  let out: string[] | null = null;
  let cursor = 0;
  let i = 0;
  while (i < len) {
    while (i < len && isSegSepCode(text, i)) i++;
    const segStart = i;
    while (i < len && !isSegSepCode(text, i)) i++;
    if (i === segStart) continue;
    const rewritten = rewriteSingleUnwrapSegment(text.slice(segStart, i), findCmdIdx, preserveBackslashes, preserveLeadingStdinRedir);
    if (rewritten !== null) {
      if (out === null) out = [];
      if (segStart > cursor) out.push(text.slice(cursor, segStart));
      out.push(rewritten);
      cursor = i;
    }
  }
  if (out === null) return text;
  if (cursor < len) out.push(text.slice(cursor));
  return out.join('');
}

export function isUnescapedDollarSuffix(text: string): boolean {
  if (!text.endsWith('$')) return false;
  let bs = 0;
  for (let i = text.length - 2; i >= 0 && text[i] === '\\'; i--) bs++;
  return bs % 2 === 0;
}

const SPACES_256 = ' '.repeat(256);
const SHELL_ARG_META_RE = /[\s"'`|&;<>()$\\*?[\]{}~#!]/;
const QUOTE_SINGLE_ESC_RE = /'/g;

export function makeSpaces(n: number): string {
  return n <= 256 ? SPACES_256.slice(0, n) : ' '.repeat(n);
}

export function quoteArgvToken(token: string): string {
  if (token.length === 0) return "''";
  return SHELL_ARG_META_RE.test(token) ? `'${token.replace(QUOTE_SINGLE_ESC_RE, "'\\''")}'` : token;
}

function isEscapedDelimAt(body: string, i: number, start: number, isPwsh: boolean): boolean {
  const escCh = isPwsh ? '`' : '\\';
  let count = 0;
  for (let k = i - 1; k >= start && body[k] === escCh; k--) count++;
  return count % 2 === 1;
}

// [INVARIANT]: Scans backward tracking parenDepth and unmatchedCloseIdx so balanced substitutions do not reset segment state while unmatched parens do.
export function scanLastPlainSegmentDelim(body: string, start: number, end: number, isPwsh = false): number {
  let parenDepth = 0;
  let unmatchedCloseIdx = -1;
  for (let i = end - 1; i >= start; i--) {
    const ch = body[i];
    if (ch !== ')' && ch !== '(' && ch !== '&' && ch !== '\n' && ch !== ';' && ch !== '|' && ch !== '{' && (isPwsh || ch !== '`')) continue;
    if (isEscapedDelimAt(body, i, start, isPwsh)) continue;
    if (ch === ')') { if (parenDepth === 0) unmatchedCloseIdx = i; parenDepth++; continue; }
    if (ch === '(') {
      if (parenDepth === 0) return i;
      parenDepth--;
      if (parenDepth > 0) continue;
      if (i > start && (body[i - 1] === '$' || body[i - 1] === '<' || body[i - 1] === '>')) { unmatchedCloseIdx = -1; continue; }
      return unmatchedCloseIdx;
    }
    if (parenDepth > 0) continue;
    if (ch === '&' && (body[i - 1] === '>' || body[i - 1] === '<' || body[i + 1] === '>')) continue;
    if (ch === '\n' || ch === ';' || ch === '&' || ch === '|' || (!isPwsh && ch === '`') || (ch === '{' && body[i - 1] !== '$')) return i;
  }
  return parenDepth > 0 ? unmatchedCloseIdx : -1;
}

export function segmentHasEvalWrapper(segTokens: readonly string[], cmdIdx: number): boolean {
  const lim = cmdIdx >= 0 ? Math.min(cmdIdx + 1, segTokens.length) : segTokens.length;
  let fbDepth = 0;
  for (let k = 0; k < lim; k++) {
    const raw = segTokens[k] ?? '';
    const clean = stripTrailingFallbackBraces(stripLeadingParamFallback(raw), fbDepth);
    fbDepth = Math.max(0, fbDepth + countUnclosedParamFallbacks(raw));
    if (wrapperBase(clean) === 'eval') return true;
  }
  return false;
}

const GLUED_EVAL_EQ_FLAGS: ReadonlySet<string> = new Set(['-c=', '--call=', '--command=']);
const GLUED_SHORT_C_EQ_RE = /^-[a-zA-Z]*c=$/;

export function isGluedNonEvalOptionToken(segTokens: readonly string[], segEndsWithWs: boolean): boolean {
  if (segEndsWithWs) return false;
  const lastTok = segTokens[segTokens.length - 1] ?? '';
  if (!lastTok.startsWith('-') || !lastTok.endsWith('=')) return false;
  if (isEnvSplitLongFlagHead(lastTok.slice(0, -1))) return false;
  return !GLUED_EVAL_EQ_FLAGS.has(lastTok.toLowerCase()) && !GLUED_SHORT_C_EQ_RE.test(lastTok);
}
