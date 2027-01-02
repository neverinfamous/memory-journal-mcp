// @ts-nocheck
import { findDoubleQuotedParamSubstEnd, stepSubstCaseChar } from '../shell-ir/shell-subst.js';
import { tokenizeEnvSplitString } from '../wsl-env-sanitizer.js';
import {
  PM_WRAPPER_BASE_SET,
  isDirectPmCallPrefix,
  isHeadWrapperOrGluedQuote,
  isNestedPosixShellCPrefixTokens,
} from './repl-body-extractors.js';
import {
  type CodeSpan,
  type SpanScanCtx,
  advanceSubstFrameAfterSpan,
  pushDoubleQuotedSubsts,
  pushSubstFrame,
  resetSpanSegmentState,
  restoreSubstFrame,
} from './repl-quote-decoder.js';
import {
  extractGluedHerestringPrefix,
  extractPreCmdHerestringBody,
  normalizePosixParamExpansions,
  slicePreHereRawPrefix,
  stripPwshNonDelimBacktickEscapes,
} from './repl-runtime-parsers.js';
import {
  PM_CALL_PREFIX_RE,
  PM_DOUBLE_DASH_RE,
  appendEvalPart,
  decodeAnsiCString,
  decodeShellQuoteSpan,
  flushPendingNested,
  isGluedNonEvalOptionToken,
  isQuotedFlagHeadCmd,
  isUnescapedDollarSuffix,
  makeSpaces,
  quoteArgvToken,
  readTrailingShellWord,
  resolveGluedSpanPrefix,
  rewritePmEvalTail,
  scanLastPlainSegmentDelim,
  segmentHasEvalWrapper,
  shouldUnwrapQuotedFlagOrSubcmd,
} from './repl-shell-quote-utils.js';
import { compactConsumedSegPrefix, shouldCoalesceArgGlue, shouldDeactivateNonSubshellTail } from './repl-tail-deactivation.js';
import {
  appendSegmentChunk,
  isAsciiWs,
  isEnvSplitCommandPrefix,
  stripLeadingParamFallback,
  wrapperBase,
} from './repl-tui-constants.js';

const PWSH_LAST_TOK_RE = /^(?:pwsh|powershell)(?:\.exe)?$/i;

// [INTENT]: Rewrite package-manager wrapper flags inside pending eval tails while stopping after `--`. [SIDE-EFFECT]: Clears ctx.segIsPmCall when `--` is seen.
export function normalizePmEvalTail(ctx: SpanScanCtx, tail: string): string {
  if (ctx.evalParts === null || !ctx.segIsPmCall) return tail;
  const res = rewritePmEvalTail(tail);
  if (res.sawDoubleDash) ctx.segIsPmCall = false;
  return res.text;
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
  if (ctx.segActive && ctx.segEndsWithWs) compactConsumedSegPrefix(ctx.segHeadBase, ctx.segTokens, ctx.segCmdIdx);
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
      ctx.evalParts = [`${gluedPrefix ?? ''}${decodeShellQuoteSpan(quote, isAnsiC, rawInner, ctx.isPwsh)}`];
    } else {
      if (ctx.segHeadBase === 'pwsh' || ctx.segHeadBase === 'powershell') (ctx.pwshNested ??= new Set()).add(ctx.nestedBodies.length);
      const decodedInner = decodeShellQuoteSpan(quote, isAnsiC, rawInner, ctx.isPwsh);
      const isEnvSplit = gluedPrefix === null && isEnvSplitCommandPrefix(ctx.segTokens, ctx.segTokens[ctx.segTokens.length - 1]);
      if (isEnvSplit) {
        const envBody = decodedInner.includes('\\') ? tokenizeEnvSplitString(decodedInner).map(quoteArgvToken).join(' ') : decodedInner;
        ctx.evalParts = [`env ${envBody}`];
        ctx.segIsEnvSplit = true;
      } else {
        ctx.gluedNestedIdx = ctx.nestedBodies.length;
        ctx.nestedBodies.push(`${gluedPrefix ?? ''}${decodedInner}`);
        ctx.gluedNestedOpen = true;
      }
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
    if (!ctx.sanitizedOnly && quote === '"' && (rawInner.includes('$(') || (!ctx.isPwsh && rawInner.includes('`')))) pushDoubleQuotedSubsts(ctx, rawInner);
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
      if (quote === '"' && (rawInner.includes('$(') || (!ctx.isPwsh && rawInner.includes('`')))) pushDoubleQuotedSubsts(ctx, rawInner);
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

function scanPlainRange(ctx: SpanScanCtx, rangeStart: number, rangeEnd: number): number {
  const delimIdx = scanLastPlainSegmentDelim(ctx.body, rangeStart, rangeEnd, ctx.isPwsh);
  if (!ctx.sanitizedOnly && (delimIdx !== -1 || ctx.gluedNestedOpen)) {
    const rawTail = delimIdx !== -1 ? ctx.body.slice(rangeStart, delimIdx) : ctx.body.slice(rangeStart, rangeEnd);
    const f = flushPendingNested(ctx.evalParts, ctx.gluedNestedOpen, normalizePmEvalTail(ctx, rawTail), ctx.nestedBodies, delimIdx === -1, ctx.gluedNestedIdx);
    if (delimIdx !== -1) ctx.evalParts = f.evalParts;
    ctx.gluedNestedOpen = f.gluedNestedOpen; ctx.gluedNestedIdx = f.gluedNestedIdx;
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

function stepPwshSubstParen(ch: string, top: { parenDepth: number }): { action: 'close' | 'handled' | 'none'; nextIdx?: number } {
  if (ch === '(') { top.parenDepth++; return { action: 'handled' }; }
  if (ch === ')') {
    if (top.parenDepth > 0) { top.parenDepth--; return { action: 'handled' }; }
    return { action: 'close' };
  }
  return { action: 'none' };
}

function closeSubstFrameAt(ctx: SpanScanCtx, cursor: number, k: number): void {
  const innerDelimIdx = k > cursor ? scanPlainRange(ctx, cursor, k) : -1;
  if (!ctx.sanitizedOnly) {
    const evalTail = ctx.evalParts !== null && innerDelimIdx === -1 && k > cursor ? normalizePmEvalTail(ctx, ctx.body.slice(cursor, k)) : '';
    flushPendingNested(ctx.evalParts, ctx.gluedNestedOpen, evalTail, ctx.nestedBodies, false, ctx.gluedNestedIdx);
  }
  const popped = ctx.substStack.pop();
  if (popped !== undefined) restoreSubstFrame(ctx, popped);
}

function processPlainSegmentPrefix(ctx: SpanScanCtx, plainStart: number, effStart: number, rawPlain: string): { delimIdx: number; tailPrefixStart: number } {
  const hasSubstChar = ctx.substStack.length > 0 || rawPlain.includes('$(') || (!ctx.isPwsh && (rawPlain.includes('<(') || rawPlain.includes('>(')));
  if (!hasSubstChar) {
    const delimIdx = scanPlainRange(ctx, plainStart, effStart);
    return { delimIdx, tailPrefixStart: delimIdx !== -1 ? delimIdx + 1 : plainStart };
  }
  let cursor = plainStart, tailStart = plainStart, delimIdx = -1;
  for (let k = plainStart; k < effStart; k++) {
    const ch = ctx.body.charAt(k);
    if (ch === (ctx.isPwsh ? '`' : '\\')) { k++; continue; }
    if (!ctx.isPwsh && ch === '$' && ctx.body[k + 1] === '{') {
      advanceSubstFrameAfterSpan(ctx);
      k = Math.min(findDoubleQuotedParamSubstEnd(ctx.body, k + 2, 0, false), effStart - 1);
      continue;
    }
    if ((ch === '$' || (!ctx.isPwsh && (ch === '<' || ch === '>'))) && ctx.body[k + 1] === '(') {
      if (k > cursor) { const d = scanPlainRange(ctx, cursor, k); if (d !== -1) delimIdx = d; }
      pushSubstFrame(ctx, () => resetSpanSegmentState(ctx));
      ctx.segStart = k + 2;
      cursor = k + 2; tailStart = cursor; k++; continue;
    }
    const top = ctx.substStack[ctx.substStack.length - 1];
    if (top === undefined) continue;
    const stepRes = !ctx.isPwsh ? stepSubstCaseChar(ctx.body, tailStart, k, top) : stepPwshSubstParen(ch, top);
    if (stepRes.action === 'close') {
      closeSubstFrameAt(ctx, cursor, k);
      cursor = k + 1; tailStart = k + 1; delimIdx = -1;
    } else if (stepRes.nextIdx !== undefined) {
      k = stepRes.nextIdx;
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
    if (quote === '"' && (rawInner.includes('$(') || (!ctx.isPwsh && rawInner.includes('`')))) pushDoubleQuotedSubsts(ctx, rawInner);
    const prefixPart = ctx.evalParts !== null && tailPrefixStart === ctx.last ? effPlain : ctx.body.slice(tailPrefixStart, effStart);
    const decodedSpan = decodeShellQuoteSpan(quote, isAnsiC, rawInner, ctx.isPwsh);
    if (ctx.evalParts !== null && ctx.segIsPmCall) {
      if (!PM_DOUBLE_DASH_RE.test(prefixPart) && PM_CALL_PREFIX_RE.test(prefixPart)) {
        const rewrittenHead = normalizePmEvalTail(ctx, prefixPart.replace(PM_CALL_PREFIX_RE, ''));
        ctx.evalParts = appendEvalPart(ctx.evalParts, `${rewrittenHead}; ${decodedSpan}`, '');
      } else {
        ctx.evalParts = appendEvalPart(ctx.evalParts, `${normalizePmEvalTail(ctx, prefixPart)}${decodedSpan}`, '');
      }
    } else {
      const argPart = !ctx.segIsEval && ctx.segIsEnvSplit ? quoteArgvToken(decodedSpan) : decodedSpan;
      ctx.evalParts = appendEvalPart(ctx.evalParts, `${prefixPart}${argPart}`, '');
    }
    const blank = makeSpaces(span.end - span.start);
    ctx.sanitizedParts.push(blank); ctx.dbParts?.push(blank);
    ctx.last = span.end;
    return true;
  }
  if (ctx.gluedNestedOpen) {
    const targetIdx = ctx.gluedNestedIdx;
    if (quote === '"' && (rawInner.includes('$(') || (!ctx.isPwsh && rawInner.includes('`')))) pushDoubleQuotedSubsts(ctx, rawInner);
    if (targetIdx >= 0 && targetIdx < ctx.nestedBodies.length) ctx.nestedBodies[targetIdx] += decodeShellQuoteSpan(quote, isAnsiC, rawInner, ctx.isPwsh);
    const blank = makeSpaces(span.end - span.start);
    ctx.sanitizedParts.push(blank); ctx.dbParts?.push(blank);
    ctx.last = span.end;
    return true;
  }
  return false;
}

function handleCommentSpan(ctx: SpanScanCtx, span: CodeSpan, plainChunk: string, quote: string): void {
  const blank = makeSpaces(span.end - span.start);
  ctx.sanitizedParts.push(plainChunk, blank);
  ctx.dbParts?.push(plainChunk, blank);
  if (ctx.isPwsh && quote === '<') {
    if (!ctx.sanitizedOnly) processPlainSegmentPrefix(ctx, ctx.last, span.start, plainChunk);
    ctx.segEndsWithWs = true;
    ctx.last = span.end;
    return;
  }
  if (!ctx.sanitizedOnly) {
    const { delimIdx, tailPrefixStart } = processPlainSegmentPrefix(ctx, ctx.last, span.start, plainChunk);
    if (delimIdx === -1) {
      const flushTail = tailPrefixStart === ctx.last ? plainChunk : ctx.body.slice(tailPrefixStart, span.start);
      ctx.evalParts = flushPendingNested(ctx.evalParts, ctx.gluedNestedOpen, normalizePmEvalTail(ctx, flushTail), ctx.nestedBodies, false, ctx.gluedNestedIdx).evalParts;
    }
  }
  resetSpanSegmentState(ctx);
  ctx.segStart = span.end;
  ctx.gluedNestedOpen = false; ctx.gluedNestedIdx = -1;
  ctx.last = span.end;
  advanceSubstFrameAfterSpan(ctx);
}

// [SIDE-EFFECT]: Advances `SpanScanCtx` buffers, segment tokens, and nested body stacks for a single quote/comment span.
export function stepQuoteSpan(ctx: SpanScanCtx, span: CodeSpan): void {
  const plainChunk = ctx.body.slice(ctx.last, span.start);
  const quote = ctx.body[span.start] ?? '';
  if (span.isHeredoc === true || (quote !== "'" && quote !== '"' && quote !== '`' && quote !== '#' && !(ctx.isPwsh && quote === '<' && ctx.body[span.start + 1] === '#'))) {
    const blank = makeSpaces(span.end - span.start);
    ctx.sanitizedParts.push(plainChunk, blank); ctx.dbParts?.push(plainChunk, blank);
    if (!ctx.sanitizedOnly) processPlainSegmentPrefix(ctx, ctx.last, span.start, plainChunk);
    ctx.last = span.end; return;
  }
  if (quote === '#' || (ctx.isPwsh && quote === '<' && ctx.body[span.start + 1] === '#')) {
    handleCommentSpan(ctx, span, plainChunk, quote);
    return;
  }
  const hasDollar = (quote === "'" || quote === '"') && isUnescapedDollarSuffix(plainChunk);
  const effPlain = hasDollar ? plainChunk.slice(0, -1) : plainChunk;
  const isAnsiC = quote === "'" && hasDollar;
  const effStart = hasDollar ? span.start - 1 : span.start;
  ctx.sanitizedParts.push(effPlain); ctx.dbParts?.push(effPlain);
  const { tailPrefixStart } = processPlainSegmentPrefix(ctx, ctx.last, effStart, effPlain);
  const hasClosed = span.end - span.start >= 2 && ctx.body[span.end - 1] === quote;
  const rawInner = ctx.body.slice(span.start + 1, hasClosed ? span.end - 1 : ctx.body.length);
  const isSingleOrDouble = quote === '"' || quote === "'";
  if (isSingleOrDouble && !ctx.sanitizedOnly && handleEvalOrGluedSpan(ctx, span, quote, isAnsiC, rawInner, effPlain, effStart, tailPrefixStart)) {
    advanceSubstFrameAfterSpan(ctx);
    return;
  }
  if (isSingleOrDouble && span.start < ctx.herestrWordEnd && ctx.herestrGluedActive) {
    if (!ctx.sanitizedOnly) {
      if (quote === '"' && (rawInner.includes('$(') || (!ctx.isPwsh && rawInner.includes('`')))) pushDoubleQuotedSubsts(ctx, rawInner);
      ctx.dbParts ??= ctx.sanitizedParts.slice();
      const prevChar = effStart > 0 ? ctx.body[effStart - 1] : undefined;
      ctx.dbParts.push(prevChar !== undefined && !isAsciiWs(ctx.body.charCodeAt(effStart - 1)) ? '__arg__' : ' __arg__ ');
    }
    ctx.sanitizedParts.push(makeSpaces(span.end - span.start));
    ctx.segEndsWithWs = true; ctx.last = span.end;
    advanceSubstFrameAfterSpan(ctx);
    return;
  }
  const candInner = isSingleOrDouble && isAnsiC ? decodeAnsiCString(rawInner) : rawInner;
  const isPmQuotedFlag = isSingleOrDouble && PM_WRAPPER_BASE_SET.has(ctx.segHeadBase) && (candInner.startsWith('-') || candInner.startsWith('+')) && shouldUnwrapQuotedFlagOrSubcmd(ctx.segActive, ctx.segHeadBase, candInner);
  const isGluedNonEvalOpt = isGluedNonEvalOptionToken(ctx.segTokens, ctx.segEndsWithWs);
  const isBareVarAssign = ctx.segHeadBase === '' && !ctx.hasHerestring && !ctx.segEndsWithWs && ctx.segTokens.length === 1 && (ctx.segTokens[0]?.endsWith('=') ?? false);
  const isDirectNested = !isBareVarAssign && !isPmQuotedFlag && !isGluedNonEvalOpt && isSingleOrDouble && ctx.segActive && (!ctx.sanitizedOnly || ctx.segEndsWithWs) && isNestedPosixShellCPrefixTokens(ctx.segTokens, ctx.segCmdIdx, 0, ctx.isPwsh);
  const gluedPrefix = !isBareVarAssign && !isDirectNested && !isGluedNonEvalOpt && isSingleOrDouble && ctx.segActive && !ctx.sanitizedOnly && !ctx.gluedNestedOpen && !ctx.segEndsWithWs
    ? resolveGluedSpanPrefix(ctx.segTokens, ctx.segCmdIdx, ctx.segHeadBase, (t, i) => isNestedPosixShellCPrefixTokens(t, i, 0, ctx.isPwsh), () => extractGluedHerestringPrefix(ctx.segTokens, (t, i) => isNestedPosixShellCPrefixTokens(t, i, 0, ctx.isPwsh)))
    : null;
  const inHerestrWordSkip = span.start < ctx.herestrWordEnd;
  const cachedPreHere = !inHerestrWordSkip && !isDirectNested && gluedPrefix === null && isSingleOrDouble && !ctx.sanitizedOnly && !ctx.gluedNestedOpen
    ? ctx.preHereCache?.get(span.end) : undefined;
  let preHereBody: string | null = null;
  if (cachedPreHere !== undefined) {
    if (cachedPreHere.wordEnd > span.end) { ctx.herestrWordEnd = cachedPreHere.wordEnd; ctx.herestrGluedActive = cachedPreHere.isShellNoC; }
    if (cachedPreHere.isShellNoC) {
      const localPre = ctx.segLastHereIdx >= ctx.segStart ? ctx.body.slice(ctx.segLastHereIdx, effStart) : undefined;
      preHereBody = extractPreCmdHerestringBody(ctx.segTokens, ctx.body, decodeShellQuoteSpan(quote, isAnsiC, rawInner, ctx.isPwsh), localPre, span.end, ctx.preHereCache ??= new Map());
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
      preHereBody = extractPreCmdHerestringBody(ctx.segTokens, ctx.body, decodeShellQuoteSpan(quote, isAnsiC, rawInner, ctx.isPwsh), rawHerePre, span.end, ctx.preHereCache ??= new Map(), wordEndRef);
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
  advanceSubstFrameAfterSpan(ctx);
}
