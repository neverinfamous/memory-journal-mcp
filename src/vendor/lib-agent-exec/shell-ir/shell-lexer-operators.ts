// @ts-nocheck
/**
 * [INTENT]: Leaf-layer operator, group-brace, and redirection matchers for shell lexing.
 */
import type { ShellDialect } from './shell-subst.js';
import type { ShellGroupBrace, ShellOperatorKind, ShellRedirOp } from './shell-lexer.js';

const POSIX_BRACE_OPEN_PREV_RE = /[\s;(|&\n]/;
const POSIX_BRACE_CLOSE_PREV_RE = /[\s;&)\n]/;
export const POSIX_BRACE_CLOSE_NEXT_RE = /[\s;|&)<>\n]/;
const POSIX_UNSPACED_BRACE_REDIR_RE = /[^{}\s,;(|)&]*[<>]/y;
const PWSH_BLOCK_OPEN_PREV_RE = /[\s;&|(){}%?,:]/;
const PWSH_WORD_STOP_RE = /[\s;&|(){}]/;

export const isAsciiWs = (c: number): boolean => c === 32 || c === 9 || c === 10 || c === 13 || c === 11 || c === 12;

export function isPwshScriptBlockOpen(src: string, idx: number): boolean {
  if (idx === 0) return true;
  const prev = src.charAt(idx - 1);
  if (PWSH_BLOCK_OPEN_PREV_RE.test(prev)) return true;
  if (prev !== '=') return false;
  let k = idx - 2;
  while (k >= 0 && !PWSH_WORD_STOP_RE.test(src.charAt(k))) k--;
  return src[k + 1] !== '-';
}

// [SIDE-EFFECT]: Mutates state.groupBraceDepth when matching '{' and '}' group braces.
export function matchGroupBraceAt(
  src: string,
  pos: number,
  state: { readonly dialect: ShellDialect; groupBraceDepth: number },
): ShellGroupBrace | null {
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
      if (isAsciiWs(next.charCodeAt(0))) isBraceRedir = true;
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

export function matchRedirOperatorAt(
  src: string,
  pos: number,
  dialect: ShellDialect,
): { fd: string; op: ShellRedirOp; end: number } | null {
  let cur = pos;
  while (cur < src.length && src.charCodeAt(cur) >= 48 && src.charCodeAt(cur) <= 57) cur++;
  const c0 = src[cur];
  const c1 = src[cur + 1];
  if (c0 !== '<' && c0 !== '>' && !(cur === pos && dialect === 'posix' && c0 === '&' && c1 === '>')) return null;
  const fd = src.slice(pos, cur);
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

export function matchControlOperatorAt(
  src: string,
  pos: number,
  dialect: ShellDialect,
): { op: ShellOperatorKind; end: number } | null {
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
  if (ch === '\n') return { op: '\n', end: pos + 1 };
  return null;
}
