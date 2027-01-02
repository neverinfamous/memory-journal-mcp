// @ts-nocheck
import { sanitizeBannerToken } from './ansi.js';

interface ScanState {
  out: string;
  lastCopied: number;
  inString: boolean;
  isEscaped: boolean;
  index: number;
}

export function tryParse(json: string): unknown {
  try {
    return JSON.parse(json);
  } catch {
    return undefined;
  }
}

function isJsonBoundaryWs(ch: string | undefined): boolean {
  return ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n';
}

function skipWsForward(s: string, start: number): number {
  let i = start;
  while (i < s.length && isJsonBoundaryWs(s[i])) i++;
  return i;
}

function isStructuralStringClose(source: string, quoteIdx: number): boolean {
  const nextIdx = skipWsForward(source, quoteIdx + 1);
  const nextCh = source[nextIdx];
  return nextCh === undefined || nextCh === ':' || nextCh === ',' || nextCh === '}' || nextCh === ']';
}

function isStructuralQuoteOpen(source: string, quoteIdx: number): boolean {
  let i = quoteIdx - 1;
  while (i >= 0 && isJsonBoundaryWs(source[i])) i--;
  const prevCh = i >= 0 ? source[i] : undefined;
  return prevCh === '{' || prevCh === '[' || prevCh === ':' || prevCh === ',';
}

/**
 * [INTENT]: Unescape outer shell-escaped JSON structural quotes (`{\"k\":\"v\"}`) in one pass
 * while preserving escaped quotes inside string values (e.g. `\\\"}\\\"`).
 */
function unescapeStructuralPrefix(source: string): string {
  if (!source.startsWith('{\\"') && !source.startsWith('{ \\"')) return source;
  let out = '';
  let last = 0;
  let inString = false;
  for (let i = 0; i < source.length - 1; i++) {
    if (source.charCodeAt(i) !== 92 || source.charCodeAt(i + 1) !== 34) continue;
    let bs = 0;
    for (let k = i - 1; k >= 0 && source.charCodeAt(k) === 92; k--) bs++;
    if (bs !== 0) continue;
    if (!inString && isStructuralQuoteOpen(source, i)) {
      out += source.slice(last, i) + '"';
      last = i + 2;
      inString = true;
      i++;
      continue;
    }
    if (inString && isStructuralStringClose(source, i + 1)) {
      out += source.slice(last, i) + '"';
      last = i + 2;
      inString = false;
      i++;
    }
  }
  return last === 0 ? source : out + source.slice(last);
}

const VALID_JSON_ESCAPES = new Set(['"', '\\', '/', 'b', 'f', 'n', 'r', 't']);

function isHexDigitCode(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102);
}

function hasHexDigitsAt(source: string, start: number, count: number): boolean {
  if (start + count > source.length) return false;
  for (let i = 0; i < count; i++) {
    if (!isHexDigitCode(source.charCodeAt(start + i))) return false;
  }
  return true;
}

function appendEscapedChar(state: ScanState, source: string, ch: string): void {
  state.isEscaped = false;
  if (VALID_JSON_ESCAPES.has(ch)) {
    return;
  }
  if (ch === 'u' && hasHexDigitsAt(source, state.index + 1, 4)) {
    return;
  }
  if (ch === 'x' && hasHexDigitsAt(source, state.index + 1, 2)) {
    const hex = source.slice(state.index + 1, state.index + 3);
    // [INVARIANT]: Preserve '\x00' as a literal escape instead of synthesizing a NUL byte.
    state.out += source.slice(state.lastCopied, state.index - 1) + (hex === '00' ? '\\\\x00' : `\\u00${hex}`);
    state.index += 2;
    state.lastCopied = state.index + 1;
    return;
  }
  if (ch === '\n' || ch === '\t' || ch === '\r') {
    if (ch === '\r' && source[state.index + 1] === '\n') state.index++;
    const escapedCtrl = ch === '\t' ? '\\\\\\t' : '\\\\\\n';
    state.out += source.slice(state.lastCopied, state.index - (ch === '\r' && source[state.index] === '\n' ? 2 : 1)) + escapedCtrl;
    state.lastCopied = state.index + 1;
    return;
  }
  state.out += source.slice(state.lastCopied, state.index - 1) + '\\\\' + ch;
  state.lastCopied = state.index + 1;
}

function appendPlainStringChar(state: ScanState, source: string, ch: string): void {
  if (ch === '\\') {
    state.isEscaped = true;
    return;
  }
  if (ch === '"') {
    state.inString = false;
    return;
  }
  if (ch === '\n') {
    state.out += source.slice(state.lastCopied, state.index) + '\\n';
    state.lastCopied = state.index + 1;
    return;
  }
  if (ch === '\r') {
    const nextIsLf = source[state.index + 1] === '\n';
    state.out += source.slice(state.lastCopied, state.index) + '\\n';
    if (nextIsLf) state.index++;
    state.lastCopied = state.index + 1;
    return;
  }
  if (ch === '\t') {
    state.out += source.slice(state.lastCopied, state.index) + '\\t';
    state.lastCopied = state.index + 1;
    return;
  }
}

const TRAILING_COMMA_CANDIDATE_RE = /,[ \t\r\n]*[}\]]/;
const COMMA_OR_QUOTE_RE = /["',]/g;
const JSON_STR_SPECIAL_RE = /[\\"\r\n\t]/g;

function hasOddBackslashes(source: string, idx: number, floor: number): boolean {
  let count = 0;
  for (let k = idx - 1; k >= floor && source.charCodeAt(k) === 92; k--) count++;
  return (count & 1) === 1;
}

export function stripTrailingCommasOutsideStrings(source: string): string {
  if (!TRAILING_COMMA_CANDIDATE_RE.test(source)) return source;
  let out = '';
  let lastCopied = 0;
  COMMA_OR_QUOTE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = COMMA_OR_QUOTE_RE.exec(source)) !== null) {
    const i = match.index;
    const ch = match[0];
    if (ch === '"' || ch === "'") {
      let qEnd = source.indexOf(ch, i + 1);
      while (qEnd !== -1 && hasOddBackslashes(source, qEnd, i + 1)) {
        qEnd = source.indexOf(ch, qEnd + 1);
      }
      if (qEnd === -1) break;
      COMMA_OR_QUOTE_RE.lastIndex = qEnd + 1;
      continue;
    }
    let j = i + 1;
    while (j < source.length) {
      const c = source.charCodeAt(j);
      if (c === 32 || c === 9 || c === 10 || c === 13) j++;
      else break;
    }
    if (source[j] === '}' || source[j] === ']') {
      out += source.slice(lastCopied, i);
      lastCopied = i + 1;
    }
    COMMA_OR_QUOTE_RE.lastIndex = j;
  }
  return lastCopied === 0 ? source : out + source.slice(lastCopied);
}

function scanTokenAwareJson(source: string): string {
  const state: ScanState = { out: '', lastCopied: 0, inString: false, isEscaped: false, index: 0 };
  while (state.index < source.length) {
    if (!state.inString) {
      const openQuote = source.indexOf('"', state.index);
      if (openQuote === -1) break;
      state.inString = true;
      state.index = openQuote + 1;
      continue;
    }
    if (state.isEscaped) {
      const escCh = source[state.index];
      if (escCh === undefined) break;
      appendEscapedChar(state, source, escCh);
      state.index++;
      continue;
    }
    JSON_STR_SPECIAL_RE.lastIndex = state.index;
    const match = JSON_STR_SPECIAL_RE.exec(source);
    if (match === null) break;
    state.index = match.index;
    appendPlainStringChar(state, source, match[0]);
    state.index++;
  }
  if (state.isEscaped) {
    state.out += source.slice(state.lastCopied, source.length - 1) + '\\\\';
    state.lastCopied = source.length;
  }
  const healed = state.lastCopied === 0 ? source : state.out + source.slice(state.lastCopied);
  return stripTrailingCommasOutsideStrings(healed);
}

export function tryTokenAwareJson(trimmed: string): unknown {
  try {
    return tryParse(scanTokenAwareJson(unescapeStructuralPrefix(trimmed)));
  } catch (err: unknown) {
    if (!(err instanceof SyntaxError)) {
      console.error(`⚠️ Token-aware JSON heal error: ${sanitizeBannerToken(err instanceof Error ? err.message : String(err))}`);
    }
    return undefined;
  }
}
