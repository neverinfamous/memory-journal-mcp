// @ts-nocheck
const RUST_BRACE_ESCAPE_BASE = new Set(['p', 'P', 'u', 'U', 'x', 'k', 'b']);
const RUST_BRACE_ESCAPE_PCRE2 = new Set(['p', 'P', 'u', 'U', 'x', 'k', 'b', 'g', 'N', 'o']);
const NON_ATOM_PREV_CHARS = new Set(['(', '|', '^', '*', '+', '?', '{']);
const QUANTIFIER_STICKY_RE = /\{\d+(?:,\d*)?\}/y;

function isRustBraceEscapePrefix(pattern: string, braceIdx: number, pcre2 = false): boolean {
  if (braceIdx < 2) return false;
  const letter = pattern[braceIdx - 1];
  if (letter === undefined) return false;
  const validLetters = pcre2 ? RUST_BRACE_ESCAPE_PCRE2 : RUST_BRACE_ESCAPE_BASE;
  if (!validLetters.has(letter)) return false;
  let slashCount = 0;
  for (let idx = braceIdx - 2; idx >= 0 && pattern[idx] === '\\'; idx--) slashCount++;
  return slashCount % 2 === 1;
}

function escapeUnescapedLiteralBraces(pattern: string, pcre2 = false): string {
  if (!pattern.includes('{')) return pattern;
  let out = '';
  let lastCopied = 0;
  let escaped = false;
  let inCharClass = false;
  let charClassStart = -1;
  let inLiteralSpan = false;
  let noColonClose = false;
  let noEqClose = false;
  let noDotClose = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === undefined) continue;
    if (pcre2 && inLiteralSpan) {
      if (ch === '\\' && pattern[i + 1] === 'E') {
        inLiteralSpan = false;
        i++;
      }
      continue;
    }
    if (escaped) {
      if (pcre2 && ch === 'Q') inLiteralSpan = true;
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (ch === '[' && !inCharClass) {
      inCharClass = true;
      charClassStart = i;
      continue;
    }
    if (ch === '[' && inCharClass) {
      const delim = pattern[i + 1];
      const alreadyMissed = (delim === ':' && noColonClose) || (delim === '=' && noEqClose) || (delim === '.' && noDotClose);
      if (!alreadyMissed && (delim === ':' || delim === '=' || delim === '.')) {
        const close = pattern.indexOf(`${delim}]`, i + 2);
        if (close !== -1) {
          i = close + 1;
          continue;
        }
        if (delim === ':') noColonClose = true;
        else if (delim === '=') noEqClose = true;
        else noDotClose = true;
      }
      continue;
    }
    if (ch === ']' && inCharClass) {
      const isLeadingLiteralClose =
        i === charClassStart + 1 ||
        (i === charClassStart + 2 && pattern[charClassStart + 1] === '^');
      if (!isLeadingLiteralClose) {
        inCharClass = false;
        charClassStart = -1;
      }
      continue;
    }
    if (ch === '{' && !inCharClass) {
      QUANTIFIER_STICKY_RE.lastIndex = i;
      const isQuantifierSyntax = QUANTIFIER_STICKY_RE.test(pattern);
      const prevChar = i > 0 ? pattern[i - 1] : undefined;
      let backslashes = 0;
      for (let b = i - 2; b >= 0 && pattern[b] === '\\'; b--) backslashes++;
      const prevIsNonAtom =
        prevChar === undefined ||
        (NON_ATOM_PREV_CHARS.has(prevChar) && backslashes % 2 === 0);
      if (!isRustBraceEscapePrefix(pattern, i, pcre2) && (!isQuantifierSyntax || prevIsNonAtom)) {
        out += pattern.slice(lastCopied, i) + '\\{';
        lastCopied = i + 1;
      }
    }
  }
  return lastCopied === 0 ? pattern : out + pattern.slice(lastCopied);
}

interface PosixBracketMissCache {
  colon: boolean;
  eq: boolean;
  dot: boolean;
}

function findPosixBracketClose(pattern: string, openIdx: number, miss: PosixBracketMissCache): number {
  const delim = pattern[openIdx + 1];
  let needle: string;
  if (delim === ':') {
    if (miss.colon) return -1;
    needle = ':]';
  } else if (delim === '=') {
    if (miss.eq) return -1;
    needle = '=]';
  } else if (delim === '.') {
    if (miss.dot) return -1;
    needle = '.]';
  } else {
    return -1;
  }
  const close = pattern.indexOf(needle, openIdx + 2);
  if (close !== -1) return close + 1;
  if (delim === ':') miss.colon = true;
  else if (delim === '=') miss.eq = true;
  else miss.dot = true;
  return -1;
}

function collectUnclosedRegexIndices(pattern: string, pcre2 = false): Set<number> {
  const parenStack: number[] = [];
  let unclosedBracketIdx: number | null = null;
  let isEscaped = false;
  const miss: PosixBracketMissCache = { colon: false, eq: false, dot: false };

  const strayCloseIndices: number[] = [];
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (isEscaped) {
      isEscaped = false;
      continue;
    }
    if (pcre2 && ch === '\\' && pattern[i + 1] === 'Q') {
      const endQ = pattern.indexOf('\\E', i + 2);
      i = endQ === -1 ? pattern.length - 1 : endQ + 1;
      continue;
    }
    if (ch === '\\') {
      isEscaped = true;
      continue;
    }
    if (unclosedBracketIdx !== null) {
      if (ch === '[') {
        const close = findPosixBracketClose(pattern, i, miss);
        if (close !== -1) {
          i = close;
          continue;
        }
      }
      const isLeadingLiteralClose = i === unclosedBracketIdx + 1
        || (i === unclosedBracketIdx + 2 && pattern[unclosedBracketIdx + 1] === '^');
      if (ch === ']' && !isLeadingLiteralClose) unclosedBracketIdx = null;
      continue;
    }
    if (ch === '(') {
      parenStack.push(i);
      continue;
    }
    if (ch === ')') {
      if (parenStack.length > 0) parenStack.pop();
      else strayCloseIndices.push(i);
      continue;
    }
    if (ch === '[') {
      unclosedBracketIdx = i;
    }
  }

  const unclosedIndices = new Set([...parenStack, ...strayCloseIndices]);
  if (unclosedBracketIdx !== null) unclosedIndices.add(unclosedBracketIdx);
  if (isEscaped) unclosedIndices.add(pattern.length - 1);
  return unclosedIndices;
}

function escapeIndices(pattern: string, unclosedIndices: Set<number>): string {
  const sorted = [...unclosedIndices].sort((a, b) => a - b);
  let result = '';
  let lastCopied = 0;
  for (const idx of sorted) {
    result += pattern.slice(lastCopied, idx) + '\\' + pattern[idx];
    lastCopied = idx + 1;
  }
  return lastCopied === 0 ? pattern : result + pattern.slice(lastCopied);
}

export interface RegexSanitizeOptions {
  pcre2?: boolean;
  preserveWrappingQuotes?: boolean;
  skipLiteralBraces?: boolean;
}

function replacePosixBracketsForJs(pattern: string): string {
  let out = '';
  let lastCopied = 0;
  let charClassStart = -1;
  let escaped = false;
  const miss: PosixBracketMissCache = { colon: false, eq: false, dot: false };
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (charClassStart === -1) {
      if (ch === '[') charClassStart = i;
      continue;
    }
    if (ch === '[') {
      const close = findPosixBracketClose(pattern, i, miss);
      if (close !== -1) {
        out += pattern.slice(lastCopied, i) + '\\w';
        lastCopied = close + 1;
        i = close;
      }
      continue;
    }
    const isLeadingLiteralClose = i === charClassStart + 1
      || (i === charClassStart + 2 && pattern[charClassStart + 1] === '^');
    if (ch === ']' && !isLeadingLiteralClose) {
      charClassStart = -1;
    }
  }
  return lastCopied === 0 ? pattern : out + pattern.slice(lastCopied);
}

function normalizeLeadingLiteralCloseForJs(pattern: string): string {
  let out = '';
  let lastCopied = 0;
  let charClassStart = -1;
  let escaped = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (charClassStart === -1) {
      if (ch === '[') charClassStart = i;
      continue;
    }
    const isLeadingLiteralClose = i === charClassStart + 1
      || (i === charClassStart + 2 && pattern[charClassStart + 1] === '^');
    if (ch === ']') {
      if (isLeadingLiteralClose) {
        out += pattern.slice(lastCopied, i) + '\\]';
        lastCopied = i + 1;
      } else {
        charClassStart = -1;
      }
    }
  }
  return lastCopied === 0 ? pattern : out + pattern.slice(lastCopied);
}

function toJsRegexValidationCopy(pattern: string, pcre2 = false): string {
  const hasGroup = pattern.includes('(?');
  const hasPosixBracket = pattern.includes('[:') || pattern.includes('[=') || pattern.includes('[.');
  const hasLeadingLiteralClose = pattern.includes('[]') || pattern.includes('[^]');
  if (!pcre2 && !hasGroup && !hasPosixBracket && !hasLeadingLiteralClose) return pattern;
  // [INTENT]: Normalize Rust/PCRE2 syntax (inline flags, POSIX brackets, leading literal ], \Q...\E, groups, possessive quantifiers, escapes) before JS RegExp validation.
  let normalized = hasGroup
    ? pattern
        .replace(/\(\?P<([a-zA-Z_][a-zA-Z0-9_]*)>/g, '(?<$1>')
        .replace(/\(\?P=([a-zA-Z_][a-zA-Z0-9_]*)\)/g, '\\k<$1>')
        .replace(pcre2 ? /\(\?[imsxUuJn-]+:/g : /\(\?[imsxUuR-]+:/g, '(?:')
        .replace(pcre2 ? /\(\?[imsxUuJn-]+\)/g : /\(\?[imsxUuR-]+\)/g, '')
    : pattern;
  if (hasPosixBracket) {
    normalized = replacePosixBracketsForJs(normalized);
  }
  if (hasLeadingLiteralClose) {
    normalized = normalizeLeadingLiteralCloseForJs(normalized);
  }
  if (pcre2) {
    if (normalized.includes('\\Q')) {
      normalized = normalized.replace(/(?<!\\)((?:\\\\)*)\\Q[\s\S]*?(?:\\E|$)/g, '$1q');
    }
    if (hasGroup) {
      normalized = normalized
        .replace(/\(\?\|/g, '(?:')
        .replace(/\(\?>/g, '(?:')
        .replace(/\(\?(?:R|[+-]?\d+|&[a-zA-Z_][a-zA-Z0-9_]*)\)/g, 'x');
      if (normalized.includes(')')) {
        normalized = normalized
          .replace(/\(\?#[^)]*\)/g, '')
          .replace(/\(\?\([^)]+\)/g, '(?:');
      }
    }
    if (normalized.includes('(*') && normalized.includes(')')) {
      normalized = normalized.replace(/\(\*(?:FAIL|F|ACCEPT|UTF|UCP|CRLF|CR|LF|ANYCRLF|ANY|BSR_ANYCRLF|BSR_UNICODE|NO_AUTO_POSSESS|NO_START_OPT|(?:COMMIT|PRUNE|SKIP|THEN|MARK)(?::[^)]+)?|(?:LIMIT_MATCH|LIMIT_DEPTH|LIMIT_RECURSION)=\d+)\)/g, '');
    }
    if (normalized.includes('+')) {
      normalized = normalized.replace(/([*+?]|\{\d+(?:,\d*)?\})\+/g, '$1');
    }
    if (normalized.includes('\\')) {
      normalized = normalized
        .replace(/(?<!\\)((?:\\\\)*)\\k(?:\{([a-zA-Z_][a-zA-Z0-9_]*)\}|'([a-zA-Z_][a-zA-Z0-9_]*)')/g, '$1\\k<$2$3>')
        .replace(/(?<!\\)((?:\\\\)*)\\(?:K|h|H|Z|G|R|X|C|e|V|c[\x20-\x7e]|g-?\d+)/g, '$1\\w');
      if (normalized.includes('}')) {
        normalized = normalized.replace(/(?<!\\)((?:\\\\)*)\\(?:o\{[^}]+\}|N\{[^}]+\}|g\{[^}]+\})/g, '$1\\w');
      }
      normalized = normalized.replace(/(?<!\\)((?:\\\\)*)\\[No](?!\{)/g, '$1\\w');
    }
  }
  return normalized;
}

function isValidRegexPattern(pattern: string, pcre2 = false): boolean {
  try {
    new RegExp(toJsRegexValidationCopy(pattern, pcre2));
    return true;
  } catch {
    return false;
  }
}

const REGEX_SYNTAX_RISK_RE = /[()[\]{}\\?*+]/;

// [INTENT]: Three-stage fallback: escape literal braces on valid patterns, escape unclosed delimiters, or escape all metacharacters.
export function healRegexPattern(pattern: string, options?: Pick<RegexSanitizeOptions, 'pcre2' | 'skipLiteralBraces'>): string {
  if (!REGEX_SYNTAX_RISK_RE.test(pattern)) return pattern;
  const pcre2 = options?.pcre2 === true;
  const skipLiteralBraces = options?.skipLiteralBraces === true;
  if (isValidRegexPattern(pattern, pcre2)) {
    return skipLiteralBraces ? pattern : escapeUnescapedLiteralBraces(pattern, pcre2);
  }
  const unclosedIndices = collectUnclosedRegexIndices(pattern, pcre2);
  if (unclosedIndices.size > 0) {
    const result = escapeIndices(pattern, unclosedIndices);
    if (isValidRegexPattern(result, pcre2)) {
      return skipLiteralBraces ? result : escapeUnescapedLiteralBraces(result, pcre2);
    }
  }
  return pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function hasBalancedWrappingQuotes(value: string, quoteChar: '"' | "'"): boolean {
  if (value.length < 2 || !value.startsWith(quoteChar) || !value.endsWith(quoteChar)) return false;
  if (quoteChar === "'") return value.indexOf("'", 1) === value.length - 1;
  let escaped = false;
  const end = value.length - 1;
  for (let i = 1; i < end; i++) {
    const ch = value[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (ch === quoteChar) return false;
  }
  return !escaped;
}

function stripWrappingQuotes(regexArg: string): string {
  if (hasBalancedWrappingQuotes(regexArg, '"')) {
    return regexArg.slice(1, -1);
  }
  if (hasBalancedWrappingQuotes(regexArg, "'")) {
    return regexArg.slice(1, -1);
  }
  return regexArg;
}

const PCRE2_EXTRA_ESCAPES = new Set([
  'K', 'h', 'H', 'Z', 'G', 'Q', 'E', 'R', 'X', 'g', 'o', 'c', 'N', 'C', 'e', 'V',
]);
const VALID_RUST_ESCAPES = new Set([
  'a', 'f', 't', 'n', 'r', 'v',
  'd', 'D', 's', 'S', 'w', 'W',
  'b', 'B', 'A', 'z',
  'p', 'P', 'x', 'u', 'U', 'k',
]);

function healRustLetterEscapes(sanitized: string, pcre2 = false): string {
  // [INTENT]: Escape backslashes before unrecognized ASCII letters in Rust regex and PCRE2 modes
  // (honoring PCRE2_EXTRA_ESCAPES and \Q...\E spans) so Windows paths like \LICENSE.md do not fail parse.
  if (!sanitized.includes('\\')) return sanitized;
  let out = '';
  let lastCopied = 0;
  let inLiteralSpan = false;
  for (let i = 0; i < sanitized.length; i++) {
    const ch = sanitized[i];
    if (pcre2 && inLiteralSpan) {
      if (ch === '\\' && sanitized[i + 1] === 'E') {
        inLiteralSpan = false;
        i++;
      }
      continue;
    }
    if (ch === '\\') {
      const next = sanitized[i + 1];
      if (next === '\\') {
        i++;
        continue;
      }
      if (pcre2 && next === 'Q') {
        inLiteralSpan = true;
        i++;
        continue;
      }
      const allowed = VALID_RUST_ESCAPES.has(next ?? '') || (pcre2 && PCRE2_EXTRA_ESCAPES.has(next ?? ''));
      if (next !== undefined && /[a-zA-Z]/.test(next) && !allowed) {
        out += sanitized.slice(lastCopied, i) + '\\\\';
        lastCopied = i + 1;
      }
    }
  }
  return lastCopied === 0 ? sanitized : out + sanitized.slice(lastCopied);
}

export function sanitizeWslRegex(regexArg: string, options?: RegexSanitizeOptions): string {
  const pcre2 = options?.pcre2 === true;
  const input = options?.preserveWrappingQuotes === true ? regexArg : stripWrappingQuotes(regexArg);
  return healRegexPattern(healRustLetterEscapes(input, pcre2), {
    pcre2,
    ...(options?.skipLiteralBraces === true ? { skipLiteralBraces: true } : {}),
  });
}
