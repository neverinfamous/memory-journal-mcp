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
const SQL_DDL_OBJECTS = new Set([
  'TABLE', 'INDEX', 'VIEW', 'TRIGGER', 'VIRTUAL', 'TEMP', 'TEMPORARY', 'UNIQUE', 'SCHEMA', 'DATABASE',
]);
const SQLITE_CATALOG_RE = /^(?:[a-zA-Z_][a-zA-Z0-9_]*\.)?sqlite_(?:temp_)?(?:master|schema)\)*[;,]?$/i;
const SQLITE_CATALOG_EQ_OPS = new Set(['=', '!=', '<>']);
const SQLITE_CATALOG_TYPE_COL_RE = /^\(*(?:[a-zA-Z_][a-zA-Z0-9_]*\.){0,2}type$/i;
const SQLITE_CATALOG_TYPE_COL_OP_RE = /^\(*(?:[a-zA-Z_][a-zA-Z0-9_]*\.){0,2}type\s*(?:=|!=|<>)$/i;
const SQLITE_CATALOG_TYPE_EQ_RE = /^(\(*(?:[a-zA-Z_][a-zA-Z0-9_]*\.){0,2}type\s*(?:=|!=|<>)\s*)(table|index|view|trigger)(\)*[;,]?)$/i;
const SQLITE_CATALOG_TYPE_VAL_RE = /^(table|index|view|trigger)(\)*[;,]?)$/i;
const SQLITE_CATALOG_OP_VAL_RE = /^((?:=|!=|<>)\s*)(table|index|view|trigger)(\)*[;,]?)$/i;
const PLAIN_SQL_IDENT_RE = /^[a-zA-Z_][a-zA-Z0-9_]*(?:\.[a-zA-Z_][a-zA-Z0-9_]*)*$/;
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

type SqlLexState = 0 | 1 | 2 | 3 | 4; // 0: normal, 1: ', 2: ", 3: --, 4: /*

function advanceSqlLexToken(tok: string, state: SqlLexState): { nextState: SqlLexState; isPlain: boolean } {
  let s = state;
  let isPlain = s === 0;
  for (let i = 0; i < tok.length; i++) {
    const ch = tok[i];
    if (s === 0) {
      if (ch === "'") {
        s = 1;
        isPlain = false;
      } else if (ch === '"') {
        s = 2;
        isPlain = false;
      } else if (ch === '-' && tok[i + 1] === '-') {
        s = 3;
        isPlain = false;
        i++;
      } else if (ch === '/' && tok[i + 1] === '*') {
        s = 4;
        isPlain = false;
        i++;
      }
    } else if (s === 1) {
      if (ch === "'") {
        if (tok[i + 1] === "'") i++;
        else s = 0;
      }
    } else if (s === 2) {
      if (ch === '"') {
        if (tok[i + 1] === '"') i++;
        else s = 0;
      }
    } else if (s === 3) {
      if (ch === '\n' || ch === '\r') s = 0;
    } else if (ch === '*' && tok[i + 1] === '/') {
      s = 0;
      i++;
    }
  }
  return { nextState: s, isPlain };
}

function matchesSqlClauseKeyword(firstTok: string, upper: string): boolean {
  if (firstTok === 'SELECT' || firstTok === 'DELETE') return upper === 'FROM';
  if (firstTok === 'UPDATE') return upper === 'SET';
  if (firstTok === 'INSERT') return upper === 'INTO';
  if (firstTok === 'WITH') return upper === 'AS' || upper === 'RECURSIVE' || upper === 'SELECT';
  if (firstTok === 'CREATE' || firstTok === 'DROP' || firstTok === 'ALTER') return SQL_DDL_OBJECTS.has(upper);
  if (firstTok === 'EXPLAIN') return upper === 'QUERY' || SQL_START_KEYWORDS.has(upper);
  return false;
}

function healSqliteCatalogTypeToken(
  tokens: readonly string[],
  plain: readonly boolean[],
  tok: string,
  idx: number,
): string | null {
  const trimmedTok = tok.trim();
  if (trimmedTok.length < 4) return null;
  if (trimmedTok.length >= 9 && (trimmedTok.includes('=') || trimmedTok.includes('<') || trimmedTok.includes('>'))) {
    const typeEq = SQLITE_CATALOG_TYPE_EQ_RE.exec(trimmedTok);
    if (typeEq?.[1] !== undefined && typeEq[2] !== undefined) {
      return `${typeEq[1]}'${typeEq[2]}'${typeEq[3] ?? ''}`;
    }
  }
  if (idx === 0 || !plain[idx - 1]) return null;
  const valMatch = SQLITE_CATALOG_TYPE_VAL_RE.exec(trimmedTok);
  if (valMatch?.[1] !== undefined) {
    const prev = tokens[idx - 1]?.trim() ?? '';
    const prevIsTypeOp = SQLITE_CATALOG_TYPE_COL_OP_RE.test(prev)
      || (SQLITE_CATALOG_EQ_OPS.has(prev) && idx > 1 && plain[idx - 2] === true && SQLITE_CATALOG_TYPE_COL_RE.test(tokens[idx - 2]?.trim() ?? ''));
    return prevIsTypeOp ? `'${valMatch[1]}'${valMatch[2] ?? ''}` : null;
  }
  const c0 = trimmedTok.charCodeAt(0);
  if (c0 === 61 || c0 === 33 || c0 === 60) {
    const opValMatch = SQLITE_CATALOG_OP_VAL_RE.exec(trimmedTok);
    if (opValMatch?.[1] !== undefined && opValMatch[2] !== undefined) {
      const prev = tokens[idx - 1]?.trim() ?? '';
      if (SQLITE_CATALOG_TYPE_COL_RE.test(prev)) {
        return `${opValMatch[1]}'${opValMatch[2]}'${opValMatch[3] ?? ''}`;
      }
    }
  }
  return null;
}

function healSqlToken(
  tokens: readonly string[],
  plain: readonly boolean[],
  tok: string,
  idx: number,
  fromIdx: number,
  hasSqliteCatalog: boolean,
): string {
  if (!plain[idx]) return tok;
  if (fromIdx > 1 && idx > 0 && idx < fromIdx && WHITESPACE_RE.test(tok)) {
    const healed = healSpacedSelectList(tok);
    if (healed !== null) return healed;
  }
  const prevUpper = idx > 0 && plain[idx - 1] === true ? (tokens[idx - 1]?.trim().toUpperCase() ?? '') : '';
  if (prevUpper === 'BY' && WHITESPACE_RE.test(tok)) {
    const prev2Upper = idx > 1 && plain[idx - 2] === true ? (tokens[idx - 2]?.trim().toUpperCase() ?? '') : '';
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
    const healedType = healSqliteCatalogTypeToken(tokens, plain, tok, idx);
    if (healedType !== null) return healedType;
  }
  return tok;
}

/**
 * [INTENT]: Restore commas/parentheses collapsed by PowerShell's array operator ('name, type' -> 'name type',
 * "IN ('table', 'view')" -> 'IN table view', "PRAGMA index_list('tbl')" -> 'PRAGMA index_list tbl')
 * and single quotes stripped around SQL LIKE / sqlite_master type literals, while respecting SQL string
 * literal and comment boundaries.
 */
export function healSqlTokenList(tokens: readonly string[]): readonly string[] {
  const rawFirst = tokens[0];
  if (rawFirst === undefined) return tokens;
  const trimmedFirst = rawFirst.trim();
  if (trimmedFirst.length < 4 || trimmedFirst.length > 7) return tokens;
  const firstTok = trimmedFirst.toUpperCase();
  if (!SQL_START_KEYWORDS.has(firstTok)) return tokens;
  if (firstTok === 'PRAGMA') {
    if (tokens.length === 3) {
      const fnName = tokens[1]?.trim() ?? '';
      const argIdent = tokens[2]?.trim() ?? '';
      if (SQLITE_TABLE_PRAGMAS.has(fnName.toUpperCase()) && isPlainSqlIdentifier(argIdent)) {
        const dotIdx = argIdent.indexOf('.');
        if (dotIdx > 0 && dotIdx < argIdent.length - 1 && argIdent.indexOf('.', dotIdx + 1) === -1) {
          const schema = argIdent.slice(0, dotIdx);
          const tbl = argIdent.slice(dotIdx + 1);
          return [rawFirst, `${schema}.${fnName}('${tbl}')`];
        }
        return [rawFirst, `${fnName}('${argIdent}')`];
      }
    }
    return tokens;
  }
  const plain: boolean[] = new Array<boolean>(tokens.length);
  plain[0] = true;
  let lexState: SqlLexState = 0;
  let fromIdx = -1;
  let hasSqliteCatalog = false;
  let hasClause = false;
  for (let i = 1; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok === undefined) {
      plain[i] = false;
      continue;
    }
    const step = advanceSqlLexToken(tok, lexState);
    lexState = step.nextState;
    plain[i] = step.isPlain;
    if (!step.isPlain) continue;
    const trimmed = tok.trim();
    if (trimmed.length === 0) continue;
    const upper = trimmed.toUpperCase();
    if ((firstTok === 'SELECT' || firstTok === 'WITH') && fromIdx === -1 && upper === 'FROM') fromIdx = i;
    if (!hasClause && matchesSqlClauseKeyword(firstTok, upper)) hasClause = true;
    if (!hasSqliteCatalog && trimmed.length >= 13 && SQLITE_CATALOG_RE.test(trimmed)) {
      hasSqliteCatalog = true;
    }
  }
  if (!hasClause) return tokens;
  let out: string[] | null = null;
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok === undefined) continue;
    const healed = healSqlToken(tokens, plain, tok, i, fromIdx, hasSqliteCatalog);
    if (healed !== tok) {
      out ??= tokens.slice(0, i);
      out.push(healed);
    } else if (out !== null) {
      out.push(tok);
    }
  }
  return out ?? tokens;
}
