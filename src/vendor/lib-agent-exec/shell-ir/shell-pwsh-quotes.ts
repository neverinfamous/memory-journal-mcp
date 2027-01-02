// @ts-nocheck
/**
 * [INTENT]: Pure leaf-layer PowerShell quote, smart-quote, block-comment, here-string,
 * and balanced `$(...)` subexpression scanners shared across `src/shell-ir/`.
 */

const PWSH_COMMENT_BOUNDARY_PREV_RE = /[\s;(|&){}]/;

export function isPwshCommentBoundaryChar(ch: string | undefined): boolean {
  return ch === undefined || PWSH_COMMENT_BOUNDARY_PREV_RE.test(ch);
}

export function isPwshSingleQuote(ch: string | undefined): boolean {
  return ch === "'" || ch === '\u2018' || ch === '\u2019' || ch === '\u201a' || ch === '\u201b';
}

export function isPwshDoubleQuote(ch: string | undefined): boolean {
  return ch === '"' || ch === '\u201c' || ch === '\u201d' || ch === '\u201e';
}

export function scanPwshHereString(src: string, startIdx: number): { endIdx: number; innerStart: number; innerEnd: number; isDouble: boolean } | null {
  if (src[startIdx] !== '@') return null;
  const openQ = src[startIdx + 1];
  const isDouble = isPwshDoubleQuote(openQ);
  if (!isDouble && !isPwshSingleQuote(openQ)) return null;
  let k = startIdx + 2;
  while (k < src.length && (src[k] === ' ' || src[k] === '\t')) k++;
  if (src[k] === '\r' && src[k + 1] === '\n') k += 2;
  else if (src[k] === '\n') k += 1;
  else return null;
  const innerStart = k;
  const matchClose = isDouble ? isPwshDoubleQuote : isPwshSingleQuote;
  while (k < src.length) {
    if (matchClose(src[k]) && src[k + 1] === '@') return { endIdx: k + 2, innerStart, innerEnd: k, isDouble };
    const nl = src.indexOf('\n', k);
    if (nl === -1) break;
    k = nl + 1;
  }
  return { endIdx: src.length, innerStart, innerEnd: src.length, isDouble };
}

export function findPwshBlockCommentEnd(source: string, startIdx: number): number {
  const close = source.indexOf('#>', startIdx + 2);
  return close === -1 ? source.length : close + 2;
}

/** [INTENT]: Scan to the closing parenthesis of a PowerShell $(...) subexpression. */
export function findPwshDoubleQuotedParenSubstEnd(inner: string, contentStart: number, nestDepth = 0): number {
  let depth = 1;
  let quote = '';
  for (let i = contentStart; i < inner.length; i++) {
    const ch = inner.charAt(i);
    if (quote === "'") {
      if (isPwshSingleQuote(ch)) { if (isPwshSingleQuote(inner[i + 1])) i++; else quote = ''; }
      continue;
    }
    if (quote === '"') {
      if (ch === '`') { i++; continue; }
      if (isPwshDoubleQuote(ch) && isPwshDoubleQuote(inner[i + 1])) { i++; continue; }
      if (ch === '$' && inner[i + 1] === '(' && nestDepth < 8) i = findPwshDoubleQuotedParenSubstEnd(inner, i + 2, nestDepth + 1);
      else if (isPwshDoubleQuote(ch)) quote = '';
      continue;
    }
    if (ch === '`') { i++; continue; }
    if (ch === '@') {
      const hs = scanPwshHereString(inner, i);
      if (hs !== null) { i = hs.endIdx - 1; continue; }
    }
    if (isPwshSingleQuote(ch)) { quote = "'"; continue; }
    if (isPwshDoubleQuote(ch)) { quote = '"'; continue; }
    if (ch === '<' && inner[i + 1] === '#' && (i === contentStart || isPwshCommentBoundaryChar(inner[i - 1]))) {
      i = findPwshBlockCommentEnd(inner, i) - 1;
      continue;
    }
    if (ch === '#' && (i === contentStart || isPwshCommentBoundaryChar(inner[i - 1]))) {
      const nl = inner.indexOf('\n', i + 1);
      if (nl === -1) return inner.length;
      i = nl;
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')') { depth--; if (depth === 0) return i; }
  }
  return inner.length;
}
