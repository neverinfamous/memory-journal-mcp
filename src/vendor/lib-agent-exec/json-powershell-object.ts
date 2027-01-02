// @ts-nocheck
import { sanitizeBannerToken } from './ansi.js';

interface PowershellPair {
  key: string;
  rawVal: string;
}

const KEY_STRIP_RE = /['"\\\s]/g;
const KEY_STRIP_TEST_RE = /['"\\\s]/;
const ARRAY_UNESCAPE_RE = /\\(["',])/g;
const VALUE_SPECIAL_RE = /[\\"'`{[\]()}]|,+/g;
const DEPTH_SPECIAL_RE = /[\\"'`{[\]()}]/g;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const isAsciiSpace = (c: number): boolean => c === 32 || (c >= 9 && c <= 13);
const isKeyStartCode = (c: number): boolean =>
  (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 34 || c === 39 || c === 92;

interface PairScan {
  content: string;
  keyStart: number;
  keyEnd: number;
  inKey: boolean;
  valStart: number;
  depth: number;
  inString: false | '"' | "'" | '`';
  isEscaped: boolean;
  pairs: PowershellPair[];
  index: number;
}

const NEXT_KNOWN_KEY_STICKY_RE = /(?:\\ ?([A-Za-z]+)(?:\\:|\\|:)|"([A-Za-z]+)":|'([A-Za-z]+)':|([A-Za-z]+):)/y;
const JSON_ARRAY_ELEM_START_RE = /^\[[ \t\r\n]*(?:["{[\-\d\]]|true\b|false\b|null\b)/;

function extractCleanKey(content: string, keyStart: number, keyEnd: number): string {
  const raw = content.slice(keyStart, keyEnd);
  return KEY_STRIP_TEST_RE.test(raw) ? raw.replace(KEY_STRIP_RE, '') : raw;
}

function handleBackslash(scan: PairScan): void {
  if (scan.inKey) return;
  const nextChar = scan.content[scan.index + 1];
  if (nextChar === ':' || nextChar === ',' || nextChar === '}' || nextChar === ']') return;
  scan.isEscaped = true;
}

function consumeStringDelimiter(scan: PairScan, ch: string): boolean {
  if (scan.inString !== false) {
    if (ch === scan.inString) {
      scan.inString = false;
      return true;
    }
    return true;
  }
  if (ch === '"' || ch === "'" || ch === '`') {
    scan.inString = ch;
    return true;
  }
  return false;
}

function consumeDepthChar(scan: PairScan, ch: string): boolean {
  if (ch === '{' || ch === '[' || ch === '(') {
    scan.depth++;
    return true;
  }
  if (ch === '}' || ch === ']' || ch === ')') {
    if (scan.depth > 0) scan.depth--;
    return true;
  }
  return false;
}

function takePairAtComma(scan: PairScan, knownKeySet: ReadonlySet<string>): void {
  let k = scan.index + 1;
  const len = scan.content.length;
  while (k < len && isAsciiSpace(scan.content.charCodeAt(k))) k++;
  if (k >= len || !isKeyStartCode(scan.content.charCodeAt(k))) return;
  NEXT_KNOWN_KEY_STICKY_RE.lastIndex = k;
  const keyMatch = NEXT_KNOWN_KEY_STICKY_RE.exec(scan.content);
  const candidateKey = keyMatch?.[1] ?? keyMatch?.[2] ?? keyMatch?.[3] ?? keyMatch?.[4];
  if (candidateKey === undefined || !knownKeySet.has(candidateKey)) return;
  const rawVal = scan.content.slice(scan.valStart, scan.index).trim();
  scan.pairs.push({ key: extractCleanKey(scan.content, scan.keyStart, scan.keyEnd), rawVal });
  scan.keyStart = scan.index + 1;
  scan.keyEnd = scan.keyStart;
  scan.inKey = true;
}

function pushTrailingPair(scan: PairScan): void {
  if (scan.inKey || scan.valStart === -1) return;
  const rawVal = scan.content.slice(scan.valStart).trim();
  scan.pairs.push({ key: extractCleanKey(scan.content, scan.keyStart, scan.keyEnd), rawVal });
}

function handleCommaRun(scan: PairScan, match: RegExpExecArray, knownKeySet: ReadonlySet<string>): number {
  const lastComma = match.index + match[0].length - 1;
  if (lastComma + 1 < scan.content.length) {
    scan.index = lastComma;
    takePairAtComma(scan, knownKeySet);
  }
  return lastComma;
}

function findPsStringClose(content: string, quote: '"' | "'" | '`', start: number): number {
  let q = content.indexOf(quote, start);
  if (quote === "'") return q;
  while (q !== -1) {
    let bs = 0;
    for (let k = q - 1; k >= start && content.charCodeAt(k) === 92; k--) bs++;
    if ((bs & 1) === 0) return q;
    q = content.indexOf(quote, q + 1);
  }
  return -1;
}

function scanPowershellPairs(content: string, knownKeySet: ReadonlySet<string>): PowershellPair[] {
  const scan: PairScan = {
    content,
    keyStart: 0,
    keyEnd: 0,
    inKey: true,
    valStart: -1,
    depth: 0,
    inString: false,
    isEscaped: false,
    pairs: [],
    index: 0,
  };
  const len = content.length;
  for (let i = 0; i < len; i++) {
    if (scan.isEscaped) {
      scan.isEscaped = false;
      continue;
    }
    if (!scan.inKey && scan.inString === false) {
      if (scan.depth === 0) {
        VALUE_SPECIAL_RE.lastIndex = i;
        const match = VALUE_SPECIAL_RE.exec(content);
        if (match === null) break;
        if (content.charCodeAt(match.index) === 44) {
          i = handleCommaRun(scan, match, knownKeySet);
          continue;
        }
        i = match.index;
      } else {
        DEPTH_SPECIAL_RE.lastIndex = i;
        const match = DEPTH_SPECIAL_RE.exec(content);
        if (match === null) break;
        i = match.index;
      }
    }
    if (scan.inString !== false) {
      const q = findPsStringClose(content, scan.inString, i);
      if (q === -1) break;
      scan.inString = false;
      i = q;
      continue;
    }
    const code = content.charCodeAt(i);
    if (code === 92) {
      scan.index = i;
      handleBackslash(scan);
      continue;
    }
    if (code === 34 || code === 39 || code === 96) {
      if (consumeStringDelimiter(scan, content[i] ?? '')) continue;
    }
    if (code === 123 || code === 91 || code === 40 || code === 125 || code === 93 || code === 41) {
      consumeDepthChar(scan, content[i] ?? '');
      continue;
    }
    if (scan.depth === 0 && scan.inKey && code === 58) {
      scan.inKey = false;
      scan.keyEnd = i;
      scan.valStart = i + 1;
    }
  }
  pushTrailingPair(scan);
  return scan.pairs;
}

function stripWrappingBackslashes(cleanVal: string): string {
  // [INVARIANT]: Only strip a single outer `\` pair when no interior `\` exists (avoids corrupting `\a\b\` or `\\server\share\`).
  if (cleanVal.length > 2 && cleanVal.startsWith('\\') && cleanVal.endsWith('\\') && cleanVal.indexOf('\\', 1) === cleanVal.length - 1) {
    return cleanVal.slice(1, -1).trim();
  }
  return cleanVal;
}

function isSingleOuterQuoteSpan(val: string, quote: '"' | "'"): boolean {
  if (val.length < 2 || val[0] !== quote || val[val.length - 1] !== quote) return false;
  let escaped = false;
  for (let i = 1; i < val.length - 1; i++) {
    const ch = val[i];
    if (escaped) { escaped = false; continue; }
    if (quote === '"' && ch === '\\') { escaped = true; continue; }
    if (ch === quote) return false;
  }
  return !escaped;
}

function unwrapQuotes(cleanVal: string): string | null {
  if (!isSingleOuterQuoteSpan(cleanVal, '"') && !isSingleOuterQuoteSpan(cleanVal, "'")) return null;
  return cleanVal.slice(1, -1);
}

function cleanArrayItem(item: string): string {
  let cleaned = stripWrappingBackslashes(item.trim());
  if (isSingleOuterQuoteSpan(cleaned, '"') || isSingleOuterQuoteSpan(cleaned, "'")) cleaned = cleaned.slice(1, -1);
  return cleaned.includes('\\') ? cleaned.replace(ARRAY_UNESCAPE_RE, '$1') : cleaned;
}

function splitTopLevelArrayItems(inner: string): string[] {
  const items: string[] = [];
  let start = 0;
  let depth = 0;
  let inQuote: '"' | "'" | null = null;
  let escaped = false;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (escaped) { escaped = false; continue; }
    if (ch === '\\') {
      const nextCh = inner[i + 1] ?? '';
      if (inQuote === '"' || (inQuote === null && nextCh !== ',' && nextCh !== ']' && nextCh !== '}' && nextCh !== ')')) {
        escaped = true;
      }
      continue;
    }
    if (inQuote !== null) {
      if (ch === inQuote) inQuote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { inQuote = ch; continue; }
    if (ch === '(' || ch === '[' || ch === '{') { depth++; continue; }
    if (ch === ')' || ch === ']' || ch === '}') { if (depth > 0) depth--; continue; }
    if (ch === ',' && depth === 0) {
      items.push(inner.slice(start, i));
      start = i + 1;
    }
  }
  items.push(inner.slice(start));
  return items;
}

function coerceArray(cleanVal: string): string[] | null {
  if (!cleanVal.startsWith('[') || !cleanVal.endsWith(']')) return null;
  const inner = cleanVal.slice(1, -1).trim();
  if (inner.length === 0) return [];
  const rawItems = splitTopLevelArrayItems(inner);
  if (rawItems.length > 1 && (rawItems[rawItems.length - 1] ?? '').trim().length === 0) {
    rawItems.pop();
  }
  return rawItems.map(cleanArrayItem);
}

function coerceScalar(cleanVal: string): unknown {
  if (cleanVal === 'true') return true;
  if (cleanVal === 'false') return false;
  if (cleanVal === 'null') return null;
  if (cleanVal.length > 0) {
    const first = cleanVal.charCodeAt(0);
    if ((first >= 48 && first <= 57) || first === 45 || first === 43 || first === 46 || first === 32 || first === 9) {
      const num = Number(cleanVal);
      if (cleanVal.trim() !== '' && Number.isFinite(num)) return num;
    }
  }
  return cleanVal;
}

function shouldTryJsonParse(cleanVal: string): boolean {
  if (cleanVal.length < 2) return false;
  const first = cleanVal.charCodeAt(0);
  if (first === 34) return cleanVal.endsWith('"');
  if (first === 123) return cleanVal.endsWith('}');
  if (first === 91) return cleanVal.endsWith(']') && JSON_ARRAY_ELEM_START_RE.test(cleanVal);
  return false;
}

function coercePowershellValue(rawVal: string): unknown {
  const cleanVal = stripWrappingBackslashes(rawVal);
  if (shouldTryJsonParse(cleanVal)) {
    try {
      return JSON.parse(cleanVal);
    } catch {
      // Fall back to unwrapping quotes/arrays for malformed PowerShell values
    }
  }
  const quoted = unwrapQuotes(cleanVal);
  if (quoted !== null) return quoted;
  const items = coerceArray(cleanVal);
  if (items !== null) return items;
  return coerceScalar(cleanVal);
}

function hasPayloadIdentity(pairs: readonly PowershellPair[]): boolean {
  return pairs.length > 0 && pairs.some(pair =>
    pair.key === 'type' || pair.key === 'command' || pair.key === 'code' || pair.key === 'scriptPath'
  );
}

// [INTENT]: Recovers PowerShell-mangled object literals via known-key lookahead.
// [INVARIANT]: Requires payload identity and skips FORBIDDEN_KEYS.
export function tryPowershellObject(trimmed: string, knownKeys: readonly string[] | ReadonlySet<string>): unknown {
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return undefined;
  try {
    const knownKeySet = knownKeys instanceof Set ? knownKeys : new Set(knownKeys);
    const pairs = scanPowershellPairs(trimmed.slice(1, -1).trim(), knownKeySet);
    if (!hasPayloadIdentity(pairs)) return undefined;
    const result: Record<string, unknown> = {};
    Object.setPrototypeOf(result, null);
    for (const pair of pairs) {
      if (FORBIDDEN_KEYS.has(pair.key)) continue;
      result[pair.key] = coercePowershellValue(pair.rawVal);
    }
    return result;
  } catch (err: unknown) {
    if (!(err instanceof SyntaxError)) {
      console.error(`⚠️ PowerShell object heal error: ${sanitizeBannerToken(err instanceof Error ? err.message : String(err))}`);
    }
    return undefined;
  }
}
