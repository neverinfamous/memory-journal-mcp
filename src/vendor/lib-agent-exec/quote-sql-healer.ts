// @ts-nocheck
const SQL_SELECT_KEYWORDS = new Set([
  'SELECT', 'DISTINCT', 'ALL', 'AS', 'FROM', 'INTO', 'CASE', 'WHEN',
  'THEN', 'ELSE', 'END', 'CAST', 'NOT', 'NULL', 'AND', 'OR', 'IS', 'IN',
]);
const SQL_ORDER_MODIFIERS = new Set([
  'ASC', 'DESC', 'COLLATE', 'NULLS', 'FIRST', 'LAST', 'LIMIT', 'OFFSET', 'HAVING', 'NOCASE', 'BINARY', 'RTRIM',
]);
const SQL_START_KEYWORDS = new Set([
  'SELECT', 'INSERT', 'UPDATE', 'DELETE', 'CREATE', 'DROP', 'ALTER', 'PRAGMA', 'WITH', 'EXPLAIN',
]);
const SQLITE_TABLE_PRAGMAS = new Set([
  'TABLE_INFO', 'TABLE_XINFO', 'INDEX_LIST', 'INDEX_INFO', 'INDEX_XINFO', 'FOREIGN_KEY_LIST', 'TABLE_LIST',
]);
const SQLITE_CATALOG_RE = /^sqlite_(?:master|schema)$/i;
const SQLITE_CATALOG_TYPE_EQ_RE = /^(type\s*(?:=|!=|<>)\s*)(table|index|view|trigger)$/i;
const PLAIN_SQL_IDENT_RE = /^[a-zA-Z_][a-zA-Z0-9_.]*$/;
const SAFE_SQL_LIKE_PAT_RE = /^[a-zA-Z0-9_%*?.:/-]+$/;
const WHITESPACE_RE = /\s/;
const WHITESPACE_SPLIT_RE = /\s+/;

function isPlainSqlIdentifier(part: string): boolean {
  return PLAIN_SQL_IDENT_RE.test(part) && !SQL_SELECT_KEYWORDS.has(part.toUpperCase());
}

function healSpacedSelectList(tok: string): string | null {
  const parts = tok.trim().split(WHITESPACE_SPLIT_RE);
  if (parts.length < 2 || !parts.every(isPlainSqlIdentifier)) return null;
  return parts.join(', ');
}

function isSqlLikePattern(prevUpper: string, tok: string): boolean {
  const likeOrGlob = prevUpper === 'LIKE' || prevUpper === 'GLOB';
  if (!likeOrGlob || tok.length === 0 || tok === '?') return false;
  if (tok.startsWith(':') || tok.startsWith('$') || tok.startsWith('@')) return false;
  if (tok.includes('--') || tok.includes('/*') || tok.includes('*/')) return false;
  const wildcard = tok.includes('%') || (prevUpper === 'GLOB' && tok.includes('*'));
  return wildcard && SAFE_SQL_LIKE_PAT_RE.test(tok);
}

function healSpacedOrderOrGroupList(tok: string): string | null {
  const parts = tok.trim().split(WHITESPACE_SPLIT_RE);
  if (parts.length < 2 || !parts.every((p) => isPlainSqlIdentifier(p) && !SQL_ORDER_MODIFIERS.has(p.toUpperCase()))) return null;
  return parts.join(', ');
}

function healSpacedInList(tok: string): string | null {
  if (tok.includes('(') || tok.includes(')') || tok.includes("'") || tok.includes('"') || tok.includes(';')) {
    return null;
  }
  const parts = tok.trim().split(WHITESPACE_SPLIT_RE);
  if (parts.length < 2 || !parts.every(isPlainSqlIdentifier)) return null;
  return `(${parts.map((p) => `'${p}'`).join(', ')})`;
}

function healSqlToken(tokens: readonly string[], tok: string, idx: number, fromIdx: number, hasSqliteCatalog: boolean): string {
  if (fromIdx > 1 && idx > 0 && idx < fromIdx && WHITESPACE_RE.test(tok)) {
    const healed = healSpacedSelectList(tok);
    if (healed !== null) return healed;
  }
  const prevUpper = idx > 0 ? (tokens[idx - 1]?.trim().toUpperCase() ?? '') : '';
  if (prevUpper === 'BY' && WHITESPACE_RE.test(tok)) {
    const prev2Upper = idx > 1 ? (tokens[idx - 2]?.trim().toUpperCase() ?? '') : '';
    if (prev2Upper === 'ORDER' || prev2Upper === 'GROUP') {
      const healedOrder = healSpacedOrderOrGroupList(tok);
      if (healedOrder !== null) return healedOrder;
    }
  }
  if (prevUpper === 'IN' && WHITESPACE_RE.test(tok)) {
    const healedIn = healSpacedInList(tok);
    if (healedIn !== null) return healedIn;
  }
  if (isSqlLikePattern(prevUpper, tok)) return `'${tok}'`;
  if (hasSqliteCatalog) {
    const typeEq = SQLITE_CATALOG_TYPE_EQ_RE.exec(tok);
    if (typeEq?.[1] !== undefined && typeEq[2] !== undefined) return `${typeEq[1]}'${typeEq[2]}'`;
  }
  return tok;
}

/**
 * [INTENT]: Restore commas/parentheses collapsed by PowerShell's array operator ('name, type' -> 'name type',
 * "IN ('table', 'view')" -> 'IN table view', "PRAGMA index_list('tbl')" -> 'PRAGMA index_list tbl')
 * and single quotes stripped around SQL LIKE / sqlite_master type literals.
 */
export function healSqlTokenList(tokens: readonly string[]): readonly string[] {
  const rawFirst = tokens[0];
  if (rawFirst === undefined) return tokens;
  const trimmedFirst = rawFirst.trim();
  if (trimmedFirst.length < 4 || trimmedFirst.length > 7) return tokens;
  const firstTok = trimmedFirst.toUpperCase();
  if (!SQL_START_KEYWORDS.has(firstTok)) return tokens;
  if (firstTok === 'PRAGMA' && tokens.length === 3) {
    const fnName = tokens[1]?.trim() ?? '';
    const argIdent = tokens[2]?.trim() ?? '';
    if (SQLITE_TABLE_PRAGMAS.has(fnName.toUpperCase()) && isPlainSqlIdentifier(argIdent)) {
      return [rawFirst, `${fnName}('${argIdent}')`];
    }
  }
  const fromIdx = firstTok === 'SELECT'
    ? tokens.findIndex((token, idx) => idx > 0 && token.trim().toUpperCase() === 'FROM')
    : -1;
  const hasSqliteCatalog = tokens.some((token) => SQLITE_CATALOG_RE.test(token.trim()));
  return tokens.map((tok, idx) => healSqlToken(tokens, tok, idx, fromIdx, hasSqliteCatalog));
}
