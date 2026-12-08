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
  unescapeDoubleQuotedInner,
} from './shell-subst.js';
import { stripShellCommentsAndContinuations } from './shell-heredoc.js';
import { scanPwshSingleQuotedPiece as scanPwshSinglePiece } from './shell-quote-strip.js';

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
  expectHeredocMode: 'exact' | 'strip-tabs' | null;
}

const POSIX_BRACE_OPEN_PREV_RE = /[\s;(|&\n]/;
const POSIX_BRACE_CLOSE_PREV_RE = /[\s;&)\n]/;
const POSIX_BRACE_CLOSE_NEXT_RE = /[\s;|&)\n]/;
const POSIX_UNSPACED_BRACE_REDIR_RE = /[^{}\s,;(|)&]*[<>]/y;
const PWSH_BLOCK_OPEN_PREV_RE = /[\s;&|(){}%?,:]/;
const PWSH_WORD_STOP_RE = /[\s;&|(){}]/;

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

function isPwshScriptBlockOpen(src: string, idx: number): boolean {
  if (idx === 0) return true;
  const prev = src.charAt(idx - 1);
  if (PWSH_BLOCK_OPEN_PREV_RE.test(prev)) return true;
  if (prev !== '=') return false;
  let k = idx - 2;
  while (k >= 0 && !PWSH_WORD_STOP_RE.test(src.charAt(k))) k--;
  return src[k + 1] !== '-';
}

function matchGroupBraceAt(src: string, pos: number, state: LexState): ShellGroupBrace | null {
  const ch = src.charAt(pos);
  if (ch === '(' || ch === ')') return ch;
  if (state.dialect === 'cmd') return null;
  if (state.dialect === 'pwsh') {
    if (ch === '{' && src[pos + 1] !== '}' && isPwshScriptBlockOpen(src, pos)) { state.groupBraceDepth++; return '{'; }
    if (ch === '}' && state.groupBraceDepth > 0) { state.groupBraceDepth--; return '}'; }
    return null;
  }
  if (ch === '{') {
    const next = src[pos + 1];
    if (next === undefined || next === '}') return null;
    const atBoundary = pos === 0 || POSIX_BRACE_OPEN_PREV_RE.test(src.charAt(pos - 1));
    let isBraceRedir = false;
    if (atBoundary) {
      if (/\s/.test(next)) isBraceRedir = true;
      else { POSIX_UNSPACED_BRACE_REDIR_RE.lastIndex = pos + 1; isBraceRedir = POSIX_UNSPACED_BRACE_REDIR_RE.test(src); }
    }
    if (isBraceRedir) {
      state.groupBraceDepth++;
      return '{';
    }
    return null;
  }
  if (ch === '}') {
    const next = src[pos + 1];
    if (next !== undefined && !POSIX_BRACE_CLOSE_NEXT_RE.test(next)) return null;
    if ((pos > 0 && POSIX_BRACE_CLOSE_PREV_RE.test(src.charAt(pos - 1))) || state.groupBraceDepth > 0) {
      if (state.groupBraceDepth > 0) state.groupBraceDepth--;
      return '}';
    }
  }
  return null;
}

function matchRedirOperatorAt(src: string, pos: number, dialect: ShellDialect): { fd: string; op: ShellRedirOp; end: number } | null {
  let cur = pos;
  while (cur < src.length && src.charCodeAt(cur) >= 48 && src.charCodeAt(cur) <= 57) cur++;
  const fd = src.slice(pos, cur);
  const c0 = src[cur];
  const c1 = src[cur + 1];
  const c2 = src[cur + 2];
  if (fd.length === 0 && dialect === 'posix' && c0 === '&' && c1 === '>') {
    return c2 === '>' ? { fd, op: '&>>', end: cur + 3 } : { fd, op: '&>', end: cur + 2 };
  }
  if ((c0 !== '<' && c0 !== '>') || (dialect === 'posix' && fd.length === 0 && c1 === '(')) return null;
  if (c0 === '<') {
    if (dialect !== 'cmd' && c1 === '<' && c2 === '<') return { fd, op: '<<<', end: cur + 3 };
    if (dialect === 'posix' && c1 === '<' && c2 === '-') return { fd, op: '<<-', end: cur + 3 };
    if (dialect !== 'cmd' && c1 === '<') return { fd, op: '<<', end: cur + 2 };
    if (c1 === '>') return { fd, op: '<>', end: cur + 2 };
    if (c1 === '&') return { fd, op: '<&', end: cur + 2 };
    return { fd, op: '<', end: cur + 1 };
  }
  if (c1 === '>') return { fd, op: '>>', end: cur + 2 };
  if (c1 === '&') return { fd, op: '>&', end: cur + 2 };
  if (dialect === 'posix' && c1 === '|') return { fd, op: '>|', end: cur + 2 };
  return { fd, op: '>', end: cur + 1 };
}

function matchControlOperatorAt(src: string, pos: number, dialect: ShellDialect): { op: ShellOperatorKind; end: number } | null {
  const ch = src.charAt(pos);
  const next = src[pos + 1];
  if (ch === '|') {
    if (next === '|') return { op: '||', end: pos + 2 };
    if (dialect !== 'cmd' && next === '&') return { op: '|&', end: pos + 2 };
    return { op: '|', end: pos + 1 };
  }
  if (ch === '&') return next === '&' ? { op: '&&', end: pos + 2 } : { op: '&', end: pos + 1 };
  if (ch === ';' && dialect !== 'cmd') {
    if (dialect === 'posix' && next === ';') return src[pos + 2] === '&' ? { op: ';;&', end: pos + 3 } : { op: ';;', end: pos + 2 };
    if (dialect === 'posix' && next === '&') return { op: ';&', end: pos + 2 };
    return { op: ';', end: pos + 1 };
  }
  return null;
}

function consumePendingHeredocs(src: string, startPos: number, state: LexState): number {
  let pos = startPos;
  for (const hd of state.pendingHeredocs) {
    const bodyStart = pos;
    let bodyEnd = src.length;
    let afterDelimPos = src.length;
    while (pos < src.length) {
      const lineStart = pos;
      const nlIdx = src.indexOf('\n', pos);
      const lineRawEnd = nlIdx === -1 ? src.length : nlIdx;
      const lineEnd = lineRawEnd > pos && src[lineRawEnd - 1] === '\r' ? lineRawEnd - 1 : lineRawEnd;
      const rawLine = src.slice(pos, lineEnd);
      const candidate = hd.stripTabs ? rawLine.replace(/^\t+/, '') : rawLine;
      pos = nlIdx === -1 ? src.length : nlIdx + 1;
      if (candidate === hd.delim) {
        bodyEnd = lineStart;
        afterDelimPos = pos;
        break;
      }
    }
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
      for (const sub of extractDoubleQuotedCommandSubstitutions(src.slice(i + 2, end), false)) {
        state.nestedSources.push({ code: sub, dialect: 'posix', kind: 'command-subst' });
      }
    }
    return { nextIdx: closeEnd, piece: src.slice(i, closeEnd), flag: QFLAG_UNQUOTED };
  }
  if (!isPwsh && ch === '`') {
    const end = findDoubleQuotedBacktickEnd(src, i + 1);
    const closeEnd = end < src.length ? end + 1 : src.length;
    state.nonCodeSpans.push({ start: i, end: closeEnd });
    const sub = src.slice(i + 1, end).replace(/\\([\\`"$])/g, '$1').trim();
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
    return { nextIdx: i + 2, piece: src.charAt(i + 1), flag: QFLAG_UNQUOTED };
  }
  if (!isPwsh && ch === '$' && src[i + 1] === "'") {
    let end = i + 2;
    while (end < src.length) {
      if (src[end] === '\\') { end += 2; continue; }
      if (src[end] === "'") break;
      end++;
    }
    const closeEnd = end < src.length ? end + 1 : src.length;
    state.nonCodeSpans.push({ start: i + 1, end: closeEnd });
    state.quoteSpans.push({ start: i + 1, end: closeEnd });
    return { nextIdx: closeEnd, piece: decodeAnsiCString(src.slice(i + 2, end)), flag: QFLAG_ANSI_C };
  }
  if (ch === "'") {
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
  if (ch === '"' || (!isPwsh && ch === '$' && src[i + 1] === '"')) {
    const openIdx = ch === '$' ? i + 1 : i;
    const closeEnd = findDoubleQuotedEndWithSubst(src, openIdx, isPwsh);
    const hasClose = closeEnd > openIdx + 1 && src[closeEnd - 1] === '"';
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
  return ch === "'" || ch === '"' || ch === '$' || ch === '\\' || ch === '`' || ch === '<' || ch === '>';
}

// [INTENT]: ASCII bytes strictly outside whitespace, operators, quotes, escapes, braces, and cmd carets.
const PLAIN_WORD_CHAR = new Uint8Array(128).fill(1);
for (const ch of ' \t\n\r|&();<>{}"\'$\\`^#') PLAIN_WORD_CHAR[ch.charCodeAt(0)] = 0;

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
    if (code < 128 && PLAIN_WORD_CHAR[code] === 1 && (i === start || !(code >= 48 && code <= 57))) { i++; continue; }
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
    : stripShellCommentsAndContinuations(source, dialect, options?.lineContinuationsStripped === true);
  const state: LexState = {
    dialect, tokens: [], nonCodeSpans: commentSpans.length > 0 ? [...commentSpans] : [],
    quoteSpans: [], nestedSources: [], pendingHeredocs: [], groupBraceDepth: 0, expectHeredocMode: null,
  };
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
    const redir = (c === 60 || c === 62 || c === 38 || (c >= 48 && c <= 57)) ? matchRedirOperatorAt(clean, pos, dialect) : null;
    if (redir !== null) {
      state.tokens.push({ kind: 'redir', fd: redir.fd, op: redir.op, rawOp: clean.slice(pos, redir.end), span: { start: pos, end: redir.end } });
      state.expectHeredocMode = dialect === 'posix' && (redir.op === '<<' || redir.op === '<<-') ? (redir.op === '<<-' ? 'strip-tabs' : 'exact') : null;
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
