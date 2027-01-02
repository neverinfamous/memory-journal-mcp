// @ts-nocheck
/**
 * [INTENT]: Pure, zero-external-dependency shell escape decoders, PowerShell comment-boundary helpers,
 * and balanced substitution scanners shared across `src/shell-ir/` and interceptor scanners.
 */

import {
  findPwshBlockCommentEnd,
  findPwshDoubleQuotedParenSubstEnd,
  isPwshCommentBoundaryChar,
  isPwshDoubleQuote,
  isPwshSingleQuote,
  scanPwshHereString,
} from './shell-pwsh-quotes.js';
export {
  findPwshBlockCommentEnd,
  findPwshDoubleQuotedParenSubstEnd,
  isPwshCommentBoundaryChar,
  isPwshDoubleQuote,
  isPwshSingleQuote,
  scanPwshHereString,
};

export type ShellDialect = 'posix' | 'pwsh' | 'cmd';

export interface ShellSpan {
  readonly start: number;
  readonly end: number;
}

import {
  decodeAnsiCString,
  decodePwshDoubleQuotedInner,
  findAnsiCSingleQuoteClose,
  stripPwshNonDelimBacktickEscapes,
  unescapeDoubleQuotedInner,
} from './shell-escape-decode.js';
export {
  decodeAnsiCString,
  decodePwshDoubleQuotedInner,
  stripPwshNonDelimBacktickEscapes,
  unescapeDoubleQuotedInner,
};

const POSIX_SUBST_WORD_DELIM_RE = /[\s;|&(){}#]/;
const COMMENT_BOUNDARY_PREV_RE = /[\s;(|&)]/;
const CASE_CMD_START_KW = new Set(['then', 'do', 'else', 'elif', 'time', 'if', 'while', 'until']);
const CASE_CMD_DELIM_RE = /[;\n&|({]/;

const BACKTICK_UNESCAPE_RE = /\\([\\`"$])/g;

function isSubstWordCharCode(code: number): boolean {
  return (code >= 97 && code <= 122) || (code >= 65 && code <= 90) || (code >= 48 && code <= 57) || code === 95;
}

export function findDoubleQuotedBacktickEnd(inner: string, contentStart: number): number {
  let esc = false;
  for (let i = contentStart; i < inner.length; i++) {
    const ch = inner.charAt(i);
    if (esc) { esc = false; continue; }
    if (ch === '\\') { esc = true; continue; }
    if (ch === '`') return i;
  }
  return inner.length;
}

export interface CaseFrame {
  depth: number;
  state: 'header-init' | 'header-sub' | 'pattern' | 'body';
}

export interface SubstCaseState {
  parenDepth: number;
  atCmdStart: boolean;
  caseStack: CaseFrame[] | null;
}

/**
 * [INTENT]: Advance POSIX case/subshell paren tracking across one unquoted plain character inside `$(...)`,
 * preventing `case $x in pat)` right-parens from closing the enclosing command substitution.
 */
export function stepSubstCaseChar(
  text: string,
  contentStart: number,
  i: number,
  state: SubstCaseState,
): { action: 'close' | 'handled' | 'none'; nextIdx?: number } {
  const ch = text.charAt(i);
  const topCase = state.caseStack !== null ? state.caseStack[state.caseStack.length - 1] : undefined;
  const atTopCase = topCase !== undefined && topCase.depth === state.parenDepth + 1;
  if (ch === ' ' || ch === '\t' || ch === '\r') return { action: 'handled' };
  if (atTopCase && ch === ';' && topCase.state === 'body' && (text[i + 1] === ';' || text[i + 1] === '&')) {
    topCase.state = 'pattern';
    state.atCmdStart = true;
    return { action: 'handled', nextIdx: i + (text[i + 1] === ';' && text[i + 2] === '&' ? 2 : 1) };
  }
  if (isSubstWordCharCode(text.charCodeAt(i))) {
    if (state.caseStack !== null) {
      const step = stepCaseWord(text, contentStart, i, state.parenDepth + 1, state.caseStack, state.atCmdStart);
      state.atCmdStart = step.nextAtCmdStart;
      return { action: 'handled', nextIdx: step.nextIdx };
    }
    let wordEnd = i + 1;
    while (wordEnd < text.length && isSubstWordCharCode(text.charCodeAt(wordEnd))) wordEnd++;
    const hasWordBounds = wordEnd - i <= 5
      && (i === contentStart || POSIX_SUBST_WORD_DELIM_RE.test(text[i - 1] ?? ''))
      && (wordEnd === text.length || POSIX_SUBST_WORD_DELIM_RE.test(text[wordEnd] ?? ''));
    if (state.atCmdStart && hasWordBounds) {
      const word = text.slice(i, wordEnd);
      if (word === 'case') { state.caseStack = [{ depth: state.parenDepth + 1, state: 'header-init' }]; state.atCmdStart = false; }
      else state.atCmdStart = CASE_CMD_START_KW.has(word);
    } else {
      state.atCmdStart = false;
    }
    return { action: 'handled', nextIdx: wordEnd - 1 };
  }
  if (ch === '(') {
    if (atTopCase && topCase.state === 'pattern' && state.atCmdStart) { state.atCmdStart = false; return { action: 'handled' }; }
    state.parenDepth++;
    state.atCmdStart = true;
    return { action: 'handled' };
  }
  if (ch === ')') {
    if (atTopCase && topCase.state === 'pattern') { topCase.state = 'body'; state.atCmdStart = true; return { action: 'handled' }; }
    if (state.parenDepth === 0) return { action: 'close' };
    state.parenDepth--;
    state.atCmdStart = false;
    return { action: 'handled' };
  }
  if (ch === '!' && state.atCmdStart && (i + 1 === text.length || POSIX_SUBST_WORD_DELIM_RE.test(text[i + 1] ?? ''))) return { action: 'handled' };
  if (CASE_CMD_DELIM_RE.test(ch)) { state.atCmdStart = !(ch === '|' && atTopCase && topCase.state === 'pattern'); return { action: 'handled' }; }
  if (atTopCase && topCase.state === 'header-init') topCase.state = 'header-sub';
  state.atCmdStart = false;
  return { action: 'none' };
}

function stepCaseWord(
  inner: string,
  contentStart: number,
  i: number,
  depth: number,
  caseStack: CaseFrame[],
  atCmdStart: boolean,
): { nextIdx: number; nextAtCmdStart: boolean } {
  let wordEnd = i + 1;
  while (wordEnd < inner.length && isSubstWordCharCode(inner.charCodeAt(wordEnd))) wordEnd++;
  const prev = i > contentStart ? (inner[i - 1] ?? '') : '';
  const next = inner[wordEnd] ?? '';
  const top = caseStack[caseStack.length - 1];
  let nextAtCmdStart = false;
  if ((i === contentStart || POSIX_SUBST_WORD_DELIM_RE.test(prev)) && (wordEnd === inner.length || POSIX_SUBST_WORD_DELIM_RE.test(next))) {
    const word = inner.slice(i, wordEnd);
    if (atCmdStart && word === 'case') caseStack.push({ depth, state: 'header-init' });
    else if (top !== undefined && top.depth === depth && word === 'esac' && atCmdStart) caseStack.pop();
    else if (top !== undefined && top.depth === depth && top.state === 'header-init') top.state = 'header-sub';
    else if (top !== undefined && top.depth === depth && top.state === 'header-sub' && word === 'in') {
      top.state = 'pattern';
      nextAtCmdStart = true;
    }
    if (atCmdStart && CASE_CMD_START_KW.has(word)) nextAtCmdStart = true;
  } else if (top !== undefined && top.depth === depth && top.state === 'header-init') {
    top.state = 'header-sub';
  }
  return { nextIdx: wordEnd - 1, nextAtCmdStart };
}

// [BOUNDARY]: Stops recursing into nested $(...)/${...} at nestDepth >= 8 to bound scan depth.
export function findDoubleQuotedParamSubstEnd(
  inner: string,
  contentStart: number,
  nestDepth = 0,
  inDoubleQuotes = true,
): number {
  let braceDepth = 1;
  let quote = '';
  let inAnsiC = false;
  let esc = false;
  for (let i = contentStart; i < inner.length; i++) {
    const ch = inner.charAt(i);
    if (esc) { esc = false; continue; }
    if (quote === "'") {
      if (inAnsiC && ch === '\\') { esc = true; continue; }
      if (ch === "'") { quote = ''; inAnsiC = false; }
      continue;
    }
    if (quote === '"') {
      if (ch === '\\') esc = true;
      else if (ch === '$' && inner[i + 1] === '(' && nestDepth < 8) i = findDoubleQuotedParenSubstEnd(inner, i + 2, nestDepth + 1, false);
      else if (ch === '$' && inner[i + 1] === '{' && nestDepth < 8) i = findDoubleQuotedParamSubstEnd(inner, i + 2, nestDepth + 1, true);
      else if (ch === '`') i = findDoubleQuotedBacktickEnd(inner, i + 1);
      else if (ch === '"') quote = '';
      continue;
    }
    if (ch === '\\') { esc = true; continue; }
    if (!inDoubleQuotes && ch === '$' && inner[i + 1] === "'") { quote = "'"; inAnsiC = true; i++; continue; }
    if (!inDoubleQuotes && ch === "'") { quote = "'"; inAnsiC = false; continue; }
    if (ch === '$' && inner[i + 1] === '"') { quote = '"'; i++; continue; }
    if (ch === '"') { quote = '"'; continue; }
    if (ch === '$' && inner[i + 1] === '(' && nestDepth < 8) { i = findDoubleQuotedParenSubstEnd(inner, i + 2, nestDepth + 1, false); continue; }
    if (ch === '`') { i = findDoubleQuotedBacktickEnd(inner, i + 1); continue; }
    if (ch === '$' && inner[i + 1] === '{') { braceDepth++; i++; }
    else if (ch === '}') { braceDepth--; if (braceDepth === 0) return i; }
  }
  return inner.length;
}

function consumeSubstPendingHeredocs(
  inner: string,
  startPos: number,
  pendingHd: { delim: string; stripTabs: boolean }[],
): number {
  let pos = startPos;
  for (const hd of pendingHd) {
    while (pos < inner.length) {
      const nl = inner.indexOf('\n', pos);
      const rawEnd = nl === -1 ? inner.length : nl;
      const lineEnd = rawEnd > pos && inner[rawEnd - 1] === '\r' ? rawEnd - 1 : rawEnd;
      let ts = pos;
      if (hd.stripTabs) while (ts < lineEnd && inner.charCodeAt(ts) === 9) ts++;
      pos = nl === -1 ? inner.length : nl + 1;
      if (lineEnd - ts === hd.delim.length && inner.startsWith(hd.delim, ts)) break;
    }
  }
  pendingHd.length = 0;
  return pos;
}

const SUBST_HEREDOC_DELIM_RE = /[\s;|&()<>]/;

function readSubstHeredocEntry(inner: string, startIdx: number): { delim: string; stripTabs: boolean; nextIdx: number } {
  const stripTabs = inner[startIdx + 2] === '-';
  let k = startIdx + (stripTabs ? 3 : 2);
  while (k < inner.length && (inner[k] === ' ' || inner[k] === '\t')) k++;
  let delim = '';
  while (k < inner.length && !SUBST_HEREDOC_DELIM_RE.test(inner.charAt(k))) {
    const dc = inner.charAt(k);
    if (dc === '\\' && k + 1 < inner.length) { delim += inner.charAt(k + 1); k += 2; continue; }
    if (dc === "'" || dc === '"') {
      const cl = inner.indexOf(dc, k + 1);
      delim += inner.slice(k + 1, cl === -1 ? inner.length : cl);
      k = cl === -1 ? inner.length : cl + 1;
      continue;
    }
    delim += dc; k++;
  }
  return { delim, stripTabs, nextIdx: k - 1 };
}

const ARITH_STEP_NONE = Object.freeze({ action: 'none' as const });
const ARITH_STEP_CONTINUE = Object.freeze({ action: 'continue' as const });

function stepSubstArithParen(
  inner: string,
  i: number,
  ch: string,
  arithParenStack: number[],
  caseState: SubstCaseState,
): { readonly action: 'none' | 'continue' | 'close'; readonly nextIdx?: number } {
  if (ch === '(' && inner[i + 1] === '(') {
    if (!(arithParenStack.length > 0 || caseState.atCmdStart || (i > 0 && inner[i - 1] === '$'))) return ARITH_STEP_NONE;
    arithParenStack.push(0);
    caseState.parenDepth += 2;
    return { action: 'continue', nextIdx: i + 1 };
  }
  if (arithParenStack.length === 0) return ARITH_STEP_NONE;
  const topIdx = arithParenStack.length - 1;
  const topDepth = arithParenStack[topIdx] ?? 0;
  if (ch === '(') { arithParenStack[topIdx] = topDepth + 1; caseState.parenDepth++; return ARITH_STEP_CONTINUE; }
  if (ch === ')' && inner[i + 1] === ')' && topDepth === 0) {
    arithParenStack.pop();
    if (caseState.parenDepth <= 1) return { action: 'close', nextIdx: i + 1 };
    caseState.parenDepth -= 2;
    return { action: 'continue', nextIdx: i + 1 };
  }
  if (ch === ')') {
    if (topDepth > 0) arithParenStack[topIdx] = topDepth - 1;
    else arithParenStack.pop();
    if (caseState.parenDepth > 0) caseState.parenDepth--;
    return ARITH_STEP_CONTINUE;
  }
  return ARITH_STEP_NONE;
}

// [BOUNDARY]: Stops recursing into nested $(...)/${...} at nestDepth >= 8 to bound scan depth.
export function findDoubleQuotedParenSubstEnd(
  inner: string,
  contentStart: number,
  nestDepth = 0,
  isPwsh = false,
): number {
  if (isPwsh) return findPwshDoubleQuotedParenSubstEnd(inner, contentStart, nestDepth);
  const caseState: SubstCaseState = { parenDepth: 0, atCmdStart: true, caseStack: null };
  // [INTENT]: Track arithmetic `(( ... ))` frames with per-frame inner-paren depth so nested `(1 + (2))` never closes early and `<<` bitshifts never open heredocs.
  const isArithStart = contentStart >= 2 && inner[contentStart - 1] === '(' && inner[contentStart - 2] === '$' && inner[contentStart] === '(';
  const arithParenStack: number[] = isArithStart ? [0] : [];
  if (isArithStart) caseState.parenDepth = 1;
  let quote = '';
  let inAnsiC = false;
  let esc = false;
  const pendingHd: { delim: string; stripTabs: boolean }[] = [];
  const markHeaderSub = (): void => {
    const top = caseState.caseStack !== null ? caseState.caseStack[caseState.caseStack.length - 1] : undefined;
    if (top !== undefined && top.depth === caseState.parenDepth + 1 && top.state === 'header-init') top.state = 'header-sub';
  };
  for (let i = isArithStart ? contentStart + 1 : contentStart; i < inner.length; i++) {
    const ch = inner.charAt(i);
    if (esc) { esc = false; continue; }
    if (quote === "'") {
      if (inAnsiC && ch === '\\') { esc = true; continue; }
      if (ch === "'") { quote = ''; inAnsiC = false; }
      continue;
    }
    if (quote === '"') {
      if (ch === '\\') esc = true;
      else if (ch === '$' && inner[i + 1] === '(' && nestDepth < 8) i = findDoubleQuotedParenSubstEnd(inner, i + 2, nestDepth + 1, false);
      else if (ch === '$' && inner[i + 1] === '{' && nestDepth < 8) i = findDoubleQuotedParamSubstEnd(inner, i + 2, nestDepth + 1);
      else if (ch === '`') i = findDoubleQuotedBacktickEnd(inner, i + 1);
      else if (ch === '"') quote = '';
      continue;
    }
    if (ch === '\n' && pendingHd.length > 0) {
      caseState.atCmdStart = true;
      i = consumeSubstPendingHeredocs(inner, i + 1, pendingHd) - 1;
      continue;
    }
    if (ch === '<' && inner[i + 1] === '<' && inner[i + 2] === '<') {
      i += 2;
      continue;
    }
    if (ch === '<' && inner[i + 1] === '<' && inner[i + 2] !== '<') {
      if (arithParenStack.length > 0) { i += 1; continue; }
      const hd = readSubstHeredocEntry(inner, i);
      if (hd.delim.length > 0) { pendingHd.push({ delim: hd.delim, stripTabs: hd.stripTabs }); i = hd.nextIdx; continue; }
    }
    if (ch === '\\') { markHeaderSub(); caseState.atCmdStart = false; esc = true; continue; }
    if (ch === '$' && inner[i + 1] === "'") { markHeaderSub(); caseState.atCmdStart = false; quote = "'"; inAnsiC = true; i++; continue; }
    if (ch === '$' && inner[i + 1] === '"') { markHeaderSub(); caseState.atCmdStart = false; quote = '"'; i++; continue; }
    if (ch === "'" || ch === '"') { markHeaderSub(); caseState.atCmdStart = false; quote = ch; continue; }
    if (ch === '`') { markHeaderSub(); caseState.atCmdStart = false; i = findDoubleQuotedBacktickEnd(inner, i + 1); continue; }
    if (ch === '#' && (i === contentStart || COMMENT_BOUNDARY_PREV_RE.test(inner[i - 1] ?? ''))) {
      const nl = inner.indexOf('\n', i + 1);
      if (nl === -1) return inner.length;
      caseState.atCmdStart = true; i = nl - 1; continue;
    }
    if (ch === '$' && inner[i + 1] === '(' && nestDepth < 8) { markHeaderSub(); caseState.atCmdStart = false; i = findDoubleQuotedParenSubstEnd(inner, i + 2, nestDepth + 1, false); continue; }
    if (ch === '$' && inner[i + 1] === '{' && nestDepth < 8) { markHeaderSub(); caseState.atCmdStart = false; i = findDoubleQuotedParamSubstEnd(inner, i + 2, nestDepth + 1, false); continue; }
    if (ch === '(' || ch === ')') {
      const arithStep = stepSubstArithParen(inner, i, ch, arithParenStack, caseState);
      if (arithStep.action === 'close') return arithStep.nextIdx ?? i;
      if (arithStep.action === 'continue') { if (arithStep.nextIdx !== undefined) i = arithStep.nextIdx; continue; }
    }
    const step = stepSubstCaseChar(inner, contentStart, i, caseState);
    if (step.action === 'close') return i;
    if (step.nextIdx !== undefined) i = step.nextIdx;
  }
  return inner.length;
}

// [INVARIANT]: Returns exclusive end offset (`closeQuote + 1`, or `body.length` if unclosed), unlike sibling delimiter scanners.
export function findDoubleQuotedEndWithSubst(body: string, openQuoteIdx: number, isPwsh: boolean): number {
  const nextQuote = isPwsh ? -1 : body.indexOf('"', openQuoteIdx + 1);
  let specialIdx = -1;
  if (nextQuote !== -1) {
    for (let k = openQuoteIdx + 1; k < nextQuote; k++) {
      const code = body.charCodeAt(k);
      if (code === 36 || code === 96 || code === 92) {
        specialIdx = k;
        break;
      }
    }
    if (specialIdx === -1) return nextQuote + 1;
  }
  for (let i = specialIdx !== -1 ? specialIdx : openQuoteIdx + 1; i < body.length; i++) {
    const ch = body.charAt(i);
    if (isPwsh && (ch === '`' || (isPwshDoubleQuote(ch) && isPwshDoubleQuote(body[i + 1])))) { i++; continue; }
    if (!isPwsh && ch === '\\') { i++; continue; }
    if (ch === '$' && body[i + 1] === '(') { i = findDoubleQuotedParenSubstEnd(body, i + 2, 0, isPwsh); continue; }
    if (!isPwsh && ch === '$' && body[i + 1] === '{') { i = findDoubleQuotedParamSubstEnd(body, i + 2, 0); continue; }
    if (!isPwsh && ch === '`') { i = findDoubleQuotedBacktickEnd(body, i + 1); continue; }
    if (isPwsh ? isPwshDoubleQuote(ch) : ch === '"') return i + 1;
  }
  return body.length;
}

function findPwshSingleQuoteClose(inner: string, start: number): number {
  let j = start;
  while (j < inner.length) {
    if (isPwshSingleQuote(inner.charAt(j))) {
      if (isPwshSingleQuote(inner.charAt(j + 1))) { j += 2; continue; }
      return j;
    }
    j++;
  }
  return inner.length;
}

function consumePwshHereStringForSubst(inner: string, i: number, results: string[]): number | null {
  const hs = scanPwshHereString(inner, i);
  if (hs === null) return null;
  if (hs.isDouble) {
    const hsBody = inner.slice(hs.innerStart, hs.innerEnd);
    for (const sub of extractDoubleQuotedCommandSubstitutions(hsBody, true, false)) results.push(sub);
  }
  return hs.endIdx - 1;
}

/** [INTENT]: Extract unescaped $(...) and `...` command substitutions executed inside double-quoted or unquoted shell spans. */
export function extractDoubleQuotedCommandSubstitutions(inner: string, isPwsh = false, respectSingleQuotes = false): string[] {
  if (!inner.includes('$(') && (isPwsh || !inner.includes('`'))) return [];
  const results: string[] = [];
  let inDoubleQuotes = false;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner.charAt(i);
    if (ch === (isPwsh ? '`' : '\\')) { i++; continue; }
    if (isPwsh && isPwshDoubleQuote(ch) && isPwshDoubleQuote(inner[i + 1])) { i++; continue; }
    if (respectSingleQuotes && (isPwsh ? isPwshDoubleQuote(ch) : ch === '"')) {
      inDoubleQuotes = !inDoubleQuotes;
      continue;
    }
    if (respectSingleQuotes && !isPwsh && !inDoubleQuotes && ch === '$' && inner[i + 1] === "'") {
      i = findAnsiCSingleQuoteClose(inner, i + 2);
      continue;
    }
    if (respectSingleQuotes && !inDoubleQuotes && isPwsh && ch === '@') {
      const endIdx = consumePwshHereStringForSubst(inner, i, results);
      if (endIdx !== null) { i = endIdx; continue; }
    }
    if (respectSingleQuotes && !inDoubleQuotes && (isPwsh ? isPwshSingleQuote(ch) : ch === "'")) {
      if (isPwsh) i = findPwshSingleQuoteClose(inner, i + 1);
      else { const q = inner.indexOf("'", i + 1); i = q === -1 ? inner.length : q; }
      continue;
    }
    if (ch === '$' && inner[i + 1] === '(') {
      const end = findDoubleQuotedParenSubstEnd(inner, i + 2, 0, isPwsh);
      const sub = inner.slice(i + 2, end).trim();
      if (sub.length > 0) results.push(sub);
      i = end;
      continue;
    }
    if (!isPwsh && ch === '`') {
      const end = findDoubleQuotedBacktickEnd(inner, i + 1);
      const rawSub = inner.slice(i + 1, end);
      const sub = (rawSub.includes('\\') ? rawSub.replace(BACKTICK_UNESCAPE_RE, '$1') : rawSub).trim();
      if (sub.length > 0) results.push(sub);
      i = end;
    }
  }
  return results;
}
