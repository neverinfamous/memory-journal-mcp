// @ts-nocheck
import type { ShellProgramIR } from '../shell-ir/shell-parser.js';
import { tokenizeEnvSplitString } from '../wsl-env-sanitizer.js';
import { guardContainerCommandsInShellBody } from './docker-interceptor.js';
import { guardFindCommandsInShellBody } from './find-interceptor.js';
import {
  PM_WRAPPER_BASE_SET, POSIX_SHELL_EXT_RE,
  extractDockerContainerBody, extractRawScriptBody, extractRawScriptBodyWithMeta, isDirectPmCallPrefix, isHeadWrapperOrGluedQuote, isNestedPosixShellCPrefixTokens,
} from './repl-body-extractors.js';
import { findInteractiveOrInspectInBody, findTriggeredShellBodyRule } from './repl-command-evaluators.js';
import { type BodyInvocation, createBodyInvocationMemo, createBodyIrMemo } from './repl-shell-wrapper-peeler.js';
import {
  REPL_BASE_SET, REPL_FAST_REGEX, SHELL_BODY_BLOCK_RULES, TUI_FAST_REGEX, WATCH_AND_SHELL_FAST_RE,
  appendSegmentChunk, extractSshBodiesFromShellBody, findBlockedTuiAndReplInBody, findBlockedTuiOrReplInBody,
  PM_WATCH_FAST_RE, findInteractiveDbOrSshInBody, findPmWrappedWatchInBody, findUnwrappedBodyCmdIndex, isAsciiWs,
  isEnvSplitCommandPrefix, stripLeadingParamFallback, wrapperBase,
} from './repl-tui-constants.js';
import { type PreHereCacheEntry, collectUnquotedHerestringBodies, extractGluedHerestringPrefix, extractPreCmdHerestringBody, normalizePosixParamExpansions, slicePreHereRawPrefix, stripPwshBacktickEscapes, stripPwshNonDelimBacktickEscapes } from './repl-runtime-parsers.js';
import { resolveShellBodySpans, stripPosixLineContinuations, stripPwshLineContinuations } from './repl-quote-decoder.js';
import {
  PM_CALL_PREFIX_RE, PM_DOUBLE_DASH_RE, appendEvalPart, decodeAnsiCString, decodeShellQuoteSpan, extractDoubleQuotedCommandSubstitutions, flushPendingNested, isQuotedFlagHeadCmd, isUnescapedDollarSuffix, makeSpaces, quoteArgvToken, readTrailingShellWord, rewritePmEvalTail, scanLastPlainSegmentDelim, segmentHasEvalWrapper, shouldUnwrapQuotedFlagOrSubcmd, unwrapSegmentPrefixes,
} from './repl-shell-quote-utils.js';
import { guardShellBodySearchExecFlags } from './system-eval-aliases.js';
import { getCachedPayloadShellIr, isEvalSearchExecChecked, isKnownNonShellPayload, isNonShellCodeBody, readCachedScriptFile, resolvePayloadInterpAndExt } from './system-shell-routing.js';
import { compactConsumedSegPrefix, hasCmdAttachedSwitchCandidate, shouldCoalesceArgGlue, shouldDeactivateNonSubshellTail } from './repl-tail-deactivation.js';
import type { ExecutionContext } from './types.js';
import { getAgentExecReadmeUrl } from './utils.js';

export { extractRawScriptBody };

const EMPTY_NUM_SET: ReadonlySet<number> = new Set();

function normalizePmEvalTail(ctx: SpanScanCtx, tail: string): string {
  if (ctx.evalParts === null || !ctx.segIsPmCall) return tail;
  const res = rewritePmEvalTail(tail);
  if (res.sawDoubleDash) ctx.segIsPmCall = false;
  return res.text;
}

const PWSH_LAST_TOK_RE = /^(?:pwsh|powershell)(?:\.exe)?$/i;
type CodeSpan = { start: number; end: number };

interface SubstFrame {
  readonly segTokens: string[];
  readonly segEndsWithWs: boolean; readonly segActive: boolean;
  readonly segCmdIdx: number; readonly segHeadBase: string;
  readonly segIsEval: boolean; readonly segIsPmCall: boolean;
  readonly segHasHerestring: boolean; readonly segLastHereIdx: number; readonly segStart: number;
  readonly herestrWordEnd: number; readonly herestrGluedActive: boolean;
  readonly evalParts: string[] | null; readonly gluedNestedOpen: boolean; parenDepth: number;
}

interface SpanScanCtx {
  readonly body: string; readonly sanitizedOnly: boolean; readonly isPwsh: boolean; readonly hasHerestring: boolean;
  readonly sanitizedParts: string[]; dbParts: string[] | null;
  segTokens: string[]; segEndsWithWs: boolean; segActive: boolean;
  segCmdIdx: number; segHeadBase: string; segIsEval: boolean; segIsPmCall: boolean;
  segHasHerestring: boolean; segLastHereIdx: number; segStart: number;
  herestrWordEnd: number; herestrGluedActive: boolean; gluedNestedOpen: boolean; last: number;
  evalParts: string[] | null; preHereCache: Map<number, PreHereCacheEntry> | null;
  readonly nestedBodies: string[]; pwshNested: Set<number> | null; readonly substStack: SubstFrame[];
}

function resetSpanSegmentState(ctx: SpanScanCtx): void {
  ctx.segTokens.length = 0; ctx.segEndsWithWs = true; ctx.segActive = true; ctx.segCmdIdx = -1;
  ctx.segHeadBase = ''; ctx.segIsEval = false; ctx.segIsPmCall = false; ctx.segHasHerestring = false; ctx.segLastHereIdx = -1;
  ctx.herestrWordEnd = -1; ctx.herestrGluedActive = false;
}

function trackSpanSegment(ctx: SpanScanCtx, chunk: string): void {
  const wasActive = ctx.segActive;
  const res = appendSegmentChunk(chunk, ctx.segTokens, ctx.segEndsWithWs, ctx.segActive);
  ctx.segEndsWithWs = res.endsWithWs;
  ctx.segActive = res.active;
  ctx.segCmdIdx = res.cmdIdx;
  if (res.cmdIdx >= 0 && res.cmdIdx < ctx.segTokens.length) {
    const rawCmdTok = ctx.segTokens[res.cmdIdx] ?? '';
    ctx.segHeadBase = wrapperBase(stripLeadingParamFallback(rawCmdTok)).replace(/\.(?:exe|cmd|bat)$/i, '');
  }
  if (wasActive && !ctx.segIsEval) ctx.segIsEval = segmentHasEvalWrapper(ctx.segTokens, res.cmdIdx);
  if (ctx.segActive) compactConsumedSegPrefix(ctx.segHeadBase, ctx.segTokens, ctx.segCmdIdx);
}

function pushDoubleQuotedSubsts(ctx: SpanScanCtx, rawInner: string): void {
  for (const sub of extractDoubleQuotedCommandSubstitutions(rawInner, ctx.isPwsh)) {
    if (ctx.isPwsh) (ctx.pwshNested ??= new Set()).add(ctx.nestedBodies.length);
    ctx.nestedBodies.push(sub);
  }
}

function emitNestedSpanMatch(
  ctx: SpanScanCtx, quote: string, isAnsiC: boolean, rawInner: string,
  effStart: number, blank: string, gluedPrefix: string | null, preHereBody: string | null,
): void {
  if (!ctx.sanitizedOnly) {
    if (quote === '"' && (rawInner.includes('$(') || (!ctx.isPwsh && rawInner.includes('`')))) pushDoubleQuotedSubsts(ctx, rawInner);
    if (preHereBody !== null) {
      ctx.nestedBodies.push(preHereBody);
      const lastTok = ctx.segTokens[ctx.segTokens.length - 1] ?? '';
      if (lastTok.includes('<<<')) ctx.segTokens.pop();
      else if (ctx.segTokens.length >= 2 && (ctx.segTokens[ctx.segTokens.length - 2]?.endsWith('<<<') ?? false)) ctx.segTokens.length -= 2;
      if (ctx.segTokens.length === 0) { ctx.segHeadBase = ''; ctx.segCmdIdx = -1; }
      ctx.segHasHerestring = false; ctx.segLastHereIdx = -1;
    } else if (ctx.segHeadBase === 'ssh' || PM_WRAPPER_BASE_SET.has(ctx.segHeadBase)) {
      ctx.segIsPmCall = isDirectPmCallPrefix(ctx.segHeadBase, ctx.segTokens, ctx.segCmdIdx);
      ctx.evalParts = [`${gluedPrefix ?? ''}${decodeShellQuoteSpan(quote, isAnsiC, rawInner)}`];
    } else {
      if (ctx.segHeadBase === 'pwsh' || ctx.segHeadBase === 'powershell') (ctx.pwshNested ??= new Set()).add(ctx.nestedBodies.length);
      const decodedInner = decodeShellQuoteSpan(quote, isAnsiC, rawInner);
      const isEnvSplit = gluedPrefix === null && isEnvSplitCommandPrefix(ctx.segTokens, ctx.segTokens[ctx.segTokens.length - 1]);
      const envBody = decodedInner.includes('\\') ? tokenizeEnvSplitString(decodedInner).map(quoteArgvToken).join(' ') : decodedInner;
      ctx.nestedBodies.push(isEnvSplit ? `env ${envBody}` : `${gluedPrefix ?? ''}${decodedInner}`);
      ctx.gluedNestedOpen = true;
    }
    ctx.dbParts ??= ctx.sanitizedParts.slice();
    const prevChar = effStart > 0 ? ctx.body[effStart - 1] : undefined;
    const glue = prevChar !== undefined && !isAsciiWs(ctx.body.charCodeAt(effStart - 1)) ? '__arg__' : ' __arg__ ';
    ctx.dbParts.push(glue);
    if (preHereBody === null && ctx.evalParts === null) {
      if (ctx.segActive && !shouldCoalesceArgGlue(ctx.segTokens, ctx.segEndsWithWs, glue)) trackSpanSegment(ctx, glue);
      if (ctx.segActive && shouldDeactivateNonSubshellTail(ctx.segHeadBase, ctx.segTokens, ctx.segCmdIdx)) ctx.segActive = false;
    }
  }
  ctx.sanitizedParts.push(blank);
  ctx.segEndsWithWs = true;
}

function emitPlainQuotedSpan(
  ctx: SpanScanCtx, span: CodeSpan, quote: string, isSingleOrDouble: boolean,
  rawInner: string, candInner: string, effStart: number, blank?: string,
): void {
  const curGluedTok = !ctx.segEndsWithWs && ctx.segTokens.length > 0 ? (ctx.segTokens[ctx.segTokens.length - 1] ?? '') : '';
  const hasTrailingDelim = span.end >= ctx.body.length || isAsciiWs(ctx.body.charCodeAt(span.end));
  const canUnwrap = isSingleOrDouble
    && !candInner.includes('\n')
    && !candInner.includes('\r')
    && (
      (ctx.segActive && curGluedTok.length <= 256 && isHeadWrapperOrGluedQuote(ctx.segTokens, ctx.segEndsWithWs, ctx.segCmdIdx))
      || ((ctx.segActive || isQuotedFlagHeadCmd(ctx.segHeadBase))
        && !candInner.includes(' ')
        && !candInner.includes('\t')
        && curGluedTok.length + candInner.length <= 64
        && (hasTrailingDelim || curGluedTok.length > 0 || candInner.length === 0 || candInner.startsWith('-') || candInner.startsWith('+') || candInner.length <= 7)
        && shouldUnwrapQuotedFlagOrSubcmd(
          ctx.segActive,
          ctx.segHeadBase,
          candInner,
          curGluedTok,
          hasTrailingDelim ? '' : readTrailingShellWord(ctx.body, span.end),
        ))
    );
  const inUnclosedParam = curGluedTok.lastIndexOf('${') > curGluedTok.lastIndexOf('}');
  if (canUnwrap) {
    if (!ctx.sanitizedOnly && quote === '"' && (rawInner.includes('$(') || rawInner.includes('`'))) pushDoubleQuotedSubsts(ctx, rawInner);
    const lead = !ctx.segEndsWithWs && ctx.segTokens.length > 0 ? '' : ' ';
    const nextChar = span.end < ctx.body.length ? ctx.body[span.end] : undefined;
    const inParamExp = nextChar === '}' && inUnclosedParam;
    const gluedAfter = inParamExp || (nextChar !== undefined && !isAsciiWs(ctx.body.charCodeAt(span.end)) && !';\n&|{}()`'.includes(nextChar));
    const rawWord = candInner.length > 0 ? candInner.replace(/[ \t]+/g, '_') : (lead === ' ' && !gluedAfter ? '__empty__' : '');
    const safeWord = inUnclosedParam ? rawWord.replace(/[{}]/g, '\\$&') : rawWord;
    const unwrapped = `${lead}${safeWord}${gluedAfter ? '' : ' '}`;
    ctx.sanitizedParts.push(unwrapped);
    ctx.dbParts?.push(unwrapped);
    trackSpanSegment(ctx, unwrapped);
    return;
  }
  if (quote === '`' && rawInner.trim().length === 0) {
    const prevChar = effStart > 0 ? ctx.body[effStart - 1] : undefined;
    const nextChar = span.end < ctx.body.length ? ctx.body[span.end] : undefined;
    const gluedPrev = prevChar !== undefined && !isAsciiWs(ctx.body.charCodeAt(effStart - 1)) && !';\n&|{}()`'.includes(prevChar);
    const gluedNext = nextChar !== undefined && !isAsciiWs(ctx.body.charCodeAt(span.end)) && !';\n&|{}()`'.includes(nextChar);
    if (gluedPrev || gluedNext) return;
  }
  const effBlank = blank ?? makeSpaces(span.end - span.start);
  if (!ctx.sanitizedOnly) {
    if (quote === '`' && rawInner.trim().length > 0) ctx.nestedBodies.push(rawInner);
    else {
      if (quote === '"' && (rawInner.includes('$(') || rawInner.includes('`'))) pushDoubleQuotedSubsts(ctx, rawInner);
      if (!ctx.isPwsh && inUnclosedParam && isSingleOrDouble && (candInner.includes('\n') || candInner.includes('\r'))) {
        ctx.nestedBodies.push(quote === '"' ? decodeShellQuoteSpan(quote, false, rawInner) : candInner);
      }
    }
    const needsArgGlue = !inUnclosedParam && (quote === '`' || (isSingleOrDouble && !(ctx.segEndsWithWs && PWSH_LAST_TOK_RE.test(ctx.segTokens[ctx.segTokens.length - 1] ?? ''))));
    if (needsArgGlue) {
      const prevChar = effStart > 0 ? ctx.body[effStart - 1] : undefined;
      const glue = prevChar !== undefined && !isAsciiWs(ctx.body.charCodeAt(effStart - 1)) ? '__arg__' : ' __arg__ ';
      ctx.dbParts ??= ctx.sanitizedParts.slice();
      ctx.dbParts.push(glue);
      if (ctx.segActive && !shouldCoalesceArgGlue(ctx.segTokens, ctx.segEndsWithWs, glue)) trackSpanSegment(ctx, glue);
      else if (glue === ' __arg__ ') ctx.segEndsWithWs = true;
    } else {
      ctx.dbParts?.push(effBlank);
    }
  }
  ctx.sanitizedParts.push(effBlank);
}

function snapshotSubstFrame(ctx: SpanScanCtx): SubstFrame {
  return {
    segTokens: ctx.segTokens, segEndsWithWs: ctx.segEndsWithWs, segActive: ctx.segActive,
    segCmdIdx: ctx.segCmdIdx, segHeadBase: ctx.segHeadBase, segIsEval: ctx.segIsEval, segIsPmCall: ctx.segIsPmCall,
    segHasHerestring: ctx.segHasHerestring, segLastHereIdx: ctx.segLastHereIdx, segStart: ctx.segStart,
    herestrWordEnd: ctx.herestrWordEnd, herestrGluedActive: ctx.herestrGluedActive,
    evalParts: ctx.evalParts, gluedNestedOpen: ctx.gluedNestedOpen, parenDepth: 0,
  };
}

function restoreSubstFrame(ctx: SpanScanCtx, f: SubstFrame): void {
  ctx.segTokens = f.segTokens; ctx.segEndsWithWs = f.segEndsWithWs; ctx.segActive = f.segActive;
  ctx.segCmdIdx = f.segCmdIdx; ctx.segHeadBase = f.segHeadBase; ctx.segIsEval = f.segIsEval; ctx.segIsPmCall = f.segIsPmCall;
  ctx.segHasHerestring = f.segHasHerestring; ctx.segLastHereIdx = f.segLastHereIdx; ctx.segStart = f.segStart;
  ctx.herestrWordEnd = f.herestrWordEnd; ctx.herestrGluedActive = f.herestrGluedActive;
  ctx.evalParts = f.evalParts; ctx.gluedNestedOpen = f.gluedNestedOpen;
}

function scanPlainRange(ctx: SpanScanCtx, rangeStart: number, rangeEnd: number): number {
  const delimIdx = scanLastPlainSegmentDelim(ctx.body, rangeStart, rangeEnd, ctx.isPwsh);
  if (!ctx.sanitizedOnly && (delimIdx !== -1 || ctx.gluedNestedOpen)) {
    const rawTail = delimIdx !== -1 ? ctx.body.slice(rangeStart, delimIdx) : ctx.body.slice(rangeStart, rangeEnd);
    const f = flushPendingNested(ctx.evalParts, ctx.gluedNestedOpen, normalizePmEvalTail(ctx, rawTail), ctx.nestedBodies, delimIdx === -1);
    if (delimIdx !== -1) ctx.evalParts = f.evalParts;
    ctx.gluedNestedOpen = f.gluedNestedOpen;
  }
  if (delimIdx !== -1) { resetSpanSegmentState(ctx); ctx.segStart = delimIdx + 1; }
  if (delimIdx !== rangeEnd - 1) {
    const segStartOffset = delimIdx !== -1 ? delimIdx + 1 : rangeStart;
    const segSlice = ctx.body.slice(segStartOffset, rangeEnd);
    if (!ctx.isPwsh && ctx.hasHerestring && segSlice.includes('<<<')) {
      ctx.segHasHerestring = true;
      ctx.segLastHereIdx = segStartOffset + segSlice.lastIndexOf('<<<');
    }
    trackSpanSegment(ctx, ctx.isPwsh ? stripPwshNonDelimBacktickEscapes(segSlice) : normalizePosixParamExpansions(segSlice));
  }
  return delimIdx;
}

function processPlainSegmentPrefix(ctx: SpanScanCtx, plainStart: number, effStart: number): { delimIdx: number; tailPrefixStart: number } {
  const rawPlain = ctx.body.slice(plainStart, effStart);
  const hasSubstChar = ctx.substStack.length > 0 || rawPlain.includes('$(') || (!ctx.isPwsh && (rawPlain.includes('<(') || rawPlain.includes('>(')));
  if (!hasSubstChar) {
    const delimIdx = scanPlainRange(ctx, plainStart, effStart);
    return { delimIdx, tailPrefixStart: delimIdx !== -1 ? delimIdx + 1 : plainStart };
  }
  let cursor = plainStart, tailStart = plainStart, delimIdx = -1;
  for (let k = plainStart; k < effStart; k++) {
    const ch = ctx.body.charAt(k);
    if (ch === (ctx.isPwsh ? '`' : '\\')) { k++; continue; }
    if ((ch === '$' || (!ctx.isPwsh && (ch === '<' || ch === '>'))) && ctx.body[k + 1] === '(') {
      if (k > cursor) { const d = scanPlainRange(ctx, cursor, k); if (d !== -1) delimIdx = d; }
      ctx.substStack.push(snapshotSubstFrame(ctx));
      ctx.segTokens = [];
      resetSpanSegmentState(ctx); ctx.evalParts = null; ctx.gluedNestedOpen = false; ctx.segStart = k + 2;
      cursor = k + 2; tailStart = cursor; k++; continue;
    }
    const top = ctx.substStack[ctx.substStack.length - 1];
    if (top !== undefined && ch === '(') { top.parenDepth++; continue; }
    if (top !== undefined && ch === ')') {
      if (top.parenDepth > 0) { top.parenDepth--; continue; }
      if (k > cursor) scanPlainRange(ctx, cursor, k);
      if (!ctx.sanitizedOnly) flushPendingNested(ctx.evalParts, ctx.gluedNestedOpen, '', ctx.nestedBodies, false);
      const popped = ctx.substStack.pop();
      if (popped !== undefined) restoreSubstFrame(ctx, popped);
      cursor = k + 1; tailStart = k + 1; delimIdx = -1;
    }
  }
  if (effStart > cursor) { const d = scanPlainRange(ctx, cursor, effStart); if (d !== -1) { delimIdx = d; tailStart = d + 1; } }
  return { delimIdx, tailPrefixStart: tailStart };
}

function handleEvalOrGluedSpan(
  ctx: SpanScanCtx, span: CodeSpan, quote: string, isAnsiC: boolean,
  rawInner: string, effPlain: string, effStart: number, tailPrefixStart: number,
): boolean {
  if (ctx.segIsEval || ctx.evalParts !== null) {
    if (quote === '"' && (rawInner.includes('$(') || rawInner.includes('`'))) pushDoubleQuotedSubsts(ctx, rawInner);
    const prefixPart = ctx.evalParts !== null && tailPrefixStart === ctx.last ? effPlain : ctx.body.slice(tailPrefixStart, effStart);
    const decodedSpan = decodeShellQuoteSpan(quote, isAnsiC, rawInner);
    if (ctx.evalParts !== null && ctx.segIsPmCall) {
      if (!PM_DOUBLE_DASH_RE.test(prefixPart) && PM_CALL_PREFIX_RE.test(prefixPart)) {
        const rewrittenHead = normalizePmEvalTail(ctx, prefixPart.replace(PM_CALL_PREFIX_RE, ''));
        ctx.evalParts = appendEvalPart(ctx.evalParts, `${rewrittenHead}; ${decodedSpan}`, '');
      } else {
        ctx.evalParts = appendEvalPart(ctx.evalParts, `${normalizePmEvalTail(ctx, prefixPart)}${decodedSpan}`, '');
      }
    } else {
      ctx.evalParts = appendEvalPart(ctx.evalParts, `${prefixPart}${decodedSpan}`, '');
    }
    const blank = makeSpaces(span.end - span.start);
    ctx.sanitizedParts.push(blank); ctx.dbParts?.push(blank);
    ctx.last = span.end;
    return true;
  }
  if (ctx.gluedNestedOpen) {
    if (quote === '"' && (rawInner.includes('$(') || (!ctx.isPwsh && rawInner.includes('`')))) pushDoubleQuotedSubsts(ctx, rawInner);
    ctx.nestedBodies[ctx.nestedBodies.length - 1] += decodeShellQuoteSpan(quote, isAnsiC, rawInner);
    const blank = makeSpaces(span.end - span.start);
    ctx.sanitizedParts.push(blank); ctx.dbParts?.push(blank);
    ctx.last = span.end;
    return true;
  }
  return false;
}

function stepQuoteSpan(ctx: SpanScanCtx, span: CodeSpan): void {
  const plainChunk = ctx.body.slice(ctx.last, span.start);
  const quote = ctx.body[span.start] ?? '';
  if (quote === '#') {
    const blank = makeSpaces(span.end - span.start);
    ctx.sanitizedParts.push(plainChunk, blank); ctx.dbParts?.push(plainChunk, blank);
    if (!ctx.sanitizedOnly) ctx.evalParts = flushPendingNested(ctx.evalParts, ctx.gluedNestedOpen, normalizePmEvalTail(ctx, plainChunk), ctx.nestedBodies, false).evalParts;
    resetSpanSegmentState(ctx); ctx.substStack.length = 0; ctx.segStart = span.end; ctx.gluedNestedOpen = false; ctx.last = span.end;
    return;
  }
  const hasDollar = (quote === "'" || quote === '"') && isUnescapedDollarSuffix(plainChunk);
  const effPlain = hasDollar ? plainChunk.slice(0, -1) : plainChunk;
  const isAnsiC = quote === "'" && hasDollar;
  const effStart = hasDollar ? span.start - 1 : span.start;
  ctx.sanitizedParts.push(effPlain); ctx.dbParts?.push(effPlain);
  const { tailPrefixStart } = processPlainSegmentPrefix(ctx, ctx.last, effStart);
  const hasClosed = span.end - span.start >= 2 && ctx.body[span.end - 1] === quote;
  const rawInner = ctx.body.slice(span.start + 1, hasClosed ? span.end - 1 : ctx.body.length);
  const isSingleOrDouble = quote === '"' || quote === "'";
  if (isSingleOrDouble && !ctx.sanitizedOnly && handleEvalOrGluedSpan(ctx, span, quote, isAnsiC, rawInner, effPlain, effStart, tailPrefixStart)) return;
  if (isSingleOrDouble && span.start < ctx.herestrWordEnd && ctx.herestrGluedActive) {
    if (!ctx.sanitizedOnly) {
      if (quote === '"' && (rawInner.includes('$(') || (!ctx.isPwsh && rawInner.includes('`')))) pushDoubleQuotedSubsts(ctx, rawInner);
      ctx.dbParts ??= ctx.sanitizedParts.slice();
      const prevChar = effStart > 0 ? ctx.body[effStart - 1] : undefined;
      ctx.dbParts.push(prevChar !== undefined && !isAsciiWs(ctx.body.charCodeAt(effStart - 1)) ? '__arg__' : ' __arg__ ');
    }
    ctx.sanitizedParts.push(makeSpaces(span.end - span.start));
    ctx.segEndsWithWs = true; ctx.last = span.end;
    return;
  }
  const candInner = isSingleOrDouble && isAnsiC ? decodeAnsiCString(rawInner) : rawInner;
  const isPmQuotedFlag = isSingleOrDouble && PM_WRAPPER_BASE_SET.has(ctx.segHeadBase) && (candInner.startsWith('-') || candInner.startsWith('+')) && shouldUnwrapQuotedFlagOrSubcmd(ctx.segActive, ctx.segHeadBase, candInner);
  const isDirectNested = !isPmQuotedFlag && isSingleOrDouble && ctx.segActive && (!ctx.sanitizedOnly || ctx.segEndsWithWs) && isNestedPosixShellCPrefixTokens(ctx.segTokens, ctx.segCmdIdx, 0, ctx.isPwsh);
  const checkGluedPrefix = !isDirectNested && isSingleOrDouble && ctx.segActive && !ctx.sanitizedOnly && !ctx.gluedNestedOpen && !ctx.segEndsWithWs;
  const gluedPrefix = checkGluedPrefix
    ? ((ctx.segTokens.length >= 2 && isNestedPosixShellCPrefixTokens(ctx.segTokens.slice(0, -1), -1, 0, ctx.isPwsh) ? (ctx.segTokens[ctx.segTokens.length - 1] ?? '') : null) ?? extractGluedHerestringPrefix(ctx.segTokens, (t, i) => isNestedPosixShellCPrefixTokens(t, i, 0, ctx.isPwsh)))
    : null;
  const inHerestrWordSkip = span.start < ctx.herestrWordEnd;
  const cachedPreHere = !inHerestrWordSkip && !isDirectNested && gluedPrefix === null && isSingleOrDouble && !ctx.sanitizedOnly && !ctx.gluedNestedOpen
    ? ctx.preHereCache?.get(span.end) : undefined;
  let preHereBody: string | null = null;
  if (cachedPreHere !== undefined) {
    if (cachedPreHere.wordEnd > span.end) { ctx.herestrWordEnd = cachedPreHere.wordEnd; ctx.herestrGluedActive = cachedPreHere.isShellNoC; }
    if (cachedPreHere.isShellNoC) {
      const localPre = ctx.segLastHereIdx >= ctx.segStart ? ctx.body.slice(ctx.segLastHereIdx, effStart) : undefined;
      preHereBody = extractPreCmdHerestringBody(ctx.segTokens, ctx.body, decodeShellQuoteSpan(quote, isAnsiC, rawInner), localPre, span.end, ctx.preHereCache ??= new Map());
    }
  } else {
    const lastSegTok = ctx.segTokens[ctx.segTokens.length - 1] ?? '';
    const rawHerePre = !inHerestrWordSkip && ctx.segHasHerestring && !isDirectNested && gluedPrefix === null && isSingleOrDouble && !ctx.sanitizedOnly && !ctx.gluedNestedOpen
      ? slicePreHereRawPrefix(ctx.body, ctx.segStart, effStart, ctx.segLastHereIdx) : undefined;
    if (!inHerestrWordSkip && ctx.segHasHerestring && rawHerePre === undefined && !isDirectNested && gluedPrefix === null && isSingleOrDouble && !ctx.sanitizedOnly && !ctx.gluedNestedOpen) {
      ctx.segHasHerestring = false; ctx.segLastHereIdx = -1;
    }
    const mayHavePreHere = rawHerePre !== undefined || lastSegTok.includes('<<<')
      || (ctx.segTokens.length >= 2 && (ctx.segTokens[ctx.segTokens.length - 2]?.endsWith('<<<') ?? false));
    if (!inHerestrWordSkip && !isDirectNested && gluedPrefix === null && isSingleOrDouble && (ctx.segActive || rawHerePre !== undefined) && !ctx.sanitizedOnly && !ctx.gluedNestedOpen && mayHavePreHere) {
      const wordEndRef = { value: -1 };
      preHereBody = extractPreCmdHerestringBody(ctx.segTokens, ctx.body, decodeShellQuoteSpan(quote, isAnsiC, rawInner), rawHerePre, span.end, ctx.preHereCache ??= new Map(), wordEndRef);
      if (wordEndRef.value > span.end) { ctx.herestrWordEnd = wordEndRef.value; ctx.herestrGluedActive = preHereBody !== null; }
    }
  }
  if (isDirectNested || gluedPrefix !== null || preHereBody !== null) {
    emitNestedSpanMatch(ctx, quote, isAnsiC, rawInner, effStart, makeSpaces(span.end - span.start), gluedPrefix, preHereBody);
  } else {
    emitPlainQuotedSpan(ctx, span, quote, isSingleOrDouble, rawInner, candInner, effStart);
    if (ctx.segActive && !isPmQuotedFlag && isSingleOrDouble && shouldDeactivateNonSubshellTail(ctx.segHeadBase, ctx.segTokens, ctx.segCmdIdx)) ctx.segActive = false;
  }
  ctx.last = span.end;
}

function inspectShellQuoteSpans(body: string, sanitizedOnly = false, precomputedSpans?: readonly CodeSpan[], isPwsh = false): { sanitized: string; dbSanitized: string; nestedBodies: string[]; pwshNested: ReadonlySet<number>; spans: readonly CodeSpan[] } {
  const spans = resolveShellBodySpans(body, isPwsh, precomputedSpans);
  if (spans.length === 0) return { sanitized: body, dbSanitized: sanitizedOnly ? '' : body, nestedBodies: [], pwshNested: EMPTY_NUM_SET, spans };
  const ctx: SpanScanCtx = {
    body, sanitizedOnly, isPwsh, hasHerestring: !isPwsh && body.includes('<<<'), sanitizedParts: [], dbParts: null,
    segTokens: [], segEndsWithWs: true, segActive: true, segCmdIdx: -1,
    segHeadBase: '', segIsEval: false, segIsPmCall: false, segHasHerestring: false, segLastHereIdx: -1, segStart: 0,
    herestrWordEnd: -1, herestrGluedActive: false, gluedNestedOpen: false, last: 0, evalParts: null, preHereCache: null, nestedBodies: [], pwshNested: null, substStack: [],
  };
  for (const span of spans) stepQuoteSpan(ctx, span);
  const rest = body.slice(ctx.last);
  if (!sanitizedOnly) flushPendingNested(ctx.evalParts, ctx.gluedNestedOpen, normalizePmEvalTail(ctx, rest), ctx.nestedBodies, false);
  ctx.sanitizedParts.push(rest);
  ctx.dbParts?.push(rest);
  const sanitized = ctx.sanitizedParts.join('');
  return {
    sanitized, dbSanitized: sanitizedOnly ? '' : (ctx.dbParts === null ? sanitized : ctx.dbParts.join('')),
    nestedBodies: ctx.nestedBodies, pwshNested: ctx.pwshNested ?? EMPTY_NUM_SET, spans,
  };
}

export function stripCommentAndQuoteSpansForShellScan(body: string, isPwsh = false): string { return inspectShellQuoteSpans(isPwsh ? stripPwshLineContinuations(body) : stripPosixLineContinuations(body), true, undefined, isPwsh).sanitized; }

const POSIX_CMD_SHELL_SET: ReadonlySet<string> = new Set(['bash', 'sh', 'zsh', 'ash', 'dash']);

function findBlockedReplName(body: string, skipBareRepl = false, skipBareScan = false, isPwsh = false, resolveInvocations?: (text: string, pwsh: boolean) => readonly BodyInvocation[]): string | null {
  return findInteractiveOrInspectInBody(body, REPL_BASE_SET, isPwsh, resolveInvocations) ?? ((skipBareRepl || skipBareScan) ? null : findBlockedTuiOrReplInBody(body, 'repl'));
}

function blockScriptPattern(hint: string, detail?: string): never { console.error(`\n   💡 AGENT HINT: ${hint}\n\x1b[38;5;208m   🛠️ AUTONOMOUS HEALING: Execution blocked. Fix parameters or invoke the appropriate native tool (logged for CMS-03). Ref: [AGENT_README.md](${getAgentExecReadmeUrl()})\x1b[0m`); if (detail !== undefined) console.error(`   ${detail}`); console.error(`   Please use standard terminal commands instead.`); process.exit(1); }

const SSH_SCAN_HINT_RE = /ssh/i;
const WIN_EXE_BSLASH_FAST_RE = /\.(?:exe|cmd|bat)\b/i;

function scanShellBody(ctx: ExecutionContext, rawBody: string, label: string, depth = 0, isPwsh = false): void {
  const effectiveBody = isPwsh ? stripPwshLineContinuations(rawBody) : stripPosixLineContinuations(rawBody);
  const { sanitized: rawSan, dbSanitized: rawDbSan, nestedBodies, pwshNested, spans } = inspectShellQuoteSpans(effectiveBody, false, undefined, isPwsh);
  const sanitized = isPwsh ? stripPwshBacktickEscapes(rawSan) : normalizePosixParamExpansions(rawSan);
  const dbSanitized = rawDbSan === rawSan ? sanitized : (isPwsh ? stripPwshBacktickEscapes(rawDbSan) : normalizePosixParamExpansions(rawDbSan));
  const body = unwrapSegmentPrefixes(sanitized, findUnwrappedBodyCmdIndex, isPwsh);
  let unwrappedDbCache: string | undefined;
  const getUnwrappedDb = (): string => (unwrappedDbCache ??= dbSanitized === sanitized ? body : unwrapSegmentPrefixes(dbSanitized, findUnwrappedBodyCmdIndex, isPwsh));
  let replUnwrappedDbCache: string | undefined;
  const getReplUnwrappedDb = (): string => (replUnwrappedDbCache ??= dbSanitized.includes('<') ? unwrapSegmentPrefixes(dbSanitized, findUnwrappedBodyCmdIndex, isPwsh, true) : getUnwrappedDb());
  const resolveBodyIr = createBodyIrMemo();
  const resolveBodyInv = createBodyInvocationMemo(resolveBodyIr);
  const blockInteractive = (app: string): never => blockScriptPattern(`You passed '${app}' inside ${label}.`, `Because 'agent-exec.ts' is non-interactive, running TUI/REPL applications will hang indefinitely.`);
  const hasBackslashWinExe = !isPwsh && dbSanitized.includes('\\') && WIN_EXE_BSLASH_FAST_RE.test(dbSanitized);
  const checkTui = TUI_FAST_REGEX.test(body)
    || (dbSanitized !== sanitized && (TUI_FAST_REGEX.test(dbSanitized) || (!isPwsh && dbSanitized.includes('\\'))) && (body !== sanitized || getUnwrappedDb() !== dbSanitized) && TUI_FAST_REGEX.test(getUnwrappedDb()))
    || hasCmdAttachedSwitchCandidate(body)
    || hasBackslashWinExe;
  const hasSingleCmdStdin = depth === 0 && ctx.payload.type === 'command' && typeof ctx.payload.stdin === 'string' && ctx.payload.stdin.length > 0 && !/[;\n&|]/.test(body);
  const checkRepl = REPL_FAST_REGEX.test(dbSanitized) || (dbSanitized.includes('\\') && REPL_FAST_REGEX.test(getUnwrappedDb())) || hasBackslashWinExe;
  const hasRedirDiff = checkTui && checkRepl && dbSanitized.includes('<') && getReplUnwrappedDb() !== getUnwrappedDb();
  const canFuseBare = checkTui && checkRepl && !hasSingleCmdStdin && !hasRedirDiff;
  let fusedReplCmd: string | null = null;
  if (canFuseBare) {
    const fused = findBlockedTuiAndReplInBody(getUnwrappedDb(), true, true);
    if (fused.tuiCmd !== null) blockInteractive(fused.tuiCmd);
    fusedReplCmd = fused.replCmd;
  } else if (checkTui) { const tuiCmd = findBlockedTuiOrReplInBody(getUnwrappedDb(), 'tui'); if (tuiCmd !== null) blockInteractive(tuiCmd); }
  const replCmd = checkRepl ? (findBlockedReplName(getReplUnwrappedDb(), hasSingleCmdStdin, canFuseBare, isPwsh, resolveBodyInv) ?? fusedReplCmd) : null; if (replCmd !== null) blockInteractive(replCmd);
  const dbOrSshCmd = findInteractiveDbOrSshInBody(dbSanitized, () => resolveBodyIr(dbSanitized, isPwsh, false))
    ?? (dbSanitized.includes('\\') && getUnwrappedDb() !== dbSanitized ? findInteractiveDbOrSshInBody(getUnwrappedDb(), () => resolveBodyIr(getUnwrappedDb(), isPwsh, false)) : null);
  if (dbOrSshCmd !== null) blockInteractive(dbOrSshCmd);
  const pmWatch = (PM_WATCH_FAST_RE.test(dbSanitized) || (!isPwsh && dbSanitized.includes('\\'))) ? findPmWrappedWatchInBody(getUnwrappedDb()) : null;
  if (pmWatch !== null) blockScriptPattern(`You passed '${pmWatch}' inside ${label}.`, 'Continuous watch commands will hang indefinitely.');
  const isPosixShellCmd = ctx.payload.type === 'command'
    && POSIX_CMD_SHELL_SET.has(ctx.cmdBasename.toLowerCase().replace(POSIX_SHELL_EXT_RE, ''));
  const isWslTarget = ctx.payload.target === 'wsl2' || isPosixShellCmd;
  const watchBody = dbSanitized !== sanitized || dbSanitized.includes('\\') ? getUnwrappedDb() : body;
  if (WATCH_AND_SHELL_FAST_RE.test(watchBody)) {
    const hitRule = findTriggeredShellBodyRule(watchBody, SHELL_BODY_BLOCK_RULES, isWslTarget, isPwsh, resolveBodyInv)
      ?? (watchBody !== dbSanitized && (dbSanitized.includes('\\') || dbSanitized.includes('<'))
        ? findTriggeredShellBodyRule(dbSanitized, SHELL_BODY_BLOCK_RULES, isWslTarget, isPwsh, resolveBodyInv) : null);
    if (hitRule !== null) blockScriptPattern(hitRule.hint.replace('{label}', label), hitRule.detail);
  }
  const getSharedBodyIr = (): ShellProgramIR => (depth === 0 ? getCachedPayloadShellIr(ctx.payload, effectiveBody, isPwsh, true, true) : resolveBodyIr(effectiveBody, isPwsh, true));
  if (depth < 3) {
    for (let i = 0; i < nestedBodies.length; i++) scanShellBody(ctx, nestedBodies[i] ?? '', label, depth + 1, pwshNested.has(i));
    if (SSH_SCAN_HINT_RE.test(body)) {
      for (const sub of extractSshBodiesFromShellBody(body, () => resolveBodyIr(body, false, false))) scanShellBody(ctx, sub, label, depth + 1);
    }
    if (dbSanitized.includes('<<<')) {
      for (const sub of collectUnquotedHerestringBodies(dbSanitized, !isPwsh ? () => resolveBodyIr(dbSanitized, false, true) : undefined)) scanShellBody(ctx, sub, label, depth + 1);
    }
    if (!isPwsh && effectiveBody.includes('${') && effectiveBody.includes('+')) {
      const collapsedPlus = normalizePosixParamExpansions(effectiveBody, 0, true);
      if (collapsedPlus !== sanitized && collapsedPlus !== rawBody && collapsedPlus !== effectiveBody) scanShellBody(ctx, collapsedPlus, label, depth + 1, false);
    }
    guardFindCommandsInShellBody(effectiveBody, ctx, depth + 1, spans, isPwsh, getSharedBodyIr);
    const skipSearchExec = depth === 0 && ctx.payload.type === 'eval' && rawBody === ctx.payload.code && isEvalSearchExecChecked(ctx.payload, effectiveBody, isPwsh, rawBody);
    if (!skipSearchExec) guardShellBodySearchExecFlags(effectiveBody, spans, isPwsh, 0, getSharedBodyIr);
  }
  guardContainerCommandsInShellBody(effectiveBody, spans, hasSingleCmdStdin, (b, segArgs) => {
    const inner = extractDockerContainerBody(segArgs, b === 'kubectl'); if (inner !== null && depth < 3) scanShellBody(ctx, inner.body, label, depth + 1, inner.isPwsh);
  }, isPwsh, getSharedBodyIr);
}
let activeScriptScanDepth = 0;

export function scanExtractedScriptBody(ctx: ExecutionContext): void {
  const startDepth = activeScriptScanDepth;
  if (startDepth >= 3) return;
  activeScriptScanDepth++;
  try {
    const p = ctx.payload;
    const hasScriptOverride = p.type === 'script' && Boolean(p.templateOverride);
    const meta = (p.type === 'eval' || (p.type === 'script' && !hasScriptOverride)) ? resolvePayloadInterpAndExt(p) : undefined;
    if (meta !== undefined && isKnownNonShellPayload(p, ctx.evalInterpreterDefaulted, meta)) return;
    const { body: extractedBody, isDockerPwsh } = extractRawScriptBodyWithMeta(ctx);
    let rawBody = extractedBody, fallbackMeta = meta;
    if (rawBody === null && hasScriptOverride && p.type === 'script') {
      fallbackMeta = resolvePayloadInterpAndExt(p);
      if (!isKnownNonShellPayload(p, ctx.evalInterpreterDefaulted, fallbackMeta)) rawBody = readCachedScriptFile(p, ctx.cwd);
    }
    if (rawBody === null || (fallbackMeta !== undefined && isNonShellCodeBody(p, rawBody, ctx.evalInterpreterDefaulted, undefined, fallbackMeta))) return;
    const baseCmd = p.type === 'command' ? ctx.cmdBasename.toLowerCase().replace(POSIX_SHELL_EXT_RE, '') : '';
    const isPwsh = isDockerPwsh || (fallbackMeta !== undefined && (fallbackMeta.baseInterp === 'pwsh' || fallbackMeta.baseInterp === 'powershell' || fallbackMeta.scriptExt === '.ps1')) || baseCmd === 'pwsh' || baseCmd === 'powershell';
    scanShellBody(ctx, rawBody, p.type === 'eval' ? 'an eval payload' : 'an inline script', startDepth, isPwsh);
  } finally { activeScriptScanDepth--; }
}
