// @ts-nocheck
/**
 * [INTENT]: O(N) POSIX `<<` / `<<-` heredoc span discovery and quote-skipping helpers for `src/shell-ir/`.
 * [BOUNDARY]: Leaf helper inside `src/shell-ir/`; depends only on `./shell-escape-decode.js` and `./shell-subst.js` with zero `interceptors/` imports.
 */
import { findAnsiCSingleQuoteClose } from './shell-escape-decode.js';
import {
  findDoubleQuotedBacktickEnd,
  findDoubleQuotedEndWithSubst,
  findDoubleQuotedParamSubstEnd,
  findDoubleQuotedParenSubstEnd,
  isPwshSingleQuote,
} from './shell-subst.js';

export interface PosixHeredocSpan {
  readonly start: number;
  readonly bodyEnd: number;
  readonly end: number;
  readonly quoted: boolean;
}

interface PendingHeredocEntry {
  readonly delim: string;
  readonly stripTabs: boolean;
  readonly quoted: boolean;
}

export const COMMENT_BOUNDARY_PREV_RE = /[\s;(|&)]/;
const HEREDOC_DELIM_STOP_RE = /[\s;|&()<>]/;

function readDoubleQuotedHeredocDelim(source: string, openIdx: number): { chunk: string; nextIdx: number } {
  let chunk = '';
  let k = openIdx + 1;
  while (k < source.length) {
    const dc = source.charAt(k);
    if (dc === '\\' && k + 1 < source.length) {
      const next = source.charAt(k + 1);
      if (next === '\n') { k += 2; continue; }
      if (next === '\r' && source[k + 2] === '\n') { k += 3; continue; }
      chunk += (next === '"' || next === '\\' || next === '$' || next === '`') ? next : `\\${next}`;
      k += 2;
      continue;
    }
    if (dc === '"') { k++; break; }
    chunk += dc;
    k++;
  }
  return { chunk, nextIdx: k };
}

function readPosixHeredocDelim(source: string, start: number): { delim: string; quoted: boolean; nextIdx: number } {
  let i = start;
  let delim = '';
  let quoted = false;
  while (i < source.length) {
    const ch = source.charAt(i);
    if (HEREDOC_DELIM_STOP_RE.test(ch)) break;
    if (ch === '\\' && i + 1 < source.length) {
      quoted = true;
      delim += source.charAt(i + 1);
      i += 2;
      continue;
    }
    if (ch === "'") {
      quoted = true;
      const close = source.indexOf("'", i + 1);
      if (close === -1) { delim += source.slice(i + 1); i = source.length; break; }
      delim += source.slice(i + 1, close);
      i = close + 1;
      continue;
    }
    if (ch === '"') {
      quoted = true;
      const dq = readDoubleQuotedHeredocDelim(source, i);
      delim += dq.chunk;
      i = dq.nextIdx;
      continue;
    }
    delim += ch;
    i++;
  }
  return { delim, quoted, nextIdx: i };
}

export function consumeHeredocBodySpan(
  source: string,
  bodyStart: number,
  delim: string,
  stripTabs: boolean,
): { bodyEnd: number; afterDelimPos: number } {
  let pos = bodyStart;
  while (pos < source.length) {
    const lineStart = pos;
    const nlIdx = source.indexOf('\n', pos);
    const lineRawEnd = nlIdx === -1 ? source.length : nlIdx;
    const lineEnd = lineRawEnd > pos && source[lineRawEnd - 1] === '\r' ? lineRawEnd - 1 : lineRawEnd;
    let trimmedStart = pos;
    if (stripTabs) {
      while (trimmedStart < lineEnd && source.charCodeAt(trimmedStart) === 9) trimmedStart++;
    }
    pos = nlIdx === -1 ? source.length : nlIdx + 1;
    if (lineEnd - trimmedStart === delim.length && source.startsWith(delim, trimmedStart)) {
      return { bodyEnd: lineStart, afterDelimPos: pos };
    }
  }
  return { bodyEnd: source.length, afterDelimPos: source.length };
}

export function skipSingleQuotedInCommentScan(src: string, openIdx: number, isPwsh: boolean): number {
  if (!isPwsh) {
    const q = src.indexOf("'", openIdx + 1);
    return q === -1 ? src.length : q;
  }
  let k = openIdx + 1;
  while (k < src.length) {
    if (isPwshSingleQuote(src[k])) {
      if (isPwshSingleQuote(src[k + 1])) { k += 2; continue; }
      return k;
    }
    k++;
  }
  return src.length;
}

export function skipAnsiCSingleSpan(source: string, contentStart: number): number {
  const close = findAnsiCSingleQuoteClose(source, contentStart);
  return close < source.length ? close : source.length - 1;
}

/** [INVARIANT]: Per-scan cache scoped strictly to a single `source` string; never reuse across different inputs. */
export interface PosixArithParenCache {
  visited?: boolean;
  closeMap?: ReadonlyMap<number, number>;
}

function scanPosixArithOpenForward(source: string, openIdx: number): boolean {
  let parenDepth = 0;
  for (let j = openIdx + 2; j < source.length; j++) {
    const ch = source.charAt(j);
    if (ch === '\\') { j++; continue; }
    if (ch === '$' && source[j + 1] === "'") { j = skipAnsiCSingleSpan(source, j + 2); continue; }
    if (ch === "'") {
      const q = source.indexOf("'", j + 1);
      if (q === -1) return false;
      j = q; continue;
    }
    if (ch === '"' || (ch === '$' && source[j + 1] === '"')) {
      j = findDoubleQuotedEndWithSubst(source, ch === '$' ? j + 1 : j, false) - 1; continue;
    }
    if (ch === '`') { j = findDoubleQuotedBacktickEnd(source, j + 1); continue; }
    if (ch === '#' && (j === 0 || COMMENT_BOUNDARY_PREV_RE.test(source[j - 1] ?? ''))) {
      const nl = source.indexOf('\n', j + 1);
      if (nl === -1) return false;
      j = nl - 1; continue;
    }
    if (ch === '(') { parenDepth++; continue; }
    if (ch === ')') {
      if (parenDepth === 0) return source[j + 1] === ')';
      parenDepth--;
    }
  }
  return false;
}

function buildPosixParenCloseMap(source: string, startIdx: number): ReadonlyMap<number, number> {
  const map = new Map<number, number>();
  const stack: number[] = [];
  for (let j = startIdx; j < source.length; j++) {
    const ch = source.charAt(j);
    if (ch === '\\') { j++; continue; }
    if (ch === '$' && source[j + 1] === "'") { j = skipAnsiCSingleSpan(source, j + 2); continue; }
    if (ch === "'") {
      const q = source.indexOf("'", j + 1);
      if (q === -1) break;
      j = q; continue;
    }
    if (ch === '"' || (ch === '$' && source[j + 1] === '"')) {
      j = findDoubleQuotedEndWithSubst(source, ch === '$' ? j + 1 : j, false) - 1; continue;
    }
    if (ch === '`') { j = findDoubleQuotedBacktickEnd(source, j + 1); continue; }
    if (ch === '#' && (j === 0 || COMMENT_BOUNDARY_PREV_RE.test(source[j - 1] ?? ''))) {
      const nl = source.indexOf('\n', j + 1);
      if (nl === -1) break;
      j = nl - 1; continue;
    }
    if (ch === '(') { stack.push(j); continue; }
    if (ch !== ')') continue;
    const open = stack.pop();
    if (open !== undefined) map.set(open, j);
  }
  return map;
}

/** [INTENT]: Return true when unquoted `((` at `openIdx` closes with a matching `))` (not a nested subshell), skipping ANSI-C quotes and `#` comments. Uses a zero-alloc forward scan on the 1st visit and memoizes `closeMap` (`outerClose === innerClose + 1`) from `openIdx` on subsequent visits. */
export function isPosixArithmeticOpen(source: string, openIdx: number, cache?: PosixArithParenCache): boolean {
  if (cache === undefined) return scanPosixArithOpenForward(source, openIdx);
  if (!cache.visited) {
    cache.visited = true;
    return scanPosixArithOpenForward(source, openIdx);
  }
  const closeMap = (cache.closeMap ??= buildPosixParenCloseMap(source, openIdx));
  const outerClose = closeMap.get(openIdx);
  const innerClose = closeMap.get(openIdx + 1);
  return outerClose !== undefined && innerClose !== undefined && outerClose === innerClose + 1;
}

/** [INTENT]: Scan POSIX `<<` / `<<-` heredoc body spans in O(N) so pre-lex strippers ignore literal quotes inside heredoc bodies. [BOUNDARY]: Pass `opts.ignoreLeadingSlashComments` to skip leading `//` comment lines during heredoc scanning. */
export function scanPosixHeredocSpans(
  source: string,
  opts?: { readonly ignoreLeadingSlashComments?: boolean },
): readonly PosixHeredocSpan[] {
  if (!source.includes('<<')) return [];
  const ignoreSlash = opts?.ignoreLeadingSlashComments === true;
  const spans: PosixHeredocSpan[] = [];
  const pending: PendingHeredocEntry[] = [];
  let atLineLeadingWs = true;
  let arithInnerParens: number[] | null = null;
  const arithParenCache: PosixArithParenCache = {};
  for (let i = 0; i < source.length; i++) {
    const ch = source.charAt(i);
    if (ignoreSlash && atLineLeadingWs && ch === '/' && source[i + 1] === '/') {
      const nl = source.indexOf('\n', i + 2);
      if (nl === -1) break;
      i = nl - 1; atLineLeadingWs = false; continue;
    }
    if (ch !== ' ' && ch !== '\t' && ch !== '\r') atLineLeadingWs = ch === '\n';
    if (ch === '\\') {
      if (source[i + 1] === '\r' && source[i + 2] === '\n') i += 2;
      else i++;
      continue;
    }
    if (ch === '$' && source[i + 1] === "'") { i = skipAnsiCSingleSpan(source, i + 2); continue; }
    if (ch === "'") {
      const q = source.indexOf("'", i + 1);
      i = q === -1 ? source.length - 1 : q;
      continue;
    }
    if (ch === '"' || (ch === '$' && source[i + 1] === '"')) {
      i = findDoubleQuotedEndWithSubst(source, ch === '$' ? i + 1 : i, false) - 1;
      continue;
    }
    if (ch === '`') { i = findDoubleQuotedBacktickEnd(source, i + 1); continue; }
    if ((ch === '$' || ch === '<' || ch === '>') && source[i + 1] === '(') {
      i = findDoubleQuotedParenSubstEnd(source, i + 2, 0, false);
      continue;
    }
    if (ch === '$' && source[i + 1] === '{') { i = findDoubleQuotedParamSubstEnd(source, i + 2, 0, false); continue; }
    if (ch === '#' && (i === 0 || COMMENT_BOUNDARY_PREV_RE.test(source[i - 1] ?? ''))) {
      const nl = source.indexOf('\n', i + 1);
      if (nl === -1) break;
      i = nl - 1;
      continue;
    }
    if (ch === '(' && source[i + 1] === '(' && isPosixArithmeticOpen(source, i, arithParenCache)) { (arithInnerParens ??= []).push(0); i++; continue; }
    if (arithInnerParens !== null && arithInnerParens.length > 0) {
      if (ch === ')' && source[i + 1] === ')' && arithInnerParens[arithInnerParens.length - 1] === 0) { arithInnerParens.pop(); i++; continue; }
      if (ch === '(') arithInnerParens[arithInnerParens.length - 1] = (arithInnerParens[arithInnerParens.length - 1] ?? 0) + 1;
      else if (ch === ')' && (arithInnerParens[arithInnerParens.length - 1] ?? 0) > 0) arithInnerParens[arithInnerParens.length - 1] = (arithInnerParens[arithInnerParens.length - 1] ?? 0) - 1;
    }
    if (ch === '<' && source[i + 1] === '<') {
      if (arithInnerParens !== null && arithInnerParens.length > 0) { i++; continue; }
      if (source[i + 2] === '<') { i += 2; continue; }
      const stripTabs = source[i + 2] === '-';
      let k = i + (stripTabs ? 3 : 2);
      while (k < source.length && (source[k] === ' ' || source[k] === '\t')) k++;
      const { delim, quoted, nextIdx } = readPosixHeredocDelim(source, k);
      if (delim.length > 0) pending.push({ delim, stripTabs, quoted });
      i = nextIdx > i ? nextIdx - 1 : i + 1;
      continue;
    }
    if (ch === '\n' && pending.length > 0) {
      let pos = i + 1;
      for (const hd of pending) {
        const { bodyEnd, afterDelimPos } = consumeHeredocBodySpan(source, pos, hd.delim, hd.stripTabs);
        spans.push({ start: pos, bodyEnd, end: afterDelimPos, quoted: hd.quoted });
        pos = afterDelimPos;
      }
      pending.length = 0;
      i = pos - 1;
      atLineLeadingWs = true;
    }
  }
  return spans;
}
