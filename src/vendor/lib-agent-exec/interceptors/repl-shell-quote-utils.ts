// @ts-nocheck
import {
  decodeAnsiCString,
  extractDoubleQuotedCommandSubstitutions,
  findDoubleQuotedParenSubstEnd,
  splitUnquotedShellSegments,
  tokenizeShellSegment,
  unescapeDoubleQuotedInner,
} from './repl-quote-decoder.js';

export {
  decodeAnsiCString,
  extractDoubleQuotedCommandSubstitutions,
  findDoubleQuotedParenSubstEnd,
  splitUnquotedShellSegments,
  tokenizeShellSegment,
  unescapeDoubleQuotedInner,
};

import { ENV_ASSIGN_RE } from '../argv/tool-specs.js';
export { ENV_ASSIGN_RE };
const SU_C_FLAG_RE = /^-[lmpt]*c([\s\S]*)$/;
const ENV_S_FLAG_RE = /^-[i0v]*S([\s\S]*)$/;
const WRAPPER_DIR_PREFIX_RE = /^.*[\\/]/;
export const SHELL_BODY_WRAPPERS: ReadonlySet<string> = new Set(['sudo', 'env', 'su', 'doas', 'time', 'timeout', 'stdbuf', 'nohup', 'exec', 'wsl', 'wsl.exe', 'nice', 'ionice', 'setsid', 'eval', 'chrt', 'taskset']);
export const SHELL_BODY_CONTROL_PREFIXES: ReadonlySet<string> = new Set(['if', 'then', 'elif', 'else', 'do', 'while', 'until', '!', 'command', 'builtin']);
export const SHELL_BODY_REDIR_RE = /^(?:[0-9]+|&)?(?:>>?|<>|<&|>&|<<<?|<(?!\())\S*$/;
export const SHELL_BODY_BARE_REDIR_RE = /^(?:[0-9]+|&)?(?:>>?|<>|<&|>&|<<<?|<)$/;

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
    if (hasDigits && isFdBoundary && seg.slice(d + 1, idx) !== '0') continue;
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
const SUDO_SHORT_VALUE_CHARS: ReadonlySet<string> = new Set(['u', 'g', 'h', 'p', 'r', 't', 'C', 'D', 'T', 'U', 'R', 'a']);

export function isSudoInteractiveFlag(arg: string): boolean {
  if (arg === '--login' || arg === '--shell' || arg === '--edit') return true;
  if (!arg.startsWith('-') || arg.startsWith('--') || arg.length < 2) return false;
  for (let i = 1; i < arg.length; i++) {
    const ch = arg[i] ?? '';
    if (ch === 'i' || ch === 's' || ch === 'e') return true;
    if (SUDO_SHORT_VALUE_CHARS.has(ch)) return false;
  }
  return false;
}

function isShortClusterConsumingNext(arg: string, chars: ReadonlySet<string>, minLen: number): boolean {
  if (!arg.startsWith('-') || arg.startsWith('--') || arg.length < minLen) return false;
  for (let i = 1; i < arg.length; i++) {
    const ch = arg[i] ?? '';
    if (chars.has(ch)) return i === arg.length - 1;
  }
  return false;
}

export function isDoasInteractiveFlag(arg: string): boolean {
  if (!arg.startsWith('-') || arg.startsWith('--') || arg.length < 2) return false;
  for (let i = 1; i < arg.length; i++) {
    const ch = arg[i] ?? '';
    if (ch === 's') return true;
    if (DOAS_SHORT_VALUE_CHARS.has(ch)) return false;
  }
  return false;
}

const ENV_SHORT_VALUE_CHARS: ReadonlySet<string> = new Set(['u', 'C', 'a']);
const DOAS_SHORT_VALUE_CHARS: ReadonlySet<string> = new Set(['u', 'C']);
const CHRT_SHORT_VALUE_CHARS: ReadonlySet<string> = new Set(['T', 'P', 'D']);
const WRAPPER_SHORT_VALUE_CHARS: Readonly<Record<string, ReadonlySet<string>>> = {
  sudo: SUDO_SHORT_VALUE_CHARS, env: ENV_SHORT_VALUE_CHARS, doas: DOAS_SHORT_VALUE_CHARS, chrt: CHRT_SHORT_VALUE_CHARS,
  su: new Set(['s', 'g', 'G', 'w']), timeout: new Set(['k', 's']), ionice: new Set(['c', 'n']), exec: new Set(['a']), time: new Set(['o', 'f']),
};

export const isSshConsumingShortArg = (arg: string, isSftp = false): boolean =>
  isShortClusterConsumingNext(arg, isSftp ? SFTP_SHORT_VALUE_CHARS : SSH_SHORT_VALUE_CHARS, 2);
export const isSudoConsumingShortCluster = (arg: string): boolean => isShortClusterConsumingNext(arg, SUDO_SHORT_VALUE_CHARS, 3);
export const isEnvConsumingShortCluster = (arg: string): boolean => isShortClusterConsumingNext(arg, ENV_SHORT_VALUE_CHARS, 3);
export const isDoasConsumingShortCluster = (arg: string): boolean => isShortClusterConsumingNext(arg, DOAS_SHORT_VALUE_CHARS, 3);
export const isChrtConsumingShortCluster = (arg: string): boolean => isShortClusterConsumingNext(arg, CHRT_SHORT_VALUE_CHARS, 3);
export function isWrapperConsumingShortCluster(wrapperNoExt: string, arg: string): boolean {
  const chars = WRAPPER_SHORT_VALUE_CHARS[wrapperNoExt];
  return chars !== undefined && isShortClusterConsumingNext(arg, chars, 3);
}

/** [INTENT]: Classify taskset -p/--pid and attached -c<list>/--cpu-list=<list> flags (bare -c is boolean). */
export function classifyTasksetFlag(arg: string): 'none' | 'pid' | 'cpu-attached' {
  if (arg === '--pid') return 'pid';
  if (arg.startsWith('--cpu-list=')) return 'cpu-attached';
  if (!arg.startsWith('-') || arg.startsWith('--') || arg.length < 2) return 'none';
  let sawPid = false;
  for (let k = 1; k < arg.length; k++) {
    const ch = arg.charAt(k);
    if (ch === 'c') return k < arg.length - 1 ? 'cpu-attached' : (sawPid ? 'pid' : 'none');
    if (ch === 'p') sawPid = true;
  }
  return sawPid ? 'pid' : 'none';
}

/** [INTENT]: Resolve target command index after `--`, handling `env -- -` / `env -- VAR=val` and positional mask wrappers. */
export function resolveWrapperDoubleDashIndex(
  wrapperNoExt: string,
  args: readonly string[],
  ddIdx: number,
  skippedPosArg: boolean,
  sawPidFlag: boolean,
): number {
  let nextIdx = ddIdx + 1;
  if (wrapperNoExt === 'env') {
    if (args[nextIdx] === '-') nextIdx++;
    while (nextIdx < args.length && ENV_ASSIGN_RE.test(args[nextIdx] ?? '')) nextIdx++;
    return nextIdx;
  }
  if (!skippedPosArg && (wrapperNoExt === 'timeout' || ((wrapperNoExt === 'taskset' || wrapperNoExt === 'chrt') && !sawPidFlag))) {
    nextIdx++;
  }
  return nextIdx;
}

export function normalizeShellCmdToken(tok: string): string {
  return !tok.includes('\\') || WIN_BS_PATH_RE.test(tok) ? tok : tok.replace(/\\(.)/g, '$1');
}

export function parseSuCommandShortFlag(tok: string): { attached: string } | null {
  const m = SU_C_FLAG_RE.exec(tok);
  return m !== null ? { attached: m[1] ?? '' } : null;
}

export function parseEnvSplitShortFlag(tok: string): { attached: string } | null {
  const m = ENV_S_FLAG_RE.exec(tok);
  return m !== null ? { attached: m[1] ?? '' } : null;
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

export function expandAttachedWrapperTokens(tokens: readonly string[]): readonly string[] {
  let out: string[] | null = null;
  let isSuWrap = false;
  let isEnvWrap = false;
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i] ?? '';
    if (tok.startsWith('--command=') && tok.length > '--command='.length && isSuWrap) {
      out ??= tokens.slice(0, i);
      out.push('--command', tok.slice('--command='.length));
    } else if (tok.startsWith('--split-string=') && tok.length > '--split-string='.length && isEnvWrap) {
      out ??= tokens.slice(0, i);
      out.push('--split-string', tok.slice('--split-string='.length));
    } else {
      const suFlag = isSuWrap ? parseSuCommandShortFlag(tok) : null;
      const envFlag = isEnvWrap ? parseEnvSplitShortFlag(tok) : null;
      if (suFlag !== null && suFlag.attached.length > 0) { out ??= tokens.slice(0, i); out.push('-c', suFlag.attached); }
      else if (envFlag !== null && envFlag.attached.length > 0) { out ??= tokens.slice(0, i); out.push('-S', envFlag.attached); }
      else {
        out?.push(tok);
        const base = wrapperBase(tok);
        if (base === 'su') isSuWrap = true;
        else if (base === 'env') isEnvWrap = true;
      }
    }
  }
  return out ?? tokens;
}

const UNWRAP_SEG_RE = /(^|[;\n|{}()`]|(?<![<>])&(?!>))((?:[^;\n&|{}()`]|(?<=[<>])&|&(?=>))+)/g;
const UNWRAP_PREFIX_FAST_RE = /(?:(?:^|[;\n&|{}()`\s])(?:[A-Za-z_][A-Za-z0-9_]*=[^\s;\n&|{}()`]*[ \t]+[^\s;\n&|{}()`]|![ \t]|(?:[0-9]+|&)?(?:>>?|<>|<&|>&|<<<?|<(?!\()))|\b(?:sudo|env|su|doas|time|timeout|stdbuf|nohup|exec|wsl|nice|ionice|setsid|eval|chrt|taskset|if|then|elif|else|do|while|until|command|builtin)\b)/i;
const LEADING_WS_RE = /^[ \t]*/;
const FIRST_WS_RE = /\s/;

export function unwrapSegmentPrefixes(
  text: string,
  findCmdIdx: (tokens: readonly string[]) => number,
  preserveBackslashes = false,
  preserveLeadingStdinRedir = false,
): string {
  if (!UNWRAP_PREFIX_FAST_RE.test(text) && (preserveBackslashes || !text.includes('\\'))) return text;
  return text.replace(UNWRAP_SEG_RE, (full, sep: string, seg: string) => {
    const trimmed = seg.trim();
    const hasBs = !preserveBackslashes && trimmed.includes('\\');
    const sp = trimmed.search(FIRST_WS_RE);
    if (trimmed.length === 0 || (sp === -1 && !hasBs)) return full;
    const firstTok = sp === -1 ? trimmed : trimmed.slice(0, sp);
    if (!hasBs && !(firstTok.includes('=') && ENV_ASSIGN_RE.test(firstTok)) && !SHELL_BODY_WRAPPERS.has(wrapperBase(firstTok)) && !SHELL_BODY_CONTROL_PREFIXES.has(firstTok) && !SHELL_BODY_REDIR_RE.test(firstTok)) return full;
    const lead = LEADING_WS_RE.exec(seg)?.[0] ?? '';
    const tokens = expandAttachedWrapperTokens(trimmed.split(/\s+/).filter(Boolean));
    const cmdIdx = findCmdIdx(tokens);
    if (cmdIdx >= tokens.length) return full;
    const tailTokens = hasBs ? tokens.slice(cmdIdx).map(normalizeShellCmdToken) : tokens.slice(cmdIdx);
    if (cmdIdx === 0 && (!hasBs || tailTokens.every((t, i) => t === tokens[i]))) return full;
    const redirMarker = preserveLeadingStdinRedir && cmdIdx > 0 && hasStdinRedirection(tokens.slice(0, cmdIdx).join(' ')) ? ' <' : '';
    return `${sep}${lead}${tailTokens.join(' ')}${redirMarker}`;
  });
}

export function isUnescapedDollarSuffix(text: string): boolean {
  if (!text.endsWith('$')) return false;
  let bs = 0;
  for (let i = text.length - 2; i >= 0 && text[i] === '\\'; i--) bs++;
  return bs % 2 === 0;
}

const SPACES_256 = ' '.repeat(256);
const SHELL_ARG_META_RE = /[\s"'`|&;<>()$]/;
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

const ENV_OPT_VALUE_SHORT: ReadonlySet<string> = new Set(['C', 'u', 'a']);
const ENV_NESTED_DELIMS: ReadonlySet<string> = new Set([';', '\n', '&', '|', '{', '}', '(', ')', '`']);

/** [INTENT]: Skip GNU env options (incl. short clusters, --unset/--chdir/--argv0, --, -) and KEY=val assigns to locate inner command. */
export function skipLeadingEnvOptionsAndAssigns(tokens: readonly string[]): number {
  let i = 0;
  for (; i < tokens.length; i++) {
    const t = tokens[i] ?? '';
    if (t === '--') { i++; if (tokens[i] === '-') i++; break; }
    if (t === '-') { i++; break; }
    if (!t.startsWith('-')) { if (ENV_ASSIGN_RE.test(t)) continue; return i; }
    if (t.startsWith('--')) {
      const head = t.includes('=') ? t.slice(0, t.indexOf('=')) : t;
      if (!t.includes('=') && head.length >= 3 && ('--unset'.startsWith(head) || '--chdir'.startsWith(head) || '--argv0'.startsWith(head))) i++;
      continue;
    }
    for (let k = 1; k < t.length; k++) {
      const ch = t.charAt(k);
      if (ch === 'S') { if (k === t.length - 1) i++; break; }
      if (ENV_OPT_VALUE_SHORT.has(ch)) { if (k === t.length - 1) i++; break; }
    }
  }
  while (i < tokens.length && ENV_ASSIGN_RE.test(tokens[i] ?? '')) i++;
  return i;
}

/** [INTENT]: Concatenate glued plain-text suffixes after a nested shell quote span (`'v'im`, `'v'i'm'`). */
export function glueTrailingNestedText(chunk: string, nestedBodies: string[]): boolean {
  if (nestedBodies.length === 0) return false;
  if (chunk.length === 0) return true;
  let k = 0;
  while (k < chunk.length) {
    const ch = chunk.charAt(k);
    const code = chunk.charCodeAt(k);
    if (code === 32 || code === 9 || code === 10 || code === 13 || code === 11 || code === 12 || ENV_NESTED_DELIMS.has(ch)) break;
    k++;
  }
  if (k > 0) nestedBodies[nestedBodies.length - 1] += chunk.slice(0, k);
  return k === chunk.length;
}

export function decodeShellQuoteSpan(quote: string, isAnsiC: boolean, rawInner: string): string {
  return isAnsiC ? decodeAnsiCString(rawInner) : (quote === '"' ? unescapeDoubleQuotedInner(rawInner) : rawInner);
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

export function appendEvalPart(evalParts: string[] | null, text: string, fallbackPrefix: string): string[] {
  const parts = evalParts ?? [fallbackPrefix];
  parts.push(text);
  return parts;
}

export function flushEvalParts(evalParts: string[] | null, tail: string, nestedBodies: string[]): null {
  if (evalParts !== null) {
    if (tail.length > 0) evalParts.push(tail);
    const joined = evalParts.join('').trim();
    if (joined.length > 0) nestedBodies.push(joined);
  }
  return null;
}

export const PM_CALL_PREFIX_RE = /(?:^|\s)(?:--call=?|-[a-bd-oq-zA-Z]*c=?)\s*$/;
export const PM_DOUBLE_DASH_RE = /(?:^|\s)--(?:\s|$)/;
const PM_CALL_TAIL_RE = /(?:^|\s)(?:--call(?:=|\s+)|-[a-bd-oq-zA-Z]*c(?:=|\s+))/g;

export function rewritePmEvalTail(tail: string): { text: string; sawDoubleDash: boolean } {
  const dd = PM_DOUBLE_DASH_RE.exec(tail);
  if (dd === null) return { text: tail.replace(PM_CALL_TAIL_RE, '; '), sawDoubleDash: false };
  return { text: `${tail.slice(0, dd.index).replace(PM_CALL_TAIL_RE, '; ')}${tail.slice(dd.index)}`, sawDoubleDash: true };
}

export function flushPendingNested(
  evalParts: string[] | null,
  gluedNestedOpen: boolean,
  tail: string,
  nestedBodies: string[],
  allowKeepGlued: boolean,
): { evalParts: string[] | null; gluedNestedOpen: boolean } {
  if (evalParts !== null) return { evalParts: flushEvalParts(evalParts, tail, nestedBodies), gluedNestedOpen: false };
  const nextGlued = gluedNestedOpen && glueTrailingNestedText(tail, nestedBodies) && allowKeepGlued;
  return { evalParts: null, gluedNestedOpen: nextGlued };
}
