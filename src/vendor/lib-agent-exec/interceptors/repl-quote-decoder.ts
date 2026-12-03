// @ts-nocheck
import { buildNonCodeSpans } from '../quote-spans.js';
import { normalizePosixParamExpansions } from '../shell-ir/shell-parser.js';
import { scanPosixHeredocSpans, stripPosixLineContinuations, stripPwshLineContinuations } from '../shell-ir/shell-heredoc.js';
import {
  decodeAnsiCString,
  extractDoubleQuotedCommandSubstitutions,
  findDoubleQuotedBacktickEnd,
  findDoubleQuotedEndWithSubst,
  findDoubleQuotedParamSubstEnd,
  findDoubleQuotedParenSubstEnd,
  unescapeDoubleQuotedInner,
} from '../shell-ir/shell-subst.js';
import { scanGluedHerestringTail as scanGluedHerestringTailBase, tokenizeShellSegment } from './repl-ansi-c-decoder.js';
import type { PreHereCacheEntry } from './repl-runtime-parsers.js';

export type CodeSpan = { start: number; end: number; isHeredoc?: boolean };

export interface SubstFrame {
  readonly segTokens: string[];
  readonly segEndsWithWs: boolean; readonly segActive: boolean;
  readonly segCmdIdx: number; readonly segHeadBase: string;
  readonly segIsEval: boolean; readonly segIsPmCall: boolean;
  readonly segHasHerestring: boolean; readonly segLastHereIdx: number; readonly segStart: number;
  readonly herestrWordEnd: number; readonly herestrGluedActive: boolean;
  readonly evalParts: string[] | null; readonly gluedNestedOpen: boolean; parenDepth: number;
}

export interface SpanScanCtx {
  readonly body: string; readonly sanitizedOnly: boolean; readonly isPwsh: boolean; readonly hasHerestring: boolean;
  readonly sanitizedParts: string[]; dbParts: string[] | null;
  segTokens: string[]; segEndsWithWs: boolean; segActive: boolean;
  segCmdIdx: number; segHeadBase: string; segIsEval: boolean; segIsPmCall: boolean;
  segHasHerestring: boolean; segLastHereIdx: number; segStart: number;
  herestrWordEnd: number; herestrGluedActive: boolean; gluedNestedOpen: boolean; last: number;
  evalParts: string[] | null; preHereCache: Map<number, PreHereCacheEntry> | null;
  readonly nestedBodies: string[]; pwshNested: Set<number> | null; readonly substStack: SubstFrame[];
}

export function snapshotSubstFrame(ctx: SpanScanCtx): SubstFrame {
  return {
    segTokens: ctx.segTokens, segEndsWithWs: ctx.segEndsWithWs, segActive: ctx.segActive,
    segCmdIdx: ctx.segCmdIdx, segHeadBase: ctx.segHeadBase, segIsEval: ctx.segIsEval, segIsPmCall: ctx.segIsPmCall,
    segHasHerestring: ctx.segHasHerestring, segLastHereIdx: ctx.segLastHereIdx, segStart: ctx.segStart,
    herestrWordEnd: ctx.herestrWordEnd, herestrGluedActive: ctx.herestrGluedActive,
    evalParts: ctx.evalParts, gluedNestedOpen: ctx.gluedNestedOpen, parenDepth: 0,
  };
}

export function restoreSubstFrame(ctx: SpanScanCtx, f: SubstFrame): void {
  ctx.segTokens = f.segTokens; ctx.segEndsWithWs = f.segEndsWithWs; ctx.segActive = f.segActive;
  ctx.segCmdIdx = f.segCmdIdx; ctx.segHeadBase = f.segHeadBase; ctx.segIsEval = f.segIsEval; ctx.segIsPmCall = f.segIsPmCall;
  ctx.segHasHerestring = f.segHasHerestring; ctx.segLastHereIdx = f.segLastHereIdx; ctx.segStart = f.segStart;
  ctx.herestrWordEnd = f.herestrWordEnd; ctx.herestrGluedActive = f.herestrGluedActive;
  ctx.evalParts = f.evalParts; ctx.gluedNestedOpen = f.gluedNestedOpen;
}

export {
  decodeAnsiCString,
  extractDoubleQuotedCommandSubstitutions,
  findDoubleQuotedEndWithSubst,
  findDoubleQuotedParamSubstEnd,
  findDoubleQuotedParenSubstEnd,
  normalizePosixParamExpansions,
  stripPosixLineContinuations,
  stripPwshLineContinuations,
  tokenizeShellSegment,
  unescapeDoubleQuotedInner,
};

const POSIX_SCAN_SPAN_OPTS = { includeHashComments: true, includeSlashComments: false, includeRegexLiterals: false, noSingleQuoteEscape: true, allowMultilineQuotes: true, respectOpenQuoteEscapes: true, ansiCSingleQuoteEscapes: true, pwshQuoteMode: false, findSubstDoubleQuoteEnd: (s: string, o: number) => findDoubleQuotedEndWithSubst(s, o, false) } as const;
const PWSH_SCAN_SPAN_OPTS = { includeHashComments: true, includeSlashComments: false, includeRegexLiterals: false, noSingleQuoteEscape: true, allowMultilineQuotes: true, respectOpenQuoteEscapes: true, ansiCSingleQuoteEscapes: false, pwshQuoteMode: true, findSubstDoubleQuoteEnd: (s: string, o: number) => findDoubleQuotedEndWithSubst(s, o, true) } as const;

function mergeHeredocSpans(base: readonly QuoteSpan[], heredocs: readonly { start: number; end: number }[]): CodeSpan[] {
  const out: CodeSpan[] = [];
  let bi = 0;
  let hi = 0;
  while (bi < base.length && hi < heredocs.length) {
    const b = base[bi];
    const h = heredocs[hi];
    if (b === undefined || h === undefined) break;
    if (b.start <= h.start) { out.push(b); bi++; }
    else { out.push({ start: h.start, end: h.end, isHeredoc: true }); hi++; }
  }
  while (bi < base.length) { const b = base[bi++]; if (b !== undefined) out.push(b); }
  while (hi < heredocs.length) { const h = heredocs[hi++]; if (h !== undefined) out.push({ start: h.start, end: h.end, isHeredoc: true }); }
  return out;
}

export function collectUnquotedHeredocSubsts(body: string): string[] {
  if (!body.includes('<<')) return [];
  const heredocs = scanPosixHeredocSpans(body);
  if (heredocs.length === 0) return [];
  const out: string[] = [];
  for (const hd of heredocs) {
    if (hd.quoted) continue;
    const slice = body.slice(hd.start, hd.bodyEnd);
    if (slice.includes('$(') || slice.includes('`')) {
      out.push(...extractDoubleQuotedCommandSubstitutions(slice, false));
    }
  }
  return out;
}

/** [INTENT]: Compute or repair non-code quote/comment/heredoc spans for shell body scanning in a single pass. */
export function resolveShellBodySpans(
  body: string,
  isPwsh: boolean,
  precomputedSpans?: readonly CodeSpan[],
): readonly CodeSpan[] {
  const spanOpts = isPwsh ? PWSH_SCAN_SPAN_OPTS : POSIX_SCAN_SPAN_OPTS;
  if (precomputedSpans !== undefined) {
    return repairDoubleQuotedSubstSpans(body, precomputedSpans, isPwsh, (slice) => buildNonCodeSpans(slice, spanOpts));
  }
  if (!isPwsh && body.includes('<<')) {
    const heredocs = scanPosixHeredocSpans(body);
    if (heredocs.length > 0) {
      let masked = '';
      let last = 0;
      for (const hd of heredocs) {
        masked += `${body.slice(last, hd.start)}${' '.repeat(hd.end - hd.start)}`;
        last = hd.end;
      }
      masked += body.slice(last);
      return mergeHeredocSpans(buildNonCodeSpans(masked, spanOpts), heredocs);
    }
  }
  return buildNonCodeSpans(body, spanOpts);
}

export interface QuoteSpan {
  readonly start: number;
  readonly end: number;
}

interface SubstCursor {
  paren: number;
  brace: number;
  bt: number;
}

function hasDoubleQuotedSubstTriggerBounded(text: string, start: number, end: number, isPwsh: boolean, cur: SubstCursor): boolean {
  if (cur.paren < start) {
    const p = text.indexOf('$(', start);
    cur.paren = p === -1 ? Infinity : p;
  }
  if (cur.paren + 1 < end) return true;
  if (isPwsh) return false;
  if (cur.brace < start) {
    const b = text.indexOf('${', start);
    cur.brace = b === -1 ? Infinity : b;
  }
  if (cur.brace + 1 < end) return true;
  if (cur.bt < start) {
    const t = text.indexOf('`', start);
    cur.bt = t === -1 ? Infinity : t;
  }
  return cur.bt < end;
}

function findMatchingClosingSpanIdx(
  body: string,
  curSpans: readonly QuoteSpan[],
  startIdx: number,
  offset: number,
  trueEnd: number,
  isPwsh: boolean,
): number {
  for (let j = startIdx + 1; j < curSpans.length; j++) {
    const s = curSpans[j];
    if (s === undefined) return -1;
    const sEnd = s.end + offset;
    if (sEnd < trueEnd) continue;
    if (sEnd > trueEnd) return -1;
    const sStart = s.start + offset;
    return body[sStart] === '"' && (!isPwsh || body[trueEnd] !== '"') ? j : -1;
  }
  return -1;
}

/** [INTENT]: Merge double-quoted spans split prematurely when inner $(...), ${...}, or `...` contains nested quotes. */
export function repairDoubleQuotedSubstSpans(
  body: string,
  spans: readonly QuoteSpan[],
  isPwsh: boolean,
  buildTail: (slice: string) => readonly QuoteSpan[],
): readonly QuoteSpan[] {
  const cur: SubstCursor = { paren: -1, brace: -1, bt: -1 };
  if (spans.length === 0 || !hasDoubleQuotedSubstTriggerBounded(body, 0, body.length, isPwsh, cur)) return spans;
  let curSpans = spans;
  let offset = 0;
  let out: QuoteSpan[] | null = null;
  for (let idx = 0; idx < curSpans.length;) {
    const rawSpan = curSpans[idx];
    if (rawSpan === undefined) break;
    const start = rawSpan.start + offset;
    const end = rawSpan.end + offset;
    if (body[start] === '"' && hasDoubleQuotedSubstTriggerBounded(body, start + 1, end, isPwsh, cur)) {
      const trueEnd = findDoubleQuotedEndWithSubst(body, start, isPwsh);
      if (trueEnd > end) {
        out ??= spans.slice(0, idx);
        out.push({ start, end: trueEnd });
        if (trueEnd >= body.length) break;
        const reuseIdx = findMatchingClosingSpanIdx(body, curSpans, idx, offset, trueEnd, isPwsh);
        if (reuseIdx !== -1) {
          idx = reuseIdx + 1;
          continue;
        }
        offset = trueEnd;
        curSpans = buildTail(body.slice(trueEnd));
        idx = 0;
        continue;
      }
    }
    if (out !== null) out.push({ start, end });
    idx++;
  }
  return out ?? spans;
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

export function scanGluedHerestringTail(
  segTail: string,
  startOffset = 0,
): { decodedTail: string; rest: string; restStart: number; firstSpanEnd: number } {
  return scanGluedHerestringTailBase(segTail, {
    findDqEnd: (s, openIdx) => findDoubleQuotedEndWithSubst(s, openIdx, false),
    findBacktickEnd: findDoubleQuotedBacktickEnd,
    findParamEnd: (s, start) => findDoubleQuotedParamSubstEnd(s, start, 0, false),
    findParenEnd: (s, start) => findDoubleQuotedParenSubstEnd(s, start, 0, false),
  }, startOffset);
}

export function splitUnquotedShellSegments(text: string): string[] {
  const segments: string[] = [];
  splitShellSegmentsInto(text, segments, 0);
  return segments;
}
