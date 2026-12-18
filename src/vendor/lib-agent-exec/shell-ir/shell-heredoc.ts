// @ts-nocheck
/**
 * [INTENT]: POSIX heredoc span discovery and O(N) dialect line-continuation & comment strippers for `src/shell-ir/`.
 */
import {
  type ShellDialect,
  type ShellSpan,
  findDoubleQuotedBacktickEnd,
  findDoubleQuotedEndWithSubst,
  findDoubleQuotedParamSubstEnd,
  findDoubleQuotedParenSubstEnd,
  findPwshBlockCommentEnd,
  isPwshCommentBoundaryChar,
} from './shell-subst.js';

export interface PosixHeredocSpan {
  readonly start: number;
  readonly bodyEnd: number;
  readonly end: number;
  readonly quoted: boolean;
}

interface PendingHeredocEntry {
  readonly delim: string;
  readonly stripTabs: boolean;
  readonly quoted: boolean;
}

const COMMENT_BOUNDARY_PREV_RE = /[\s;(|&)]/;
const HEREDOC_DELIM_STOP_RE = /[\s;|&()<>]/;

function readDoubleQuotedHeredocDelim(source: string, openIdx: number): { chunk: string; nextIdx: number } {
  let chunk = '';
  let k = openIdx + 1;
  while (k < source.length) {
    const dc = source.charAt(k);
    if (dc === '\\' && k + 1 < source.length) {
      const next = source.charAt(k + 1);
      chunk += (next === '"' || next === '\\' || next === '$' || next === '`' || next === '\n') ? next : `\\${next}`;
      k += 2;
      continue;
    }
    if (dc === '"') { k++; break; }
    chunk += dc;
    k++;
  }
  return { chunk, nextIdx: k };
}

function readPosixHeredocDelim(source: string, start: number): { delim: string; quoted: boolean; nextIdx: number } {
  let i = start;
  let delim = '';
  let quoted = false;
  while (i < source.length) {
    const ch = source.charAt(i);
    if (HEREDOC_DELIM_STOP_RE.test(ch)) break;
    if (ch === '\\' && i + 1 < source.length) {
      quoted = true;
      delim += source.charAt(i + 1);
      i += 2;
      continue;
    }
    if (ch === "'") {
      quoted = true;
      const close = source.indexOf("'", i + 1);
      if (close === -1) { delim += source.slice(i + 1); i = source.length; break; }
      delim += source.slice(i + 1, close);
      i = close + 1;
      continue;
    }
    if (ch === '"') {
      quoted = true;
      const dq = readDoubleQuotedHeredocDelim(source, i);
      delim += dq.chunk;
      i = dq.nextIdx;
      continue;
    }
    delim += ch;
    i++;
  }
  return { delim, quoted, nextIdx: i };
}

function consumeHeredocBodySpan(
  source: string,
  bodyStart: number,
  delim: string,
  stripTabs: boolean,
): { bodyEnd: number; afterDelimPos: number } {
  let pos = bodyStart;
  while (pos < source.length) {
    const lineStart = pos;
    const nlIdx = source.indexOf('\n', pos);
    const lineRawEnd = nlIdx === -1 ? source.length : nlIdx;
    const lineEnd = lineRawEnd > pos && source[lineRawEnd - 1] === '\r' ? lineRawEnd - 1 : lineRawEnd;
    const rawLine = source.slice(pos, lineEnd);
    const candidate = stripTabs ? rawLine.replace(/^\t+/, '') : rawLine;
    pos = nlIdx === -1 ? source.length : nlIdx + 1;
    if (candidate === delim) return { bodyEnd: lineStart, afterDelimPos: pos };
  }
  return { bodyEnd: source.length, afterDelimPos: source.length };
}

function skipAnsiCSingleSpan(source: string, contentStart: number): number {
  let k = contentStart;
  while (k < source.length) {
    if (source[k] === '\\') { k += 2; continue; }
    if (source[k] === "'") return k;
    k++;
  }
  return source.length - 1;
}

/** [INTENT]: Scan POSIX `<<` / `<<-` heredoc body byte spans in O(N) so pre-lex strippers ignore literal quotes inside heredoc bodies. */
export function scanPosixHeredocSpans(source: string): readonly PosixHeredocSpan[] {
  if (!source.includes('<<')) return [];
  const spans: PosixHeredocSpan[] = [];
  const pending: PendingHeredocEntry[] = [];
  for (let i = 0; i < source.length; i++) {
    const ch = source.charAt(i);
    if (ch === '\\') {
      if (source[i + 1] === '\r' && source[i + 2] === '\n') i += 2;
      else i++;
      continue;
    }
    if (ch === '$' && source[i + 1] === "'") { i = skipAnsiCSingleSpan(source, i + 2); continue; }
    if (ch === "'") {
      const q = source.indexOf("'", i + 1);
      i = q === -1 ? source.length - 1 : q;
      continue;
    }
    if (ch === '"' || (ch === '$' && source[i + 1] === '"')) {
      i = findDoubleQuotedEndWithSubst(source, ch === '$' ? i + 1 : i, false) - 1;
      continue;
    }
    if (ch === '`') { i = findDoubleQuotedBacktickEnd(source, i + 1); continue; }
    if ((ch === '$' || ch === '<' || ch === '>') && source[i + 1] === '(') {
      i = findDoubleQuotedParenSubstEnd(source, i + 2, 0, false);
      continue;
    }
    if (ch === '$' && source[i + 1] === '{') { i = findDoubleQuotedParamSubstEnd(source, i + 2, 0, false); continue; }
    if (ch === '#' && (i === 0 || COMMENT_BOUNDARY_PREV_RE.test(source[i - 1] ?? ''))) {
      const nl = source.indexOf('\n', i + 1);
      if (nl === -1) break;
      i = nl - 1;
      continue;
    }
    if (ch === '<' && source[i + 1] === '<') {
      if (source[i + 2] === '<') { i += 2; continue; }
      const stripTabs = source[i + 2] === '-';
      let k = i + (stripTabs ? 3 : 2);
      while (k < source.length && (source[k] === ' ' || source[k] === '\t')) k++;
      const { delim, quoted, nextIdx } = readPosixHeredocDelim(source, k);
      if (delim.length > 0) pending.push({ delim, stripTabs, quoted });
      i = nextIdx > i ? nextIdx - 1 : i + 1;
      continue;
    }
    if (ch === '\n' && pending.length > 0) {
      let pos = i + 1;
      for (const hd of pending) {
        const { bodyEnd, afterDelimPos } = consumeHeredocBodySpan(source, pos, hd.delim, hd.stripTabs);
        spans.push({ start: pos, bodyEnd, end: afterDelimPos, quoted: hd.quoted });
        pos = afterDelimPos;
      }
      pending.length = 0;
      i = pos - 1;
    }
  }
  return spans;
}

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

/** [INTENT]: Remove POSIX backslash-newline continuations outside single quotes and quoted heredoc bodies. */
export function stripPosixLineContinuations(text: string, depth = 0): string {
  if (!text.includes('\\\n') && !text.includes('\\\r\n')) return text;
  const heredocs = depth === 0 ? scanPosixHeredocSpans(text) : [];
  let hdIdx = 0;
  let out = '';
  let last = 0;
  let quote = '';
  let inAnsiC = false;
  let esc = false;
  for (let i = 0; i < text.length; i++) {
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
export function stripPwshLineContinuations(text: string, depth = 0): string {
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
      if (ch === '$' && text[i + 1] === '(' && depth < 8) {
        const endRaw = findDoubleQuotedParenSubstEnd(text, i + 2, 0, true);
        const end = endRaw < text.length ? endRaw : text.length - 1;
        const slice = text.slice(i, end + 1);
        if (slice.includes('`\n') || slice.includes('`\r\n')) {
          out += `${text.slice(last, i)}${stripPwshLineContinuations(slice, depth + 1)}`;
          last = end + 1;
        }
        i = end;
        continue;
      }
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

/** [INTENT]: Strip dialect line continuations and unquoted `#` / `<# ... #>` comments in O(N) while respecting quotes/heredocs/substitutions. */
export function stripShellCommentsAndContinuations(
  source: string,
  dialect: ShellDialect,
  skipContinuations = false,
): { clean: string; commentSpans: readonly ShellSpan[]; heredocs?: readonly PosixHeredocSpan[] } {
  const contStripped = skipContinuations
    ? source
    : (dialect === 'pwsh'
      ? stripPwshLineContinuations(source)
      : (dialect === 'cmd' ? stripCmdLineContinuations(source) : stripPosixLineContinuations(source)));
  if (dialect === 'cmd' || !contStripped.includes('#')) {
    return { clean: contStripped, commentSpans: [] };
  }
  const isPwsh = dialect === 'pwsh';
  const heredocs = !isPwsh ? scanPosixHeredocSpans(contStripped) : [];
  let hdIdx = 0;
  const commentSpans: ShellSpan[] = [];
  let out = '';
  let last = 0;
  for (let i = 0; i < contStripped.length; i++) {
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
