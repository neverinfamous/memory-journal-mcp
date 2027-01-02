// @ts-nocheck
/**
 * [INTENT]: Leaf-layer POSIX parameter expansion normalizer (`${VAR}`, `$IFS`, glued expansions,
 * empty `$()`/backticks).
 */
import { findAnsiCSingleQuoteClose } from './shell-escape-decode.js';
import { type PosixHeredocSpan, scanPosixHeredocSpans } from './shell-heredoc.js';
import {
  findDoubleQuotedBacktickEnd,
  findDoubleQuotedEndWithSubst,
  findDoubleQuotedParamSubstEnd,
  findDoubleQuotedParenSubstEnd,
} from './shell-subst.js';

const IFS_PARAM_RE = /^IFS(?=$|[:}\-+?=])/;
const PARAM_FALLBACK_RE = /^(?:!?[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?|\d+|[@*?#$!-]):?([-+=?])([\s\S]*)$/;
const ALT_WORD_CHAR_RE = /[A-Za-z0-9_-]/;
const POSIX_IDENT_START_RE = /[A-Za-z_]/;
const POSIX_IDENT_CHAR_RE = /[A-Za-z0-9_]/;
const POSIX_GLUED_SPECIAL_RE = /^[@*!1-9]$/;
const POSIX_WORD_BOUND_RE = /^[\s;|&()`<>]$/;

function skipAnsiCSingleQuote(text: string, idx: number): number {
  const close = findAnsiCSingleQuoteClose(text, idx);
  return close < text.length ? close : text.length - 1;
}

function skipSingleQuote(text: string, idx: number): number {
  const q = text.indexOf("'", idx + 1);
  return q !== -1 ? q : text.length - 1;
}

function buildParamSubstCloseMapInto(
  text: string,
  startIdx: number,
  endIdx: number,
  map: Map<number, number>,
  depth: number,
): void {
  const stack: number[] = [];
  for (let i = startIdx; i < endIdx; i++) {
    const ch = text[i];
    if (ch === '\\') { i++; continue; }
    if (ch === '$' && text[i + 1] === "'") { i = skipAnsiCSingleQuote(text, i + 2); continue; }
    if (ch === "'") { i = skipSingleQuote(text, i); continue; }
    if (ch === '"') { i = findDoubleQuotedEndWithSubst(text, i, false) - 1; continue; }
    if (ch === '`') { i = findDoubleQuotedBacktickEnd(text, i + 1); continue; }
    if (ch === '$' && text[i + 1] === '(') {
      const parenEnd = findDoubleQuotedParenSubstEnd(text, i + 2, 0, false);
      if (depth < 8) buildParamSubstCloseMapInto(text, i + 2, Math.min(parenEnd, endIdx), map, depth + 1);
      i = parenEnd;
      continue;
    }
    if (ch === '$' && text[i + 1] === '{') { stack.push(i + 2); i++; continue; }
    if (ch !== '}') continue;
    const paramStart = stack.pop();
    if (paramStart !== undefined) map.set(paramStart, i);
  }
}

function buildParamSubstCloseMap(text: string, startIdx: number): ReadonlyMap<number, number> {
  const map = new Map<number, number>();
  buildParamSubstCloseMapInto(text, startIdx, text.length, map, 0);
  return map;
}

function expandDollarAt(
  text: string,
  i: number,
  depth: number,
  dropGluedPlus = false,
  unclosedCache?: { map?: ReadonlyMap<number, number> },
): { endIdx: number; replacement: string } | null {
  if (text[i + 1] === '(') {
    let j = i + 2;
    while (j < text.length && (text[j] === ' ' || text[j] === '\t')) j++;
    if (text[j] === ')') return { endIdx: j + 1, replacement: '' };
  }
  if (text[i + 1] === '{') {
    const startPos = i + 2;
    let closeIdx: number;
    if (unclosedCache?.map !== undefined) {
      const mapped = unclosedCache.map.get(startPos);
      if (mapped === undefined) return null;
      closeIdx = mapped;
    } else {
      closeIdx = findDoubleQuotedParamSubstEnd(text, startPos, depth, false);
      if (closeIdx >= text.length) {
        // [INVARIANT]: Memoize close offsets on the first unclosed `${` to prevent O(N^2) rescanning on crafted inputs.
        if (unclosedCache !== undefined) unclosedCache.map = buildParamSubstCloseMap(text, startPos);
        return null;
      }
    }
    const j = closeIdx + 1;
    const inner = text.slice(i + 2, closeIdx);
    const isIfs = IFS_PARAM_RE.test(inner);
    const fbMatch = !isIfs ? PARAM_FALLBACK_RE.exec(inner) : null;
    let replacement = '';
    if (isIfs) {
      replacement = ' ';
    } else if (fbMatch !== null && fbMatch[2] !== undefined) {
      const fbArg = fbMatch[2];
      const isGlued = (i > 0 && !POSIX_WORD_BOUND_RE.test(text[i - 1] ?? ''))
        || (j < text.length && !POSIX_WORD_BOUND_RE.test(text[j] ?? ''));
      replacement = fbMatch[1] === '+' && isGlued && (!ALT_WORD_CHAR_RE.test(fbArg) || dropGluedPlus)
        ? ''
        : normalizePosixParamExpansions(fbArg, depth + 1, dropGluedPlus);
    } else if (inner.includes('$(') || inner.includes('`')) {
      replacement = ` ${normalizePosixParamExpansions(inner, depth + 1, dropGluedPlus)} `;
    }
    return { endIdx: j, replacement };
  }
  if (text.startsWith('IFS', i + 1) && !POSIX_IDENT_CHAR_RE.test(text[i + 4] ?? '')) {
    return { endIdx: i + 4, replacement: ' ' };
  }
  if (POSIX_GLUED_SPECIAL_RE.test(text[i + 1] ?? '')) {
    const prevCh = i > 0 ? (text[i - 1] ?? '') : '';
    const nextCh = text[i + 2] ?? '';
    if ((prevCh.length > 0 && !POSIX_WORD_BOUND_RE.test(prevCh)) || (nextCh.length > 0 && !POSIX_WORD_BOUND_RE.test(nextCh))) {
      return { endIdx: i + 2, replacement: '' };
    }
  }
  if (POSIX_IDENT_START_RE.test(text[i + 1] ?? '')) {
    let end = i + 2;
    while (end < text.length && POSIX_IDENT_CHAR_RE.test(text[end] ?? '')) end++;
    const prevCh = i > 0 ? (text[i - 1] ?? '') : '';
    const nextCh = text[end] ?? '';
    if ((prevCh.length > 0 && !POSIX_WORD_BOUND_RE.test(prevCh)) || (nextCh.length > 0 && !POSIX_WORD_BOUND_RE.test(nextCh))) {
      const identLower = prevCh === ':' && (nextCh.length === 0 || POSIX_WORD_BOUND_RE.test(nextCh))
        ? text.slice(i + 1, end).toLowerCase()
        : '';
      // [INVARIANT]: Preserve PowerShell-style `:$true`/`:$false` switch syntax from glued POSIX variable stripping.
      if (identLower === 'false' || identLower === 'true') return null;
      return { endIdx: end, replacement: '' };
    }
  }
  return null;
}

/** [INTENT]: Normalize unquoted POSIX ${VAR}, $IFS, glued param expansions, and empty $()/backticks for body scanners. */
export function normalizePosixParamExpansions(
  text: string,
  depth = 0,
  dropGluedPlus = false,
  precomputedHeredocs?: readonly PosixHeredocSpan[],
): string {
  if (depth >= 4 || (!text.includes('$') && !text.includes('`'))) return text;
  const heredocs = depth === 0 ? (precomputedHeredocs ?? scanPosixHeredocSpans(text)) : [];
  let hdIdx = 0;
  let out = '';
  let last = 0;
  let quote = '';
  let inAnsiC = false;
  let esc = false;
  const unclosedCache: { map?: ReadonlyMap<number, number> } = {};
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] ?? '';
    if (quote.length > 0) {
      if (esc) { esc = false; continue; }
      if (inAnsiC && ch === '\\') { esc = true; continue; }
      if (ch === quote) { quote = ''; inAnsiC = false; }
      continue;
    }
    while (hdIdx < heredocs.length && (heredocs[hdIdx]?.end ?? 0) <= i) hdIdx++;
    if (heredocs[hdIdx] !== undefined && i === heredocs[hdIdx]?.start) {
      const hd = heredocs[hdIdx++];
      if (hd !== undefined) { i = hd.end - 1; continue; }
    }
    if (esc) { esc = false; continue; }
    if (ch === '\\') { esc = true; continue; }
    if (ch === '$' && text[i + 1] === "'") { quote = "'"; inAnsiC = true; i++; continue; }
    if (ch === "'" ) { const q = text.indexOf("'", i + 1); i = q === -1 ? text.length : q; continue; }
    if (ch === '"' || (ch === '$' && text[i + 1] === '"')) {
      i = findDoubleQuotedEndWithSubst(text, ch === '$' ? i + 1 : i, false) - 1;
      continue;
    }
    if (ch === '`') {
      let j = i + 1;
      while (j < text.length && (text[j] === ' ' || text[j] === '\t')) j++;
      if (text[j] === '`') { out += text.slice(last, i); last = j + 1; i = j; }
      else { i = findDoubleQuotedBacktickEnd(text, i + 1); }
      continue;
    }
    if (ch !== '$') continue;
    const expanded = expandDollarAt(text, i, depth, dropGluedPlus, unclosedCache);
    if (expanded === null) continue;
    out += `${text.slice(last, i)}${expanded.replacement}`;
    last = expanded.endIdx;
    i = expanded.endIdx - 1;
  }
  return last === 0 ? text : `${out}${text.slice(last)}`;
}
