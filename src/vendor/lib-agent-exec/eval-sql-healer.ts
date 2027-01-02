// @ts-nocheck
import { createCodeScanState, stepCodeScanState } from './quote-spans.js';
import { ANSI_RESET, ANSI_WARN } from './ansi.js';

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
): { call: HealedSqlCall | null; scanned: number } {
  const nextCh = code[dotIdx + 1];
  if (nextCh !== 'e' && nextCh !== 'p') return { call: null, scanned: 0 };
  SQL_METHOD_RE.lastIndex = dotIdx + 1;
  const methodMatch = SQL_METHOD_RE.exec(code);
  if (methodMatch === null || methodMatch[0] === undefined) return { call: null, scanned: 0 };
  const openParenIdx = dotIdx + methodMatch[0].length;
  const scanLimit = Math.min(code.length, openParenIdx + 256);
  let pos = skipSqlWs(code, openParenIdx + 1, scanLimit);
  if (pos < scanLimit && code.charCodeAt(pos) === 92) {
    pos = skipSqlWs(code, pos + 1, scanLimit);
  }
  if (pos >= scanLimit) return { call: null, scanned: 0 };
  const firstCode = code.charCodeAt(pos);
  if (firstCode === 39 || firstCode === 34 || firstCode === 96) return { call: null, scanned: 0 };
  const candidateStart = code.slice(pos, scanLimit);
  if (!UNQUOTED_SQL_START_REGEX.test(candidateStart)) return { call: null, scanned: 0 };
  if (SQL_AFTER_KW_BAD_RE.test(candidateStart.replace(SQL_KW_STRIP_RE, ''))) return { call: null, scanned: 0 };
  const closeLimit = maxSqlScanIdx !== undefined ? Math.min(code.length, maxSqlScanIdx) : code.length;
  const closeParenIdx = findMatchingSqlCloseParen(code, openParenIdx + 1, closeLimit);
  if (closeParenIdx === -1) return { call: null, scanned: Math.max(1, closeLimit - (openParenIdx + 1)) };
  const rawBody = code.slice(openParenIdx + 1, closeParenIdx)
    .replace(SQL_LEADING_SLASH_RE, '$1')
    .replace(SQL_TRAILING_SLASH_RE, (m, slashes: string, ws: string) => (slashes.length % 2 === 1 ? `${slashes.slice(0, -1)}${ws}` : m))
    .replace(SQL_ESCAPE_BACKTICK_RE, (_m, slashes: string, tok: string) => (slashes.length % 2 === 1 ? `${slashes}${tok}` : `${slashes}\\${tok}`));
  return { call: { openParenIdx, closeParenIdx, sqlLiteral: `\`${rawBody}\`` }, scanned: closeParenIdx - openParenIdx };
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
  // [BOUNDARY]: Bounds cumulative scanning across unclosed `.exec(`/`.prepare(` calls.
  let totalSqlScanBudget = 16_384;
  SQL_HEAL_JUMP_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = SQL_HEAL_JUMP_RE.exec(code)) !== null) {
    const i = m.index;
    const nextScanIdx = stepCodeScanState(code, i, scanState);
    if (nextScanIdx !== null) { SQL_HEAL_JUMP_RE.lastIndex = nextScanIdx + 1; continue; }
    if (m[0].charCodeAt(0) !== 46) continue;
    if (lastCloseParenIdx <= i || totalSqlScanBudget <= 0) break;
    const { call: healedCall, scanned } = tryHealSqlCallAt(code, i, Math.min(code.length, i + totalSqlScanBudget));
    if (healedCall === null) {
      totalSqlScanBudget -= scanned;
      continue;
    }
    result += code.slice(lastCopied, healedCall.openParenIdx + 1) + healedCall.sqlLiteral;
    lastCopied = healedCall.closeParenIdx;
    SQL_HEAL_JUMP_RE.lastIndex = healedCall.closeParenIdx;
    healedCount++;
  }
  if (healedCount === 0) return code;
  result += code.slice(lastCopied);
  const banner = `\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Detected unquoted SQL inside .exec()/.prepare() from PowerShell backtick stripping. Restoring template literals... (Frictionless Recovery)${ANSI_RESET}`;
  if (deferredLogs !== undefined) deferredLogs.push(banner);
  else console.error(banner);
  return result;
}
