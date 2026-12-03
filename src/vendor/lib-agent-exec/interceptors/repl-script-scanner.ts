// @ts-nocheck
import path from 'node:path';
import { buildNonCodeSpans } from '../quote-spans.js';
import { type ShellProgramIR, parseShellProgram } from '../shell-ir/shell-parser.js';
import { tokenizeEnvSplitString } from '../wsl-env-sanitizer.js';
import { guardContainerCommandsInShellBody } from './docker-interceptor.js';
import { guardFindCommandsInShellBody } from './find-interceptor.js';
import {
  CMD_ATTACHED_SWITCH_FAST_RE, DOCKER_CONTAINER_CMDS, PM_WRAPPER_BASE_SET, POSIX_SHELL_EXT_RE,
  extractDockerContainerBody, extractRawScriptBody, isDirectPmCallPrefix, isHeadWrapperOrGluedQuote, isNestedPosixShellCPrefixTokens,
} from './repl-body-extractors.js';
import { findInteractiveOrInspectInBody, findTriggeredShellBodyRule } from './repl-command-evaluators.js';
import {
  REPL_BASE_SET, REPL_FAST_REGEX, SHELL_BODY_BLOCK_RULES, TUI_FAST_REGEX, WATCH_AND_SHELL_FAST_RE,
  appendSegmentChunk, extractSshBodiesFromShellBody, findBlockedTuiAndReplInBody, findBlockedTuiOrReplInBody,
  findInteractiveDbOrSshInBody, findPmWrappedWatchInBody, findUnwrappedBodyCmdIndex, isAsciiWs,
  isEnvSplitCommandPrefix, stripLeadingParamFallback, wrapperBase,
} from './repl-tui-constants.js';
import { collectUnquotedHerestringBodies, extractGluedHerestringPrefix, extractPreCmdHerestringBody, normalizePosixParamExpansions, stripPwshBacktickEscapes, stripPwshNonDelimBacktickEscapes } from './repl-runtime-parsers.js';
import { repairDoubleQuotedSubstSpans, stripPosixLineContinuations, stripPwshLineContinuations } from './repl-quote-decoder.js';
import {
  PM_CALL_PREFIX_RE, PM_DOUBLE_DASH_RE, appendEvalPart, decodeAnsiCString, decodeShellQuoteSpan, extractDoubleQuotedCommandSubstitutions, flushPendingNested, isQuotedFlagHeadCmd, isUnescapedDollarSuffix, makeSpaces, quoteArgvToken, readTrailingShellWord, rewritePmEvalTail, scanLastPlainSegmentDelim, segmentHasEvalWrapper, shouldUnwrapQuotedFlagOrSubcmd, unwrapSegmentPrefixes,
} from './repl-shell-quote-utils.js';
import { guardShellBodySearchExecFlags } from './system-eval-aliases.js';
import { isCachedJsOrTsCode, isCachedPythonCode, isCachedShellCommandScript, readCachedScriptFile } from './system-shell-routing.js';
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

const CODE_INTERPRETERS = new Set(['node', 'nodejs', 'bun', 'tsx', 'ts-node', 'js', 'ts', 'javascript', 'typescript', 'python', 'python3', 'py']);
const CODE_FILE_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.py']);
const PWSH_LAST_TOK_RE = /^(?:pwsh|powershell)(?:\.exe)?$/i;
type CodeSpan = { start: number; end: number };

interface SubstFrame {
  readonly segTokens: string[];
  readonly segEndsWithWs: boolean;
  readonly segActive: boolean;
  readonly segCmdIdx: number;
  readonly segHeadBase: string;
  readonly segIsEval: boolean;
  readonly segIsPmCall: boolean;
  readonly segStart: number;
  readonly evalParts: string[] | null;
  readonly gluedNestedOpen: boolean;
  parenDepth: number;
}

interface SpanScanCtx {
  readonly body: string;
  readonly sanitizedOnly: boolean;
  readonly isPwsh: boolean;
  readonly sanitizedParts: string[];
  dbParts: string[] | null;
  readonly segTokens: string[];
  segEndsWithWs: boolean;
  segActive: boolean;
  segCmdIdx: number;
  segHeadBase: string;
  segIsEval: boolean;
  segIsPmCall: boolean;
  segStart: number;
  gluedNestedOpen: boolean;
  last: number;
  evalParts: string[] | null;
  readonly nestedBodies: string[];
  pwshNested: Set<number> | null;
  readonly substStack: SubstFrame[];
}

function resetSpanSegmentState(ctx: SpanScanCtx): void {
  ctx.segTokens.length = 0;
  ctx.segEndsWithWs = true;
  ctx.segActive = true;
  ctx.segCmdIdx = -1;
  ctx.segHeadBase = '';
  ctx.segIsEval = false;
  ctx.segIsPmCall = false;
}

function trackSpanSegment(ctx: SpanScanCtx, chunk: string): void {
  const wasActive = ctx.segActive;
  const res = appendSegmentChunk(chunk, ctx.segTokens, ctx.segEndsWithWs, ctx.segActive);
  ctx.segEndsWithWs = res.endsWithWs;
  ctx.segActive = res.active;
  ctx.segCmdIdx = res.cmdIdx;
  if (ctx.segHeadBase.length === 0 && res.cmdIdx >= 0) {
    const rawCmdTok = ctx.segTokens[res.cmdIdx] ?? '';
    ctx.segHeadBase = wrapperBase(stripLeadingParamFallback(rawCmdTok)).replace(/\.(?:exe|cmd|bat)$/i, '');
  }
  if (wasActive && !ctx.segIsEval) ctx.segIsEval = segmentHasEvalWrapper(ctx.segTokens, res.cmdIdx);
}

function pushDoubleQuotedSubsts(ctx: SpanScanCtx, rawInner: string): void {
  for (const sub of extractDoubleQuotedCommandSubstitutions(rawInner, ctx.isPwsh)) {
    if (ctx.isPwsh) (ctx.pwshNested ??= new Set()).add(ctx.nestedBodies.length);
    ctx.nestedBodies.push(sub);
  }
}

function emitNestedSpanMatch(
  ctx: SpanScanCtx,
  quote: string,
  isAnsiC: boolean,
  rawInner: string,
  effStart: number,
  blank: string,
  gluedPrefix: string | null,
  preHereBody: string | null,
): void {
  if (!ctx.sanitizedOnly) {
    if (quote === '"' && (rawInner.includes('$(') || (!ctx.isPwsh && rawInner.includes('`')))) pushDoubleQuotedSubsts(ctx, rawInner);
    if (preHereBody !== null) ctx.nestedBodies.push(preHereBody);
    else if (ctx.segHeadBase === 'ssh' || PM_WRAPPER_BASE_SET.has(ctx.segHeadBase)) {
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
    ctx.dbParts.push(prevChar !== undefined && !isAsciiWs(ctx.body.charCodeAt(effStart - 1)) ? '__arg__' : ' __arg__ ');
  }
  ctx.sanitizedParts.push(blank);
  ctx.segEndsWithWs = true;
}

function emitPlainQuotedSpan(
  ctx: SpanScanCtx,
  span: CodeSpan,
  quote: string,
  isSingleOrDouble: boolean,
  rawInner: string,
  candInner: string,
  effStart: number,
  blank: string,
): void {
  const canUnwrap = isSingleOrDouble
    && !candInner.includes('\n')
    && !candInner.includes('\r')
    && (
      (ctx.segActive && isHeadWrapperOrGluedQuote(ctx.segTokens, ctx.segEndsWithWs, ctx.segCmdIdx))
      || ((ctx.segActive || isQuotedFlagHeadCmd(ctx.segHeadBase)) && shouldUnwrapQuotedFlagOrSubcmd(
        ctx.segActive,
        ctx.segHeadBase,
        candInner,
        !ctx.segEndsWithWs && ctx.segTokens.length > 0 ? (ctx.segTokens[ctx.segTokens.length - 1] ?? '') : '',
        readTrailingShellWord(ctx.body, span.end),
      ))
    );
  const curGluedTok = !ctx.segEndsWithWs ? (ctx.segTokens[ctx.segTokens.length - 1] ?? '') : '';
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
      trackSpanSegment(ctx, glue);
    } else {
      ctx.dbParts?.push(blank);
    }
  }
  ctx.sanitizedParts.push(blank);
}

function snapshotSubstFrame(ctx: SpanScanCtx): SubstFrame {
  return {
    segTokens: [...ctx.segTokens], segEndsWithWs: ctx.segEndsWithWs, segActive: ctx.segActive, segCmdIdx: ctx.segCmdIdx,
    segHeadBase: ctx.segHeadBase, segIsEval: ctx.segIsEval, segIsPmCall: ctx.segIsPmCall, segStart: ctx.segStart,
    evalParts: ctx.evalParts !== null ? [...ctx.evalParts] : null, gluedNestedOpen: ctx.gluedNestedOpen, parenDepth: 0,
  };
}

function restoreSubstFrame(ctx: SpanScanCtx, f: SubstFrame): void {
  ctx.segTokens.length = 0; ctx.segTokens.push(...f.segTokens); ctx.segEndsWithWs = f.segEndsWithWs;
  ctx.segActive = f.segActive; ctx.segCmdIdx = f.segCmdIdx; ctx.segHeadBase = f.segHeadBase; ctx.segIsEval = f.segIsEval;
  ctx.segIsPmCall = f.segIsPmCall; ctx.segStart = f.segStart; ctx.evalParts = f.evalParts !== null ? [...f.evalParts] : null; ctx.gluedNestedOpen = f.gluedNestedOpen;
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
    const segSlice = delimIdx !== -1 ? ctx.body.slice(delimIdx + 1, rangeEnd) : ctx.body.slice(rangeStart, rangeEnd);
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

function stepQuoteSpan(ctx: SpanScanCtx, span: CodeSpan): void {
  const plainChunk = ctx.body.slice(ctx.last, span.start);
  const quote = ctx.body[span.start] ?? '';
  const blank = makeSpaces(span.end - span.start);
  if (quote === '#') {
    ctx.sanitizedParts.push(plainChunk, blank);
    ctx.dbParts?.push(plainChunk, blank);
    if (!ctx.sanitizedOnly) ctx.evalParts = flushPendingNested(ctx.evalParts, ctx.gluedNestedOpen, normalizePmEvalTail(ctx, plainChunk), ctx.nestedBodies, false).evalParts;
    resetSpanSegmentState(ctx);
    ctx.substStack.length = 0;
    ctx.segStart = span.end;
    ctx.gluedNestedOpen = false;
    ctx.last = span.end;
    return;
  }
  const hasDollar = (quote === "'" || quote === '"') && isUnescapedDollarSuffix(plainChunk);
  const effPlain = hasDollar ? plainChunk.slice(0, -1) : plainChunk;
  const isAnsiC = quote === "'" && hasDollar;
  const effStart = hasDollar ? span.start - 1 : span.start;
  ctx.sanitizedParts.push(effPlain);
  ctx.dbParts?.push(effPlain);
  const { tailPrefixStart } = processPlainSegmentPrefix(ctx, ctx.last, effStart);
  const hasClosed = span.end - span.start >= 2 && ctx.body[span.end - 1] === quote;
  const rawInner = ctx.body.slice(span.start + 1, hasClosed ? span.end - 1 : ctx.body.length);
  const isSingleOrDouble = quote === '"' || quote === "'";
  const candInner = isSingleOrDouble && isAnsiC ? decodeAnsiCString(rawInner) : rawInner;
  const isPmQuotedFlag = isSingleOrDouble && PM_WRAPPER_BASE_SET.has(ctx.segHeadBase) && (candInner.startsWith('-') || candInner.startsWith('+')) && shouldUnwrapQuotedFlagOrSubcmd(ctx.segActive, ctx.segHeadBase, candInner);
  const isDirectNested = !isPmQuotedFlag && isSingleOrDouble && ctx.segActive && (!ctx.sanitizedOnly || ctx.segEndsWithWs) && isNestedPosixShellCPrefixTokens(ctx.segTokens, ctx.segCmdIdx, 0, ctx.isPwsh);
  const checkGluedPrefix = !isDirectNested && isSingleOrDouble && ctx.segActive && !ctx.sanitizedOnly && !ctx.gluedNestedOpen && !ctx.segEndsWithWs;
  const gluedPrefix = checkGluedPrefix
    ? ((ctx.segTokens.length >= 2 && isNestedPosixShellCPrefixTokens(ctx.segTokens.slice(0, -1), -1, 0, ctx.isPwsh) ? (ctx.segTokens[ctx.segTokens.length - 1] ?? '') : null) ?? extractGluedHerestringPrefix(ctx.segTokens, (t, i) => isNestedPosixShellCPrefixTokens(t, i, 0, ctx.isPwsh)))
    : null;
  const lastSegTok = ctx.segTokens[ctx.segTokens.length - 1] ?? '';
  const herePos = !ctx.isPwsh && !ctx.segActive ? ctx.body.indexOf('<<<', ctx.segStart) : -1;
  const hasRawPreHere = herePos !== -1 && herePos < effStart;
  const mayHavePreHere = lastSegTok.includes('<<<')
    || (ctx.segTokens.length >= 2 && (ctx.segTokens[ctx.segTokens.length - 2]?.endsWith('<<<') ?? false))
    || hasRawPreHere;
  const preHereBody = !isDirectNested && gluedPrefix === null && isSingleOrDouble && (ctx.segActive || hasRawPreHere) && !ctx.sanitizedOnly && !ctx.gluedNestedOpen && mayHavePreHere
    ? extractPreCmdHerestringBody(
      ctx.segTokens,
      ctx.body.slice(span.end),
      decodeShellQuoteSpan(quote, isAnsiC, rawInner),
      !ctx.isPwsh ? ctx.body.slice(ctx.segStart, effStart) : undefined,
    )
    : null;

  if (isSingleOrDouble && (ctx.segIsEval || ctx.evalParts !== null) && !ctx.sanitizedOnly) {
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
    ctx.sanitizedParts.push(blank);
    ctx.dbParts?.push(blank);
  } else if (isSingleOrDouble && ctx.gluedNestedOpen && !ctx.sanitizedOnly) {
    if (quote === '"' && (rawInner.includes('$(') || (!ctx.isPwsh && rawInner.includes('`')))) pushDoubleQuotedSubsts(ctx, rawInner);
    ctx.nestedBodies[ctx.nestedBodies.length - 1] += decodeShellQuoteSpan(quote, isAnsiC, rawInner);
    ctx.sanitizedParts.push(blank);
    ctx.dbParts?.push(blank);
  } else if (isDirectNested || gluedPrefix !== null || preHereBody !== null) {
    emitNestedSpanMatch(ctx, quote, isAnsiC, rawInner, effStart, blank, gluedPrefix, preHereBody);
  } else {
    emitPlainQuotedSpan(ctx, span, quote, isSingleOrDouble, rawInner, candInner, effStart, blank);
  }
  ctx.last = span.end;
}

function inspectShellQuoteSpans(body: string, sanitizedOnly = false, precomputedSpans?: readonly CodeSpan[], isPwsh = false): { sanitized: string; dbSanitized: string; nestedBodies: string[]; pwshNested: ReadonlySet<number>; spans: readonly CodeSpan[] } {
  const spanOpts = { includeHashComments: true, includeSlashComments: false, includeRegexLiterals: false, noSingleQuoteEscape: true, allowMultilineQuotes: true, respectOpenQuoteEscapes: true, ansiCSingleQuoteEscapes: !isPwsh, pwshQuoteMode: isPwsh };
  const rawSpans = precomputedSpans ?? buildNonCodeSpans(body, spanOpts);
  const spans = repairDoubleQuotedSubstSpans(body, rawSpans, isPwsh, (slice) => buildNonCodeSpans(slice, spanOpts));
  if (spans.length === 0) return { sanitized: body, dbSanitized: sanitizedOnly ? '' : body, nestedBodies: [], pwshNested: EMPTY_NUM_SET, spans };
  const ctx: SpanScanCtx = {
    body, sanitizedOnly, isPwsh, sanitizedParts: [], dbParts: null,
    segTokens: [], segEndsWithWs: true, segActive: true, segCmdIdx: -1,
    segHeadBase: '', segIsEval: false, segIsPmCall: false, segStart: 0,
    gluedNestedOpen: false, last: 0, evalParts: null, nestedBodies: [], pwshNested: null, substStack: [],
  };
  for (const span of spans) stepQuoteSpan(ctx, span);
  const rest = body.slice(ctx.last);
  if (!sanitizedOnly) flushPendingNested(ctx.evalParts, ctx.gluedNestedOpen, normalizePmEvalTail(ctx, rest), ctx.nestedBodies, false);
  ctx.sanitizedParts.push(rest);
  ctx.dbParts?.push(rest);
  const sanitized = ctx.sanitizedParts.join('');
  return {
    sanitized,
    dbSanitized: sanitizedOnly ? '' : (ctx.dbParts === null ? sanitized : ctx.dbParts.join('')),
    nestedBodies: ctx.nestedBodies,
    pwshNested: ctx.pwshNested ?? EMPTY_NUM_SET,
    spans,
  };
}

export function stripCommentAndQuoteSpansForShellScan(body: string, isPwsh = false): string { return inspectShellQuoteSpans(isPwsh ? stripPwshLineContinuations(body) : stripPosixLineContinuations(body), true, undefined, isPwsh).sanitized; }

const POSIX_CMD_SHELL_SET: ReadonlySet<string> = new Set(['bash', 'sh', 'zsh', 'ash', 'dash']);
const SHELL_INTERPRETER_SET: ReadonlySet<string> = new Set(['bash', 'sh', 'zsh', 'ash', 'dash', 'pwsh', 'powershell', 'cmd', 'ps1', 'bat']);
const SHELL_SCRIPT_EXTS: ReadonlySet<string> = new Set(['.sh', '.bash', '.zsh', '.ash', '.dash', '.ps1', '.bat', '.cmd']);

function resolvePayloadInterpAndExt(payload: ExecutionContext['payload']): { baseInterp: string; scriptExt: string } {
  if (payload.type !== 'eval' && payload.type !== 'script') return { baseInterp: '', scriptExt: '' };
  return {
    baseInterp: path.basename((payload.interpreter ?? '').toLowerCase()).replace(/\.(?:exe|cmd|bat)$/i, ''),
    scriptExt: payload.type === 'script' ? path.extname(payload.scriptPath).toLowerCase() : '',
  };
}

function isKnownNonShellPayload(payload: ExecutionContext['payload'], evalInterpreterDefaulted = false, meta?: { baseInterp: string; scriptExt: string }): boolean {
  if (payload.type === 'eval' && evalInterpreterDefaulted) return false;
  if (payload.type === 'eval' || payload.type === 'script') {
    const { baseInterp, scriptExt } = meta ?? resolvePayloadInterpAndExt(payload);
    if (baseInterp.length > 0 && CODE_INTERPRETERS.has(baseInterp)) return true;
    return payload.type === 'script' && CODE_FILE_EXTS.has(scriptExt);
  }
  return false;
}

function isNonShellCodeBody(payload: ExecutionContext['payload'], rawBody: string, evalInterpreterDefaulted = false, precomputedSpans?: readonly CodeSpan[], meta?: { baseInterp: string; scriptExt: string }): boolean {
  if (payload.type !== 'eval' && payload.type !== 'script') return false;
  if (!(payload.type === 'eval' && evalInterpreterDefaulted)) {
    const { baseInterp, scriptExt } = meta ?? resolvePayloadInterpAndExt(payload);
    if (SHELL_INTERPRETER_SET.has(baseInterp)) return false;
    if (payload.type === 'script' && SHELL_SCRIPT_EXTS.has(scriptExt)) return false;
  }
  return !isCachedShellCommandScript(payload, rawBody) && (isCachedJsOrTsCode(payload, rawBody, precomputedSpans) || isCachedPythonCode(payload, rawBody));
}

function findBlockedReplName(body: string, skipBareRepl = false, skipBareScan = false, isPwsh = false): string | null {
  return findInteractiveOrInspectInBody(body, REPL_BASE_SET, isPwsh)
    ?? ((skipBareRepl || skipBareScan) ? null : findBlockedTuiOrReplInBody(body, 'repl'));
}

function blockScriptPattern(hint: string, detail?: string): never { console.error(`\n   💡 AGENT HINT: ${hint}\n\x1b[38;5;208m   🛠️ AUTONOMOUS HEALING: Execution blocked. Fix parameters or invoke the appropriate native tool (logged for CMS-03). Ref: [AGENT_README.md](${getAgentExecReadmeUrl()})\x1b[0m`); if (detail !== undefined) console.error(`   ${detail}`); console.error(`   Please use standard terminal commands instead.`); process.exit(1); }

const SSH_SCAN_HINT_RE = /ssh/i;
const WIN_EXE_BSLASH_FAST_RE = /\.(?:exe|cmd|bat)\b/i;

function scanShellBody(ctx: ExecutionContext, rawBody: string, label: string, depth = 0, isPwsh = false): void {
  const effectiveBody = isPwsh ? stripPwshLineContinuations(rawBody) : stripPosixLineContinuations(rawBody);
  const { sanitized: rawSan, dbSanitized: rawDbSan, nestedBodies, pwshNested, spans } = inspectShellQuoteSpans(effectiveBody, false, undefined, isPwsh);
  const [sanitized, dbSanitized] = isPwsh ? [stripPwshBacktickEscapes(rawSan), stripPwshBacktickEscapes(rawDbSan)] : [normalizePosixParamExpansions(rawSan), normalizePosixParamExpansions(rawDbSan)];
  const body = unwrapSegmentPrefixes(sanitized, findUnwrappedBodyCmdIndex, isPwsh);
  let unwrappedDbCache: string | undefined;
  const getUnwrappedDb = (): string => (unwrappedDbCache ??= dbSanitized === sanitized ? body : unwrapSegmentPrefixes(dbSanitized, findUnwrappedBodyCmdIndex, isPwsh));
  let replUnwrappedDbCache: string | undefined;
  const getReplUnwrappedDb = (): string => (replUnwrappedDbCache ??= dbSanitized.includes('<') ? unwrapSegmentPrefixes(dbSanitized, findUnwrappedBodyCmdIndex, isPwsh, true) : getUnwrappedDb());
  const blockInteractive = (app: string): never => blockScriptPattern(`You passed '${app}' inside ${label}.`, `Because 'agent-exec.ts' is non-interactive, running TUI/REPL applications will hang indefinitely.`);
  const hasBackslashWinExe = !isPwsh && dbSanitized.includes('\\') && WIN_EXE_BSLASH_FAST_RE.test(dbSanitized);
  const checkTui = TUI_FAST_REGEX.test(body)
    || (dbSanitized !== sanitized && (body !== sanitized || getUnwrappedDb() !== dbSanitized) && TUI_FAST_REGEX.test(getUnwrappedDb()))
    || CMD_ATTACHED_SWITCH_FAST_RE.test(body)
    || hasBackslashWinExe;
  const hasSingleCmdStdin = depth === 0 && ctx.payload.type === 'command' && typeof ctx.payload.stdin === 'string' && ctx.payload.stdin.length > 0 && !/[;\n&|]/.test(body);
  const checkRepl = REPL_FAST_REGEX.test(dbSanitized) || (dbSanitized.includes('\\') && REPL_FAST_REGEX.test(getUnwrappedDb())) || hasBackslashWinExe;
  const hasRedirDiff = checkTui && checkRepl && dbSanitized.includes('<') && getReplUnwrappedDb() !== getUnwrappedDb();
  const canFuseBare = checkTui && checkRepl && !hasSingleCmdStdin && dbSanitized === sanitized && !hasRedirDiff;
  let fusedReplCmd: string | null = null;
  if (canFuseBare) {
    const fused = findBlockedTuiAndReplInBody(body, true, true);
    if (fused.tuiCmd !== null) blockInteractive(fused.tuiCmd);
    fusedReplCmd = fused.replCmd;
  } else if (checkTui) { const tuiCmd = findBlockedTuiOrReplInBody(getUnwrappedDb(), 'tui'); if (tuiCmd !== null) blockInteractive(tuiCmd); }
  const replCmd = checkRepl ? (findBlockedReplName(getReplUnwrappedDb(), hasSingleCmdStdin, canFuseBare, isPwsh) ?? fusedReplCmd) : null; if (replCmd !== null) blockInteractive(replCmd);
  const dbOrSshCmd = findInteractiveDbOrSshInBody(dbSanitized)
    ?? (dbSanitized.includes('\\') ? findInteractiveDbOrSshInBody(getUnwrappedDb()) : null);
  if (dbOrSshCmd !== null) blockInteractive(dbOrSshCmd);
  const pmWatch = findPmWrappedWatchInBody(getUnwrappedDb()); if (pmWatch !== null) blockScriptPattern(`You passed '${pmWatch}' inside ${label}.`, 'Continuous watch commands will hang indefinitely.');
  const isPosixShellCmd = ctx.payload.type === 'command'
    && POSIX_CMD_SHELL_SET.has(ctx.cmdBasename.toLowerCase().replace(POSIX_SHELL_EXT_RE, ''));
  const isWslTarget = ctx.payload.target === 'wsl2' || isPosixShellCmd;
  const watchBody = dbSanitized !== sanitized || dbSanitized.includes('\\') ? getUnwrappedDb() : body;
  if (WATCH_AND_SHELL_FAST_RE.test(watchBody)) {
    const hitRule = findTriggeredShellBodyRule(watchBody, SHELL_BODY_BLOCK_RULES, isWslTarget, isPwsh)
      ?? (watchBody !== dbSanitized ? findTriggeredShellBodyRule(dbSanitized, SHELL_BODY_BLOCK_RULES, isWslTarget, isPwsh) : null);
    if (hitRule !== null) blockScriptPattern(hitRule.hint.replace('{label}', label), hitRule.detail);
  }
  let sharedBodyIr: ShellProgramIR | undefined;
  const getSharedBodyIr = (): ShellProgramIR =>
    (sharedBodyIr ??= parseShellProgram(effectiveBody, isPwsh ? 'pwsh' : 'posix', { lineContinuationsStripped: true }));
  if (depth < 3) {
    for (let i = 0; i < nestedBodies.length; i++) scanShellBody(ctx, nestedBodies[i] ?? '', label, depth + 1, pwshNested.has(i));
    if (SSH_SCAN_HINT_RE.test(body)) {
      for (const sub of extractSshBodiesFromShellBody(body)) scanShellBody(ctx, sub, label, depth + 1);
    }
    if (dbSanitized.includes('<<<')) {
      for (const sub of collectUnquotedHerestringBodies(dbSanitized)) scanShellBody(ctx, sub, label, depth + 1);
    }
    if (!isPwsh && effectiveBody.includes('${') && effectiveBody.includes('+')) {
      const collapsedPlus = normalizePosixParamExpansions(effectiveBody, 0, true);
      if (collapsedPlus !== sanitized && collapsedPlus !== rawBody && collapsedPlus !== effectiveBody) scanShellBody(ctx, collapsedPlus, label, depth + 1, false);
    }
    guardFindCommandsInShellBody(effectiveBody, ctx, depth + 1, spans, isPwsh, getSharedBodyIr);
    guardShellBodySearchExecFlags(effectiveBody, spans, isPwsh, 0, getSharedBodyIr);
  }
  guardContainerCommandsInShellBody(effectiveBody, spans, hasSingleCmdStdin, (b, segArgs) => {
    const inner = extractDockerContainerBody(segArgs, b === 'kubectl'); if (inner !== null && depth < 3) scanShellBody(ctx, inner.body, label, depth + 1, inner.isPwsh);
  }, isPwsh, getSharedBodyIr);
}
export function scanExtractedScriptBody(ctx: ExecutionContext): void {
  const hasScriptOverride = ctx.payload.type === 'script' && Boolean(ctx.payload.templateOverride);
  const meta = (ctx.payload.type === 'eval' || (ctx.payload.type === 'script' && !hasScriptOverride)) ? resolvePayloadInterpAndExt(ctx.payload) : undefined;
  if (meta !== undefined && isKnownNonShellPayload(ctx.payload, ctx.evalInterpreterDefaulted, meta)) return;
  let rawBody = extractRawScriptBody(ctx);
  let fallbackMeta = meta;
  if (rawBody === null && hasScriptOverride && ctx.payload.type === 'script') {
    fallbackMeta = resolvePayloadInterpAndExt(ctx.payload);
    if (!isKnownNonShellPayload(ctx.payload, ctx.evalInterpreterDefaulted, fallbackMeta)) rawBody = readCachedScriptFile(ctx.payload, ctx.cwd);
  }
  if (rawBody !== null && (fallbackMeta === undefined || !isNonShellCodeBody(ctx.payload, rawBody, ctx.evalInterpreterDefaulted, undefined, fallbackMeta))) {
    const baseCmd = ctx.payload.type === 'command' ? ctx.cmdBasename.toLowerCase().replace(POSIX_SHELL_EXT_RE, '') : '';
    const isPwsh = (fallbackMeta !== undefined && (fallbackMeta.baseInterp === 'pwsh' || fallbackMeta.baseInterp === 'powershell' || fallbackMeta.scriptExt === '.ps1')) || baseCmd === 'pwsh' || baseCmd === 'powershell' || (DOCKER_CONTAINER_CMDS.has(baseCmd) && ctx.payload.type === 'command' && extractDockerContainerBody(ctx.args, baseCmd === 'kubectl')?.isPwsh === true);
    scanShellBody(ctx, rawBody, ctx.payload.type === 'eval' ? 'an eval payload' : 'an inline script', 0, isPwsh);
  }
}
