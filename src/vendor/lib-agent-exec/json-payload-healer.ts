// @ts-nocheck
import { sanitizeBannerToken } from './ansi.js';
import { tryPowershellObject } from './json-powershell-object.js';
import { tryParse, tryTokenAwareJson, stripTrailingCommasOutsideStrings } from './json-token-scan.js';

// [INVARIANT]: Enumerates recognized payload keys for JSON healing; must stay in parity with `PayloadSchema` in `src/schema.ts`.
export const KNOWN_PAYLOAD_KEYS: readonly string[] = [
  'type', 'command', 'args', 'cwd', 'env', 'stdin', 'stdoutFile', 'stderrFile',
  'maxBuffer', 'truncateOutputLength', 'keepPayload', 'bypassInterceptors',
  'timeoutMs', 'stallTimeoutMs', 'expectJsonEnvelope', 'integrationContext',
  'templateOverride', 'onSuccess', 'onFailure', 'webhookMethod', 'webhookHeaders',
  'webhookPayloadTemplate', 'webhookTimeoutMs', 'target', 'scriptPath',
  'interpreter', 'code',
];
const KNOWN_PAYLOAD_KEY_SET: ReadonlySet<string> = new Set(KNOWN_PAYLOAD_KEYS);

function stripMarkdownFence(trimmed: string): string {
  if (!trimmed.startsWith('```')) return trimmed;
  const body = trimmed.replace(/^```(?:json)?[ \t]*\r?\n?/i, '').trimEnd();
  return (body.endsWith('```') ? body.slice(0, -3) : body).trim();
}

function tryStripOuterQuotes(trimmed: string, depth: number): unknown {
  const singleQuoted = trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2;
  const doubleQuoted = trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2;
  if (!singleQuoted && !doubleQuoted) return undefined;
  const inner = trimmed.slice(1, -1).trim();
  return tryParse(inner) ?? (depth < 2 ? (tryHealJsonPayload(inner, depth + 1) ?? undefined) : undefined);
}

function tryUnescapeQuotes(trimmed: string): unknown {
  if (!trimmed.includes('\\"')) return undefined;
  return tryParse(trimmed.replace(/\\"/g, '"'));
}

function skipQuotedString(source: string, start: number, quote: string): number {
  let i = start + 1;
  while (i < source.length) {
    const qIdx = source.indexOf(quote, i);
    if (qIdx === -1) break;
    let bs = 0;
    for (let k = qIdx - 1; k > start && source.charCodeAt(k) === 92; k--) bs++;
    if ((bs & 1) === 0) return qIdx;
    i = qIdx + 1;
  }
  return source.length - 1;
}

const UNQUOTED_KEY_STICKY_RE = /([a-zA-Z0-9_]+)(\s*:)/y;

// [INVARIANT]: Only quote bare JS object keys outside quoted strings so embedded TS/Python syntax in `code` stays intact.
function quoteUnquotedObjectKeys(source: string): string {
  if (!source.includes('{') && !source.includes(',')) return source;
  let out = '';
  let lastCopied = 0;
  let expectKey = false;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (ch === undefined) continue;
    if (ch === '"' || ch === "'") {
      i = skipQuotedString(source, i, ch);
      expectKey = false;
      continue;
    }
    if (ch === '{' || ch === ',') {
      expectKey = true;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') continue;
    if (expectKey) {
      UNQUOTED_KEY_STICKY_RE.lastIndex = i;
      const keyMatch = UNQUOTED_KEY_STICKY_RE.exec(source);
      if (keyMatch?.[1] !== undefined && keyMatch[2] !== undefined) {
        out += `${source.slice(lastCopied, i)}"${keyMatch[1]}"${keyMatch[2]}`;
        lastCopied = i + keyMatch[0].length;
        i = lastCopied - 1;
        expectKey = false;
        continue;
      }
      expectKey = false;
    }
  }
  return lastCopied === 0 ? source : out + source.slice(lastCopied);
}

const SINGLE_QUOTED_ESCAPE_RE = /\\(.)/g;
const STRAY_BACKSLASH_RE = /\\(["\\/bfnrt]|u[0-9a-fA-F]{4})|\\/g;
const HEX_ESCAPE_RE = /\\\\|\\x([0-9a-fA-F]{2})/g;

function decodeSingleQuotedInterior(raw: string): string {
  return raw.replace(SINGLE_QUOTED_ESCAPE_RE, (_m, ch: string) => {
    switch (ch) {
      case '\\': return '\\';
      case "'": return "'";
      case '"': return '"';
      case 'n': return '\n';
      case 'r': return '\r';
      case 't': return '\t';
      case 'b': return '\b';
      case 'f': return '\f';
      default: return `\\${ch}`;
    }
  });
}

const QUOTE_SCAN_RE = /["']/g;

function findClosingQuoteIndex(source: string, startAfterOpen: number, quoteCode: number): number {
  const quote = quoteCode === 34 ? '"' : "'";
  let pos = startAfterOpen;
  while (pos < source.length) {
    const idx = source.indexOf(quote, pos);
    if (idx === -1) return -1;
    let slashes = 0;
    for (let k = idx - 1; k >= startAfterOpen && source.charCodeAt(k) === 92; k--) slashes += 1;
    if ((slashes & 1) === 0) return idx;
    pos = idx + 1;
  }
  return -1;
}

function needsJsonStringifyEscape(sq: string): boolean {
  for (let i = 0; i < sq.length; i++) {
    const code = sq.charCodeAt(i);
    if (code < 32 || code === 34 || code === 92) return true;
  }
  return false;
}

function convertSingleQuotedTokens(source: string, stripCommas = true): string {
  if (!source.includes("'")) return stripCommas ? stripTrailingCommasOutsideStrings(source) : source;
  const parts: string[] = [];
  let cursor = 0;
  QUOTE_SCAN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = QUOTE_SCAN_RE.exec(source)) !== null) {
    const i = match.index;
    const ch = source.charCodeAt(i);
    const closeIdx = findClosingQuoteIndex(source, i + 1, ch);
    if (closeIdx === -1) break;
    if (ch === 39) {
      if (i > cursor) parts.push(source.slice(cursor, i));
      const sq = source.slice(i + 1, closeIdx);
      const encoded = !needsJsonStringifyEscape(sq)
        ? `"${sq}"`
        : JSON.stringify(sq.includes('\\') ? decodeSingleQuotedInterior(sq) : sq);
      parts.push(encoded);
      cursor = closeIdx + 1;
    }
    QUOTE_SCAN_RE.lastIndex = closeIdx + 1;
  }
  if (parts.length === 0) return stripCommas ? stripTrailingCommasOutsideStrings(source) : source;
  if (cursor < source.length) parts.push(source.slice(cursor));
  const replaced = parts.join('');
  return stripCommas ? stripTrailingCommasOutsideStrings(replaced) : replaced;
}

// [INVARIANT]: Never synthesize NUL bytes: '\x00' is left unchanged here so escapeStrayBackslashes keeps '\0' and '\x00'
// as literal backslash sequences (PayloadSchema rejects NULs).
function healHexEscape(match: string, hex: string): string {
  return hex === '00' ? match : `\\u00${hex}`;
}

function escapeStrayBackslashes(input: string): string {
  return input.replace(STRAY_BACKSLASH_RE, (match, validEscape) => (
    validEscape !== undefined ? match : '\\\\'
  ));
}

const JSON_INNER_ESCAPE_RE = /[\r\n\t\\]/;
const JSON_INNER_CTRL_RE = /\r\n|[\r\n\t]/g;

function healJsonStringInner(inner: string): string {
  if (!JSON_INNER_ESCAPE_RE.test(inner)) return inner;
  let current = inner;
  if (current.includes('\\')) {
    const hexHealed = current.includes('\\x')
      ? current.replace(HEX_ESCAPE_RE, (m, hex: string | undefined) => (
        hex === undefined ? m : healHexEscape(m, hex)
      ))
      : current;
    current = escapeStrayBackslashes(hexHealed);
  }
  return current.replace(JSON_INNER_CTRL_RE, (m) => (m === '\t' ? '\\t' : (m === '\r' ? '\\r' : '\\n')));
}

function healQuotedJsonStrings(source: string): string {
  if (!JSON_INNER_ESCAPE_RE.test(source)) return source;
  let parts: string[] | null = null;
  let cursor = 0;
  let pos = 0;
  while (pos < source.length) {
    const openIdx = source.indexOf('"', pos);
    if (openIdx === -1) break;
    const closeIdx = findClosingQuoteIndex(source, openIdx + 1, 34);
    if (closeIdx === -1) break;
    const inner = source.slice(openIdx + 1, closeIdx);
    const healed = healJsonStringInner(inner);
    if (healed !== inner) {
      parts ??= [];
      if (openIdx > cursor) parts.push(source.slice(cursor, openIdx));
      parts.push(`"${healed}"`);
      cursor = closeIdx + 1;
    }
    pos = closeIdx + 1;
  }
  if (parts === null) return source;
  if (cursor < source.length) parts.push(source.slice(cursor));
  return parts.join('');
}

function tryHealLooseEscapes(trimmed: string): unknown {
  const hexHealed = trimmed.includes('\\x')
    ? trimmed.replace(HEX_ESCAPE_RE, (m, hex: string | undefined) => (
      hex === undefined ? m : healHexEscape(m, hex)
    ))
    : trimmed;
  const healedEscapes = stripTrailingCommasOutsideStrings(
    escapeStrayBackslashes(hexHealed),
  );
  return tryParse(healedEscapes);
}

function tryPowershellStrippedQuotes(trimmed: string): unknown {
  if (!trimmed.startsWith('{')) return undefined;
  if (!trimmed.includes('\\ ') && !trimmed.includes('\\:') && !trimmed.includes('\\,')) return undefined;
  let psHealed = trimmed
    .replace(/^\{\s*\\?\s*/, '{"')
    .replace(/\\\s*:\s*\\/g, '":"')
    .replace(/\\\s*:\s*/g, '":"')
    .replace(/(?<!\\)\\+\s*,\s*\\+/g, '","')
    .replace(/(?<!\\)\\+\s*,\s*/g, '",')
    .replace(/,\s*\\+/g, ',"')
    .replace(/(?<!\\)\\+\s*\}$/, '"}');
  if (!psHealed.endsWith('}')) {
    psHealed += psHealed.endsWith('"') ? '}' : '"}';
  }
  return tryParse(psHealed);
}

function tryCloseTrailingBrace(trimmed: string): unknown {
  if (!trimmed.startsWith('{') || trimmed.endsWith('}')) return undefined;
  const closed = tryParse(trimmed + '}');
  if (closed !== undefined) return closed;
  return tryParse(trimmed + '"}');
}

const KNOWN_KEYS_PATTERN = KNOWN_PAYLOAD_KEYS.join('|');
const TEMPLATE_BACKTICK_COMMA_RE = new RegExp(`(\`)\\s*,\\s*(("?)(${KNOWN_KEYS_PATTERN})("?)\\s*:)`, 'g');
const TEMPLATE_BACKTICK_CLOSE_RE = /(`)\s*\}/g;

function tryHealTemplateBackticks(trimmed: string): unknown {
  if (!trimmed.includes('`')) return undefined;
  try {
    const candidate = trimmed
      .replace(TEMPLATE_BACKTICK_COMMA_RE, '$1",$2')
      .replace(TEMPLATE_BACKTICK_CLOSE_RE, '$1"}');
    return tryParse(candidate);
  } catch (err: unknown) {
    if (!(err instanceof SyntaxError)) {
      console.error(`⚠️ Template backtick heal error: ${sanitizeBannerToken(err instanceof Error ? err.message : String(err))}`);
    }
    return undefined;
  }
}

const SINGLE_QUOTED_KEY_RE = /\{[ \t\r\n]*'/;

function looksLikeJsonObjectStart(trimmed: string): boolean {
  if (trimmed.charCodeAt(0) !== 123) return false;
  for (let i = 1; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code === 32 || code === 9 || code === 10 || code === 13) continue;
    return code === 34 || code === 125;
  }
  return false;
}

const COLON_OR_QUOTE_RE = /["':]/g;

function hasUnquotedInvalidJsonValueStart(source: string): boolean {
  COLON_OR_QUOTE_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = COLON_OR_QUOTE_RE.exec(source)) !== null) {
    const i = m.index;
    const ch = m[0];
    if (ch === '"' || ch === "'") {
      COLON_OR_QUOTE_RE.lastIndex = skipQuotedString(source, i, ch) + 1;
      continue;
    }
    let j = i + 1;
    while (j < source.length) {
      const c = source.charCodeAt(j);
      if (c === 32 || c === 9 || c === 10 || c === 13) { j++; continue; }
      const valid = c === 34 || c === 123 || c === 91 || c === 45 || (c >= 48 && c <= 57) || c === 116 || c === 102 || c === 110;
      if (!valid) return true;
      break;
    }
    if (j >= source.length) return true;
  }
  return false;
}

// [BOUNDARY]: Ordered JSON repair passes with `depth < 2` quote-unwrap cap; returns plain object or `null` (never arrays/primitives).
export function tryHealJsonPayload(rawJson: string, depth = 0): unknown {
  const trimmed = stripMarkdownFence(rawJson.trim());
  let value = looksLikeJsonObjectStart(trimmed) ? tryParse(trimmed) : undefined;
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) return value;

  value = tryStripOuterQuotes(trimmed, depth);
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) return value;

  value = tryUnescapeQuotes(trimmed);
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) return value;

  const commaStripped = stripTrailingCommasOutsideStrings(trimmed);
  const hasSingleQuotedKey = commaStripped.includes("'") && SINGLE_QUOTED_KEY_RE.test(commaStripped);
  if (commaStripped !== trimmed && !hasSingleQuotedKey) {
    value = tryParse(commaStripped);
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) return value;
  }

  if (hasSingleQuotedKey) {
    const sqFirst = convertSingleQuotedTokens(commaStripped, false);
    if (sqFirst !== commaStripped) {
      value = tryParse(sqFirst);
      if (typeof value === 'object' && value !== null && !Array.isArray(value)) return value;
    }
  }

  const checkedValues = !commaStripped.includes("'");
  const skipKeyQuote = checkedValues && hasUnquotedInvalidJsonValueStart(commaStripped);
  const keyQuoted = skipKeyQuote ? commaStripped : quoteUnquotedObjectKeys(commaStripped);
  if (keyQuoted !== commaStripped && (checkedValues || !hasUnquotedInvalidJsonValueStart(keyQuoted))) {
    value = tryParse(keyQuoted);
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) return value;
  }

  if ((!hasSingleQuotedKey || keyQuoted !== commaStripped) && keyQuoted.includes("'")) {
    const sqFromQuoted = convertSingleQuotedTokens(keyQuoted, false);
    if (sqFromQuoted !== keyQuoted) {
      value = tryParse(sqFromQuoted);
      if (typeof value === 'object' && value !== null && !Array.isArray(value)) return value;
    }
    if (commaStripped !== keyQuoted && commaStripped.includes("'")) {
      const sqFromStripped = convertSingleQuotedTokens(commaStripped, false);
      if (sqFromStripped !== commaStripped && sqFromStripped !== sqFromQuoted) {
        value = tryParse(sqFromStripped);
        if (typeof value === 'object' && value !== null && !Array.isArray(value)) return value;
      }
    }
  }

  if (trimmed.includes('"')) {
    const healedQuoted = healQuotedJsonStrings(trimmed);
    if (healedQuoted !== trimmed) {
      value = tryParse(healedQuoted);
      if (typeof value === 'object' && value !== null && !Array.isArray(value)) return value;
      const healedNoTrailing = stripTrailingCommasOutsideStrings(healedQuoted);
      if (healedNoTrailing !== healedQuoted) {
        value = tryParse(healedNoTrailing);
        if (typeof value === 'object' && value !== null && !Array.isArray(value)) return value;
      }
    }
  }

  value = (trimmed.includes('\\') ? tryHealLooseEscapes(trimmed) : undefined)
    ?? ((trimmed.includes('"') || trimmed.includes('\\')) ? tryTokenAwareJson(trimmed) : undefined)
    ?? tryPowershellStrippedQuotes(trimmed)
    ?? tryCloseTrailingBrace(trimmed)
    ?? tryHealTemplateBackticks(trimmed)
    ?? tryPowershellObject(trimmed, KNOWN_PAYLOAD_KEY_SET);
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value : null;
}
