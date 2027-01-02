// @ts-nocheck
/**
 * [INTENT]: Leaf-layer O(N) quote-stripping helpers for shell scripts.
 */
import {
  type ShellDialect,
  findDoubleQuotedBacktickEnd,
  findDoubleQuotedEndWithSubst,
  findDoubleQuotedParamSubstEnd,
  findDoubleQuotedParenSubstEnd,
  findPwshBlockCommentEnd,
  isPwshCommentBoundaryChar,
  isPwshDoubleQuote,
  isPwshSingleQuote,
  scanPwshHereString,
} from './shell-subst.js';
import { findAnsiCSingleQuoteClose } from './shell-escape-decode.js';
import { scanPosixHeredocSpans } from './shell-heredoc.js';

const STRIP_COMMENT_PREV_RE = /[\s;(|&)]/;
const STRIP_POSIX_JUMP_RE = /['"`\\#$<>]/g;
const STRIP_PWSH_JUMP_RE = /['"\u2018\u2019\u201a\u201b\u201c\u201d\u201e@`<#$]/g;
const PWSH_SMART_QUOTE_RE = /[\u2018-\u201e]/;

export function scanPwshSingleQuotedPiece(src: string, startQuoteIdx: number): { closeEnd: number; piece: string } {
  let cur = startQuoteIdx + 1;
  let chunkStart = cur;
  let piece = '';
  while (cur < src.length) {
    if (!isPwshSingleQuote(src[cur])) { cur++; continue; }
    if (isPwshSingleQuote(src[cur + 1])) { piece += `${src.slice(chunkStart, cur)}'`; cur += 2; chunkStart = cur; continue; }
    piece += src.slice(chunkStart, cur);
    return { closeEnd: cur + 1, piece };
  }
  piece += src.slice(chunkStart);
  return { closeEnd: src.length, piece };
}

function scanStripQuoteEnd(source: string, i: number, isPwsh: boolean): number | null {
  const ch = source[i];
  const next = source[i + 1];
  if (isPwsh && ch === '@') {
    const hs = scanPwshHereString(source, i);
    return hs !== null ? hs.endIdx : null;
  }
  if (!isPwsh && ch === '$' && next === "'") {
    const end = findAnsiCSingleQuoteClose(source, i + 2);
    return end < source.length ? end + 1 : source.length;
  }
  if (isPwsh ? isPwshSingleQuote(ch) : ch === "'") {
    if (!isPwsh) {
      const q = source.indexOf("'", i + 1);
      return q === -1 ? source.length : q + 1;
    }
    return findPwshSingleQuoteEnd(source, i);
  }
  if ((isPwsh ? isPwshDoubleQuote(ch) : ch === '"') || (!isPwsh && ch === '$' && next === '"')) {
    return findDoubleQuotedEndWithSubst(source, ch === '$' ? i + 1 : i, isPwsh);
  }
  return null;
}

const STRIP_CMD_JUMP_RE = /["^]/g;

function findPwshSingleQuoteEnd(source: string, openIdx: number): number {
  let cur = openIdx + 1;
  while (cur < source.length) {
    if (!isPwshSingleQuote(source[cur])) { cur++; continue; }
    if (isPwshSingleQuote(source[cur + 1])) { cur += 2; continue; }
    return cur + 1;
  }
  return source.length;
}
function stripCmdQuotedText(source: string): string {
  const len = source.length;
  const hasCaret = source.includes('^');
  let out = '';
  let cursor = 0;
  for (let i = 0; i < len; i++) {
    if (!hasCaret) {
      const q = source.indexOf('"', i);
      if (q === -1) break;
      i = q;
    } else {
      STRIP_CMD_JUMP_RE.lastIndex = i;
      const m = STRIP_CMD_JUMP_RE.exec(source);
      if (m === null) break;
      i = m.index;
      if (source.charCodeAt(i) === 94) { if (i + 1 < len) i++; continue; }
    }
    let end = i + 1;
    while (end < len) {
      const q = source.indexOf('"', end);
      if (q === -1) { end = len; break; }
      if (source[q + 1] === '"') { end = q + 2; continue; }
      end = q + 1;
      break;
    }
    if (i === 0 && end === len) return '';
    if (i > cursor) out += source.slice(cursor, i);
    cursor = end;
    i = end - 1;
  }
  return cursor === 0 ? source : (cursor < len ? `${out}${source.slice(cursor)}` : out);
}

/** [INTENT]: Strip quoted and ANSI-C spans from a shell snippet in O(N) while preserving unquoted operators. [BOUNDARY]: POSIX heredoc bodies, comments, backticks, `$(...)`, `${...}`, and `<(...)`/`>(...)` spans are skipped verbatim. */
export function stripQuotedShellText(source: string, dialect: ShellDialect = 'posix'): string {
  if (!source.includes("'") && !source.includes('"') && !(dialect === 'pwsh' && PWSH_SMART_QUOTE_RE.test(source))) return source;
  if (dialect === 'cmd') return stripCmdQuotedText(source);
  const isPwsh = dialect === 'pwsh';
  const escChar = isPwsh ? '`' : '\\';
  const jumpRe = isPwsh ? STRIP_PWSH_JUMP_RE : STRIP_POSIX_JUMP_RE;
  const heredocs = !isPwsh ? scanPosixHeredocSpans(source) : [];
  let hdIdx = 0;
  const len = source.length;
  let out = '';
  let cursor = 0;
  let pos = 0;
  while (pos < len) {
    jumpRe.lastIndex = pos;
    const match = jumpRe.exec(source);
    if (match === null) break;
    const i = match.index;
    while (!isPwsh && heredocs[hdIdx] !== undefined && (heredocs[hdIdx]?.end ?? 0) <= i) hdIdx++;
    const activeHd = !isPwsh ? heredocs[hdIdx] : undefined;
    if (activeHd !== undefined && activeHd.start <= i) { hdIdx++; pos = activeHd.end; continue; }
    const ch = source[i];
    if (ch === escChar) { pos = i + 2; continue; }
    if (isPwsh && ch === '<' && source[i + 1] === '#' && isPwshCommentBoundaryChar(i === 0 ? undefined : source[i - 1])) {
      pos = findPwshBlockCommentEnd(source, i); continue;
    }
    if (ch === '#' && (isPwsh
      ? isPwshCommentBoundaryChar(i === 0 ? undefined : source[i - 1])
      : (i === 0 || STRIP_COMMENT_PREV_RE.test(source[i - 1] ?? '')))) {
      const nl = source.indexOf('\n', i + 1);
      if (nl === -1) break;
      pos = nl + 1; continue;
    }
    if (!isPwsh && ch === '`') { pos = findDoubleQuotedBacktickEnd(source, i + 1) + 1; continue; }
    if (ch === '$' && source[i + 1] === '(') { pos = findDoubleQuotedParenSubstEnd(source, i + 2, 0, isPwsh) + 1; continue; }
    if (!isPwsh && ch === '$' && source[i + 1] === '{') { pos = findDoubleQuotedParamSubstEnd(source, i + 2, 0, false) + 1; continue; }
    if (!isPwsh && (ch === '<' || ch === '>') && source[i + 1] === '(') { pos = findDoubleQuotedParenSubstEnd(source, i + 2, 0, false) + 1; continue; }
    const quoteEnd = scanStripQuoteEnd(source, i, isPwsh);
    if (quoteEnd === null) { pos = i + 1; continue; }
    if (i === 0 && quoteEnd === len) return '';
    if (i > cursor) out += source.slice(cursor, i);
    cursor = quoteEnd;
    pos = quoteEnd;
  }
  return cursor === 0 ? source : (cursor < len ? `${out}${source.slice(cursor)}` : out);
}
