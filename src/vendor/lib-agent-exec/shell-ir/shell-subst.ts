// @ts-nocheck
/**
 * [INTENT]: Pure, zero-dependency shell escape decoders, PowerShell comment-boundary helpers,
 * and balanced substitution scanners shared across `src/shell-ir/` and interceptor scanners.
 */

export type ShellDialect = 'posix' | 'pwsh' | 'cmd';

export interface ShellSpan {
  readonly start: number;
  readonly end: number;
}

const ANSI_C_SIMPLE_ESCAPES: Readonly<Record<string, string>> = {
  a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', '\\': '\\', "'": "'", '"': '"', '?': '?',
};

const HEX_DIGIT_RE = /^[0-9a-fA-F]$/;
const OCT_DIGIT_RE = /^[0-7]$/;
const PWSH_NON_DELIM_BACKTICK_ESC_RE = /`(?![0abefnrtv\r\n"'`;|&$])([^\r\n])/g;
const POSIX_SUBST_WORD_DELIM_RE = /[\s;|&(){}#]/;
const COMMENT_BOUNDARY_PREV_RE = /[\s;(|&)]/;
const PWSH_COMMENT_BOUNDARY_PREV_RE = /[\s;(|&){}]/;
const CASE_CMD_START_KW = new Set(['then', 'do', 'else', 'elif', 'time', 'if', 'while', 'until']);
const CASE_CMD_DELIM_RE = /[;\n&|({]/;

export function isPwshCommentBoundaryChar(ch: string | undefined): boolean {
  return ch === undefined || PWSH_COMMENT_BOUNDARY_PREV_RE.test(ch);
}

export function findPwshBlockCommentEnd(source: string, startIdx: number): number {
  const close = source.indexOf('#>', startIdx + 2);
  return close === -1 ? source.length : close + 2;
}

const PWSH_SIMPLE_ESCAPES: ReadonlyMap<string, string> = new Map([
  ['0', '\0'], ['a', '\x07'], ['b', '\b'], ['e', '\x1b'], ['f', '\f'], ['n', '\n'], ['r', '\r'], ['t', '\t'], ['v', '\v'],
]);

export function decodePwshDoubleQuotedInner(raw: string): string {
  if (!raw.includes('`') && !raw.includes('""')) return raw;
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw.charAt(i);
    if (ch === '`' && i + 1 < raw.length) {
      const esc = raw.charAt(i + 1);
      if (esc === '\r' && raw[i + 2] === '\n') { i += 2; continue; }
      if (esc === '\n') { i++; continue; }
      out += PWSH_SIMPLE_ESCAPES.get(esc) ?? esc;
      i++;
      continue;
    }
    if (ch === '"' && raw[i + 1] === '"') { out += '"'; i++; continue; }
    out += ch;
  }
  return out;
}

/** [INTENT]: Decode POSIX ANSI-C ($'...') escape sequences into normalized command text. */
export function decodeAnsiCString(raw: string): string {
  if (!raw.includes('\\')) return raw;
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw.charAt(i);
    if (ch !== '\\' || i + 1 >= raw.length) { out += ch; continue; }
    const esc = raw.charAt(i + 1);
    const simple = Object.hasOwn(ANSI_C_SIMPLE_ESCAPES, esc) ? ANSI_C_SIMPLE_ESCAPES[esc] : undefined;
    if (simple !== undefined) { out += simple; i++; continue; }
    if (esc === 'x') {
      let hex = '';
      while (hex.length < 2 && HEX_DIGIT_RE.test(raw[i + 2 + hex.length] ?? '')) hex += raw.charAt(i + 2 + hex.length);
      if (hex.length > 0) { out += String.fromCharCode(parseInt(hex, 16)); i += 1 + hex.length; continue; }
    } else if (esc === 'u' || esc === 'U') {
      const maxDigits = esc === 'u' ? 4 : 8;
      let hex = '';
      while (hex.length < maxDigits && HEX_DIGIT_RE.test(raw[i + 2 + hex.length] ?? '')) hex += raw.charAt(i + 2 + hex.length);
      if (hex.length > 0) {
        const cp = parseInt(hex, 16);
        out += cp <= 0x10ffff ? String.fromCodePoint(cp) : `\\${esc}${hex}`;
        i += 1 + hex.length;
        continue;
      }
    } else if (OCT_DIGIT_RE.test(esc)) {
      let oct = esc;
      while (oct.length < 3 && OCT_DIGIT_RE.test(raw[i + 1 + oct.length] ?? '')) oct += raw.charAt(i + 1 + oct.length);
      out += String.fromCharCode(parseInt(oct, 8) & 0xff);
      i += oct.length;
      continue;
    } else if (esc === 'c' && i + 2 < raw.length) {
      const ctrl = raw.charCodeAt(i + 2);
      out += ctrl === 63 ? '\x7f' : String.fromCharCode(ctrl & 0x1f);
      i += 2;
      continue;
    }
    out += `\\${esc}`;
    i++;
  }
  return out;
}

const UNESCAPE_DQ_LINE_CONT_RE = /\\\r?\n/g;
const UNESCAPE_DQ_CHAR_RE = /\\(["\\$`])/g;

function isSubstWordCharCode(code: number): boolean {
  return (code >= 97 && code <= 122) || (code >= 65 && code <= 90) || (code >= 48 && code <= 57) || code === 95;
}

export function unescapeDoubleQuotedInner(raw: string): string {
  if (!raw.includes('\\')) return raw;
  return raw.replace(UNESCAPE_DQ_LINE_CONT_RE, '').replace(UNESCAPE_DQ_CHAR_RE, '$1');
}

export function stripPwshNonDelimBacktickEscapes(text: string): string {
  return text.includes('`') ? text.replace(PWSH_NON_DELIM_BACKTICK_ESC_RE, '$1') : text;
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

/** [INTENT]: Scan to the closing parenthesis of a PowerShell $(...) subexpression. */
export function findPwshDoubleQuotedParenSubstEnd(inner: string, contentStart: number, nestDepth = 0): number {
  let depth = 1;
  let quote = '';
  for (let i = contentStart; i < inner.length; i++) {
    const ch = inner.charAt(i);
    if (quote === "'") {
      if (ch === "'") { if (inner[i + 1] === "'") i++; else quote = ''; }
      continue;
    }
    if (quote === '"') {
      if (ch === '`') { i++; continue; }
      if (ch === '"' && inner[i + 1] === '"') { i++; continue; }
      if (ch === '$' && inner[i + 1] === '(' && nestDepth < 8) i = findPwshDoubleQuotedParenSubstEnd(inner, i + 2, nestDepth + 1);
      else if (ch === '"') quote = '';
      continue;
    }
    if (ch === '`') { i++; continue; }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === '<' && inner[i + 1] === '#' && (i === contentStart || isPwshCommentBoundaryChar(inner[i - 1]))) {
      i = findPwshBlockCommentEnd(inner, i) - 1;
      continue;
    }
    if (ch === '#' && (i === contentStart || isPwshCommentBoundaryChar(inner[i - 1]))) {
      const nl = inner.indexOf('\n', i + 1);
      if (nl === -1) return inner.length;
      i = nl;
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')') { depth--; if (depth === 0) return i; }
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
    const word = text.slice(i, wordEnd);
    const hasWordBounds = wordEnd - i <= 5
      && (i === contentStart || POSIX_SUBST_WORD_DELIM_RE.test(text[i - 1] ?? ''))
      && (wordEnd === text.length || POSIX_SUBST_WORD_DELIM_RE.test(text[wordEnd] ?? ''));
    if (state.atCmdStart && hasWordBounds) {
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

export function findDoubleQuotedParenSubstEnd(
  inner: string,
  contentStart: number,
  nestDepth = 0,
  isPwsh = false,
): number {
  if (isPwsh) return findPwshDoubleQuotedParenSubstEnd(inner, contentStart, nestDepth);
  let depth = 1;
  let quote = '';
  let inAnsiC = false;
  let esc = false;
  let atCmdStart = true;
  let caseStack: CaseFrame[] | null = null;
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
      else if (ch === '$' && inner[i + 1] === '{' && nestDepth < 8) i = findDoubleQuotedParamSubstEnd(inner, i + 2, nestDepth + 1);
      else if (ch === '`') i = findDoubleQuotedBacktickEnd(inner, i + 1);
      else if (ch === '"') quote = '';
      continue;
    }
    const topCase = caseStack !== null ? caseStack[caseStack.length - 1] : undefined;
    const atTopCase = topCase !== undefined && topCase.depth === depth;
    if (ch === '\\') { if (atTopCase && topCase.state === 'header-init') topCase.state = 'header-sub'; atCmdStart = false; esc = true; continue; }
    if (ch === '$' && inner[i + 1] === "'") { if (atTopCase && topCase.state === 'header-init') topCase.state = 'header-sub'; atCmdStart = false; quote = "'"; inAnsiC = true; i++; continue; }
    if (ch === '$' && inner[i + 1] === '"') { if (atTopCase && topCase.state === 'header-init') topCase.state = 'header-sub'; atCmdStart = false; quote = '"'; i++; continue; }
    if (ch === "'" || ch === '"') { if (atTopCase && topCase.state === 'header-init') topCase.state = 'header-sub'; atCmdStart = false; quote = ch; continue; }
    if (ch === '`') { if (atTopCase && topCase.state === 'header-init') topCase.state = 'header-sub'; atCmdStart = false; i = findDoubleQuotedBacktickEnd(inner, i + 1); continue; }
    if (ch === '#' && (i === contentStart || COMMENT_BOUNDARY_PREV_RE.test(inner[i - 1] ?? ''))) {
      const nl = inner.indexOf('\n', i + 1);
      if (nl === -1) return inner.length;
      atCmdStart = true; i = nl; continue;
    }
    if (ch === '$' && inner[i + 1] === '(' && nestDepth < 8) { if (atTopCase && topCase.state === 'header-init') topCase.state = 'header-sub'; atCmdStart = false; i = findDoubleQuotedParenSubstEnd(inner, i + 2, nestDepth + 1, false); continue; }
    if (ch === '$' && inner[i + 1] === '{' && nestDepth < 8) { if (atTopCase && topCase.state === 'header-init') topCase.state = 'header-sub'; atCmdStart = false; i = findDoubleQuotedParamSubstEnd(inner, i + 2, nestDepth + 1, false); continue; }
    if (ch === ' ' || ch === '\t' || ch === '\r') continue;
    if (atTopCase && ch === ';' && topCase.state === 'body' && (inner[i + 1] === ';' || inner[i + 1] === '&')) {
      topCase.state = 'pattern'; atCmdStart = true;
      i += inner[i + 1] === ';' && inner[i + 2] === '&' ? 2 : 1;
      continue;
    }
    if (isSubstWordCharCode(inner.charCodeAt(i))) {
      if (caseStack !== null) { const step = stepCaseWord(inner, contentStart, i, depth, caseStack, atCmdStart); i = step.nextIdx; atCmdStart = step.nextAtCmdStart; continue; }
      let wordEnd = i + 1;
      while (wordEnd < inner.length && isSubstWordCharCode(inner.charCodeAt(wordEnd))) wordEnd++;
      if (atCmdStart && wordEnd - i <= 5 && (i === contentStart || POSIX_SUBST_WORD_DELIM_RE.test(inner[i - 1] ?? '')) && (wordEnd === inner.length || POSIX_SUBST_WORD_DELIM_RE.test(inner[wordEnd] ?? ''))) {
        const word = inner.slice(i, wordEnd);
        if (word === 'case') { caseStack = [{ depth, state: 'header-init' }]; atCmdStart = false; } else atCmdStart = CASE_CMD_START_KW.has(word);
      } else { atCmdStart = false; }
      i = wordEnd - 1; continue;
    }
    if (ch === '(') { if (atTopCase && topCase.state === 'pattern' && atCmdStart) { atCmdStart = false; continue; } depth++; atCmdStart = true; continue; }
    if (ch === ')') {
      if (atTopCase && topCase.state === 'pattern') { topCase.state = 'body'; atCmdStart = true; continue; }
      depth--; if (depth === 0) return i; atCmdStart = false; continue;
    }
    if (ch === '!' && atCmdStart && (i + 1 === inner.length || POSIX_SUBST_WORD_DELIM_RE.test(inner[i + 1] ?? ''))) continue;
    if (CASE_CMD_DELIM_RE.test(ch)) { atCmdStart = !(ch === '|' && atTopCase && topCase.state === 'pattern'); continue; }
    if (atTopCase && topCase.state === 'header-init') topCase.state = 'header-sub';
    atCmdStart = false;
  }
  return inner.length;
}

export function findDoubleQuotedEndWithSubst(body: string, openQuoteIdx: number, isPwsh: boolean): number {
  const nextQuote = body.indexOf('"', openQuoteIdx + 1);
  if (nextQuote !== -1 && (!isPwsh || body.charCodeAt(nextQuote + 1) !== 34)) {
    let specialIdx = -1;
    for (let k = openQuoteIdx + 1; k < nextQuote; k++) {
      const code = body.charCodeAt(k);
      if (code === 36 || code === 96 || (!isPwsh && code === 92)) {
        specialIdx = k;
        break;
      }
    }
    if (specialIdx === -1) return nextQuote + 1;
  }
  for (let i = openQuoteIdx + 1; i < body.length; i++) {
    const ch = body.charAt(i);
    if (isPwsh && (ch === '`' || (ch === '"' && body[i + 1] === '"'))) { i++; continue; }
    if (!isPwsh && ch === '\\') { i++; continue; }
    if (ch === '$' && body[i + 1] === '(') { i = findDoubleQuotedParenSubstEnd(body, i + 2, 0, isPwsh); continue; }
    if (!isPwsh && ch === '$' && body[i + 1] === '{') { i = findDoubleQuotedParamSubstEnd(body, i + 2, 0); continue; }
    if (!isPwsh && ch === '`') { i = findDoubleQuotedBacktickEnd(body, i + 1); continue; }
    if (ch === '"') return i + 1;
  }
  return body.length;
}

/** [INTENT]: Extract unescaped $(...) and `...` command substitutions executed inside double-quoted shell spans. */
export function extractDoubleQuotedCommandSubstitutions(inner: string, isPwsh = false): string[] {
  if (!inner.includes('$(') && (isPwsh || !inner.includes('`'))) return [];
  const results: string[] = [];
  for (let i = 0; i < inner.length; i++) {
    const ch = inner.charAt(i);
    if (ch === (isPwsh ? '`' : '\\')) { i++; continue; }
    if (isPwsh && ch === '"' && inner[i + 1] === '"') { i++; continue; }
    if (ch === '$' && inner[i + 1] === '(') {
      const end = findDoubleQuotedParenSubstEnd(inner, i + 2, 0, isPwsh);
      const sub = inner.slice(i + 2, end).trim();
      if (sub.length > 0) results.push(sub);
      i = end;
      continue;
    }
    if (!isPwsh && ch === '`') {
      const end = findDoubleQuotedBacktickEnd(inner, i + 1);
      const sub = inner.slice(i + 1, end).replace(/\\([\\`"$])/g, '$1').trim();
      if (sub.length > 0) results.push(sub);
      i = end;
    }
  }
  return results;
}
