// @ts-nocheck
/**
 * [INTENT]: Static ESM import splitting and async IIFE wrapping for `eval` TypeScript/JavaScript snippets.
 */
import { buildNonCodeSpans } from './quote-spans.js';

type CodeSpan = { start: number; end: number };

const isImportWsOrSemi = (c: number): boolean => c === 32 || c === 9 || c === 10 || c === 13 || c === 59;
const isImportNextChar = (c: number): boolean => c === 32 || c === 9 || c === 10 || c === 13 || c === 123 || c === 39 || c === 34 || c === 42;

function skipInlineWs(code: string, idx: number, limit: number): number {
  let i = idx;
  for (; i < limit; i++) {
    const c = code.charCodeAt(i);
    if (c !== 32 && c !== 9 && c !== 10 && c !== 13 && c !== 11 && c !== 12) break;
  }
  return i;
}

const IMPORT_ATTR_RE = /(?:with|assert)\s*\{/y;
const STATIC_IMPORT_CONT_RE = /(?:type\b|[*{]|from(?=[ \t]*['"]))/y;
const UNCLOSED_IMPORT_STMT_START_RE = /(?:const|let|var|function|async\s+function|class|return|export|import|if|for|while|switch|try|throw)\b/y;
const SPLIT_IMPORT_JUMP_RE = /[{}[\]]|\bimport\b/g;
const matchesStickyAfterWs = (re: RegExp, code: string, start: number): boolean => { re.lastIndex = skipInlineWs(code, start, code.length); return re.test(code); };

function findStaticImportEnd(code: string, start: number, spans: readonly CodeSpan[], startSpanIdx: number): { end: number | null; hitEofUnclosed: boolean; skipUntil: number } {
  const noImport = { end: null, hitEofUnclosed: false, skipUntil: -1 };
  if ((start > 0 && !isImportWsOrSemi(code.charCodeAt(start - 1))) || start + 6 >= code.length || !isImportNextChar(code.charCodeAt(start + 6))) return noImport;
  const afterCh = code[skipInlineWs(code, start + 6, code.length)];
  if (afterCh === '(' || afterCh === '.' || afterCh === '[') return noImport;

  let sIdx = startSpanIdx, brace = 0, paren = 0, bracket = 0, contLines = 0;
  let sawSpec = false;
  for (let j = start + 6; j < code.length; j++) {
    while (sIdx < spans.length) {
      const s = spans[sIdx];
      if (s === undefined || j < s.end) break;
      sIdx++;
    }
    const span = spans[sIdx];
    if (span !== undefined && j >= span.start && j < span.end) {
      const q = code.charCodeAt(span.start);
      if ((q === 34 || q === 39) && brace === 0 && paren === 0 && bracket === 0) sawSpec = true;
      if (q === 47 && code.charCodeAt(span.start + 1) === 47 && code.charCodeAt(span.end) === 10 && brace === 0 && paren === 0 && bracket === 0 && sawSpec) {
        if (!matchesStickyAfterWs(IMPORT_ATTR_RE, code, span.end + 1)) return { end: span.end, hitEofUnclosed: false, skipUntil: -1 };
      }
      j = span.end - 1;
      continue;
    }
    const ch = code[j];
    if (!sawSpec && brace === 0 && paren === 0 && bracket === 0 && code.charCodeAt(j) === 105 && code.startsWith('import', j)
      && (j === 0 || isImportWsOrSemi(code.charCodeAt(j - 1)))
      && j + 6 < code.length && isImportNextChar(code.charCodeAt(j + 6))) {
      return { end: null, hitEofUnclosed: false, skipUntil: j };
    }
    if (ch === '{') brace++;
    else if (ch === '}' && brace > 0) brace--;
    else if (ch === '(') paren++;
    else if (ch === ')' && paren > 0) paren--;
    else if (ch === '[') bracket++;
    else if (ch === ']' && bracket > 0) bracket--;
    // [BOUNDARY]: Cap multiline import continuation lines (64 inside brackets, 4 outside) so unclosed imports bail out cleanly.
    if ((brace > 0 || paren > 0 || bracket > 0) && !sawSpec && (ch === ';' || (ch === '\n' && (++contLines > 64 || matchesStickyAfterWs(UNCLOSED_IMPORT_STMT_START_RE, code, j + 1))))) {
      return { end: null, hitEofUnclosed: false, skipUntil: j + 1 };
    }
    if (brace === 0 && paren === 0 && bracket === 0) {
      if (ch === ';') return { end: sawSpec ? j + 1 : null, hitEofUnclosed: false, skipUntil: j + 1 };
      if (ch === '\n' && !sawSpec) {
        if (++contLines > 4 || !matchesStickyAfterWs(STATIC_IMPORT_CONT_RE, code, j + 1)) {
          return { end: null, hitEofUnclosed: false, skipUntil: j + 1 };
        }
      }
      if (sawSpec && ch === '\n' && !matchesStickyAfterWs(IMPORT_ATTR_RE, code, j + 1)) return { end: j, hitEofUnclosed: false, skipUntil: -1 };
    }
  }
  const hitEofUnclosed = !sawSpec && (brace > 0 || paren > 0 || bracket > 0 || (code.indexOf(';', start + 6) === -1 && code.indexOf('\n', start + 6) === -1 && code.indexOf("'", start + 6) === -1 && code.indexOf('"', start + 6) === -1));
  return { end: sawSpec ? code.length : null, hitEofUnclosed, skipUntil: code.length };
}

function findBlankLineChunkStart(code: string, importIdx: number): number {
  let k = importIdx - 1;
  while (k >= 0) { const c = code.charCodeAt(k); if (c !== 32 && c !== 9) break; k--; }
  return k < 0 || code.charCodeAt(k) === 10 ? k + 1 : importIdx;
}

function splitTopLevelImportsAndBody(code: string): { imports: string; body: string } {
  const spans = buildNonCodeSpans(code);
  const importChunks: string[] = [];
  const bodyParts: string[] = [];
  let cursor = 0, braceDepth = 0, bracketDepth = 0, spanIdx = 0, skipUntil = -1, unclosedImportToEof = false;
  SPLIT_IMPORT_JUMP_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = SPLIT_IMPORT_JUMP_RE.exec(code)) !== null) {
    const i = m.index;
    while (spanIdx < spans.length) {
      const span = spans[spanIdx];
      if (span === undefined || i < span.end) break;
      spanIdx++;
    }
    const activeSpan = spans[spanIdx];
    if (activeSpan !== undefined && i >= activeSpan.start && i < activeSpan.end) {
      SPLIT_IMPORT_JUMP_RE.lastIndex = activeSpan.end;
      continue;
    }
    const tok = m[0];
    if (tok === '{') { braceDepth++; continue; }
    if (tok === '}') { if (braceDepth > 0) braceDepth--; unclosedImportToEof = false; continue; }
    if (tok === '[') { bracketDepth++; continue; }
    if (tok === ']') { if (bracketDepth > 0) bracketDepth--; continue; }
    if (braceDepth !== 0 || bracketDepth !== 0 || unclosedImportToEof || i < skipUntil) continue;
    const { end, hitEofUnclosed, skipUntil: nextSkip } = findStaticImportEnd(code, i, spans, spanIdx);
    if (end === null) {
      if (hitEofUnclosed) unclosedImportToEof = true;
      if (nextSkip > skipUntil) skipUntil = nextSkip;
      continue;
    }
    const chunkStart = findBlankLineChunkStart(code, i);
    if (chunkStart > cursor) bodyParts.push(code.slice(cursor, chunkStart));
    importChunks.push(code.slice(chunkStart, end).trim());
    let nextCursor = end;
    if (code[nextCursor] === '\r') nextCursor++;
    if (code[nextCursor] === '\n') nextCursor++;
    cursor = nextCursor;
    SPLIT_IMPORT_JUMP_RE.lastIndex = nextCursor;
  }
  if (cursor < code.length) bodyParts.push(code.slice(cursor));
  return { imports: importChunks.length > 0 ? `${importChunks.join('\n')}\n\n` : '', body: bodyParts.join('') };
}

/** [INTENT]: Hoist top-level static ESM imports outside the async IIFE so `await` and top-level `return` run cleanly. */
export function wrapCodeInAsyncIife(code: string): string {
  const { imports, body } = code.includes('import') ? splitTopLevelImportsAndBody(code) : { imports: '', body: code };
  return `${imports}(async () => {\n${body}\n})().then(res => {\n  if (res !== undefined) console.log(typeof res === 'object' ? JSON.stringify(res, null, 2) : res);\n}).catch(err => {\n  console.error(err);\n  process.exit(1);\n});`;
}
