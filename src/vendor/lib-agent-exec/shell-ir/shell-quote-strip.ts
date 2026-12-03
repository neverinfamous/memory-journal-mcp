// @ts-nocheck
import {
  type ShellDialect,
  findDoubleQuotedBacktickEnd,
  findDoubleQuotedEndWithSubst,
  findDoubleQuotedParamSubstEnd,
  findDoubleQuotedParenSubstEnd,
  findPwshBlockCommentEnd,
  isPwshCommentBoundaryChar,
} from './shell-subst.js';
import { scanPosixHeredocSpans } from './shell-heredoc.js';

const STRIP_COMMENT_PREV_RE = /[\s;(|&)]/;
const STRIP_PWSH_COMMENT_PREV_RE = /[\s;(|&){]/;

export function scanPwshSingleQuotedPiece(src: string, startQuoteIdx: number): { closeEnd: number; piece: string } {
  let cur = startQuoteIdx + 1;
  let chunkStart = cur;
  let piece = '';
  while (cur < src.length) {
    const q = src.indexOf("'", cur);
    if (q === -1) { piece += src.slice(chunkStart); return { closeEnd: src.length, piece }; }
    if (src[q + 1] === "'") { piece += `${src.slice(chunkStart, q)}'`; cur = q + 2; chunkStart = cur; continue; }
    piece += src.slice(chunkStart, q);
    return { closeEnd: q + 1, piece };
  }
  return { closeEnd: src.length, piece };
}

function scanStripQuoteEnd(source: string, i: number, isPwsh: boolean): number | null {
  const ch = source[i];
  const next = source[i + 1];
  if (!isPwsh && ch === '$' && next === "'") {
    let end = i + 2;
    while (end < source.length) {
      if (source[end] === '\\') { end += 2; continue; }
      if (source[end] === "'") return end + 1;
      end++;
    }
    return source.length;
  }
  if (ch === "'") {
    if (!isPwsh) {
      const q = source.indexOf("'", i + 1);
      return q === -1 ? source.length : q + 1;
    }
    return scanPwshSingleQuotedPiece(source, i).closeEnd;
  }
  if (ch === '"' || (!isPwsh && ch === '$' && next === '"')) {
    return findDoubleQuotedEndWithSubst(source, ch === '$' ? i + 1 : i, isPwsh);
  }
  return null;
}

function stripCmdQuotedText(source: string): string {
  const len = source.length;
  let out = '';
  let cursor = 0;
  for (let i = 0; i < len; i++) {
    const ch = source[i];
    if (ch === '^' && i + 1 < len) { i++; continue; }
    if (ch !== '"') continue;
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

/** [INTENT]: Strip quoted and ANSI-C spans from a shell snippet in O(N) while preserving unquoted operators. */
export function stripQuotedShellText(source: string, dialect: ShellDialect = 'posix'): string {
  if (!source.includes("'") && !source.includes('"')) return source;
  if (dialect === 'cmd') return stripCmdQuotedText(source);
  const isPwsh = dialect === 'pwsh';
  const escChar = isPwsh ? '`' : '\\';
  const commentPrevRe = isPwsh ? STRIP_PWSH_COMMENT_PREV_RE : STRIP_COMMENT_PREV_RE;
  const heredocs = !isPwsh ? scanPosixHeredocSpans(source) : [];
  let hdIdx = 0;
  const len = source.length;
  let out = '';
  let cursor = 0;
  for (let i = 0; i < len; i++) {
    if (!isPwsh && heredocs[hdIdx] !== undefined && i === heredocs[hdIdx]?.start) {
      const hd = heredocs[hdIdx];
      hdIdx++;
      if (hd !== undefined) { i = hd.end - 1; continue; }
    }
    const ch = source[i];
    if (ch === escChar) { i++; continue; }
    if (isPwsh && ch === '<' && source[i + 1] === '#' && isPwshCommentBoundaryChar(i === 0 ? undefined : source[i - 1])) {
      i = findPwshBlockCommentEnd(source, i) - 1;
      continue;
    }
    if (ch === '#' && (i === 0 || commentPrevRe.test(source[i - 1] ?? ''))) {
      const nl = source.indexOf('\n', i + 1);
      if (nl === -1) break;
      i = nl;
      continue;
    }
    if (!isPwsh && ch === '`') { i = findDoubleQuotedBacktickEnd(source, i + 1); continue; }
    if (ch === '$' && source[i + 1] === '(') { i = findDoubleQuotedParenSubstEnd(source, i + 2, 0, isPwsh); continue; }
    if (!isPwsh && ch === '$' && source[i + 1] === '{') { i = findDoubleQuotedParamSubstEnd(source, i + 2, 0, false); continue; }
    if (!isPwsh && (ch === '<' || ch === '>') && source[i + 1] === '(') { i = findDoubleQuotedParenSubstEnd(source, i + 2, 0, false); continue; }
    const quoteEnd = scanStripQuoteEnd(source, i, isPwsh);
    if (quoteEnd === null) continue;
    if (i === 0 && quoteEnd === len) return '';
    if (i > cursor) out += source.slice(cursor, i);
    cursor = quoteEnd;
    i = quoteEnd - 1;
  }
  return cursor === 0 ? source : (cursor < len ? `${out}${source.slice(cursor)}` : out);
}
