// @ts-nocheck
import { createCodeScanState, stepCodeScanState } from './eval-healer.js';
import { ANSI_RESET, ANSI_WARN } from './ansi.js';

function findStringRawEndIdx(code: string, startIdx: number): number {
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  for (let k = startIdx; k < code.length; k++) {
    const c = code[k];
    if (c === '(') parenDepth++;
    else if (c === ')') {
      if (parenDepth === 0) return k;
      parenDepth--;
    } else if (c === '[') bracketDepth++;
    else if (c === ']') {
      if (bracketDepth === 0) return k;
      bracketDepth--;
    } else if (c === '{') braceDepth++;
    else if (c === '}') {
      if (braceDepth === 0) return k;
      braceDepth--;
    } else if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0 && (c === ',' || c === ';' || c === '\n' || c === '\r')) {
      return k;
    }
  }
  return code.length;
}

const PREV_IDENT_RE = /[A-Za-z0-9_$.]/;
const STRING_RAW_PATH_START_RE = /(?:[a-zA-Z]:[/\\]|[/\\]|\.\.?[/\\])/y;
const STRING_RAW_ESCAPE_RE = /(?<!\\)(\\*)(`|\$\{)/g;
const STRING_RAW_JUMP_RE = /[{}'"`/]|String\.raw/g;

function tryHealStringRawAt(code: string, idx: number): { startIdx: number; endIdx: number; literal: string } | null {
  if (idx > 0 && PREV_IDENT_RE.test(code[idx - 1] ?? '')) return null;
  const startIdx = idx + 10;
  if (code.startsWith('//', startIdx) || code.startsWith('/*', startIdx)) return null;
  STRING_RAW_PATH_START_RE.lastIndex = startIdx;
  if (!STRING_RAW_PATH_START_RE.test(code)) {
    return null;
  }
  const endIdx = findStringRawEndIdx(code, startIdx);
  if (endIdx <= startIdx) return null;
  const rawBody = code.slice(startIdx, endIdx)
    .replace(STRING_RAW_ESCAPE_RE, (_m, slashes: string, tok: string) => (slashes.length % 2 === 1 ? `${slashes}${tok}` : `${slashes}\\${tok}`));
  let trailingSlashes = 0;
  for (let k = rawBody.length - 1; k >= 0 && rawBody[k] === '\\'; k--) trailingSlashes++;
  const safeBody = trailingSlashes % 2 === 1 ? `${rawBody.slice(0, -1)}\${'\\\\'}` : rawBody;
  return { startIdx, endIdx, literal: `\`${safeBody}\`` };
}

// [INTENT]: Restores backtick template literals on String.raw`...` path expressions stripped by PowerShell double-quoting (e.g. String.rawC:\path\file -> String.raw`C:\path\file`).
export function healStrippedStringRawLiterals(code: string, deferredLogs?: string[]): string {
  if (!code.includes('String.raw')) return code;
  let result = '';
  let lastCopied = 0;
  let healedCount = 0;
  const scanState = createCodeScanState();
  STRING_RAW_JUMP_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = STRING_RAW_JUMP_RE.exec(code)) !== null) {
    const i = m.index;
    const nextScanIdx = stepCodeScanState(code, i, scanState);
    if (nextScanIdx !== null) {
      STRING_RAW_JUMP_RE.lastIndex = nextScanIdx + 1;
      continue;
    }
    if (m[0] !== 'String.raw') continue;
    const healed = tryHealStringRawAt(code, i);
    if (healed === null) continue;
    result += `${code.slice(lastCopied, healed.startIdx)}${healed.literal}`;
    lastCopied = healed.endIdx;
    STRING_RAW_JUMP_RE.lastIndex = healed.endIdx;
    healedCount++;
  }

  if (healedCount === 0) return code;

  result += code.slice(lastCopied);
  const banner = `\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Detected unquoted String.raw path from PowerShell backtick stripping. Restoring template literal... (Frictionless Recovery)${ANSI_RESET}`;
  if (deferredLogs !== undefined) deferredLogs.push(banner);
  else console.error(banner);
  return result;
}

function findTopLevelPythonSemicolon(line: string, start: number): number {
  let quote = '';
  let depth = 0;
  for (let i = start; i < line.length; i++) {
    const ch = line.charAt(i);
    if (quote !== '') {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '#') return -1;
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === '(' || ch === '[' || ch === '{') { depth++; continue; }
    if ((ch === ')' || ch === ']' || ch === '}') && depth > 0) { depth--; continue; }
    if (ch === ';' && depth === 0) return i;
  }
  return -1;
}

const PYTHON_FUTURE_IMPORT_STICKY_RE = /from\s+__future__\s+import\b/y;

function stripPythonLineComment(line: string): string {
  let quote: '"' | "'" | null = null;
  let esc = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (esc) { esc = false; continue; }
    if (quote !== null) {
      if (ch === '\\') { esc = true; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '#') return line.slice(0, i);
  }
  return line;
}

function findLastFutureSemicolon(rawLine: string, startFrom: number): number {
  let searchFrom = startFrom;
  let lastFutureSemi = -1;
  while (searchFrom < rawLine.length) {
    const semiAbs = findTopLevelPythonSemicolon(rawLine, searchFrom);
    if (semiAbs === -1) break;
    lastFutureSemi = semiAbs;
    let nextStart = semiAbs + 1;
    while (nextStart < rawLine.length && (rawLine.charCodeAt(nextStart) === 32 || rawLine.charCodeAt(nextStart) === 9)) nextStart++;
    PYTHON_FUTURE_IMPORT_STICKY_RE.lastIndex = nextStart;
    if (!PYTHON_FUTURE_IMPORT_STICKY_RE.test(rawLine)) break;
    searchFrom = nextStart;
  }
  return lastFutureSemi;
}

function isSingleLinePythonDocstring(trimmed: string): boolean {
  let idx = 0;
  const first = trimmed[0];
  if (first === 'r' || first === 'R' || first === 'u' || first === 'U') idx = 1;
  const quote = trimmed[idx];
  if (quote !== '"' && quote !== "'") return false;
  if (trimmed[idx + 1] === quote && trimmed[idx + 2] === quote) return false;
  for (let i = idx + 1; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === '\\') { i++; continue; }
    if (ch === quote) {
      const rest = trimmed.slice(i + 1).trim();
      return rest.length === 0 || rest.startsWith('#');
    }
  }
  return false;
}

function tryInjectAfterFutureCloseParen(rawLine: string): string | null {
  const codePart = stripPythonLineComment(rawLine);
  const closeParen = codePart.indexOf(')');
  if (closeParen === -1) return null;
  const semiAbs = findLastFutureSemicolon(rawLine, closeParen + 1);
  if (semiAbs === -1) return null;
  const trailingAfterSemi = rawLine.slice(semiAbs + 1).trim();
  if (trailingAfterSemi.length === 0 || trailingAfterSemi.startsWith('#')) return null;
  const injectStmt = "import sys; sys.path.insert(0, ''); ";
  return `${rawLine.slice(0, semiAbs + 1)} ${injectStmt}${trailingAfterSemi}`;
}

/** [INTENT]: Inject `import sys; sys.path.insert(0, '')` after Python docstrings and `from __future__` headers (which Python requires first) to restore CWD import precedence. */
export function prependPythonSysPath(scriptContent: string): string {
  const lines = scriptContent.split('\n');
  let insertIdx = 0;
  let inFutureParens = false;
  let inFutureContinuation = false;
  let inDocstring: string | null = null;
  let pastHeader = false;
  while (insertIdx < lines.length) {
    const trimmed = (lines[insertIdx] ?? '').trim();
    if (inDocstring !== null) {
      if (trimmed.includes(inDocstring)) inDocstring = null;
      insertIdx++;
      continue;
    }
    if (inFutureParens) {
      const rawLine = lines[insertIdx] ?? '';
      if (stripPythonLineComment(rawLine).includes(')')) {
        inFutureParens = false;
        const patched = tryInjectAfterFutureCloseParen(rawLine);
        if (patched !== null) {
          lines[insertIdx] = patched;
          return lines.join('\n');
        }
      }
      insertIdx++;
      continue;
    }
    if (inFutureContinuation) {
      inFutureContinuation = stripPythonLineComment(trimmed).trimEnd().endsWith('\\');
      insertIdx++;
      continue;
    }
    if (trimmed.length === 0 || trimmed.startsWith('#')) {
      insertIdx++;
      continue;
    }
    if (!pastHeader) {
      const docMatch = /^([rRuU])?("""|''')/.exec(trimmed);
      if (docMatch?.[2] !== undefined) {
        const q = docMatch[2];
        if (trimmed.indexOf(q, docMatch[0].length) === -1) inDocstring = q;
        pastHeader = true;
        insertIdx++;
        continue;
      }
      if (isSingleLinePythonDocstring(trimmed)) {
        pastHeader = true;
        insertIdx++;
        continue;
      }
    }
    if (/^from\s+__future__\s+import\b/.test(trimmed)) {
      const rawLine = lines[insertIdx] ?? '';
      const lastFutureSemi = findLastFutureSemicolon(rawLine, 0);
      if (lastFutureSemi !== -1) {
        const trailingAfterSemi = rawLine.slice(lastFutureSemi + 1).trim();
        if (trailingAfterSemi.length > 0 && !trailingAfterSemi.startsWith('#')) {
          const injectStmt = "import sys; sys.path.insert(0, ''); ";
          lines[insertIdx] = `${rawLine.slice(0, lastFutureSemi + 1)} ${injectStmt}${trailingAfterSemi}`;
          return lines.join('\n');
        }
      }
      const codePart = stripPythonLineComment(trimmed);
      if (codePart.includes('(') && !codePart.includes(')')) inFutureParens = true;
      else if (codePart.trimEnd().endsWith('\\')) inFutureContinuation = true;
      pastHeader = true;
      insertIdx++;
      continue;
    }
    break;
  }
  const injectLine = "import sys; sys.path.insert(0, '')";
  return [...lines.slice(0, insertIdx), injectLine, ...lines.slice(insertIdx)].join('\n');
}
