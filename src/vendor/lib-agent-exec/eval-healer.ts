// @ts-nocheck
import path from 'node:path';
import { normalizeToolBasename } from './argv/tool-specs.js';
import { isPwsh, isCmd } from './command-utils.js';
import { buildNonCodeSpans, createCodeScanState, isIndexInSpans, stepCodeScanState, type CodeScanState } from './quote-spans.js';
import type { ExecPayload } from './schema.js';

export { createCodeScanState, stepCodeScanState, type CodeScanState };

export interface EvalExecutionTarget {
  effectiveInterpreter: string;
  ext: string;
  hasTopLevelReturnHint?: boolean;
}

const SHELL_INTERPRETERS = new Set(['bash', 'bash.exe', 'sh', 'sh.exe', 'zsh', 'zsh.exe', 'pwsh', 'pwsh.exe', 'powershell', 'powershell.exe', 'cmd', 'cmd.exe', 'bat']);

const JS_ESM_IMPORT_RE = /^import(?:\s*\(|\s*\.meta\b|\s+(?:type\s+)?(?:['"*{]|[A-Za-z_$][\w$]*(?:\s*,\s*(?:\*\s+as\s+[A-Za-z_$][\w$]*|\{[^}]*\}))?\s+from\s+['"]))/;
const JS_DIRECT_STMT_RE = /^(?:export\s|console\.(?:log|error|warn|info|dir|trace)\b|const\s|let\s|var\s|async\s+function|function\*?\s|process\.(?:exit|env|cwd|version|argv)\b|require\s*\()/;
const JS_CONSTRUCT_RE = /\b(?:console\.(?:log|error|warn|info|dir|trace)\s*\(|require\s*\(['"][^'"]+['"]\)|JSON\.(?:stringify|parse)\s*\(|process\.(?:exit|env|cwd|version)\b)/g;
const SHELL_COMMANDS_SET: ReadonlySet<string> = new Set([
  'echo', 'cat', 'rm', 'mkdir', 'touch', 'cd', 'ls', 'dir', 'git', 'apt', 'apt-get', 'pnpm', 'npm', 'yarn', 'bun', 'node', 'python', 'python3', 'which', 'where',
  'curl', 'wget', 'chmod', 'chown', 'source', 'rg', 'grep', 'egrep', 'fgrep', 'find', 'sed', 'awk', 'gawk', 'jq', 'printf', 'docker', 'gh', 'kubectl',
]);
const EXPORT_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

function isShellCommandLine(source: string, start: number, end: number): boolean {
  let wEnd = start;
  const maxWordEnd = Math.min(end, start + 8);
  while (wEnd < maxWordEnd) {
    const ch = source.charCodeAt(wEnd);
    if ((ch >= 97 && ch <= 122) || (ch >= 48 && ch <= 57) || ch === 45) wEnd++; else break;
  }
  if (wEnd === start || wEnd >= end) return false;
  const wsCh = source.charCodeAt(wEnd);
  if (wsCh !== 32 && wsCh !== 9) return false;
  const word = source.slice(start, wEnd);
  let afterWs = wEnd + 1;
  while (afterWs < end && (source.charCodeAt(afterWs) === 32 || source.charCodeAt(afterWs) === 9)) afterWs++;
  return word === 'export' ? (afterWs < end && EXPORT_ASSIGN_RE.test(source.slice(afterWs, end))) : (SHELL_COMMANDS_SET.has(word) && (afterWs >= end || source.charCodeAt(afterWs) !== 61));
}
const SHELL_TS_INDICATOR_RE = /\b(?:type|interface|enum|class)\s+[A-Z]/;
const SHELL_OPERATORS_RE = /(?:&&|\|\||(?<![|<>=!])\|(?![|=])|(?:^|\s)\d*>{1,2}\s+\S)/;
const PYTHON_CODE_RE = /^(?:import\s+[a-zA-Z0-9_]+|from\s+[a-zA-Z0-9_]+\s+import|def\s+[a-zA-Z0-9_]+\s*\(|class\s+[a-zA-Z0-9_]+[:(]|print\s*\()/;
const PS_VAR_REGEX = /\$(?:PSScriptRoot|PSVersionTable|LASTEXITCODE|ErrorActionPreference|ProgressPreference)\b/gi;
type CodeSpan = { start: number; end: number };
const EMPTY_SPANS: readonly CodeSpan[] = [];
const SPAN_DELIM_RE = /['"`#/]/;

export function isJavaScriptOrTypeScriptCode(code: string, precomputedSpans?: readonly CodeSpan[]): boolean {
  const trimmed = code.trim();
  if (JS_ESM_IMPORT_RE.test(trimmed) || JS_DIRECT_STMT_RE.test(trimmed)) return true;
  let spans = precomputedSpans;
  JS_CONSTRUCT_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = JS_CONSTRUCT_RE.exec(code)) !== null) {
    spans ??= SPAN_DELIM_RE.test(code) ? buildNonCodeSpans(code, { includeHashComments: true }) : EMPTY_SPANS;
    if (!isIndexInSpans(spans, m.index)) return true;
  }
  return false;
}

const isWsCode = (c: number): boolean => c === 32 || c === 9 || c === 13 || c === 11 || c === 12;

function trimLineBounds(code: string, start: number, end: number): [number, number] {
  let s = start, e = end;
  while (s < e && isWsCode(code.charCodeAt(s))) s++;
  while (e > s && isWsCode(code.charCodeAt(e - 1))) e--;
  return [s, e];
}

export interface EvalClassification {
  isShell: boolean;
  isPs: boolean;
  isJs: boolean;
  isPy: boolean;
}

const EVAL_CLASSIFY_BY_PAYLOAD = new WeakMap<ExecPayload, { code: string; res: EvalClassification; spans?: readonly CodeSpan[] }>();

function computeEvalNonCodeSpans(code: string): readonly CodeSpan[] {
  return SPAN_DELIM_RE.test(code) ? buildNonCodeSpans(code, { includeHashComments: true, includeSlashComments: true, includeRegexLiterals: false }) : EMPTY_SPANS;
}

function classifyShellPsAndJsWithSpans(
  code: string,
  precomputedSpans?: readonly CodeSpan[],
): { res: EvalClassification; spans?: readonly CodeSpan[] } {
  const trimmed = code.trim();
  const fc = trimmed.charCodeAt(0);
  let checkedFirstLineStart = -1;
  if (fc >= 97 && fc <= 122) {
    const nl = trimmed.indexOf('\n');
    const [, end1] = trimLineBounds(trimmed, 0, nl === -1 ? trimmed.length : nl);
    checkedFirstLineStart = code.indexOf(trimmed.charAt(0));
    if (isShellCommandLine(trimmed, 0, end1)) {
      const res: EvalClassification = { isShell: true, isPs: false, isJs: false, isPy: false };
      return precomputedSpans !== undefined ? { res, spans: precomputedSpans } : { res };
    }
  }
  // [INTENT]: Lazily compute shared non-code spans only when a candidate shell/PS/JS construct actually needs span filtering.
  let computedSpans: readonly CodeSpan[] | undefined = precomputedSpans;
  const getSpans = (): readonly CodeSpan[] => (computedSpans ??= computeEvalNonCodeSpans(code));
  const wrapRes = (res: EvalClassification): { res: EvalClassification; spans?: readonly CodeSpan[] } => (computedSpans !== undefined ? { res, spans: computedSpans } : { res });
  let lineStart = 0;
  const len = code.length;
  while (lineStart <= len) {
    const nlIdx = code.indexOf('\n', lineStart);
    const [s, e] = trimLineBounds(code, lineStart, nlIdx === -1 ? len : nlIdx);
    if (s < e && s !== checkedFirstLineStart && code.charCodeAt(s) >= 97 && code.charCodeAt(s) <= 122 && isShellCommandLine(code, s, e) && !isIndexInSpans(getSpans(), s)) {
      return wrapRes({ isShell: true, isPs: false, isJs: false, isPy: false });
    }
    if (nlIdx === -1) break;
    lineStart = nlIdx + 1;
  }
  if (isPowerShellCode(code, computedSpans)) return wrapRes({ isShell: false, isPs: true, isJs: false, isPy: false });
  if (isJavaScriptOrTypeScriptCode(code, computedSpans)) return wrapRes({ isShell: false, isPs: false, isJs: true, isPy: false });
  if (PYTHON_CODE_RE.test(trimmed)) return wrapRes({ isShell: false, isPs: false, isJs: false, isPy: true });
  if (SHELL_TS_INDICATOR_RE.test(trimmed) || trimmed.includes('=>')) return wrapRes({ isShell: false, isPs: false, isJs: false, isPy: false });
  if (!code.includes('|') && !code.includes('&') && !code.includes('>')) return wrapRes({ isShell: false, isPs: false, isJs: false, isPy: false });
  for (lineStart = 0; lineStart <= len;) {
    const nlIdx = code.indexOf('\n', lineStart);
    const [s, e] = trimLineBounds(code, lineStart, nlIdx === -1 ? len : nlIdx);
    if (s < e && code.charCodeAt(s) !== 35 && !(code.charCodeAt(s) === 47 && (code.charCodeAt(s + 1) === 47 || code.charCodeAt(s + 1) === 42)) && SHELL_OPERATORS_RE.test(code.slice(s, e)) && !isIndexInSpans(getSpans(), s)) {
      return wrapRes({ isShell: true, isPs: false, isJs: false, isPy: false });
    }
    if (nlIdx === -1) break;
    lineStart = nlIdx + 1;
  }
  return wrapRes({ isShell: false, isPs: false, isJs: false, isPy: false });
}

export function classifyEvalCodeCached(payload: ExecPayload, code: string, precomputedSpans?: readonly CodeSpan[]): EvalClassification {
  let entry = EVAL_CLASSIFY_BY_PAYLOAD.get(payload);
  if (entry === undefined || entry.code !== code) {
    const { res, spans } = classifyShellPsAndJsWithSpans(code, precomputedSpans);
    entry = spans !== undefined ? { code, res, spans } : { code, res };
    EVAL_CLASSIFY_BY_PAYLOAD.set(payload, entry);
  } else if (entry.spans === undefined && precomputedSpans !== undefined) { entry.spans = precomputedSpans; }
  return entry.res;
}
export function getCachedEvalClassificationSpans(payload: ExecPayload, code: string): readonly CodeSpan[] | undefined {
  const entry = EVAL_CLASSIFY_BY_PAYLOAD.get(payload);
  return entry !== undefined && entry.code === code ? entry.spans : undefined;
}
export function isShellCommandScript(code: string): boolean { return classifyShellPsAndJsWithSpans(code).res.isShell; }
export function isPythonCode(code: string): boolean { return PYTHON_CODE_RE.test(code.trim()); }

const PS_CMDLET_REGEX = /(?:^|[;\n|&({])[ \t]*(?:Get|Set|New|Remove|Start|Stop|Restart|Select|Test|Invoke|Clear|Copy|Move|Write|Add|Enter|Exit|Find|Format|Measure|Read|Reset|Resume|Search|Show|Split|Switch|Wait)-(?:[A-Za-z]+)\b/g;

export function isPowerShellCode(code: string, precomputedSpans?: readonly CodeSpan[]): boolean {
  const checkCmdlet = code.includes('-');
  const checkVar = code.includes('$');
  if (!checkCmdlet && !checkVar) return false;
  let spans = precomputedSpans;
  const getSpans = (): readonly CodeSpan[] => (spans ??= computeEvalNonCodeSpans(code));
  if (checkCmdlet) {
    PS_CMDLET_REGEX.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = PS_CMDLET_REGEX.exec(code)) !== null) { if (!isIndexInSpans(getSpans(), m.index)) return true; }
  }
  if (checkVar) {
    PS_VAR_REGEX.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = PS_VAR_REGEX.exec(code)) !== null) { if (!isIndexInSpans(getSpans(), m.index)) return true; }
  }
  return false;
}

const TOP_RETURN_JUMP_RE = /[{}'"`/]|\breturn\b/g;

export function hasTopLevelReturn(code: string): boolean {
  if (!code.includes('return')) return false;
  let depth = 0;
  const scanState = createCodeScanState();
  TOP_RETURN_JUMP_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TOP_RETURN_JUMP_RE.exec(code)) !== null) {
    const i = m.index;
    const nextScanIdx = stepCodeScanState(code, i, scanState);
    if (nextScanIdx !== null) { TOP_RETURN_JUMP_RE.lastIndex = nextScanIdx + 1; continue; }
    const tok = m[0];
    if (tok === '{') { depth++; continue; }
    if (tok === '}') { if (depth > 0) depth--; continue; }
    if (depth === 0 && tok === 'return' && (i === 0 || /[\s;]/.test(code[i - 1] ?? ''))) {
      const nextCh = code[i + 6];
      if (nextCh === undefined || /[\s;({['"`!~+-]/.test(nextCh)) return true;
    }
  }
  return false;
}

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
  const afterCh = code[skipInlineWs(code, start + 6, Math.min(code.length, start + 38))];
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

export function wrapCodeInAsyncIife(code: string): string {
  const { imports, body } = code.includes('import') ? splitTopLevelImportsAndBody(code) : { imports: '', body: code };
  return `${imports}(async () => {\n${body}\n})().then(res => {\n  if (res !== undefined) console.log(typeof res === 'object' ? JSON.stringify(res, null, 2) : res);\n}).catch(err => {\n  console.error(err);\n  process.exit(1);\n});`;
}

const UNQUOTED_SQL_START_REGEX = /^(?:SELECT|INSERT|UPDATE|DELETE|CREATE|DROP|ALTER|BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|PRAGMA|WITH|ATTACH|DETACH|VACUUM|REINDEX|REPLACE|EXPLAIN)\s+(?:[A-Za-z_*('"[]|--|\/\*)/i;

function findMatchingSqlCloseParen(code: string, startIdx: number, maxEndIdx = code.length): number {
  let depth = 1;
  let inSingle = false;
  let inDouble = false;
  let inLineComment = false;
  let inBlockComment = false;
  const limit = Math.min(code.length, maxEndIdx);
  for (let i = startIdx; i < limit; i++) {
    const ch = code[i];
    const next = code[i + 1];
    if (inLineComment) { if (ch === '\n') inLineComment = false; continue; }
    if (inBlockComment) { if (ch === '*' && next === '/') { inBlockComment = false; i++; } continue; }
    if (inSingle) {
      if ((ch === "'" && next === "'") || ch === '\\') { i++; continue; }
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if ((ch === '"' && next === '"') || ch === '\\') { i++; continue; }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === '-' && next === '-') { inLineComment = true; i++; continue; }
    if (ch === '/' && next === '*') { inBlockComment = true; i++; continue; }
    if (ch === "'") { inSingle = true; continue; }
    if (ch === '"') { inDouble = true; continue; }
    if (ch === '(') { depth++; continue; }
    if (ch === ')') { depth--; if (depth === 0) return i; }
  }
  return -1;
}

interface HealedSqlCall {
  openParenIdx: number;
  closeParenIdx: number;
  sqlLiteral: string;
}

const SQL_METHOD_RE = /(exec|prepare)\s*\(/y;
const SQL_AFTER_KW_BAD_RE = /^(?:as|satisfies|in|instanceof)\b|^[,)=:?;+-]/i;
const SQL_LEADING_SLASH_RE = /^(\s*)\\/;
const SQL_TRAILING_SLASH_RE = /(?<!\\)(\\+)(\s*)$/;
const SQL_ESCAPE_BACKTICK_RE = /(?<!\\)(\\*)(`|\$\{)/g;
const SQL_KW_STRIP_RE = /^[A-Za-z]+\s+/;

function skipSqlWs(code: string, start: number, limit: number): number {
  let p = start;
  while (p < limit) {
    const c = code.charCodeAt(p);
    if (c !== 32 && c !== 9 && c !== 10 && c !== 13 && c !== 11 && c !== 12) break;
    p++;
  }
  return p;
}

function tryHealSqlCallAt(
  code: string,
  dotIdx: number,
  maxSqlScanIdx?: number,
): HealedSqlCall | null {
  const nextCh = code[dotIdx + 1];
  if (nextCh !== 'e' && nextCh !== 'p') return null;
  SQL_METHOD_RE.lastIndex = dotIdx + 1;
  const methodMatch = SQL_METHOD_RE.exec(code);
  if (methodMatch === null || methodMatch[0] === undefined) return null;
  const openParenIdx = dotIdx + methodMatch[0].length;
  const scanLimit = Math.min(code.length, openParenIdx + 256);
  let pos = skipSqlWs(code, openParenIdx + 1, scanLimit);
  if (pos < scanLimit && code.charCodeAt(pos) === 92) {
    pos = skipSqlWs(code, pos + 1, scanLimit);
  }
  if (pos >= scanLimit) return null;
  const firstCode = code.charCodeAt(pos);
  if (firstCode === 39 || firstCode === 34 || firstCode === 96) return null;
  const candidateStart = code.slice(pos, scanLimit);
  if (!UNQUOTED_SQL_START_REGEX.test(candidateStart)) return null;
  if (SQL_AFTER_KW_BAD_RE.test(candidateStart.replace(SQL_KW_STRIP_RE, ''))) return null;
  const closeParenIdx = findMatchingSqlCloseParen(code, openParenIdx + 1, maxSqlScanIdx);
  if (closeParenIdx === -1) return null;
  const rawBody = code.slice(openParenIdx + 1, closeParenIdx)
    .replace(SQL_LEADING_SLASH_RE, '$1')
    .replace(SQL_TRAILING_SLASH_RE, (m, slashes: string, ws: string) => (slashes.length % 2 === 1 ? `${slashes.slice(0, -1)}${ws}` : m))
    .replace(SQL_ESCAPE_BACKTICK_RE, (_m, slashes: string, tok: string) => (slashes.length % 2 === 1 ? `${slashes}${tok}` : `${slashes}\\${tok}`));
  return { openParenIdx, closeParenIdx, sqlLiteral: `\`${rawBody}\`` };
}

const SQL_HEAL_JUMP_RE = /[{}'"`/]|\.(?:exec|prepare)\b/g;

// [INTENT]: Restores backtick template literals around unquoted SQL statements inside .exec(...) and .prepare(...) when PowerShell double-quoting stripped the backticks.
export function healStrippedSqlTemplateLiterals(code: string, deferredLogs?: string[]): string {
  if (!code.includes('.exec') && !code.includes('.prepare')) return code;
  let result = '';
  let lastCopied = 0;
  let healedCount = 0;
  const scanState = createCodeScanState();
  const lastCloseParenIdx = code.lastIndexOf(')');
  let totalSqlScanBudget = 16_384;
  SQL_HEAL_JUMP_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = SQL_HEAL_JUMP_RE.exec(code)) !== null) {
    const i = m.index;
    const nextScanIdx = stepCodeScanState(code, i, scanState);
    if (nextScanIdx !== null) { SQL_HEAL_JUMP_RE.lastIndex = nextScanIdx + 1; continue; }
    if (m[0].charCodeAt(0) !== 46) continue;
    if (lastCloseParenIdx <= i || totalSqlScanBudget <= 0) break;
    const healedCall = tryHealSqlCallAt(code, i, Math.min(code.length, i + totalSqlScanBudget));
    if (healedCall === null) {
      totalSqlScanBudget -= Math.min(code.length - i, 512);
      continue;
    }
    result += code.slice(lastCopied, healedCall.openParenIdx + 1) + healedCall.sqlLiteral;
    lastCopied = healedCall.closeParenIdx;
    SQL_HEAL_JUMP_RE.lastIndex = healedCall.closeParenIdx;
    healedCount++;
  }
  if (healedCount === 0) return code;
  result += code.slice(lastCopied);
  const banner = `\n   🛠️ AUTONOMOUS HEALING: Detected unquoted SQL inside .exec()/.prepare() from PowerShell backtick stripping. Restoring template literals... (Frictionless Recovery)\x1b[0m`;
  if (deferredLogs !== undefined) deferredLogs.push(banner);
  else console.error(banner);
  return result;
}

const INTERPRETER_EXT_MAP: Readonly<Record<string, string>> = {
  python: '.py', python3: '.py', py: '.py', pwsh: '.ps1', powershell: '.ps1', ps1: '.ps1',
  bash: '.sh', sh: '.sh', zsh: '.sh', cmd: '.bat', bat: '.bat',
  node: '.js', nodejs: '.js', js: '.js', javascript: '.js', bun: '.ts', tsx: '.ts', ts: '.ts', typescript: '.ts',
};

function mapInterpreterExtension(interp: string, fallback: string): string {
  const base = normalizeToolBasename(interp.trim());
  if (Object.hasOwn(INTERPRETER_EXT_MAP, base)) return INTERPRETER_EXT_MAP[base] ?? fallback;
  if (base.includes('python')) return '.py';
  if (base.includes('pwsh') || base.includes('powershell')) return '.ps1';
  if (base.includes('bash') || base.includes('zsh') || base === 'sh') return '.sh';
  if (base.includes('cmd') || base.includes('bat')) return '.bat';
  if (base.includes('node')) return '.js';
  if (base.includes('bun') || base.includes('ts')) return '.ts';
  return fallback;
}

export function resolveEvalExecutionTarget(p: Extract<ExecPayload, { type: 'eval' }>): EvalExecutionTarget {
  const rawInterp = p.interpreter?.trim();
  let effectiveInterpreter = rawInterp !== undefined && rawInterp.length > 0 ? rawInterp : undefined;
  if (p.target === 'wsl2' && effectiveInterpreter !== undefined) {
    const interpBase = path.basename(effectiveInterpreter.replace(/\\/g, '/')).toLowerCase();
    if (isPwsh(interpBase) || isCmd(interpBase) || interpBase === 'ps1' || interpBase === 'bat') effectiveInterpreter = 'bash';
  }
  const currentInterp = path.basename((effectiveInterpreter ?? (p.target === 'wsl2' ? 'bash' : 'bun')).replace(/\\/g, '/')).toLowerCase();
  let checkedTopLevelReturn: boolean | undefined;
  if (SHELL_INTERPRETERS.has(currentInterp)) {
    const classified = classifyEvalCodeCached(p, p.code);
    if (!classified.isShell) {
      const orig = effectiveInterpreter ?? (p.target === 'wsl2' ? 'bash' : 'bun');
      if (classified.isPs && (p.target === 'wsl2' || currentInterp === 'bash' || currentInterp === 'sh')) {
        effectiveInterpreter = 'pwsh'; p.interpreter = 'pwsh'; p.target = 'windows';
        console.error(`\n   💡 AGENT HINT: PowerShell cmdlet/code detected in eval payload with shell interpreter '${orig}'.\n\x1b[38;5;208m   🛠️ AUTONOMOUS HEALING: Automatically switching interpreter to 'pwsh' and target to 'windows'... (Frictionless Recovery)\x1b[0m`);
      } else if (!classified.isPs && !(p.target !== 'wsl2' && isPwsh(p.interpreter ?? '')) && (classified.isJs || (checkedTopLevelReturn = hasTopLevelReturn(p.code)))) {
        const needsWindowsTarget = p.target === 'wsl2' && (/\bbetter-sqlite3\b|(?<![A-Za-z0-9_:])[a-zA-Z]:[/\\]/.test(p.code));
        effectiveInterpreter = 'bun'; p.interpreter = 'bun';
        if (needsWindowsTarget) p.target = 'windows';
        console.error(`\n   💡 AGENT HINT: JavaScript/TypeScript code detected in eval payload with shell interpreter '${orig}'.\n\x1b[38;5;208m   🛠️ AUTONOMOUS HEALING: Automatically switching interpreter to 'bun'${needsWindowsTarget ? " and target to 'windows'" : ''}... (Frictionless Recovery)\x1b[0m`);
      } else if (classified.isPy) {
        effectiveInterpreter = 'python'; p.interpreter = 'python';
        console.error(`\n   💡 AGENT HINT: Python code detected in eval payload with shell interpreter '${orig}'.\n\x1b[38;5;208m   🛠️ AUTONOMOUS HEALING: Automatically switching interpreter to 'python'... (Frictionless Recovery)\x1b[0m`);
      }
    }
  }
  const defaultExt = p.target === 'wsl2' ? '.sh' : '.ts';
  const ext = effectiveInterpreter !== undefined ? mapInterpreterExtension(effectiveInterpreter, defaultExt) : defaultExt;
  const finalInterpreter = effectiveInterpreter ?? (p.target === 'wsl2' ? 'bash' : 'bun');
  p.interpreter = finalInterpreter;
  return { effectiveInterpreter: finalInterpreter, ext, ...(checkedTopLevelReturn !== undefined ? { hasTopLevelReturnHint: checkedTopLevelReturn } : {}) };
}
