// @ts-nocheck
/**
 * [INTENT]: Zero-dependency, single-pass O(N) shell lexer supporting POSIX (`bash`/`sh`),
 * PowerShell (`pwsh`/`powershell`), and Windows Command Prompt (`cmd`) dialects.
 */
import {
  type ShellDialect,
  type ShellSpan,
  decodeAnsiCString,
  decodePwshDoubleQuotedInner,
  extractDoubleQuotedCommandSubstitutions,
  findDoubleQuotedBacktickEnd,
  findDoubleQuotedEndWithSubst,
  findDoubleQuotedParamSubstEnd,
  findDoubleQuotedParenSubstEnd,
  isPwshDoubleQuote,
  isPwshSingleQuote,
  scanPwshHereString,
  unescapeDoubleQuotedInner,
} from './shell-subst.js';
import { PWSH_SIMPLE_ESCAPES, findAnsiCSingleQuoteClose } from './shell-escape-decode.js';
import { consumeHeredocBodySpan, isPosixArithmeticOpen, type PosixArithParenCache } from './shell-heredoc-spans.js';
import { stripShellCommentsAndContinuations } from './shell-heredoc.js';
import { scanPwshSingleQuotedPiece as scanPwshSinglePiece } from './shell-quote-strip.js';
import { POSIX_BRACE_CLOSE_NEXT_RE, isPwshScriptBlockOpen, matchControlOperatorAt, matchGroupBraceAt, matchRedirOperatorAt } from './shell-lexer-operators.js';

export type { ShellDialect, ShellSpan };
export type ShellWordQuoteKind = 'unquoted' | 'single' | 'double' | 'ansi-c' | 'mixed';
export type ShellOperatorKind = '|' | '|&' | '||' | '&&' | ';' | ';;' | ';&' | ';;&' | '&' | '\n';
export type ShellGroupBrace = '(' | ')' | '{' | '}';
export type ShellRedirOp = '<' | '>' | '>>' | '>|' | '<<<' | '<<' | '<<-' | '<>' | '<&' | '>&' | '&>' | '&>>';

export interface ShellWordToken {
  readonly kind: 'word';
  readonly raw: string;
  readonly decoded: string;
  readonly quoteKind: ShellWordQuoteKind;
  readonly wasQuoted: boolean;
  readonly span: ShellSpan;
}

export interface ShellOperatorToken {
  readonly kind: 'operator';
  readonly op: ShellOperatorKind;
  readonly span: ShellSpan;
}

export interface ShellGroupToken {
  readonly kind: 'group';
  readonly brace: ShellGroupBrace;
  readonly span: ShellSpan;
}

export interface ShellRedirToken {
  readonly kind: 'redir';
  readonly fd: string;
  readonly op: ShellRedirOp;
  readonly rawOp: string;
  readonly span: ShellSpan;
}

export type ShellToken = ShellWordToken | ShellOperatorToken | ShellGroupToken | ShellRedirToken;

export interface ShellNestedSource {
  readonly code: string;
  readonly dialect: ShellDialect;
  readonly kind: 'command-subst' | 'backtick-subst' | 'process-subst' | 'heredoc';
}

export interface ShellLexOptions {
  readonly lineContinuationsStripped?: boolean;
  readonly commentsStripped?: boolean;
}

export interface ShellLexResult {
  readonly dialect: ShellDialect;
  readonly normalizedSource: string;
  readonly tokens: readonly ShellToken[];
  readonly nonCodeSpans: readonly ShellSpan[];
  readonly quoteSpans: readonly ShellSpan[];
  readonly nestedSources: readonly ShellNestedSource[];
}

interface PendingHeredoc {
  readonly delim: string;
  readonly stripTabs: boolean;
  readonly quoted: boolean;
}

interface LexState {
  readonly dialect: ShellDialect;
  readonly tokens: ShellToken[];
  readonly nonCodeSpans: ShellSpan[];
  readonly quoteSpans: ShellSpan[];
  readonly nestedSources: ShellNestedSource[];
  readonly pendingHeredocs: PendingHeredoc[];
  groupBraceDepth: number;
  // [INVARIANT]: Per-frame inner `(...)` nesting stack (lazily allocated on POSIX `((`) so inner `))` never prematurely closes `((`.
  arithInnerParens: number[] | null;
  expectHeredocMode: 'exact' | 'strip-tabs' | null;
}

const QFLAG_SINGLE = 1;
const QFLAG_DOUBLE = 2;
const QFLAG_ANSI_C = 4;
const QFLAG_UNQUOTED = 8;

function resolveWordQuoteKind(flags: number): ShellWordQuoteKind {
  if (flags === 0 || flags === QFLAG_UNQUOTED) return 'unquoted';
  if (flags === QFLAG_SINGLE) return 'single';
  if (flags === QFLAG_DOUBLE) return 'double';
  if (flags === QFLAG_ANSI_C) return 'ansi-c';
  return 'mixed';
}

const BACKTICK_UNESCAPE_RE = /\\([\\`"$])/g;

function consumePendingHeredocs(src: string, startPos: number, state: LexState): number {
  let pos = startPos;
  for (const hd of state.pendingHeredocs) {
    const bodyStart = pos;
    const { bodyEnd, afterDelimPos } = consumeHeredocBodySpan(src, bodyStart, hd.delim, hd.stripTabs);
    pos = afterDelimPos;
    state.nonCodeSpans.push({ start: bodyStart, end: afterDelimPos });
    const heredocText = src.slice(bodyStart, bodyEnd);
    if (heredocText.trim().length > 0) {
      state.nestedSources.push({ code: heredocText, dialect: state.dialect, kind: 'heredoc' });
      if (state.dialect === 'posix' && !hd.quoted && (heredocText.includes('$(') || heredocText.includes('`'))) {
        for (const sub of extractDoubleQuotedCommandSubstitutions(heredocText, false)) {
          state.nestedSources.push({ code: sub, dialect: 'posix', kind: 'command-subst' });
        }
      }
    }
  }
  state.pendingHeredocs.length = 0;
  return pos;
}

function shouldBreakWordAt(src: string, i: number, state: LexState, localBraceDepth: number): boolean {
  const ch = src.charAt(i);
  if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '|' || ch === '&' || ch === '(' || ch === ')') return true;
  if (ch === ';' && state.dialect !== 'cmd') return true;
  if ((ch === '<' || ch === '>') && !(state.dialect === 'posix' && src[i + 1] === '(')) return true;
  if (state.dialect === 'pwsh') {
    return (ch === '{' && src[i + 1] !== '}' && isPwshScriptBlockOpen(src, i))
      || (ch === '}' && state.groupBraceDepth > 0 && localBraceDepth === 0);
  }
  if (state.dialect === 'posix' && ch === '}' && state.groupBraceDepth > 0 && localBraceDepth === 0) {
    const next = src[i + 1];
    return next === undefined || POSIX_BRACE_CLOSE_NEXT_RE.test(next);
  }
  return false;
}

function stepCmdWordPiece(src: string, i: number, state: LexState): { nextIdx: number; piece: string; flag: number } | null {
  const ch = src.charAt(i);
  if (ch === '^' && i + 1 < src.length) return { nextIdx: i + 2, piece: src.charAt(i + 1), flag: QFLAG_UNQUOTED };
  if (ch !== '"') return null;
  let cur = i + 1;
  let chunkStart = cur;
  let piece = '';
  while (cur < src.length) {
    const q = src.indexOf('"', cur);
    if (q === -1) { piece += src.slice(chunkStart); cur = src.length; break; }
    if (src[q + 1] === '"') { piece += `${src.slice(chunkStart, q)}"`; cur = q + 2; chunkStart = cur; continue; }
    piece += src.slice(chunkStart, q);
    cur = q + 1;
    break;
  }
  state.nonCodeSpans.push({ start: i, end: cur });
  state.quoteSpans.push({ start: i, end: cur });
  return { nextIdx: cur, piece, flag: QFLAG_DOUBLE };
}

function stepSubstPiece(src: string, i: number, state: LexState): { nextIdx: number; piece: string; flag: number } | null {
  const ch = src.charAt(i);
  const isPwsh = state.dialect === 'pwsh';
  if ((ch === '$' || (!isPwsh && (ch === '<' || ch === '>'))) && src[i + 1] === '(') {
    const end = findDoubleQuotedParenSubstEnd(src, i + 2, 0, isPwsh);
    const closeEnd = end < src.length ? end + 1 : src.length;
    const sub = src.slice(i + 2, end).trim();
    if (sub.length > 0) state.nestedSources.push({ code: sub, dialect: state.dialect, kind: ch === '$' ? 'command-subst' : 'process-subst' });
    return { nextIdx: closeEnd, piece: src.slice(i, closeEnd), flag: QFLAG_UNQUOTED };
  }
  if (ch === '$' && src[i + 1] === '{') {
    const rawEnd = isPwsh ? src.indexOf('}', i + 2) : findDoubleQuotedParamSubstEnd(src, i + 2, 0, false);
    const end = rawEnd === -1 ? src.length : rawEnd;
    const closeEnd = end < src.length ? end + 1 : src.length;
    if (!isPwsh) {
      for (const sub of extractDoubleQuotedCommandSubstitutions(src.slice(i + 2, end), false, true)) {
        state.nestedSources.push({ code: sub, dialect: 'posix', kind: 'command-subst' });
      }
    }
    return { nextIdx: closeEnd, piece: src.slice(i, closeEnd), flag: QFLAG_UNQUOTED };
  }
  if (!isPwsh && ch === '`') {
    const end = findDoubleQuotedBacktickEnd(src, i + 1);
    const closeEnd = end < src.length ? end + 1 : src.length;
    state.nonCodeSpans.push({ start: i, end: closeEnd });
    const rawSub = src.slice(i + 1, end);
    const sub = (rawSub.includes('\\') ? rawSub.replace(BACKTICK_UNESCAPE_RE, '$1') : rawSub).trim();
    if (sub.length > 0) state.nestedSources.push({ code: sub, dialect: 'posix', kind: 'backtick-subst' });
    return { nextIdx: closeEnd, piece: src.slice(i, closeEnd), flag: QFLAG_UNQUOTED };
  }
  return null;
}

function stepQuotedOrSubstPiece(src: string, i: number, state: LexState): { nextIdx: number; piece: string; flag: number } | null {
  if (state.dialect === 'cmd') return stepCmdWordPiece(src, i, state);
  const ch = src.charAt(i);
  const isPwsh = state.dialect === 'pwsh';
  if (ch === (isPwsh ? '`' : '\\') && i + 1 < src.length) {
    const nextCh = src.charAt(i + 1);
    const piece = isPwsh ? (PWSH_SIMPLE_ESCAPES.get(nextCh) ?? nextCh) : nextCh;
    return { nextIdx: i + 2, piece, flag: QFLAG_UNQUOTED };
  }
  if (!isPwsh && ch === '$' && src[i + 1] === "'") {
    const end = findAnsiCSingleQuoteClose(src, i + 2);
    const closeEnd = end < src.length ? end + 1 : src.length;
    state.nonCodeSpans.push({ start: i + 1, end: closeEnd });
    state.quoteSpans.push({ start: i + 1, end: closeEnd });
    return { nextIdx: closeEnd, piece: decodeAnsiCString(src.slice(i + 2, end)), flag: QFLAG_ANSI_C };
  }
  if (isPwsh && ch === '@') {
    const hs = scanPwshHereString(src, i);
    if (hs !== null) {
      state.nonCodeSpans.push({ start: i, end: hs.endIdx });
      state.quoteSpans.push({ start: i, end: hs.endIdx });
      const rawInner = src.slice(hs.innerStart, hs.innerEnd);
      if (hs.isDouble) {
        for (const sub of extractDoubleQuotedCommandSubstitutions(rawInner, true)) {
          state.nestedSources.push({ code: sub, dialect: state.dialect, kind: 'command-subst' });
        }
      }
      return { nextIdx: hs.endIdx, piece: hs.isDouble ? decodePwshDoubleQuotedInner(rawInner) : rawInner, flag: hs.isDouble ? QFLAG_DOUBLE : QFLAG_SINGLE };
    }
  }
  if (isPwsh ? isPwshSingleQuote(ch) : ch === "'") {
    let closeEnd: number;
    let piece: string;
    if (!isPwsh) {
      const q = src.indexOf("'", i + 1);
      closeEnd = q === -1 ? src.length : q + 1;
      piece = src.slice(i + 1, q === -1 ? src.length : q);
    } else {
      ({ closeEnd, piece } = scanPwshSinglePiece(src, i));
    }
    state.nonCodeSpans.push({ start: i, end: closeEnd });
    state.quoteSpans.push({ start: i, end: closeEnd });
    return { nextIdx: closeEnd, piece, flag: QFLAG_SINGLE };
  }
  if ((isPwsh ? isPwshDoubleQuote(ch) : ch === '"') || (!isPwsh && ch === '$' && src[i + 1] === '"')) {
    const openIdx = ch === '$' ? i + 1 : i;
    const closeEnd = findDoubleQuotedEndWithSubst(src, openIdx, isPwsh);
    let escCount = 0;
    const escChar = isPwsh ? '`' : '\\';
    for (let k = closeEnd - 2; k > openIdx && src[k] === escChar; k--) escCount++;
    const hasClose = closeEnd > openIdx + 1 && (isPwsh ? isPwshDoubleQuote(src[closeEnd - 1]) : src[closeEnd - 1] === '"') && escCount % 2 === 0;
    const rawInner = src.slice(openIdx + 1, hasClose ? closeEnd - 1 : closeEnd);
    state.nonCodeSpans.push({ start: openIdx, end: closeEnd });
    state.quoteSpans.push({ start: openIdx, end: closeEnd });
    for (const sub of extractDoubleQuotedCommandSubstitutions(rawInner, isPwsh)) {
      state.nestedSources.push({ code: sub, dialect: state.dialect, kind: 'command-subst' });
    }
    const piece = isPwsh ? decodePwshDoubleQuotedInner(rawInner) : unescapeDoubleQuotedInner(rawInner);
    return { nextIdx: closeEnd, piece, flag: QFLAG_DOUBLE };
  }
  return stepSubstPiece(src, i, state);
}

function isWordSpecialChar(ch: string, isCmd: boolean): boolean {
  if (isCmd) return ch === '"' || ch === '^';
  return ch === "'" || ch === '"' || ch === '$' || ch === '\\' || ch === '`' || ch === '<' || ch === '>' || ch === '@' || isPwshSingleQuote(ch) || isPwshDoubleQuote(ch);
}

// [INTENT]: ASCII bytes strictly outside whitespace, operators, quotes, escapes, braces, comments, cmd carets, and PowerShell here-string sigils.
const PLAIN_WORD_CHAR = new Uint8Array(128).fill(1);
for (const ch of ' \t\n\r|&();<>{}"\'$\\`^#@') PLAIN_WORD_CHAR[ch.charCodeAt(0)] = 0;

function consumeWordToken(src: string, start: number, state: LexState): { token: ShellWordToken; nextPos: number } {
  let i = start;
  let plainStart = start;
  let decoded = '';
  let hasParts = false;
  let quoteFlags = 0;
  let localBraceDepth = 0;
  const isCmd = state.dialect === 'cmd';
  while (i < src.length) {
    const code = src.charCodeAt(i);
    if (code < 128 && PLAIN_WORD_CHAR[code] === 1) { i++; continue; }
    if (i > start && shouldBreakWordAt(src, i, state, localBraceDepth)) break;
    const ch = src.charAt(i);
    if (isWordSpecialChar(ch, isCmd)) {
      const stepped = stepQuotedOrSubstPiece(src, i, state);
      if (stepped !== null) {
        if (i > plainStart) { decoded += src.slice(plainStart, i); quoteFlags |= QFLAG_UNQUOTED; }
        decoded += stepped.piece;
        quoteFlags |= stepped.flag;
        hasParts = true;
        i = stepped.nextIdx;
        plainStart = i;
        continue;
      }
    }
    if (ch === '{') localBraceDepth++;
    else if (ch === '}' && localBraceDepth > 0) localBraceDepth--;
    i++;
  }
  if (!hasParts) {
    const raw = src.slice(start, i);
    return { token: { kind: 'word', raw, decoded: raw, quoteKind: 'unquoted', wasQuoted: false, span: { start, end: i } }, nextPos: i };
  }
  if (i > plainStart) { decoded += src.slice(plainStart, i); quoteFlags |= QFLAG_UNQUOTED; }
  const quoteKind = resolveWordQuoteKind(quoteFlags);
  const wasQuoted = (quoteFlags & (QFLAG_SINGLE | QFLAG_DOUBLE | QFLAG_ANSI_C)) !== 0;
  return {
    token: { kind: 'word', raw: src.slice(start, i), decoded, quoteKind, wasQuoted, span: { start, end: i } },
    nextPos: i,
  };
}

/** [INTENT]: Returns true when an unquoted single `&` in PowerShell sits at invocation start (call operator `& cmd`). */
function isPwshCallOperatorPrevToken(prevTok: ShellToken | undefined): boolean {
  return prevTok === undefined || prevTok.kind === 'operator' || (prevTok.kind === 'group' && (prevTok.brace === '(' || prevTok.brace === '{'));
}

/** [INTENT]: Lex a shell snippet in a single O(N) pass into typed word, operator, group, and redirection tokens. */
export function lexShell(source: string, dialect: ShellDialect = 'posix', options?: ShellLexOptions): ShellLexResult {
  const skipCommentAndContStrip = options?.commentsStripped === true && options?.lineContinuationsStripped === true;
  const { clean, commentSpans } = skipCommentAndContStrip
    ? { clean: source, commentSpans: [] as readonly ShellSpan[] }
    : stripShellCommentsAndContinuations(source, dialect, options?.lineContinuationsStripped === true, options?.commentsStripped === true);
  const state: LexState = {
    dialect, tokens: [], nonCodeSpans: commentSpans.length > 0 ? [...commentSpans] : [],
    quoteSpans: [], nestedSources: [], pendingHeredocs: [], groupBraceDepth: 0, arithInnerParens: null, expectHeredocMode: null,
  };
  const arithParenCache: PosixArithParenCache = {};
  let pos = 0;
  while (pos < clean.length) {
    const ch = clean.charAt(pos);
    if (ch === ' ' || ch === '\t' || (ch === '\r' && (dialect !== 'pwsh' || clean[pos + 1] === '\n'))) { pos++; continue; }
    if (ch === '\n' || (dialect === 'pwsh' && ch === '\r')) {
      state.tokens.push({ kind: 'operator', op: '\n', span: { start: pos, end: pos + 1 } });
      state.expectHeredocMode = null;
      pos++;
      if (ch === '\n' && state.pendingHeredocs.length > 0) pos = consumePendingHeredocs(clean, pos, state);
      continue;
    }
    const c = clean.charCodeAt(pos);
    // [INVARIANT]: Match redirections before control operators so POSIX `&>`/`&>>` redirections are not consumed as background `&`.
    const redir = (c === 60 || c === 62 || c === 38 || (c >= 48 && c <= 57)) ? matchRedirOperatorAt(clean, pos, dialect) : null;
    if (redir !== null) {
      state.tokens.push({ kind: 'redir', fd: redir.fd, op: redir.op, rawOp: clean.slice(pos, redir.end), span: { start: pos, end: redir.end } });
      state.expectHeredocMode = dialect === 'posix' && (state.arithInnerParens === null || state.arithInnerParens.length === 0) && (redir.op === '<<' || redir.op === '<<-') ? (redir.op === '<<-' ? 'strip-tabs' : 'exact') : null;
      pos = redir.end;
      continue;
    }
    const ctrlOp = (c === 124 || c === 38 || c === 59) ? matchControlOperatorAt(clean, pos, dialect) : null;
    if (ctrlOp !== null) {
      if (dialect === 'pwsh' && ctrlOp.op === '&' && isPwshCallOperatorPrevToken(state.tokens[state.tokens.length - 1])) {
        pos = ctrlOp.end;
        continue;
      }
      state.tokens.push({ kind: 'operator', op: ctrlOp.op, span: { start: pos, end: ctrlOp.end } });
      state.expectHeredocMode = null;
      pos = ctrlOp.end;
      continue;
    }
    if (dialect === 'posix' && c === 40 && clean.charCodeAt(pos + 1) === 40 && isPosixArithmeticOpen(clean, pos, arithParenCache)) {
      state.tokens.push({ kind: 'group', brace: '(', span: { start: pos, end: pos + 1 } }, { kind: 'group', brace: '(', span: { start: pos + 1, end: pos + 2 } });
      (state.arithInnerParens ??= []).push(0);
      state.expectHeredocMode = null;
      pos += 2;
      continue;
    }
    if (dialect === 'posix' && state.arithInnerParens !== null && state.arithInnerParens.length > 0 && c === 41 && clean.charCodeAt(pos + 1) === 41 && state.arithInnerParens[state.arithInnerParens.length - 1] === 0) {
      state.tokens.push({ kind: 'group', brace: ')', span: { start: pos, end: pos + 1 } }, { kind: 'group', brace: ')', span: { start: pos + 1, end: pos + 2 } });
      state.arithInnerParens.pop();
      state.expectHeredocMode = null;
      pos += 2;
      continue;
    }
    if (dialect === 'posix' && state.arithInnerParens !== null && state.arithInnerParens.length > 0 && (c === 40 || c === 41)) {
      const top = state.arithInnerParens.length - 1;
      if (c === 40) state.arithInnerParens[top] = (state.arithInnerParens[top] ?? 0) + 1;
      else if ((state.arithInnerParens[top] ?? 0) > 0) state.arithInnerParens[top] = (state.arithInnerParens[top] ?? 0) - 1;
    }
    const brace = (c === 40 || c === 41 || c === 123 || c === 125) ? matchGroupBraceAt(clean, pos, state) : null;
    if (brace !== null) {
      state.tokens.push({ kind: 'group', brace, span: { start: pos, end: pos + 1 } });
      state.expectHeredocMode = null;
      pos++;
      continue;
    }
    const { token, nextPos } = consumeWordToken(clean, pos, state);
    state.tokens.push(token);
    if (state.expectHeredocMode !== null) {
      const quoted = token.wasQuoted || (state.dialect === 'posix' && token.raw.includes('\\'));
      state.pendingHeredocs.push({ delim: token.decoded, stripTabs: state.expectHeredocMode === 'strip-tabs', quoted });
      state.expectHeredocMode = null;
    }
    pos = nextPos > pos ? nextPos : pos + 1;
  }
  if (commentSpans.length > 0) state.nonCodeSpans.sort((a, b) => a.start - b.start);
  return { dialect, normalizedSource: clean, tokens: state.tokens, nonCodeSpans: state.nonCodeSpans, quoteSpans: state.quoteSpans, nestedSources: state.nestedSources };
}

export { stripQuotedShellText } from './shell-quote-strip.js';
