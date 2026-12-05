// @ts-nocheck
import { buildNonCodeSpans } from '../quote-spans.js';
import { stripPwshLineContinuations } from '../shell-ir/shell-heredoc.js';
import {
  decodeAnsiCString,
  extractDoubleQuotedCommandSubstitutions,
  findDoubleQuotedBacktickEnd,
  findDoubleQuotedParamSubstEnd,
  findDoubleQuotedParenSubstEnd,
  findPwshDoubleQuotedParenSubstEnd,
  unescapeDoubleQuotedInner,
} from '../shell-ir/shell-subst.js';

export {
  decodeAnsiCString,
  findDoubleQuotedBacktickEnd,
  findPwshDoubleQuotedParenSubstEnd,
  stripPwshLineContinuations,
  unescapeDoubleQuotedInner,
};

function consumeAnsiCSingleQuoted(seg: string, contentStart: number): { decoded: string; nextIdx: number } {
  let esc = false;
  let end = seg.length;
  for (let i = contentStart; i < seg.length; i++) {
    const ch = seg.charAt(i);
    if (esc) { esc = false; continue; }
    if (ch === '\\') { esc = true; continue; }
    if (ch === "'") { end = i; break; }
  }
  return { decoded: decodeAnsiCString(seg.slice(contentStart, end)), nextIdx: end < seg.length ? end : seg.length - 1 };
}

const REDIR_FD_PREFIX_RE = /^(?:\d+|&)$/;

export interface ShellSegmentToken {
  readonly text: string;
  readonly hasUnquotedRedir: boolean;
}

export interface HerestrPrefixTokens {
  readonly tokens: ShellSegmentToken[];
  readonly endsWithUnescapedWs: boolean;
}

export const POSIX_SHELL_SPAN_OPTS = {
  includeHashComments: true,
  includeSlashComments: false,
  includeRegexLiterals: false,
  noSingleQuoteEscape: true,
  allowMultilineQuotes: true,
  respectOpenQuoteEscapes: true,
  ansiCSingleQuoteEscapes: true,
} as const;

export const PWSH_SHELL_SPAN_OPTS = {
  includeHashComments: true,
  includeSlashComments: false,
  includeRegexLiterals: false,
  noSingleQuoteEscape: true,
  allowMultilineQuotes: true,
  respectOpenQuoteEscapes: true,
  pwshQuoteMode: true,
} as const;

function isPwshScriptBlockOpen(body: string, i: number): boolean {
  if (i === 0) return true;
  const prev = body.charAt(i - 1);
  if (/[\s;&|(){}%?,:]/.test(prev)) return true;
  if (prev !== '=') return false;
  let k = i - 2;
  while (k >= 0 && !/[\s;&|(){}]/.test(body.charAt(k))) k--;
  return body[k + 1] !== '-';
}

export function splitPwshUnquotedSegments(
  body: string,
  precomputedSpans?: readonly { start: number; end: number }[],
): string[] {
  if (body.length === 0) return [];
  const spans = precomputedSpans ?? buildNonCodeSpans(body, PWSH_SHELL_SPAN_OPTS);
  const out: string[] = [];
  let spanIdx = 0;
  let segStart = 0;
  let paramBraceDepth = 0;
  let blockBraceDepth = 0;
  let nonBlockBraceDepth = 0;
  let i = 0;
  while (i < body.length) {
    const span = spans[spanIdx];
    if (span !== undefined && i >= span.end) { spanIdx++; continue; }
    if (span !== undefined && i >= span.start) { i = span.end; spanIdx++; continue; }
    const ch = body.charAt(i);
    if (ch === '`') { i += (span !== undefined && span.start === i + 1 ? 1 : 2); continue; }
    if (ch === '$' && body[i + 1] === '{') { paramBraceDepth++; i += 2; continue; }
    if (ch === '}' && paramBraceDepth > 0) { paramBraceDepth--; i++; continue; }
    if (ch === '}' && nonBlockBraceDepth > 0) { nonBlockBraceDepth--; i++; continue; }
    const isOpenBlock = ch === '{' && isPwshScriptBlockOpen(body, i);
    if (ch === '{' && !isOpenBlock) { nonBlockBraceDepth++; i++; continue; }
    const isCloseBlock = ch === '}' && blockBraceDepth > 0;
    if (isOpenBlock) blockBraceDepth++;
    else if (isCloseBlock) blockBraceDepth--;
    if (ch === ';' || ch === '\n' || ch === '\r' || ch === '&' || ch === '|' || ch === '(' || ch === ')' || isOpenBlock || isCloseBlock) {
      if (i > segStart) out.push(body.slice(segStart, i));
      segStart = i + 1;
    }
    i++;
  }
  if (segStart < body.length) out.push(body.slice(segStart));
  return out;
}

export function tokenizeHerestrPrefix(seg: string, isPwsh = false): HerestrPrefixTokens {
  const escCh = isPwsh ? '`' : '\\';
  const tokens: ShellSegmentToken[] = [];
  let cur = '';
  let quote = '';
  let esc = false;
  let hasToken = false;
  let hasUnquotedRedir = false;
  let parenDepth = 0;
  let paramDepth = 0;
  for (let i = 0; i < seg.length; i++) {
    const ch = seg.charAt(i);
    if (esc) { cur += ch; esc = false; hasToken = true; continue; }
    if (quote === '"') {
      if (ch === escCh) { esc = true; continue; }
      if (isPwsh && ch === '"' && seg[i + 1] === '"') { cur += '"'; i++; continue; }
      if (ch === '"') { quote = ''; continue; }
      cur += ch;
      continue;
    }
    if (quote === "'") {
      if (isPwsh && ch === "'" && seg[i + 1] === "'") { cur += "'"; i++; continue; }
      if (ch === "'") { quote = ''; continue; }
      cur += ch;
      continue;
    }
    if (ch === escCh) { esc = true; hasToken = true; continue; }
    if (!isPwsh && ch === '$' && seg[i + 1] === "'") {
      const { decoded, nextIdx } = consumeAnsiCSingleQuoted(seg, i + 2);
      cur += decoded;
      hasToken = true;
      i = nextIdx;
      continue;
    }
    if (!isPwsh && ch === '$' && seg[i + 1] === '"') { quote = '"'; hasToken = true; i++; continue; }
    if (ch === "'" || ch === '"') { quote = ch; hasToken = true; continue; }
    if (!isPwsh && (ch === '$' || parenDepth > 0 || paramDepth > 0)) {
      if (ch === '$' && seg[i + 1] === '(') { parenDepth++; cur += '$('; hasToken = true; i++; continue; }
      if (ch === '$' && seg[i + 1] === '{') { paramDepth++; cur += '${'; hasToken = true; i++; continue; }
      if (ch === '(' && parenDepth > 0) parenDepth++;
      else if (ch === ')' && parenDepth > 0) parenDepth--;
      else if (ch === '{' && paramDepth > 0) paramDepth++;
      else if (ch === '}' && paramDepth > 0) paramDepth--;
      if (parenDepth > 0 || paramDepth > 0 || ch === ')' || ch === '}') { cur += ch; hasToken = true; continue; }
    }
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      if (hasToken) { tokens.push({ text: cur, hasUnquotedRedir }); cur = ''; hasToken = false; hasUnquotedRedir = false; }
      continue;
    }
    if (ch === '<' || ch === '>') {
      if (!hasUnquotedRedir && hasToken && !REDIR_FD_PREFIX_RE.test(cur)) {
        tokens.push({ text: cur, hasUnquotedRedir: false });
        cur = '';
      }
      hasUnquotedRedir = true;
      cur += ch;
      hasToken = true;
      continue;
    }
    cur += ch;
    hasToken = true;
  }
  if (hasToken) tokens.push({ text: cur, hasUnquotedRedir });
  return { tokens, endsWithUnescapedWs: !hasToken };
}

export function tokenizeShellSegmentDetailed(seg: string, isPwsh = false): ShellSegmentToken[] {
  return tokenizeHerestrPrefix(seg, isPwsh).tokens;
}

const RAW_HERESTR_FD_PREFIX_RE = /^(?:\d*|(?:[0-9]+|&)?(?:>>?|<>|<&|>&)\S*)$/;

export function resolveRawHerestrPrefix(
  rawSegPrefix: string,
): { checkToks: string[]; checkLimit: number; gluedPrefix: string } | null {
  const { tokens, endsWithUnescapedWs } = tokenizeHerestrPrefix(rawSegPrefix);
  const last = tokens[tokens.length - 1];
  if (last === undefined) return null;
  const hereIdx = last.hasUnquotedRedir ? last.text.indexOf('<<<') : -1;
  if (hereIdx !== -1) {
    if (!RAW_HERESTR_FD_PREFIX_RE.test(last.text.slice(0, hereIdx))) return null;
    const gluedPrefix = last.text.slice(hereIdx + 3);
    if (endsWithUnescapedWs && gluedPrefix.length > 0) return null;
    return { checkToks: tokens.map(t => t.text), checkLimit: tokens.length - 1, gluedPrefix };
  }
  if (!endsWithUnescapedWs && tokens.length >= 2) {
    const prev = tokens[tokens.length - 2];
    if (prev !== undefined && prev.hasUnquotedRedir) {
      const pIdx = prev.text.indexOf('<<<');
      if (pIdx !== -1 && pIdx === prev.text.length - 3 && RAW_HERESTR_FD_PREFIX_RE.test(prev.text.slice(0, pIdx)) && !last.hasUnquotedRedir) {
        return { checkToks: tokens.map(t => t.text), checkLimit: tokens.length - 2, gluedPrefix: last.text };
      }
    }
  }
  return null;
}

export function tokenizeShellSegment(seg: string, isPwsh = false): string[] {
  return tokenizeShellSegmentDetailed(seg, isPwsh).map(tok => tok.text);
}

const HERESTR_TAIL_STOP_RE = /^[\s;|&(){}<>]$/;

function consumeDoubleQuotedTail(
  text: string,
  openQuoteIdx: number,
  findDqEnd?: (body: string, openIdx: number) => number,
): { decoded: string; nextIdx: number } {
  if (findDqEnd !== undefined) {
    const endIdx = findDqEnd(text, openQuoteIdx);
    const innerEnd = endIdx > openQuoteIdx + 1 && text[endIdx - 1] === '"' ? endIdx - 1 : endIdx;
    return {
      decoded: unescapeDoubleQuotedInner(text.slice(openQuoteIdx + 1, innerEnd)),
      nextIdx: endIdx,
    };
  }
  let rawEnd = text.length;
  let esc = false;
  for (let i = openQuoteIdx + 1; i < text.length; i++) {
    const ch = text.charAt(i);
    if (esc) { esc = false; continue; }
    if (ch === '\\') { esc = true; continue; }
    if (ch === '"') { rawEnd = i; break; }
  }
  return {
    decoded: unescapeDoubleQuotedInner(text.slice(openQuoteIdx + 1, rawEnd)),
    nextIdx: rawEnd < text.length ? rawEnd + 1 : text.length,
  };
}

export interface HerestringTailScanners {
  readonly findDqEnd?: (body: string, openIdx: number) => number;
  readonly findParamEnd?: (body: string, contentStart: number) => number;
  readonly findParenEnd?: (body: string, contentStart: number) => number;
  readonly findBacktickEnd?: (body: string, contentStart: number) => number;
}

/** [INTENT]: Scan a quote-aware glued here-string word tail across adjacent quotes/escapes before command tokens. */
export function scanGluedHerestringTail(
  segTail: string,
  scanners?: HerestringTailScanners,
  startOffset = 0,
): { decodedTail: string; rest: string; restStart: number; firstSpanEnd: number } {
  let decodedTail = '';
  let firstSpanEnd = -1;
  let i = startOffset;
  while (i < segTail.length) {
    const ch = segTail.charAt(i);
    if (ch === '$' && segTail[i + 1] === '{' && scanners?.findParamEnd !== undefined) {
      const end = scanners.findParamEnd(segTail, i + 2);
      const nextIdx = end < segTail.length ? end + 1 : segTail.length;
      decodedTail += segTail.slice(i, nextIdx);
      i = nextIdx;
      continue;
    }
    if (ch === '$' && segTail[i + 1] === '(' && scanners?.findParenEnd !== undefined) {
      const end = scanners.findParenEnd(segTail, i + 2);
      const nextIdx = end < segTail.length ? end + 1 : segTail.length;
      decodedTail += segTail.slice(i, nextIdx);
      i = nextIdx;
      continue;
    }
    if (ch === '`' && scanners?.findBacktickEnd !== undefined) {
      const end = scanners.findBacktickEnd(segTail, i + 1);
      const nextIdx = end < segTail.length ? end + 1 : segTail.length;
      decodedTail += segTail.slice(i, nextIdx);
      i = nextIdx;
      continue;
    }
    if (HERESTR_TAIL_STOP_RE.test(ch)) break;
    if (ch === "'") {
      const closeIdx = segTail.indexOf("'", i + 1);
      const endIdx = closeIdx === -1 ? segTail.length : closeIdx;
      decodedTail += segTail.slice(i + 1, endIdx);
      i = closeIdx === -1 ? segTail.length : closeIdx + 1;
      if (firstSpanEnd === -1) firstSpanEnd = i;
      continue;
    }
    if (ch === '$' && segTail[i + 1] === "'") {
      const { decoded, nextIdx } = consumeAnsiCSingleQuoted(segTail, i + 2);
      decodedTail += decoded;
      i = nextIdx + 1;
      if (firstSpanEnd === -1) firstSpanEnd = i;
      continue;
    }
    if (ch === '"' || (ch === '$' && segTail[i + 1] === '"')) {
      const { decoded, nextIdx } = consumeDoubleQuotedTail(segTail, ch === '$' ? i + 1 : i, scanners?.findDqEnd);
      decodedTail += decoded;
      i = nextIdx;
      if (firstSpanEnd === -1) firstSpanEnd = i;
      continue;
    }
    if (ch === '\\') {
      if (i + 1 < segTail.length) decodedTail += segTail.charAt(i + 1);
      i += 2;
      continue;
    }
    decodedTail += ch;
    i++;
  }
  return { decodedTail, rest: startOffset === 0 ? segTail.slice(i) : '', restStart: i, firstSpanEnd };
}

function flushDoubleQuotedSubstitutions(text: string, start: number, end: number, segments: string[], depth: number): void {
  if (depth >= 6 || start === -1) return;
  for (const sub of extractDoubleQuotedCommandSubstitutions(text.slice(start + 1, end))) {
    splitShellSegmentsInto(sub, segments, depth + 1);
  }
}

const BRACE_OPEN_PREV_RE = /[\s;(|&]/;
const BRACE_CLOSE_PREV_RE = /[\s;&)]/;
const BRACE_CLOSE_NEXT_RE = /[\s;|&)]/;

function isStandaloneBraceToken(text: string, i: number, ch: string): boolean {
  if (ch === '{') {
    const next = text[i + 1];
    if (next === undefined || !/\s/.test(next)) return false;
    return i === 0 || BRACE_OPEN_PREV_RE.test(text.charAt(i - 1));
  }
  if (i === 0 || !BRACE_CLOSE_PREV_RE.test(text.charAt(i - 1))) return false;
  const next = text[i + 1];
  return next === undefined || BRACE_CLOSE_NEXT_RE.test(next);
}

function splitShellSegmentsInto(text: string, segments: string[], depth: number): void {
  let segStart = 0;
  let quote = '';
  let inAnsiC = false;
  let dqStart = -1;
  let esc = false;
  for (let i = 0; i <= text.length; i++) {
    const ch = i < text.length ? text.charAt(i) : ';';
    if (i < text.length) {
      if (esc) { esc = false; continue; }
      if (quote === "'") {
        if (inAnsiC && ch === '\\') { esc = true; continue; }
        if (ch === "'") { quote = ''; inAnsiC = false; }
        continue;
      }
      if (quote === '"') {
        if (ch === '\\') esc = true;
        else if (ch === '$' && text[i + 1] === '(') {
          const end = findDoubleQuotedParenSubstEnd(text, i + 2);
          i = end < text.length ? end : text.length - 1;
        } else if (ch === '$' && text[i + 1] === '{') {
          const end = findDoubleQuotedParamSubstEnd(text, i + 2);
          i = end < text.length ? end : text.length - 1;
        } else if (ch === '`') {
          const end = findDoubleQuotedBacktickEnd(text, i + 1);
          i = end < text.length ? end : text.length - 1;
        } else if (ch === '"') {
          flushDoubleQuotedSubstitutions(text, dqStart, i, segments, depth);
          quote = '';
          dqStart = -1;
        }
        continue;
      }
      if (ch === '\\') { esc = true; continue; }
      if (ch === '$' && text[i + 1] === "'") { quote = "'"; inAnsiC = true; i++; continue; }
      if (ch === '$' && text[i + 1] === '"') { quote = '"'; dqStart = i + 1; i++; continue; }
      if (ch === "'" || ch === '"') { quote = ch; if (ch === '"') dqStart = i; continue; }
      if (ch === '$' && text[i + 1] === '{') {
        const end = findDoubleQuotedParamSubstEnd(text, i + 2, 0, false);
        i = end < text.length ? end : text.length - 1;
        continue;
      }
      if (ch === '&' && (text[i - 1] === '>' || text[i - 1] === '<' || text[i + 1] === '>')) continue;
      if ((ch === '{' || ch === '}') && !isStandaloneBraceToken(text, i, ch)) continue;
      if (ch !== ';' && ch !== '\n' && ch !== '&' && ch !== '|' && ch !== '{' && ch !== '}' && ch !== '(' && ch !== ')' && ch !== '`' && !(ch === '$' && text[i + 1] === '(')) continue;
    } else if (quote === '"') {
      flushDoubleQuotedSubstitutions(text, dqStart, text.length, segments, depth);
    }
    const piece = text.slice(segStart, i).trim();
    if (piece.length > 0) segments.push(piece);
    if (ch === '$' && text[i + 1] === '(') i++;
    segStart = i + 1;
  }
}

export function splitUnquotedShellSegments(text: string): string[] {
  const segments: string[] = [];
  splitShellSegmentsInto(text, segments, 0);
  return segments;
}
