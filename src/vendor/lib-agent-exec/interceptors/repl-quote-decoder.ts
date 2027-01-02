// @ts-nocheck
import { buildNonCodeSpans } from '../quote-spans.js';
import { normalizePosixParamExpansions } from '../shell-ir/shell-parser.js';
import { scanPosixHeredocSpans, stripPosixLineContinuations, stripPwshLineContinuations } from '../shell-ir/shell-heredoc.js';
export type HeredocSpan = ReturnType<typeof scanPosixHeredocSpans>[number];
import {
  type CaseFrame,
  decodeAnsiCString,
  decodePwshDoubleQuotedInner,
  extractDoubleQuotedCommandSubstitutions,
  findDoubleQuotedBacktickEnd,
  findDoubleQuotedEndWithSubst,
  findDoubleQuotedParamSubstEnd,
  findDoubleQuotedParenSubstEnd,
  stepSubstCaseChar,
  unescapeDoubleQuotedInner,
} from '../shell-ir/shell-subst.js';
import { PM_WRAPPER_BASES } from '../argv/tool-specs.js';
import { isPosixShellHeredocHeader, scanGluedHerestringTail as scanGluedHerestringTailBase, splitUnquotedShellSegments, tokenizeShellSegment } from './repl-ansi-c-decoder.js';
import type { PreHereCacheEntry } from './repl-runtime-parsers.js';

export type CodeSpan = { start: number; end: number; isHeredoc?: boolean };

export interface SubstFrame {
  readonly segTokens: string[];
  readonly segEndsWithWs: boolean; readonly segActive: boolean;
  readonly segCmdIdx: number; readonly segHeadBase: string;
  readonly segIsEval: boolean; readonly segIsPmCall: boolean; readonly segIsEnvSplit: boolean;
  readonly segHasHerestring: boolean; readonly segLastHereIdx: number; readonly segStart: number;
  readonly herestrWordEnd: number; readonly herestrGluedActive: boolean;
  readonly evalParts: string[] | null; readonly gluedNestedOpen: boolean; readonly gluedNestedIdx: number;
  parenDepth: number; atCmdStart: boolean; caseStack: CaseFrame[] | null;
}

export interface SpanScanCtx {
  readonly body: string; readonly sanitizedOnly: boolean; readonly isPwsh: boolean; readonly hasHerestring: boolean;
  readonly sanitizedParts: string[]; dbParts: string[] | null;
  segTokens: string[]; segEndsWithWs: boolean; segActive: boolean;
  segCmdIdx: number; segHeadBase: string; segIsEval: boolean; segIsPmCall: boolean; segIsEnvSplit: boolean;
  segHasHerestring: boolean; segLastHereIdx: number; segStart: number;
  herestrWordEnd: number; herestrGluedActive: boolean; gluedNestedOpen: boolean; gluedNestedIdx: number; last: number;
  evalParts: string[] | null; preHereCache: Map<number, PreHereCacheEntry> | null;
  readonly nestedBodies: string[]; pwshNested: Set<number> | null; readonly substStack: SubstFrame[];
}

export function resetSpanSegmentState(ctx: SpanScanCtx): void {
  ctx.segTokens.length = 0; ctx.segEndsWithWs = true; ctx.segActive = true; ctx.segCmdIdx = -1;
  ctx.segHeadBase = ''; ctx.segIsEval = false; ctx.segIsPmCall = false; ctx.segIsEnvSplit = false;
  ctx.segHasHerestring = false; ctx.segLastHereIdx = -1;
  ctx.herestrWordEnd = -1; ctx.herestrGluedActive = false;
}

export function pushDoubleQuotedSubsts(ctx: SpanScanCtx, rawInner: string): void {
  for (const sub of extractDoubleQuotedCommandSubstitutions(rawInner, ctx.isPwsh)) {
    if (ctx.isPwsh) (ctx.pwshNested ??= new Set()).add(ctx.nestedBodies.length);
    ctx.nestedBodies.push(sub);
  }
}

export function advanceSubstFrameAfterSpan(ctx: SpanScanCtx): void {
  if (ctx.isPwsh || ctx.substStack.length === 0) return;
  const topFrame = ctx.substStack[ctx.substStack.length - 1];
  if (topFrame === undefined) return;
  const topCase = topFrame.caseStack !== null ? topFrame.caseStack[topFrame.caseStack.length - 1] : undefined;
  if (topCase !== undefined && topCase.depth === topFrame.parenDepth + 1 && topCase.state === 'header-init') {
    topCase.state = 'header-sub';
  }
  topFrame.atCmdStart = false;
}

export function snapshotSubstFrame(ctx: SpanScanCtx): SubstFrame {
  return {
    segTokens: ctx.segTokens, segEndsWithWs: ctx.segEndsWithWs, segActive: ctx.segActive,
    segCmdIdx: ctx.segCmdIdx, segHeadBase: ctx.segHeadBase, segIsEval: ctx.segIsEval, segIsPmCall: ctx.segIsPmCall, segIsEnvSplit: ctx.segIsEnvSplit,
    segHasHerestring: ctx.segHasHerestring, segLastHereIdx: ctx.segLastHereIdx, segStart: ctx.segStart,
    herestrWordEnd: ctx.herestrWordEnd, herestrGluedActive: ctx.herestrGluedActive,
    evalParts: ctx.evalParts, gluedNestedOpen: ctx.gluedNestedOpen, gluedNestedIdx: ctx.gluedNestedIdx, parenDepth: 0, atCmdStart: true, caseStack: null,
  };
}

export function restoreSubstFrame(ctx: SpanScanCtx, f: SubstFrame): void {
  ctx.segTokens = f.segTokens; ctx.segEndsWithWs = f.segEndsWithWs; ctx.segActive = f.segActive;
  ctx.segCmdIdx = f.segCmdIdx; ctx.segHeadBase = f.segHeadBase; ctx.segIsEval = f.segIsEval; ctx.segIsPmCall = f.segIsPmCall; ctx.segIsEnvSplit = f.segIsEnvSplit;
  ctx.segHasHerestring = f.segHasHerestring; ctx.segLastHereIdx = f.segLastHereIdx; ctx.segStart = f.segStart;
  ctx.herestrWordEnd = f.herestrWordEnd; ctx.herestrGluedActive = f.herestrGluedActive;
  ctx.evalParts = f.evalParts; ctx.gluedNestedOpen = f.gluedNestedOpen; ctx.gluedNestedIdx = f.gluedNestedIdx;
}

export function pushSubstFrame(ctx: SpanScanCtx, resetSegState: () => void): void {
  advanceSubstFrameAfterSpan(ctx);
  ctx.substStack.push(snapshotSubstFrame(ctx));
  ctx.segTokens = [];
  resetSegState();
  ctx.evalParts = null;
  ctx.gluedNestedOpen = false;
  ctx.gluedNestedIdx = -1;
}

export function unwindSubstStackAtEof(
  ctx: SpanScanCtx,
  rest: string,
  resetSegState: () => void,
  flushFrame: (tail: string) => void,
): string {
  let cursor = 0;
  let tailStart = 0;
  for (let k = 0; k < rest.length && ctx.substStack.length > 0; k++) {
    const ch = rest.charAt(k);
    if (ch === (ctx.isPwsh ? '`' : '\\')) { k++; continue; }
    if (!ctx.isPwsh && ch === '$' && rest[k + 1] === '{') {
      advanceSubstFrameAfterSpan(ctx);
      k = findDoubleQuotedParamSubstEnd(rest, k + 2, 0, false);
      continue;
    }
    if ((ch === '$' || (!ctx.isPwsh && (ch === '<' || ch === '>'))) && rest[k + 1] === '(') {
      pushSubstFrame(ctx, resetSegState);
      cursor = k + 2;
      tailStart = cursor;
      k++;
      continue;
    }
    const top = ctx.substStack[ctx.substStack.length - 1];
    if (top === undefined) break;
    if (!ctx.isPwsh) {
      const step = stepSubstCaseChar(rest, tailStart, k, top);
      if (step.action === 'close') {
        flushFrame(k > cursor ? rest.slice(cursor, k) : '');
        const popped = ctx.substStack.pop();
        if (popped !== undefined) restoreSubstFrame(ctx, popped);
        cursor = k + 1;
        tailStart = k + 1;
        continue;
      }
      if (step.nextIdx !== undefined) k = step.nextIdx;
      continue;
    }
    if (ch === '(') { top.parenDepth++; continue; }
    if (ch !== ')') continue;
    if (top.parenDepth > 0) { top.parenDepth--; continue; }
    flushFrame(k > cursor ? rest.slice(cursor, k) : '');
    const popped = ctx.substStack.pop();
    if (popped !== undefined) restoreSubstFrame(ctx, popped);
    cursor = k + 1;
    tailStart = k + 1;
  }
  while (ctx.substStack.length > 0) {
    flushFrame('');
    const popped = ctx.substStack.pop();
    if (popped !== undefined) restoreSubstFrame(ctx, popped);
  }
  return rest.slice(tailStart);
}

const ENV_NESTED_DELIMS: ReadonlySet<string> = new Set([';', '\n', '&', '|', '{', '}', '(', ')', '`']);

/** [INTENT]: Concatenate glued plain-text suffixes after a nested shell quote span (`'v'im`, `'v'i'm'`). */
export function glueTrailingNestedText(chunk: string, nestedBodies: string[], targetIdx = nestedBodies.length - 1): boolean {
  if (targetIdx < 0 || targetIdx >= nestedBodies.length) return false;
  if (chunk.length === 0) return true;
  let k = 0;
  while (k < chunk.length) {
    const ch = chunk.charAt(k);
    const code = chunk.charCodeAt(k);
    if (code === 32 || code === 9 || code === 10 || code === 13 || code === 11 || code === 12 || ENV_NESTED_DELIMS.has(ch)) break;
    k++;
  }
  if (k > 0) nestedBodies[targetIdx] += chunk.slice(0, k);
  return k === chunk.length;
}

export function decodeShellQuoteSpan(quote: string, isAnsiC: boolean, rawInner: string, isPwsh = false): string {
  if (isPwsh) {
    return quote === "'" ? rawInner.replaceAll("''", "'") : (quote === '"' ? decodePwshDoubleQuotedInner(rawInner) : rawInner);
  }
  return isAnsiC ? decodeAnsiCString(rawInner) : (quote === '"' ? unescapeDoubleQuotedInner(rawInner) : rawInner);
}

export function appendEvalPart(evalParts: string[] | null, text: string, fallbackPrefix: string): string[] {
  const parts = evalParts ?? [fallbackPrefix];
  parts.push(text);
  return parts;
}

export function flushEvalParts(evalParts: string[] | null, tail: string, nestedBodies: string[]): null {
  if (evalParts !== null) {
    if (tail.length > 0) evalParts.push(tail);
    const joined = evalParts.join('').trim();
    if (joined.length > 0) nestedBodies.push(joined);
  }
  return null;
}

export const PM_CALL_PREFIX_RE = /(?:^|\s)(?:--call=?|-[a-bd-oq-zABDEGHIJKLMNOPQRSTUVWXYZ]*c=?)\s*$/;
export const PM_DOUBLE_DASH_RE = /(?:^|\s)--(?:\s|$)/;
const PM_CALL_TAIL_RE = /(?:^|\s)(?:--call(?:=|\s+)|-[a-bd-oq-zABDEGHIJKLMNOPQRSTUVWXYZ]*c(?:=|\s+))/g;

export function rewritePmEvalTail(tail: string): { text: string; sawDoubleDash: boolean } {
  const dd = PM_DOUBLE_DASH_RE.exec(tail);
  if (dd === null) return { text: tail.replace(PM_CALL_TAIL_RE, '; '), sawDoubleDash: false };
  return { text: `${tail.slice(0, dd.index).replace(PM_CALL_TAIL_RE, '; ')}${tail.slice(dd.index)}`, sawDoubleDash: true };
}

export function flushPendingNested(
  evalParts: string[] | null,
  gluedNestedOpen: boolean,
  tail: string,
  nestedBodies: string[],
  allowKeepGlued: boolean,
  gluedNestedIdx = nestedBodies.length - 1,
): { evalParts: string[] | null; gluedNestedOpen: boolean; gluedNestedIdx: number } {
  if (evalParts !== null) return { evalParts: flushEvalParts(evalParts, tail, nestedBodies), gluedNestedOpen: false, gluedNestedIdx: -1 };
  const nextGlued = gluedNestedOpen && glueTrailingNestedText(tail, nestedBodies, gluedNestedIdx) && allowKeepGlued;
  return { evalParts: null, gluedNestedOpen: nextGlued, gluedNestedIdx: nextGlued ? gluedNestedIdx : -1 };
}

export function resolveGluedSpanPrefix(
  segTokens: readonly string[],
  segCmdIdx: number,
  segHeadBase: string,
  isNestedPrefix: (toks: readonly string[], cmdIdx: number) => boolean,
  extractHerePrefix: () => string | null,
): string | null {
  const lastSegTok = segTokens[segTokens.length - 1] ?? '';
  if (PM_WRAPPER_BASES.has(segHeadBase) && lastSegTok.startsWith('-') && !segTokens.slice(Math.max(0, segCmdIdx) + 1, -1).includes('--')) {
    return null;
  }
  if (segTokens.length >= 2 && isNestedPrefix(segTokens.slice(0, -1), -1)) return lastSegTok;
  return extractHerePrefix();
}

export {
  decodeAnsiCString,
  decodePwshDoubleQuotedInner,
  extractDoubleQuotedCommandSubstitutions,
  findDoubleQuotedEndWithSubst,
  findDoubleQuotedParamSubstEnd,
  findDoubleQuotedParenSubstEnd,
  normalizePosixParamExpansions,
  splitUnquotedShellSegments,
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

export function collectUnquotedHeredocSubsts(body: string, precomputedHeredocs?: readonly HeredocSpan[]): string[] {
  if (!body.includes('<<')) return [];
  const heredocs = precomputedHeredocs ?? scanPosixHeredocSpans(body);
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

/** [INTENT]: Extract POSIX heredoc bodies fed directly to a shell without `-c` (e.g. `bash <<'EOF'`). */
export function collectShellHeredocBodies(body: string, precomputedHeredocs?: readonly HeredocSpan[]): string[] {
  if (!body.includes('<<')) return [];
  const heredocs = precomputedHeredocs ?? scanPosixHeredocSpans(body);
  if (heredocs.length === 0) return [];
  const out: string[] = [];
  for (const hd of heredocs) {
    const lineStart = body.lastIndexOf('\n', Math.max(0, hd.start - 2));
    const header = body.slice(lineStart === -1 ? 0 : lineStart + 1, hd.start);
    if (isPosixShellHeredocHeader(header)) {
      const text = body.slice(hd.start, hd.bodyEnd).trim();
      if (text.length > 0) out.push(text);
    }
  }
  return out;
}

/** [SIDE-EFFECT]: Computes or repairs non-code quote/comment/heredoc spans in one pass, populating `outHeredocs.value` only when `precomputedSpans` is omitted and `!isPwsh && body.includes('<<')`. */
export function resolveShellBodySpans(
  body: string,
  isPwsh: boolean,
  precomputedSpans?: readonly CodeSpan[],
  outHeredocs?: { value: readonly HeredocSpan[] | undefined },
): readonly CodeSpan[] {
  const spanOpts = isPwsh ? PWSH_SCAN_SPAN_OPTS : POSIX_SCAN_SPAN_OPTS;
  if (precomputedSpans !== undefined) {
    return repairDoubleQuotedSubstSpans(body, precomputedSpans, isPwsh, (slice) => buildNonCodeSpans(slice, spanOpts));
  }
  if (!isPwsh && body.includes('<<')) {
    const heredocs = scanPosixHeredocSpans(body);
    if (outHeredocs !== undefined) outHeredocs.value = heredocs;
    if (heredocs.length > 0) {
      const parts: string[] = [];
      let last = 0;
      for (const hd of heredocs) {
        if (hd.start > last) parts.push(body.slice(last, hd.start));
        parts.push(' '.repeat(hd.end - hd.start));
        last = hd.end;
      }
      if (last < body.length) parts.push(body.slice(last));
      return mergeHeredocSpans(buildNonCodeSpans(parts.join(''), spanOpts), heredocs);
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
