// @ts-nocheck
import { buildNonCodeSpans } from '../quote-spans.js';
import {
  extractDoubleQuotedCommandSubstitutions,
  findDoubleQuotedBacktickEnd,
  findDoubleQuotedParamSubstEnd,
  findDoubleQuotedParenSubstEnd,
} from '../shell-ir/shell-subst.js';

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

const PWSH_SB_PREV_RE = /[\s;&|(){}%?,:]/;
const PWSH_SB_STOP_RE = /[\s;&|(){}]/;

function isPwshScriptBlockOpen(body: string, i: number): boolean {
  if (i === 0) return true;
  const prev = body.charAt(i - 1);
  if (PWSH_SB_PREV_RE.test(prev)) return true;
  if (prev !== '=') return false;
  let k = i - 2;
  while (k >= 0 && !PWSH_SB_STOP_RE.test(body.charAt(k))) k--;
  return body[k + 1] !== '-';
}

// [INTENT]: Splits PowerShell command bodies on unquoted delimiters while preserving scriptblock and param-brace nesting.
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
    if (i === text.length) {
      if (quote === '"') flushDoubleQuotedSubstitutions(text, dqStart, text.length, segments, depth);
      const tail = text.slice(segStart).trim();
      if (tail.length > 0) segments.push(tail);
      break;
    }
    const ch = text.charAt(i);
    if (esc) { esc = false; continue; }
    if (quote === "'") {
      if (inAnsiC && ch === '\\') { esc = true; continue; }
      if (ch === "'") { quote = ''; inAnsiC = false; }
      continue;
    }
    if (quote === '"') {
      if (ch === '\\') { esc = true; continue; }
      if (ch === '$' && text[i + 1] === '(') {
        const end = findDoubleQuotedParenSubstEnd(text, i + 2);
        i = end < text.length ? end : text.length - 1;
        continue;
      }
      if (ch === '$' && text[i + 1] === '{') {
        const end = findDoubleQuotedParamSubstEnd(text, i + 2);
        i = end < text.length ? end : text.length - 1;
        continue;
      }
      if (ch === '`') {
        const end = findDoubleQuotedBacktickEnd(text, i + 1);
        i = end < text.length ? end : text.length - 1;
        continue;
      }
      if (ch === '"') {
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
    if (ch === '#' && (i === segStart || /\s/.test(text.charAt(i - 1)))) {
      const nl = text.indexOf('\n', i + 1);
      const piece = text.slice(segStart, i).trim();
      if (piece.length > 0) segments.push(piece);
      if (nl === -1) break;
      i = nl;
      segStart = nl + 1;
      continue;
    }
    if (ch === '$' && text[i + 1] === '{') {
      const end = findDoubleQuotedParamSubstEnd(text, i + 2, 0, false);
      if (depth < 6) {
        for (const sub of extractDoubleQuotedCommandSubstitutions(text.slice(i + 2, end), false, true)) {
          splitShellSegmentsInto(sub, segments, depth + 1);
        }
      }
      i = end < text.length ? end : text.length - 1;
      continue;
    }
    if (ch === '&' && (text[i - 1] === '>' || text[i - 1] === '<' || text[i + 1] === '>')) continue;
    if (ch === '|' && text[i - 1] === '>') continue;
    if ((ch === '{' || ch === '}') && !isStandaloneBraceToken(text, i, ch)) continue;
    if (ch !== ';' && ch !== '\n' && ch !== '&' && ch !== '|' && ch !== '{' && ch !== '}' && ch !== '(' && ch !== ')' && ch !== '`' && !(ch === '$' && text[i + 1] === '(')) continue;
    const piece = text.slice(segStart, i).trim();
    if (piece.length > 0) segments.push(piece);
    if (ch === '$' && text[i + 1] === '(') i++;
    segStart = i + 1;
  }
}

// [INTENT]: Splits POSIX shell bodies on unquoted command separators and recursively extracts double-quoted command substitutions.
export function splitUnquotedShellSegments(text: string): string[] {
  const segments: string[] = [];
  splitShellSegmentsInto(text, segments, 0);
  return segments;
}
