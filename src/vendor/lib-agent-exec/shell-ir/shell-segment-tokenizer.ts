// @ts-nocheck
/**
 * [INTENT]: Leaf-layer linear shell segment tokenizer (`posix` and `pwsh` quoting, `$'...'` ANSI-C escapes,
 * parameter/command substitution tracking, and unquoted redirection token boundaries).
 */
import {
  decodeAnsiCString,
  findDoubleQuotedBacktickEnd,
  findDoubleQuotedParamSubstEnd,
  findDoubleQuotedParenSubstEnd,
  isPwshDoubleQuote,
  isPwshSingleQuote,
} from './shell-subst.js';
import { PWSH_SIMPLE_ESCAPES, findAnsiCSingleQuoteClose } from './shell-escape-decode.js';

const REDIR_FD_PREFIX_RE = /^(?:\d+|&)$/;

export interface ShellSegmentToken {
  readonly text: string;
  readonly hasUnquotedRedir: boolean;
}

export interface HerestrPrefixTokens {
  readonly tokens: ShellSegmentToken[];
  readonly endsWithUnescapedWs: boolean;
}

export function consumeAnsiCSingleQuoted(seg: string, contentStart: number): { decoded: string; nextIdx: number } {
  const end = findAnsiCSingleQuoteClose(seg, contentStart);
  return { decoded: decodeAnsiCString(seg.slice(contentStart, end)), nextIdx: end < seg.length ? end : seg.length - 1 };
}

function stepDoubleQuotedSubst(seg: string, i: number, isPwsh: boolean): { text: string; nextIdx: number } | null {
  const ch = seg.charAt(i);
  if (ch === '$' && seg[i + 1] === '(') {
    const end = findDoubleQuotedParenSubstEnd(seg, i + 2, 0, isPwsh);
    const closeEnd = end < seg.length ? end + 1 : seg.length;
    return { text: seg.slice(i, closeEnd), nextIdx: closeEnd - 1 };
  }
  if (!isPwsh && ch === '$' && seg[i + 1] === '{') {
    const end = findDoubleQuotedParamSubstEnd(seg, i + 2, 0, true);
    const closeEnd = end < seg.length ? end + 1 : seg.length;
    return { text: seg.slice(i, closeEnd), nextIdx: closeEnd - 1 };
  }
  if (!isPwsh && ch === '`') {
    const end = findDoubleQuotedBacktickEnd(seg, i + 1);
    const closeEnd = end < seg.length ? end + 1 : seg.length;
    return { text: seg.slice(i, closeEnd), nextIdx: closeEnd - 1 };
  }
  return null;
}

function stepUnquotedSubst(seg: string, i: number, isPwsh: boolean): { text: string; nextIdx: number } | null {
  const ch = seg.charAt(i);
  if (!isPwsh && ch === '`') {
    const end = findDoubleQuotedBacktickEnd(seg, i + 1);
    return { text: seg.slice(i, end < seg.length ? end + 1 : end), nextIdx: end };
  }
  if ((ch === '$' || (!isPwsh && (ch === '<' || ch === '>'))) && seg[i + 1] === '(') {
    const end = findDoubleQuotedParenSubstEnd(seg, i + 2, 0, isPwsh);
    return { text: seg.slice(i, end < seg.length ? end + 1 : end), nextIdx: end };
  }
  if (!isPwsh && ch === '$' && seg[i + 1] === '{') {
    const end = findDoubleQuotedParamSubstEnd(seg, i + 2, 0, false);
    return { text: seg.slice(i, end < seg.length ? end + 1 : end), nextIdx: end };
  }
  return null;
}

function lineContinuationSkip(seg: string, i: number): number {
  const nextCh = seg[i + 1];
  if (nextCh === '\n') return 1;
  if (nextCh === '\r' && seg[i + 2] === '\n') return 2;
  return 0;
}

function stepSingleQuoted(seg: string, i: number, isPwsh: boolean): { text: string; nextIdx: number; closed: boolean } {
  if (!isPwsh) {
    const q = seg.indexOf("'", i);
    if (q === -1) return { text: seg.slice(i), nextIdx: seg.length, closed: true };
    return { text: seg.slice(i, q), nextIdx: q, closed: true };
  }
  let pos = i;
  while (pos < seg.length && !isPwshSingleQuote(seg.charAt(pos))) pos++;
  if (pos >= seg.length) return { text: seg.slice(i), nextIdx: seg.length, closed: true };
  if (isPwshSingleQuote(seg[pos + 1])) return { text: `${seg.slice(i, pos)}'`, nextIdx: pos + 1, closed: false };
  return { text: seg.slice(i, pos), nextIdx: pos, closed: true };
}

// [INTENT]: Tokenizes here-string prefixes while preserving numeric/& fd prefixes and tracking `endsWithUnescapedWs`.
export function tokenizeHerestrPrefix(seg: string, isPwsh = false): HerestrPrefixTokens {
  const escCh = isPwsh ? '`' : '\\';
  const tokens: ShellSegmentToken[] = [];
  let cur = '';
  let runStart = -1;
  let quote = '', esc = false, hasToken = false, hasUnquotedRedir = false, hasQuotedOrEscaped = false;
  const flushRun = (end: number): void => {
    if (runStart !== -1 && end > runStart) cur += seg.slice(runStart, end);
    runStart = -1;
  };
  const pushToken = (): void => {
    tokens.push({ text: cur, hasUnquotedRedir });
    cur = ''; hasToken = false; hasUnquotedRedir = false; hasQuotedOrEscaped = false;
  };
  for (let i = 0; i < seg.length; i++) {
    const ch = seg.charAt(i);
    if (esc) {
      if (quote === '"' && !isPwsh && (ch === '\n' || (ch === '\r' && seg[i + 1] === '\n'))) { if (ch === '\r') i++; esc = false; hasToken = true; continue; }
      cur += isPwsh ? (PWSH_SIMPLE_ESCAPES.get(ch) ?? ch) : ((quote === '"' && !isPwsh && ch !== '"' && ch !== '\\' && ch !== '$' && ch !== '`') ? `\\${ch}` : ch);
      esc = false; hasToken = true; continue;
    }
    if (quote === '"') {
      if (ch === escCh) { flushRun(i); esc = true; continue; }
      const isDq = isPwsh ? isPwshDoubleQuote(ch) : ch === '"';
      if (isPwsh && isDq && isPwshDoubleQuote(seg[i + 1])) { flushRun(i); cur += '"'; i++; continue; }
      const subst = stepDoubleQuotedSubst(seg, i, isPwsh);
      if (subst !== null) { flushRun(i); cur += subst.text; hasToken = true; i = subst.nextIdx; continue; }
      if (isDq) { flushRun(i); quote = ''; continue; }
      if (runStart === -1) runStart = i;
      continue;
    }
    if (quote === "'") {
      const sq = stepSingleQuoted(seg, i, isPwsh);
      cur += sq.text;
      if (sq.closed) quote = '';
      i = sq.nextIdx;
      continue;
    }
    if (ch === escCh) {
      const skip = lineContinuationSkip(seg, i);
      if (skip > 0) { flushRun(i); if (isPwsh && hasToken) pushToken(); i += skip; continue; }
      flushRun(i); esc = true; hasToken = true; hasQuotedOrEscaped = true; continue;
    }
    if (!isPwsh && ch === '$' && seg[i + 1] === "'") {
      flushRun(i); const { decoded, nextIdx } = consumeAnsiCSingleQuoted(seg, i + 2);
      cur += decoded; hasToken = true; hasQuotedOrEscaped = true; i = nextIdx; continue;
    }
    if (!isPwsh && ch === '$' && seg[i + 1] === '"') { flushRun(i); quote = '"'; hasToken = true; hasQuotedOrEscaped = true; i++; continue; }
    if (isPwsh ? isPwshSingleQuote(ch) : ch === "'") { flushRun(i); quote = "'"; hasToken = true; hasQuotedOrEscaped = true; continue; }
    if (isPwsh ? isPwshDoubleQuote(ch) : ch === '"') { flushRun(i); quote = '"'; hasToken = true; hasQuotedOrEscaped = true; continue; }
    const unquotedSubst = stepUnquotedSubst(seg, i, isPwsh);
    if (unquotedSubst !== null) { flushRun(i); cur += unquotedSubst.text; hasToken = true; i = unquotedSubst.nextIdx; continue; }
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') { flushRun(i); if (hasToken) pushToken(); continue; }
    if (ch === '<' || ch === '>') {
      flushRun(i);
      if (!hasUnquotedRedir && hasToken && (hasQuotedOrEscaped || !REDIR_FD_PREFIX_RE.test(cur))) { tokens.push({ text: cur, hasUnquotedRedir: false }); cur = ''; }
      hasUnquotedRedir = true; cur += ch; hasToken = true; continue;
    }
    if (runStart === -1) runStart = i;
    hasToken = true;
  }
  flushRun(seg.length);
  if (hasToken) tokens.push({ text: cur, hasUnquotedRedir });
  return { tokens, endsWithUnescapedWs: !hasToken };
}

export function tokenizeShellSegmentDetailed(seg: string, isPwsh = false): ShellSegmentToken[] {
  return tokenizeHerestrPrefix(seg, isPwsh).tokens;
}

export function tokenizeShellSegment(seg: string, isPwsh = false): string[] {
  return tokenizeShellSegmentDetailed(seg, isPwsh).map(tok => tok.text);
}
