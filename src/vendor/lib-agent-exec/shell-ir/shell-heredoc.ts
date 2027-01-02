// @ts-nocheck
/**
 * [INTENT]: O(N) dialect line-continuation & comment strippers for `src/shell-ir/`.
 * [BOUNDARY]: Re-exports `PosixHeredocSpan` and `scanPosixHeredocSpans` from `./shell-heredoc-spans.js` for caller continuity.
 */
import {
  COMMENT_BOUNDARY_PREV_RE,
  type PosixHeredocSpan,
  scanPosixHeredocSpans,
  skipAnsiCSingleSpan,
  skipSingleQuotedInCommentScan,
} from './shell-heredoc-spans.js';
import {
  type ShellDialect,
  type ShellSpan,
  findDoubleQuotedBacktickEnd,
  findDoubleQuotedEndWithSubst,
  findDoubleQuotedParamSubstEnd,
  findDoubleQuotedParenSubstEnd,
  findPwshBlockCommentEnd,
  isPwshCommentBoundaryChar,
  isPwshDoubleQuote,
  isPwshSingleQuote,
  scanPwshHereString,
} from './shell-subst.js';

export { type PosixHeredocSpan, scanPosixHeredocSpans };

function stripRawContinuationsInRange(text: string, start: number, end: number): string {
  const slice = text.slice(start, end);
  if (!slice.includes('\\\n') && !slice.includes('\\\r\n')) return slice;
  let out = '';
  let last = 0;
  for (let i = 0; i < slice.length; i++) {
    if (slice.charAt(i) !== '\\') continue;
    const next = slice[i + 1];
    if (next === '\n') { out += slice.slice(last, i); last = i + 2; i++; }
    else if (next === '\r' && slice[i + 2] === '\n') { out += slice.slice(last, i); last = i + 3; i += 2; }
    else i++;
  }
  return last === 0 ? slice : `${out}${slice.slice(last)}`;
}

function advancePosixHeredocInContinuations(
  text: string,
  hd: PosixHeredocSpan,
  last: number,
): { nextIdx: number; append: string | null; nextLast: number } {
  if (hd.quoted) return { nextIdx: hd.end - 1, append: null, nextLast: last };
  const cleaned = stripRawContinuationsInRange(text, hd.start, hd.bodyEnd);
  if (cleaned.length === hd.bodyEnd - hd.start) return { nextIdx: hd.end - 1, append: null, nextLast: last };
  return {
    nextIdx: hd.end - 1,
    append: `${text.slice(last, hd.start)}${cleaned}${text.slice(hd.bodyEnd, hd.end)}`,
    nextLast: hd.end,
  };
}

function cleanPosixSubstContinuation(
  text: string,
  i: number,
  depth: number,
  inDoubleQuote: boolean,
): { nextIdx: number; replacement: string | null; nextLast: number } {
  const endRaw = text[i + 1] === '('
    ? findDoubleQuotedParenSubstEnd(text, i + 2, 0, false)
    : findDoubleQuotedParamSubstEnd(text, i + 2, 0, inDoubleQuote);
  const nextIdx = endRaw < text.length ? endRaw : text.length - 1;
  if (depth >= 8) return { nextIdx, replacement: null, nextLast: -1 };
  const inner = text.slice(i + 2, endRaw);
  if (!inner.includes('\\\n') && !inner.includes('\\\r\n')) {
    return { nextIdx, replacement: null, nextLast: -1 };
  }
  const cleaned = stripPosixLineContinuations(inner, depth + 1);
  if (cleaned === inner) return { nextIdx, replacement: null, nextLast: -1 };
  const closeCh = endRaw < text.length ? text.charAt(endRaw) : '';
  return {
    nextIdx,
    replacement: `${text.slice(i, i + 2)}${cleaned}${closeCh}`,
    nextLast: endRaw < text.length ? endRaw + 1 : text.length,
  };
}

function cleanPosixBacktickContinuation(
  text: string,
  i: number,
  depth: number,
): { nextIdx: number; replacement: string | null; nextLast: number } {
  const endRaw = findDoubleQuotedBacktickEnd(text, i + 1);
  const nextIdx = endRaw < text.length ? endRaw : text.length - 1;
  if (depth >= 8) return { nextIdx, replacement: null, nextLast: -1 };
  const inner = text.slice(i + 1, endRaw);
  if (!inner.includes('\\\n') && !inner.includes('\\\r\n')) {
    return { nextIdx, replacement: null, nextLast: -1 };
  }
  const cleaned = stripPosixLineContinuations(inner, depth + 1);
  if (cleaned === inner) return { nextIdx, replacement: null, nextLast: -1 };
  const closeCh = endRaw < text.length ? '`' : '';
  return {
    nextIdx,
    replacement: `\`${cleaned}${closeCh}`,
    nextLast: endRaw < text.length ? endRaw + 1 : text.length,
  };
}

function cleanPosixContinuationSubstitution(
  text: string,
  i: number,
  depth: number,
  inDoubleQuote: boolean,
  isBacktick: boolean,
): { nextIdx: number; replacement: string | null; nextLast: number } {
  return isBacktick
    ? cleanPosixBacktickContinuation(text, i, depth)
    : cleanPosixSubstContinuation(text, i, depth, inDoubleQuote);
}

function tryCleanPosixSubstAt(
  text: string,
  i: number,
  depth: number,
  quote: string,
): { nextIdx: number; replacement: string | null; nextLast: number } | null {
  const ch = text.charAt(i);
  if (ch === '`') {
    return cleanPosixContinuationSubstitution(text, i, depth, quote === '"', true);
  }
  const next = text[i + 1];
  const isDollarSubst = ch === '$' && (next === '(' || next === '{');
  const isProcSubst = quote === '' && (ch === '<' || ch === '>') && next === '(';
  if (isDollarSubst || isProcSubst) {
    return cleanPosixContinuationSubstitution(text, i, depth, quote === '"', false);
  }
  return null;
}

/** [INTENT]: Remove POSIX backslash-newline continuations outside single quotes, quoted heredoc bodies, and unquoted # comments. */
export function stripPosixLineContinuations(text: string, depth = 0): string {
  if (!text.includes('\\\n') && !text.includes('\\\r\n')) return text;
  const heredocs = text.includes('<<') ? scanPosixHeredocSpans(text) : [];
  let hdIdx = 0;
  let out = '';
  let last = 0;
  let quote = '';
  let inAnsiC = false;
  let esc = false;
  for (let i = 0; i < text.length; i++) {
    while (hdIdx < heredocs.length && (heredocs[hdIdx]?.end ?? 0) <= i) hdIdx++;
    const nextHd = quote === '' ? heredocs[hdIdx] : undefined;
    if (nextHd !== undefined && i === nextHd.start) {
      hdIdx++;
      const step = advancePosixHeredocInContinuations(text, nextHd, last);
      if (step.append !== null) { out += step.append; last = step.nextLast; }
      i = step.nextIdx;
      continue;
    }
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
    const sub = tryCleanPosixSubstAt(text, i, depth, quote);
    if (sub !== null) {
      if (sub.replacement !== null) {
        out += `${text.slice(last, i)}${sub.replacement}`;
        last = sub.nextLast;
      }
      i = sub.nextIdx;
      continue;
    }
    if (quote === '"') {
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

/** [INTENT]: Remove PowerShell backtick-newline continuations outside quoted strings (except nested `$(...)`), here-strings, and comments. */
export function stripPwshLineContinuations(text: string, depth = 0): string {
  if (!text.includes('`\n') && !text.includes('`\r\n')) return text;
  let out = '';
  let last = 0;
  let quote = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text.charAt(i);
    if (quote === "'") {
      if (isPwshSingleQuote(ch)) { if (isPwshSingleQuote(text[i + 1])) i++; else quote = ''; }
      continue;
    }
    if (quote === '"') {
      if (ch === '`') { i++; continue; }
      if (isPwshDoubleQuote(ch) && isPwshDoubleQuote(text[i + 1])) { i++; continue; }
      if (ch === '$' && text[i + 1] === '(') {
        const endRaw = findDoubleQuotedParenSubstEnd(text, i + 2, 0, true);
        const end = endRaw < text.length ? endRaw : text.length - 1;
        const slice = depth < 8 ? text.slice(i, end + 1) : '';
        if (slice.includes('`\n') || slice.includes('`\r\n')) {
          out += `${text.slice(last, i)}${stripPwshLineContinuations(slice, depth + 1)}`;
          last = end + 1;
        }
        i = end;
        continue;
      }
      if (isPwshDoubleQuote(ch)) quote = '';
      continue;
    }
    if (ch === '@') {
      const hs = scanPwshHereString(text, i);
      if (hs !== null) { i = hs.endIdx - 1; continue; }
    }
    if (ch === '`') {
      const next = text[i + 1];
      if (next === '\n') { out += text.slice(last, i); last = i + 2; i++; continue; }
      if (next === '\r' && text[i + 2] === '\n') { out += text.slice(last, i); last = i + 3; i += 2; continue; }
      i++;
      continue;
    }
    if (ch === '<' && text[i + 1] === '#' && isPwshCommentBoundaryChar(i === 0 ? undefined : text[i - 1])) {
      i = findPwshBlockCommentEnd(text, i) - 1;
      continue;
    }
    if (ch === '#' && isPwshCommentBoundaryChar(i === 0 ? undefined : text[i - 1])) {
      const nl = text.indexOf('\n', i + 1);
      if (nl === -1) break;
      i = nl;
      continue;
    }
    if (isPwshSingleQuote(ch)) quote = "'";
    else if (isPwshDoubleQuote(ch)) quote = '"';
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

/** [INTENT]: Strip dialect line continuations and unquoted `#` / `<# ... #>` comments in O(N) while respecting quotes/heredocs/substitutions. */
export function stripShellCommentsAndContinuations(
  source: string,
  dialect: ShellDialect,
  skipContinuations = false,
  skipComments = false,
): { clean: string; commentSpans: readonly ShellSpan[]; heredocs?: readonly PosixHeredocSpan[] } {
  const contStripped = skipContinuations
    ? source
    : (dialect === 'pwsh'
      ? stripPwshLineContinuations(source)
      : (dialect === 'cmd' ? stripCmdLineContinuations(source) : stripPosixLineContinuations(source)));
  if (skipComments || dialect === 'cmd' || !contStripped.includes('#')) {
    return { clean: contStripped, commentSpans: [] };
  }
  const isPwsh = dialect === 'pwsh';
  const heredocs = !isPwsh ? scanPosixHeredocSpans(contStripped) : [];
  let hdIdx = 0;
  const commentSpans: ShellSpan[] = [];
  let out = '';
  let last = 0;
  for (let i = 0; i < contStripped.length; i++) {
    while (!isPwsh && hdIdx < heredocs.length && (heredocs[hdIdx]?.end ?? 0) <= i) hdIdx++;
    if (!isPwsh && heredocs[hdIdx] !== undefined && i === heredocs[hdIdx]?.start) {
      const hd = heredocs[hdIdx];
      hdIdx++;
      if (hd !== undefined) { i = hd.end - 1; continue; }
    }
    const ch = contStripped.charAt(i);
    if (ch === (isPwsh ? '`' : '\\')) { i++; continue; }
    if (!isPwsh && ch === '$' && contStripped[i + 1] === "'") {
      i = skipAnsiCSingleSpan(contStripped, i + 2);
      continue;
    }
    if (!isPwsh && ch === '$' && contStripped[i + 1] === '"') {
      i = findDoubleQuotedEndWithSubst(contStripped, i + 1, false) - 1;
      continue;
    }
    if (isPwsh && ch === '@') {
      const hs = scanPwshHereString(contStripped, i);
      if (hs !== null) { i = hs.endIdx - 1; continue; }
    }
    if (isPwsh ? isPwshSingleQuote(ch) : ch === "'") { i = skipSingleQuotedInCommentScan(contStripped, i, isPwsh); continue; }
    if (isPwsh ? isPwshDoubleQuote(ch) : ch === '"') {
      i = findDoubleQuotedEndWithSubst(contStripped, i, isPwsh) - 1;
      continue;
    }
    if (!isPwsh && ch === '`') { i = findDoubleQuotedBacktickEnd(contStripped, i + 1); continue; }
    if ((ch === '$' || (!isPwsh && (ch === '<' || ch === '>'))) && contStripped[i + 1] === '(') { i = findDoubleQuotedParenSubstEnd(contStripped, i + 2, 0, isPwsh); continue; }
    if (!isPwsh && ch === '$' && contStripped[i + 1] === '{') { i = findDoubleQuotedParamSubstEnd(contStripped, i + 2, 0, false); continue; }
    // [INVARIANT]: Space-pad stripped comments to equal length (rather than deleting) to preserve character offsets for `commentSpans` alignment and prevent adjacent token merging.
    if (isPwsh && ch === '<' && contStripped[i + 1] === '#' && isPwshCommentBoundaryChar(i === 0 ? undefined : contStripped[i - 1])) {
      const end = findPwshBlockCommentEnd(contStripped, i);
      commentSpans.push({ start: i, end });
      out += `${contStripped.slice(last, i)}${' '.repeat(end - i)}`;
      last = end;
      i = end - 1;
      continue;
    }
    const isCommentBoundary = isPwsh
      ? isPwshCommentBoundaryChar(i === 0 ? undefined : contStripped[i - 1])
      : (i === 0 || COMMENT_BOUNDARY_PREV_RE.test(contStripped[i - 1] ?? ''));
    if (ch === '#' && isCommentBoundary) {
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
    ...(!isPwsh ? { heredocs } : {}),
  };
}
