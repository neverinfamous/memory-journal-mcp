// @ts-nocheck
interface Span {
  start: number;
  end: number;
}

export interface NonCodeSpanOptions {
  includeHashComments?: boolean;
  includeSlashComments?: boolean;
  includeRegexLiterals?: boolean;
  allowMultilineQuotes?: boolean;
  noSingleQuoteEscape?: boolean;
  respectOpenQuoteEscapes?: boolean;
  ansiCSingleQuoteEscapes?: boolean;
  pwshQuoteMode?: boolean;
  cmdQuoteMode?: boolean;
  findSubstDoubleQuoteEnd?: (source: string, openQuoteIdx: number) => number;
}

function skipWhitespaceBackwardsIndex(source: string, idx: number): number {
  for (let i = idx - 1; i >= 0; i--) {
    const ch = source[i];
    if (ch !== ' ' && ch !== '\t' && ch !== '\r' && ch !== '\n') return i;
  }
  return -1;
}

const REGEX_PREV_KW_RE = /\b(?:return|throw|case|in|of|typeof|instanceof|void|delete|await|yield)$/;

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function looksLikeRegexStart(source: string, index: number): boolean {
  const prevIdx = skipWhitespaceBackwardsIndex(source, index);
  const prev = prevIdx >= 0 ? (source[prevIdx] ?? '') : '';
  if (prev === '+' || prev === '-') {
    const beforePrev = prevIdx > 0 ? source[prevIdx - 1] : '';
    return beforePrev !== prev;
  }
  if (prev === '' || '(=,[!&|?:;~^*/{(\n'.includes(prev)) return true;
  const prevCode = source.charCodeAt(prevIdx);
  if (prevCode < 97 || prevCode > 122) return false;
  const before = source.slice(Math.max(0, prevIdx - 11), prevIdx + 1);
  return REGEX_PREV_KW_RE.test(before);
}

function findClosingRegexSlashEnd(source: string, index: number): { end: number; failedEol: number } {
  let inClass = false;
  let i = index;
  while (i < source.length) {
    const ch = source[i];
    if (ch === '\\') { i += 2; continue; }
    if (ch === '\n' || ch === '\r') return { end: -1, failedEol: i };
    if (ch === '[' && !inClass) { inClass = true; i += 1; continue; }
    if (ch === ']' && inClass) { inClass = false; i += 1; continue; }
    if (ch === '/' && !inClass) return { end: i, failedEol: -1 };
    i += 1;
  }
  return { end: -1, failedEol: source.length };
}

interface NonCodeCursor {
  nextNlIdx: number;
  nextExprIdx: number;
  failedRegexEolOffset: number;
}

type TemplateFrame = { kind: 'template' } | { kind: 'expr'; depth: number };

function stepTemplateBody(source: string, i: number, stack: TemplateFrame[], cursor: NonCodeCursor): number {
  let cur = i;
  while (cur < source.length) {
    const tickIdx = source.indexOf('`', cur);
    if (cursor.nextExprIdx === -2 || (cursor.nextExprIdx !== -1 && cursor.nextExprIdx < cur)) {
      cursor.nextExprIdx = source.indexOf('${', cur);
    }
    const exprIdx = cursor.nextExprIdx;
    if (tickIdx === -1 && exprIdx === -1) return source.length;
    const nextIdx = tickIdx !== -1 && (exprIdx === -1 || tickIdx < exprIdx) ? tickIdx : exprIdx;
    if (hasOddBackslashesBefore(source, nextIdx, cur)) {
      cur = nextIdx + 1;
      continue;
    }
    if (nextIdx === tickIdx) {
      stack.pop();
      return tickIdx + 1;
    }
    stack.push({ kind: 'expr', depth: 1 });
    return exprIdx + 2;
  }
  return source.length;
}

function stepTemplateExpr(
  source: string,
  i: number,
  topExpr: { kind: 'expr'; depth: number },
  stack: TemplateFrame[],
  options: NonCodeSpanOptions,
  cursor: NonCodeCursor,
): number {
  const { includeSlashComments = true, includeRegexLiterals = true } = options;
  const ch = source[i];
  if (includeSlashComments && ch === '/' && source[i + 1] === '/') {
    const end = source.indexOf('\n', i + 2);
    return end === -1 ? source.length : end;
  }
  if (includeSlashComments && ch === '/' && source[i + 1] === '*') {
    const endBlock = source.indexOf('*/', i + 2);
    return endBlock === -1 ? source.length : endBlock + 2;
  }
  if (includeRegexLiterals && ch === '/' && source[i + 1] !== '/' && source[i + 1] !== '*' && i > cursor.failedRegexEolOffset && looksLikeRegexStart(source, i)) {
    const regexCheck = findClosingRegexSlashEnd(source, i + 1);
    if (regexCheck.end !== -1) {
      let end = regexCheck.end + 1;
      while (end < source.length && isAsciiLetter(source.charCodeAt(end))) end += 1;
      return end;
    }
    cursor.failedRegexEolOffset = regexCheck.failedEol;
  }
  if (ch === "'" || ch === '"') return closeQuote(source, i + 1, ch, options, cursor);
  if (ch === '`') {
    stack.push({ kind: 'template' });
    return i + 1;
  }
  if (ch === '{') topExpr.depth += 1;
  else if (ch === '}') {
    topExpr.depth -= 1;
    if (topExpr.depth === 0) stack.pop();
  }
  return i + 1;
}

function hasOddBackslashesBefore(str: string, idx: number, floor: number, escCode = 92): boolean {
  let count = 0;
  for (let k = idx - 1; k >= floor && str.charCodeAt(k) === escCode; k--) count++;
  return (count & 1) === 1;
}

function closeTemplateLiteral(source: string, index: number, options: NonCodeSpanOptions, cursor: NonCodeCursor): number {
  let i = index;
  while (i < source.length) {
    const tickIdx = source.indexOf('`', i);
    if (cursor.nextExprIdx === -2 || (cursor.nextExprIdx !== -1 && cursor.nextExprIdx < i)) {
      cursor.nextExprIdx = source.indexOf('${', i);
    }
    const exprIdx = cursor.nextExprIdx;
    if (tickIdx === -1 && exprIdx === -1) return source.length;
    const nextIdx = tickIdx !== -1 && (exprIdx === -1 || tickIdx < exprIdx) ? tickIdx : exprIdx;
    if (hasOddBackslashesBefore(source, nextIdx, index)) { i = nextIdx + 1; continue; }
    if (nextIdx === tickIdx) return tickIdx + 1;
    i = exprIdx;
    break;
  }
  if (i >= source.length) return source.length;
  const stack: TemplateFrame[] = [{ kind: 'template' }, { kind: 'expr', depth: 1 }];
  i += 2;
  while (i < source.length && stack.length > 0) {
    const top = stack[stack.length - 1];
    if (top === undefined) break;
    i = top.kind === 'template'
      ? stepTemplateBody(source, i, stack, cursor)
      : stepTemplateExpr(source, i, top, stack, options, cursor);
  }
  return i;
}

const SPAN_DELIM_WITH_HASH_RE = /['"`#/]/g;
const SPAN_DELIM_NO_HASH_RE = /['"`/]/g;
const SPAN_QUOTES_ONLY_RE = /['"`]/g;
const SPAN_CMD_QUOTE_RE = /"/g;
const HASH_COMMENT_PREV_RE = /[\s;(]/;
const PWSH_HASH_COMMENT_PREV_RE = /[\s;(|&){}]/;

function scanHashCommentSpan(source: string, index: number, isPwsh: boolean, isShell: boolean): Span | null {
  if (isPwsh && index > 0 && source[index - 1] === '<' && (index === 1 || PWSH_HASH_COMMENT_PREV_RE.test(source[index - 2] ?? ''))) {
    const closeIdx = source.indexOf('#>', index + 1);
    return { start: index - 1, end: closeIdx === -1 ? source.length : closeIdx + 2 };
  }
  if (isShell && !isPwsh && index >= 2 && source[index - 1] === '{' && source[index - 2] === '$') {
    return null;
  }
  const prevRe = (isPwsh || isShell) ? PWSH_HASH_COMMENT_PREV_RE : HASH_COMMENT_PREV_RE;
  if (index === 0 || prevRe.test(source[index - 1] ?? '')) {
    const nlIdx = source.indexOf('\n', index + 1);
    return { start: index, end: nlIdx === -1 ? source.length : nlIdx };
  }
  return null;
}

/** [INTENT]: Quote, regex-literal, and comment spans so healers do not rewrite non-code or literal contents. */
export function buildNonCodeSpans(source: string, options: NonCodeSpanOptions = {}): Span[] {
  const { includeHashComments = false, includeSlashComments = true, includeRegexLiterals = true } = options;
  const spans: Span[] = [];
  const cursor: NonCodeCursor = { nextNlIdx: -2, nextExprIdx: -2, failedRegexEolOffset: -1 };
  let index = 0;
  let failedRegexEolOffset = -1;
  const delimRe = options.cmdQuoteMode === true
    ? SPAN_CMD_QUOTE_RE
    : (includeHashComments
      ? SPAN_DELIM_WITH_HASH_RE
      : ((includeSlashComments || includeRegexLiterals) ? SPAN_DELIM_NO_HASH_RE : SPAN_QUOTES_ONLY_RE));
  while (index < source.length) {
    delimRe.lastIndex = index;
    const delimMatch = delimRe.exec(source);
    if (delimMatch === null) break;
    index = delimMatch.index;
    const ch = source[index];
    if (includeSlashComments && ch === '/' && source[index + 1] === '/') {
      const start = index;
      const nlIdx = source.indexOf('\n', index + 2);
      index = nlIdx === -1 ? source.length : nlIdx;
      spans.push({ start, end: index });
      continue;
    }
    if (includeSlashComments && ch === '/' && source[index + 1] === '*') {
      const start = index;
      const closeIdx = source.indexOf('*/', index + 2);
      index = closeIdx === -1 ? source.length : closeIdx + 2;
      spans.push({ start, end: index });
      continue;
    }
    if (includeHashComments && ch === '#') {
      const isShell = options.noSingleQuoteEscape === true || options.ansiCSingleQuoteEscapes === true;
      const hashSpan = scanHashCommentSpan(source, index, options.pwshQuoteMode === true, isShell);
      if (hashSpan !== null) { spans.push(hashSpan); index = hashSpan.end; continue; }
    }
    if (includeRegexLiterals && ch === '/' && source[index + 1] !== '/' && source[index + 1] !== '*' && index > failedRegexEolOffset && looksLikeRegexStart(source, index)) {
      const start = index;
      const regexCheck = findClosingRegexSlashEnd(source, index + 1);
      if (regexCheck.end !== -1) {
        let end = regexCheck.end + 1;
        while (end < source.length && isAsciiLetter(source.charCodeAt(end))) end += 1;
        spans.push({ start, end });
        index = end;
        continue;
      }
      failedRegexEolOffset = regexCheck.failedEol;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const isCmd = options.cmdQuoteMode === true;
      const isPwsh = !isCmd && options.pwshQuoteMode === true;
      if (ch === '`' && isPwsh) { index += 1; continue; }
      const escCode = isCmd ? 94 : (isPwsh ? 96 : 92);
      if (options.respectOpenQuoteEscapes === true && hasOddBackslashesBefore(source, index, 0, escCode)) {
        index += 1;
        continue;
      }
      const start = index;
      const quote = ch;
      index = quote === '`'
        ? closeTemplateLiteral(source, index + 1, options, cursor)
        : (quote === '"' && options.findSubstDoubleQuoteEnd !== undefined
          ? options.findSubstDoubleQuoteEnd(source, start)
          : closeQuote(source, index + 1, quote, options, cursor));
      spans.push({ start, end: index });
      continue;
    }
    index += 1;
  }
  return spans;
}

function closeQuote(source: string, index: number, quote: string, options: NonCodeSpanOptions | undefined, cursor: NonCodeCursor): number {
  const isCmd = options?.cmdQuoteMode === true;
  const isPwsh = !isCmd && options?.pwshQuoteMode === true;
  const escCode = isPwsh ? 96 : 92;
  const isAnsiC = !isCmd && !isPwsh && quote === "'" && options?.ansiCSingleQuoteEscapes === true && index >= 2 && source[index - 2] === '$' && !hasOddBackslashesBefore(source, index - 2, 0);
  const escapes = isCmd ? false : (quote === "'" ? (!isPwsh && (isAnsiC || options?.noSingleQuoteEscape !== true)) : true);
  const checkNewline = quote !== '`' && options?.allowMultilineQuotes !== true;
  let pos = index;
  while (pos < source.length) {
    const qIdx = source.indexOf(quote, pos);
    let nlIdx = -1;
    if (checkNewline) {
      if (cursor.nextNlIdx === -2 || (cursor.nextNlIdx !== -1 && cursor.nextNlIdx < pos)) {
        cursor.nextNlIdx = source.indexOf('\n', pos);
      }
      nlIdx = cursor.nextNlIdx;
    }
    if (nlIdx !== -1 && (qIdx === -1 || nlIdx < qIdx)) {
      if (escapes && hasOddBackslashesBefore(source, nlIdx, index, escCode)) { pos = nlIdx + 1; continue; }
      return nlIdx;
    }
    if (qIdx === -1) return source.length;
    if (escapes && hasOddBackslashesBefore(source, qIdx, index, escCode)) { pos = qIdx + 1; continue; }
    if ((isPwsh || isCmd) && source[qIdx + 1] === quote) { pos = qIdx + 2; continue; }
    return qIdx + 1;
  }
  return source.length;
}

export function findSpanContaining(spans: readonly Span[], index: number): Span | undefined {
  let lo = 0;
  let hi = spans.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const span = spans[mid];
    if (span === undefined) break;
    if (index < span.start) {
      hi = mid - 1;
    } else if (index >= span.end) {
      lo = mid + 1;
    } else {
      return span;
    }
  }
  return undefined;
}

export function isIndexInSpans(spans: readonly Span[], index: number): boolean {
  return findSpanContaining(spans, index) !== undefined;
}

function extractReplaceOffset(args: readonly unknown[]): unknown {
  return typeof args[args.length - 1] === 'object' && args[args.length - 1] !== null
    ? args[args.length - 3]
    : args[args.length - 2];
}

export function replaceOutsideQuotes(
  source: string,
  pattern: RegExp,
  replacer: (match: string) => string,
  options?: NonCodeSpanOptions,
  precomputedSpans?: readonly Span[] | null,
): string {
  const globalPattern = pattern.global ? pattern : new RegExp(pattern.source, `${pattern.flags}g`);
  globalPattern.lastIndex = 0;
  let spans = precomputedSpans ?? null;
  return source.replace(globalPattern, (match: string, ...args: unknown[]) => {
    const offset = extractReplaceOffset(args);
    if (typeof offset === 'number') {
      spans ??= buildNonCodeSpans(source, options);
      if (isIndexInSpans(spans, offset)) return match;
    }
    return replacer(match);
  });
}

export interface CodeScanState {
  inSingle: boolean;
  inDouble: boolean;
  inBacktick: boolean;
  inLineComment: boolean;
  inBlockComment: boolean;
  inRegex: boolean;
  inRegexClass: boolean;
  failedRegexEolOffset: number;
  nextExprIdx: number;
  templateExprDepths: number[];
}

export function createCodeScanState(): CodeScanState {
  return {
    inSingle: false,
    inDouble: false,
    inBacktick: false,
    inLineComment: false,
    inBlockComment: false,
    inRegex: false,
    inRegexClass: false,
    failedRegexEolOffset: -1,
    nextExprIdx: -2,
    templateExprDepths: [],
  };
}

function skipQuotedEnd(code: string, start: number, quote: string): number {
  let j = start;
  while (j < code.length) {
    const qIdx = code.indexOf(quote, j);
    if (qIdx === -1) break;
    if (!hasOddBackslashesBefore(code, qIdx, start)) return qIdx;
    j = qIdx + 1;
  }
  return code.length - 1;
}

function skipBacktickEnd(code: string, start: number, state: CodeScanState): number {
  let j = start;
  while (j < code.length) {
    const tickIdx = code.indexOf('`', j);
    if (state.nextExprIdx === -2 || (state.nextExprIdx !== -1 && state.nextExprIdx < j)) {
      state.nextExprIdx = code.indexOf('${', j);
    }
    const exprIdx = state.nextExprIdx;
    if (tickIdx === -1 && exprIdx === -1) break;
    const nextIdx = tickIdx !== -1 && (exprIdx === -1 || tickIdx < exprIdx) ? tickIdx : exprIdx;
    if (hasOddBackslashesBefore(code, nextIdx, start)) { j = nextIdx + 1; continue; }
    if (nextIdx === tickIdx) { state.inBacktick = false; return tickIdx; }
    state.inBacktick = false;
    state.templateExprDepths.push(1);
    return exprIdx + 1;
  }
  return code.length - 1;
}

// [INTENT]: Shared jump-index string/comment/regex/template-expr scanner returning the span end index to skip (or null for active code).
export function stepCodeScanState(code: string, i: number, state: CodeScanState): number | null {
  if (!state.inBlockComment && !state.inBacktick && !state.inLineComment && !state.inRegex && !state.inSingle && !state.inDouble) {
    const c = code.charCodeAt(i);
    if (c !== 47 && c !== 39 && c !== 34 && c !== 96 && (state.templateExprDepths.length === 0 || (c !== 123 && c !== 125))) {
      return null;
    }
  }
  const ch = code[i];
  const next = code[i + 1];
  if (state.inLineComment) {
    state.inLineComment = false;
    const nl = code.indexOf('\n', i);
    return nl === -1 ? code.length - 1 : nl;
  }
  if (state.inBlockComment) {
    const close = code.indexOf('*/', i);
    if (close === -1) return code.length - 1;
    state.inBlockComment = false;
    return close + 1;
  }
  if (state.inRegex) {
    if (ch === '\\') return i + 1;
    if (ch === '\n' || ch === '\r') { state.inRegex = false; state.inRegexClass = false; return i; }
    if (ch === '[' && !state.inRegexClass) { state.inRegexClass = true; return i; }
    if (ch === ']' && state.inRegexClass) { state.inRegexClass = false; return i; }
    if (ch === '/' && !state.inRegexClass) { state.inRegex = false; return i; }
    return i;
  }
  if (state.inSingle) { state.inSingle = false; return skipQuotedEnd(code, i, "'"); }
  if (state.inDouble) { state.inDouble = false; return skipQuotedEnd(code, i, '"'); }
  if (state.inBacktick) return skipBacktickEnd(code, i, state);
  if (state.templateExprDepths.length > 0) {
    if (ch === '{') {
      const topIdx = state.templateExprDepths.length - 1;
      state.templateExprDepths[topIdx] = (state.templateExprDepths[topIdx] ?? 0) + 1;
    } else if (ch === '}') {
      const top = (state.templateExprDepths[state.templateExprDepths.length - 1] ?? 1) - 1;
      if (top <= 0) {
        state.templateExprDepths.pop();
        return skipBacktickEnd(code, i + 1, state);
      }
      state.templateExprDepths[state.templateExprDepths.length - 1] = top;
    }
  }
  if (ch === '/' && next === '/') {
    const nl = code.indexOf('\n', i + 2);
    return nl === -1 ? code.length - 1 : nl;
  }
  if (ch === '/' && next === '*') {
    const close = code.indexOf('*/', i + 2);
    if (close === -1) { state.inBlockComment = true; return code.length - 1; }
    return close + 1;
  }
  if (ch === '/' && i > state.failedRegexEolOffset && looksLikeRegexStart(code, i)) {
    const regexCheck = findClosingRegexSlashEnd(code, i + 1);
    if (regexCheck.end !== -1) return regexCheck.end;
    state.failedRegexEolOffset = regexCheck.failedEol;
  }
  if (ch === "'" || ch === '"') return skipQuotedEnd(code, i + 1, ch);
  if (ch === '`') { state.inBacktick = true; return skipBacktickEnd(code, i + 1, state); }
  return null;
}
