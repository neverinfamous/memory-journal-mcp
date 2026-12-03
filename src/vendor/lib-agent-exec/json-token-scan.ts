// @ts-nocheck
interface ScanState {
  out: string;
  lastCopied: number;
  inString: boolean;
  isEscaped: boolean;
  index: number;
}

export function tryParse(json: string): unknown {
  try {
    return JSON.parse(json);
  } catch {
    return undefined;
  }
}

function unescapeStructuralPrefix(source: string): string {
  if (!source.startsWith('{\\"') && !source.startsWith('{ \\"')) return source;
  return source
    .replace(/\{\s*\\"/g, '{"')
    .replace(/\\"\s*:\s*\\"/g, '":"')
    .replace(/\\"\s*,\s*\\"/g, '","')
    .replace(/\\"\s*:\s*/g, '":')
    .replace(/,\s*\\"/g, ',"')
    .replace(/\\"\s*\}/g, '"}')
    .replace(/\\"\s*\]/g, '"]')
    .replace(/\[\s*\\"/g, '["');
}

const VALID_JSON_ESCAPES = new Set(['"', '\\', '/', 'b', 'f', 'n', 'r', 't']);

function appendEscapedChar(state: ScanState, source: string, ch: string): void {
  state.isEscaped = false;
  if (VALID_JSON_ESCAPES.has(ch)) {
    return;
  }
  if (ch === 'u' && /^[0-9a-fA-F]{4}/.test(source.slice(state.index + 1, state.index + 5))) {
    return;
  }
  if (ch === 'x' && /^[0-9a-fA-F]{2}/.test(source.slice(state.index + 1, state.index + 3))) {
    const hex = source.slice(state.index + 1, state.index + 3);
    state.out += source.slice(state.lastCopied, state.index - 1) + (hex === '00' ? '\\\\x00' : `\\u00${hex}`);
    state.index += 2;
    state.lastCopied = state.index + 1;
    return;
  }
  state.out += source.slice(state.lastCopied, state.index - 1) + '\\\\' + ch;
  state.lastCopied = state.index + 1;
}

function appendPlainStringChar(state: ScanState, source: string, ch: string): void {
  if (ch === '\\') {
    state.isEscaped = true;
    return;
  }
  if (ch === '"') {
    state.inString = false;
    return;
  }
  if (ch === '\n') {
    state.out += source.slice(state.lastCopied, state.index) + '\\n';
    state.lastCopied = state.index + 1;
    return;
  }
  if (ch === '\r') {
    const nextIsLf = source[state.index + 1] === '\n';
    state.out += source.slice(state.lastCopied, state.index) + '\\n';
    if (nextIsLf) state.index++;
    state.lastCopied = state.index + 1;
    return;
  }
  if (ch === '\t') {
    state.out += source.slice(state.lastCopied, state.index) + '\\t';
    state.lastCopied = state.index + 1;
    return;
  }
}

const TRAILING_COMMA_CANDIDATE_RE = /,[ \t\r\n]*[}\]]/;

export function stripTrailingCommasOutsideStrings(source: string): string {
  if (!TRAILING_COMMA_CANDIDATE_RE.test(source)) return source;
  let out = '';
  let lastCopied = 0;
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (ch === undefined) continue;
    if (quote !== null) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === ',') {
      let j = i + 1;
      while (j < source.length) {
        const c = source.charCodeAt(j);
        if (c === 32 || c === 9 || c === 10 || c === 13) j++;
        else break;
      }
      if (source[j] === '}' || source[j] === ']') {
        out += source.slice(lastCopied, i);
        lastCopied = i + 1;
      }
    }
  }
  return lastCopied === 0 ? source : out + source.slice(lastCopied);
}

function scanTokenAwareJson(source: string): string {
  const state: ScanState = { out: '', lastCopied: 0, inString: false, isEscaped: false, index: 0 };
  for (; state.index < source.length; state.index++) {
    const ch = source[state.index];
    if (ch === undefined) continue;
    if (!state.inString) {
      if (ch === '"') state.inString = true;
      continue;
    }
    if (state.isEscaped) {
      appendEscapedChar(state, source, ch);
      continue;
    }
    appendPlainStringChar(state, source, ch);
  }
  if (state.isEscaped) {
    state.out += source.slice(state.lastCopied, source.length - 1) + '\\\\';
    state.lastCopied = source.length;
  }
  const healed = state.lastCopied === 0 ? source : state.out + source.slice(state.lastCopied);
  return stripTrailingCommasOutsideStrings(healed);
}

export function tryTokenAwareJson(trimmed: string): unknown {
  try {
    return tryParse(scanTokenAwareJson(unescapeStructuralPrefix(trimmed)));
  } catch (err: unknown) {
    if (!(err instanceof SyntaxError)) {
      console.error(`⚠️ Token-aware JSON heal error: ${err instanceof Error ? err.message : String(err)}`);
    }
    return undefined;
  }
}
