// @ts-nocheck
/**
 * [INTENT]: Pure, zero-dependency shell escape decoders, balanced substitution scanners,
 * single-pass comment/continuation strippers, and POSIX parameter-expansion normalizers
 * shared across `src/shell-ir/` and interceptor scanners.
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
const PWSH_COMMENT_BOUNDARY_PREV_RE = /[\s;(|&){]/;
const CASE_CMD_START_KW = new Set(['then', 'do', 'else', 'elif', 'time', 'if', 'while', 'until']);
const CASE_CMD_DELIM_RE = /[;\n&|({]/;

interface CaseFrame {
  readonly depth: number;
  state: 'header-init' | 'header-sub' | 'pattern' | 'body';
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
    if (ch === '#' && (i === contentStart || COMMENT_BOUNDARY_PREV_RE.test(inner[i - 1] ?? ''))) {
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
  if (nextQuote !== -1 && (!isPwsh || body[nextQuote + 1] !== '"')) {
    const seg = body.slice(openQuoteIdx + 1, nextQuote);
    if (!seg.includes('$') && (isPwsh ? !seg.includes('`') : !seg.includes('\\') && !seg.includes('`'))) {
      return nextQuote + 1;
    }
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

/** [INTENT]: Remove POSIX backslash-newline continuations outside single quotes while preserving literal linebreaks. */
export function stripPosixLineContinuations(text: string, depth = 0): string {
  if (!text.includes('\\\n') && !text.includes('\\\r\n')) return text;
  let out = '';
  let last = 0;
  let quote = '';
  let inAnsiC = false;
  let esc = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charAt(i);
    if (quote === "'") {
      if (esc) { esc = false; continue; }
      if (inAnsiC && ch === '\\') { esc = true; continue; }
      if (ch === "'") { quote = ''; inAnsiC = false; }
      continue;
    }
    if (ch === '\\') {
      const next = text[i + 1];
      if (next === '\n') { out += text.slice(last, i); last = i + 2; i++; continue; }
      if (next === '\r' && text[i + 2] === '\n') { out += text.slice(last, i); last = i + 3; i += 2; continue; }
      i++;
      continue;
    }
    if (quote === '"') {
      if (ch === '$' && (text[i + 1] === '(' || text[i + 1] === '{') && depth < 8) {
        const endRaw = text[i + 1] === '(' ? findDoubleQuotedParenSubstEnd(text, i + 2, 0, false) : findDoubleQuotedParamSubstEnd(text, i + 2, 0);
        const end = endRaw < text.length ? endRaw : text.length - 1;
        const slice = text.slice(i, end + 1);
        if (slice.includes('\\\n') || slice.includes('\\\r\n')) {
          out += `${text.slice(last, i)}${stripPosixLineContinuations(slice, depth + 1)}`;
          last = end + 1;
        }
        i = end;
        continue;
      }
      if (ch === '`') { i = findDoubleQuotedBacktickEnd(text, i + 1); continue; }
      if (ch === '"') quote = '';
      continue;
    }
    if (ch === '#' && (i === 0 || COMMENT_BOUNDARY_PREV_RE.test(text[i - 1] ?? ''))) {
      const nl = text.indexOf('\n', i + 1);
      if (nl === -1) break;
      i = nl;
      continue;
    }
    if (ch === '$' && text[i + 1] === "'") { quote = "'"; inAnsiC = true; i++; continue; }
    if (ch === '$' && text[i + 1] === '"') { quote = '"'; i++; continue; }
    if (ch === "'" || ch === '"') { quote = ch; inAnsiC = false; }
  }
  return last === 0 ? text : `${out}${text.slice(last)}`;
}

/** [INTENT]: Remove PowerShell backtick-newline continuations outside single-quoted strings and comments. */
export function stripPwshLineContinuations(text: string): string {
  if (!text.includes('`\n') && !text.includes('`\r\n')) return text;
  let out = '';
  let last = 0;
  let quote = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text.charAt(i);
    if (quote === "'") {
      if (ch === "'") { if (text[i + 1] === "'") i++; else quote = ''; }
      continue;
    }
    if (quote === '"') {
      if (ch === '`') { i++; continue; }
      if (ch === '"' && text[i + 1] === '"') { i++; continue; }
      if (ch === '$' && text[i + 1] === '(') { i = findPwshDoubleQuotedParenSubstEnd(text, i + 2, 0); continue; }
      if (ch === '"') quote = '';
      continue;
    }
    if (ch === '`') {
      const next = text[i + 1];
      if (next === '\n') { out += text.slice(last, i); last = i + 2; i++; continue; }
      if (next === '\r' && text[i + 2] === '\n') { out += text.slice(last, i); last = i + 3; i += 2; continue; }
      i++;
      continue;
    }
    if (ch === '#' && (i === 0 || PWSH_COMMENT_BOUNDARY_PREV_RE.test(text[i - 1] ?? ''))) {
      const nl = text.indexOf('\n', i + 1);
      if (nl === -1) break;
      i = nl;
      continue;
    }
    if (ch === "'" || ch === '"') quote = ch;
  }
  return last === 0 ? text : `${out}${text.slice(last)}`;
}

export function stripCmdLineContinuations(text: string): string {
  if (!text.includes('^\n') && !text.includes('^\r\n')) return text;
  let out = '';
  let last = 0;
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charAt(i);
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') { i++; continue; }
      if (ch === '"') inQuotes = false;
      continue;
    }
    if (ch === '"') { inQuotes = true; continue; }
    if (ch === '^') {
      if (text[i + 1] === '\n') { out += text.slice(last, i); last = i + 2; i++; continue; }
      if (text[i + 1] === '\r' && text[i + 2] === '\n') { out += text.slice(last, i); last = i + 3; i += 2; continue; }
      i++;
    }
  }
  return last === 0 ? text : `${out}${text.slice(last)}`;
}

/** [INTENT]: Strip dialect line continuations and unquoted `#` comments in O(N) while respecting quotes/substitutions. */
export function stripShellCommentsAndContinuations(
  source: string,
  dialect: ShellDialect,
  skipContinuations = false,
): { clean: string; commentSpans: readonly ShellSpan[] } {
  const contStripped = skipContinuations
    ? source
    : (dialect === 'pwsh'
      ? stripPwshLineContinuations(source)
      : (dialect === 'cmd' ? stripCmdLineContinuations(source) : stripPosixLineContinuations(source)));
  if (dialect === 'cmd' || !contStripped.includes('#')) {
    return { clean: contStripped, commentSpans: [] };
  }
  const isPwsh = dialect === 'pwsh';
  const boundaryRe = isPwsh ? PWSH_COMMENT_BOUNDARY_PREV_RE : COMMENT_BOUNDARY_PREV_RE;
  const commentSpans: ShellSpan[] = [];
  let out = '';
  let last = 0;
  for (let i = 0; i < contStripped.length; i++) {
    const ch = contStripped.charAt(i);
    if (ch === (isPwsh ? '`' : '\\')) { i++; continue; }
    if (!isPwsh && ch === '$' && contStripped[i + 1] === "'") {
      let k = i + 2;
      while (k < contStripped.length) {
        if (contStripped[k] === '\\') { k += 2; continue; }
        if (contStripped[k] === "'") break;
        k++;
      }
      i = k;
      continue;
    }
    if (!isPwsh && ch === '$' && contStripped[i + 1] === '"') {
      i = findDoubleQuotedEndWithSubst(contStripped, i + 1, false) - 1;
      continue;
    }
    if (ch === "'") {
      let k = i + 1;
      while (k < contStripped.length) {
        if (isPwsh && contStripped[k] === "'" && contStripped[k + 1] === "'") { k += 2; continue; }
        if (contStripped[k] === "'") break;
        k++;
      }
      i = k;
      continue;
    }
    if (ch === '"') {
      i = findDoubleQuotedEndWithSubst(contStripped, i, isPwsh) - 1;
      continue;
    }
    if (!isPwsh && ch === '`') { i = findDoubleQuotedBacktickEnd(contStripped, i + 1); continue; }
    if (ch === '$' && contStripped[i + 1] === '(') { i = findDoubleQuotedParenSubstEnd(contStripped, i + 2, 0, isPwsh); continue; }
    if (!isPwsh && ch === '$' && contStripped[i + 1] === '{') { i = findDoubleQuotedParamSubstEnd(contStripped, i + 2, 0, false); continue; }
    if (ch === '#' && (i === 0 || boundaryRe.test(contStripped[i - 1] ?? ''))) {
      const nl = contStripped.indexOf('\n', i + 1);
      const end = nl === -1 ? contStripped.length : nl;
      commentSpans.push({ start: i, end });
      out += `${contStripped.slice(last, i)}${' '.repeat(end - i)}`;
      last = end;
      i = end - 1;
    }
  }
  return {
    clean: last === 0 ? contStripped : `${out}${contStripped.slice(last)}`,
    commentSpans,
  };
}
