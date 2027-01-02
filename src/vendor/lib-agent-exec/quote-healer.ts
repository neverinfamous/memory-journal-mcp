// @ts-nocheck
import { convertToWindowsPath } from './path-convert.js';
import { hasUnsafeWin32PathSyntax } from './path-safety.js';
import {
  type FragmentMatch,
  LEADING_QUOTE_ESC_CLOSE_CHARS,
  MANGLED_QUOTE_LEFT_DELIMS,
  REGEX_SINGLE_CHAR_ESCAPES,
  WIN_MNT_PREFIX_RE,
  endsWithUnescapedBackslash,
  extractTrailingInlineQuoteOpen,
  findFragmentEnd,
  hasOddPrecedingBackslashes,
  isPathWithTrailingSlash,
  isWinDriveColonBeforeSlash,
} from './quote-fragment-match.js';
import { healSqlTokenList } from './quote-sql-healer.js';

type QuoteKind = 'escaped-double' | 'plain-double' | 'single';

function countUnescapedQuotes(s: string, target: '"' | "'"): number {
  let count = 0;
  for (let i = 0; i < s.length; i++) {
    if (target === '"' && s[i] === '\\') {
      i++;
      continue;
    }
    if (s[i] === target) count++;
  }
  return count;
}

function countEscapedDoubleQuotes(s: string): number {
  let count = 0;
  for (let i = 0; i < s.length - 1; i++) {
    if (s[i] === '\\' && s[i + 1] === '"') {
      count++;
      i++;
    } else if (s[i] === '\\') {
      i++;
    }
  }
  return count;
}

function quoteKind(current: string): QuoteKind | null {
  if (current.length > 2 && current.startsWith('\\"') && countEscapedDoubleQuotes(current) % 2 === 1) {
    return 'escaped-double';
  }
  if (current.length > 1 && current.startsWith('"') && countUnescapedQuotes(current, '"') % 2 === 1) {
    return 'plain-double';
  }
  if (current.length > 1 && current.startsWith("'") && countUnescapedQuotes(current, "'") % 2 === 1) {
    return 'single';
  }
  return null;
}

function quoteCloses(kind: QuoteKind, next: string): boolean {
  if (kind === 'escaped-double') {
    return (next.endsWith('\\"') && countEscapedDoubleQuotes(next) % 2 === 1)
      || (next.endsWith('"') && !hasOddPrecedingBackslashes(next, next.length - 1) && countUnescapedQuotes(next, '"') % 2 === 1);
  }
  if (kind === 'plain-double') {
    return (next.endsWith('"') && countUnescapedQuotes(next, '"') % 2 === 1)
      || (next.endsWith('\\"') && countEscapedDoubleQuotes(next) % 2 === 1);
  }
  return next.endsWith("'") && countUnescapedQuotes(next, "'") % 2 === 1;
}

function findClosingQuoteIndex(args: readonly string[], start: number, kind: QuoteKind): number {
  for (let j = start + 1; j < args.length; j++) {
    const next = args[j];
    if (next === undefined) break;
    if (quoteCloses(kind, next)) return j;
  }
  return -1;
}

function normalizeJoinedQuotes(joined: string): string {
  if (joined.startsWith('\\"') && joined.endsWith('\\"') && hasOddPrecedingBackslashes(joined, joined.length - 1)) {
    return `"${joined.slice(2, -2)}"`;
  }
  if (joined.startsWith('\\"') && joined.endsWith('"')) {
    return `"${joined.slice(2, -1)}"`;
  }
  if (joined.startsWith('"') && joined.endsWith('\\"') && hasOddPrecedingBackslashes(joined, joined.length - 1)) {
    return `"${joined.slice(1, -2)}"`;
  }
  return joined;
}

function quoteKindBit(kind: QuoteKind): number {
  return kind === 'escaped-double' ? 1 : (kind === 'plain-double' ? 2 : 4);
}

// [INVARIANT]: 3-bit `unclosedMask` skips quote kinds already known to have no closing token, preventing quadratic rescans.
function mergeSplitQuotes(inputArgs: string[]): string[] {
  let unclosedMask = 0;
  let out: string[] | null = null;
  let quoteIdx = 0;
  while (quoteIdx < inputArgs.length) {
    const current = inputArgs[quoteIdx];
    const kind = current === undefined ? null : quoteKind(current);
    const bit = kind === null ? 0 : quoteKindBit(kind);
    if (kind !== null && (unclosedMask & bit) === 0) {
      const matchingIdx = findClosingQuoteIndex(inputArgs, quoteIdx, kind);
      if (matchingIdx !== -1) {
        out ??= inputArgs.slice(0, quoteIdx);
        out.push(normalizeJoinedQuotes(inputArgs.slice(quoteIdx, matchingIdx + 1).join(' ')));
        quoteIdx = matchingIdx + 1;
        continue;
      }
      unclosedMask |= bit;
    }
    if (out !== null && current !== undefined) out.push(current);
    quoteIdx++;
  }
  return out ?? inputArgs;
}

const MANGLED_QUOTE_RIGHT_DELIMS = new Set([' ', '\t', '\r', '\n', '|', ')', ']', '}', ',', ';', ':']);
const ESCAPED_OPEN_TO_CLOSE_BRACKET: Readonly<Record<string, string>> = { '[': ']', '(': ')', '{': '}' };
const CHAR_CLASS_REGEX_ESC_RE = /^(?:0|x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|[bBdDsSwWnrtfv0][^A-Za-z0-9])/;

function isMangledQuoteInnerChar(code: number): boolean {
  return (code >= 97 && code <= 122)
    || (code >= 65 && code <= 90)
    || (code >= 48 && code <= 57)
    || code === 95 || code === 46 || code === 58 || code === 47 || code === 45;
}

function isAsciiAlnumCode(code: number): boolean {
  return (code >= 97 && code <= 122) || (code >= 65 && code <= 90) || (code >= 48 && code <= 57);
}

/**
 * [INTENT]: Restore PowerShell-mangled `\token\` quotes inside `internalRest` (including array literals
 * like `[\abc1234\]` and regex-escaped bracket pairs like `\[\schema\\]`) without corrupting regex/JS
 * backslash escapes (`\bresolution\b`, `\s*\.`, `[^\r\n]`, `\/\*`, `\|\bword\|bar`, `PRIMARY\s+KEY\b`).
 */
function healInternalMangledQuotes(rest: string): string {
  if (!rest.includes('\\')) return rest;
  let out = '';
  let lastCopied = 0;
  for (let i = 0; i < rest.length; i++) {
    if (rest.charCodeAt(i) !== 92) continue;
    const prevCh = i > 0 ? rest[i - 1] : undefined;
    let requiredEscClose: string | undefined;
    if (prevCh !== undefined) {
      if (!MANGLED_QUOTE_LEFT_DELIMS.has(prevCh) || isWinDriveColonBeforeSlash(rest, i)) {
        continue;
      }
      if (hasOddPrecedingBackslashes(rest, i - 1, lastCopied)) {
        requiredEscClose = Object.hasOwn(ESCAPED_OPEN_TO_CLOSE_BRACKET, prevCh)
          ? ESCAPED_OPEN_TO_CLOSE_BRACKET[prevCh]
          : undefined;
        if (requiredEscClose === undefined) continue;
      }
    }
    let j = i + 1;
    let hasAlnum = false;
    while (j < rest.length && isMangledQuoteInnerChar(rest.charCodeAt(j))) {
      if (!hasAlnum && isAsciiAlnumCode(rest.charCodeAt(j))) hasAlnum = true;
      j++;
    }
    if (j === i + 1 || !hasAlnum || j >= rest.length || rest.charCodeAt(j) !== 92) continue;
    const nextCh = j + 1 < rest.length ? rest[j + 1] : undefined;
    if (requiredEscClose !== undefined) {
      if (nextCh !== '\\' || rest[j + 2] !== requiredEscClose) continue;
    } else if (nextCh !== undefined && !MANGLED_QUOTE_RIGHT_DELIMS.has(nextCh)) {
      // [INVARIANT]: Unescaped `[` character classes (e.g. `[\s/\\]`, `[\w.-\\]`) never pair with an escaped `\\]` close.
      const isEscapedCloseDelim = prevCh !== '['
        && nextCh === '\\'
        && j + 2 < rest.length
        && LEADING_QUOTE_ESC_CLOSE_CHARS.has(rest[j + 2] ?? '');
      if (!isEscapedCloseDelim) continue;
    }
    const inner = rest.slice(i + 1, j);
    if (inner.length === 1 && REGEX_SINGLE_CHAR_ESCAPES.has(inner)) continue;
    if (prevCh === '[' && requiredEscClose === undefined && CHAR_CLASS_REGEX_ESC_RE.test(inner)) continue;
    out += `${rest.slice(lastCopied, i)}"${inner}"`;
    lastCopied = j + 1;
    i = j;
  }
  return lastCopied === 0 ? rest : out + rest.slice(lastCopied);
}

const TRAILING_EMPTY_QUOTE_RE = /(?<=[:=\s*])\\\\(?=$|[|\s),;])/g;

function healTrailingEmptyQuoteRemnants(s: string): string {
  if (s.length < 3 || !s.includes('\\\\')) return s;
  return s.replace(TRAILING_EMPTY_QUOTE_RE, '""');
}

function reassembleKnownFragment(first: string, rawMiddle: string[], lastArg: string, match: FragmentMatch): string | null {
  if (match.matchedType === 'pure-slash') {
    rawMiddle.push(lastArg.slice(0, -1));
    const healedTokens = healSqlTokenList(rawMiddle);
    return `${first}"${healedTokens.join(' ')}"`;
  }
  if (match.matchedType === 'multi-quote' || match.matchedType === 'internal-slash' || match.matchedType === 'internal-close') {
    const healedRest = healTrailingEmptyQuoteRemnants(healInternalMangledQuotes(match.internalRest));
    rawMiddle.push(match.internalWord);
    const healedTokens = healSqlTokenList(rawMiddle);
    return `${first}"${healedTokens.join(' ')}"${healedRest}`;
  }
  if (match.matchedType === 'escaped-paren') {
    rawMiddle.push(lastArg.slice(0, -2));
    const healedTokens = healSqlTokenList(rawMiddle);
    return `${first}"${healedTokens.join(' ')}")`;
  }
  if (match.matchedType === 'slash-paren') {
    rawMiddle.push(lastArg.slice(0, -2));
    const healedTokens = healSqlTokenList(rawMiddle);
    return `${first}"${healedTokens.join(' ')}/")`;
  }
  if (match.matchedType === 'leading-slash') {
    const rawTail = lastArg.slice(1);
    const hasLeadingEscapedLeftDelim = rawTail.length > 0
      && MANGLED_QUOTE_LEFT_DELIMS.has(rawTail[0] ?? '')
      && hasOddPrecedingBackslashes(lastArg, 1);
    const healedTail = hasLeadingEscapedLeftDelim
      ? healInternalMangledQuotes(lastArg).slice(1)
      : healInternalMangledQuotes(rawTail);
    const last = healTrailingEmptyQuoteRemnants(healedTail);
    const healedTokens = healSqlTokenList(rawMiddle);
    return `${first}"${healedTokens.join(' ')}"${last}`;
  }
  return null;
}

function reassembleFragment(first: string, rawMiddle: string[], lastArg: string, match: FragmentMatch): string {
  const known = reassembleKnownFragment(first, rawMiddle, lastArg, match);
  if (known !== null) return known;
  return `${first}"${[...rawMiddle, lastArg].join(' ')}"`;
}

const BACKSLASH_WORD_CHAIN_RE = /^[A-Za-z0-9_.-]+(?:\\[A-Za-z0-9_.-]+)*\\$/;

function makeLazyBaseCwd(cwd?: string): () => string | null {
  let cached: string | null | undefined;
  return (): string | null => {
    if (cached !== undefined) return cached;
    if (process.platform === 'win32' && cwd !== undefined
      && ((cwd.startsWith('/') && !WIN_MNT_PREFIX_RE.test(cwd)) || cwd.startsWith('~'))) {
      return (cached = null);
    }
    const resolved = cwd !== undefined && cwd.length > 0
      ? (process.platform === 'win32' && WIN_MNT_PREFIX_RE.test(cwd) ? convertToWindowsPath(cwd) : cwd)
      : process.cwd();
    return (cached = hasUnsafeWin32PathSyntax(resolved) ? null : resolved);
  };
}

function healBackslashFragments(inputArgs: string[], cwd?: string): string[] {
  let pathCache: Map<string, boolean> | undefined;
  const getBaseCwd = makeLazyBaseCwd(cwd);
  const checkIsPath = (candidate: string): boolean => {
    if (pathCache !== undefined) {
      const hit = pathCache.get(candidate);
      if (hit !== undefined) return hit;
    }
    const val = isPathWithTrailingSlash(candidate, getBaseCwd);
    (pathCache ??= new Map<string, boolean>()).set(candidate, val);
    return val;
  };
  let out: string[] | null = null;
  let deadScanHorizon = -1;
  let i = 0;
  while (i < inputArgs.length) {
    const current = inputArgs[i];
    if (current === undefined || current.startsWith('-') || !endsWithUnescapedBackslash(current) || BACKSLASH_WORD_CHAIN_RE.test(current) || checkIsPath(current)) {
      if (out !== null && current !== undefined) out.push(current);
      i++;
      continue;
    }
    if (i <= deadScanHorizon) {
      if (out !== null) out.push(current);
      i++;
      continue;
    }
    const match = findFragmentEnd(inputArgs, i, checkIsPath);
    const lastArg = match === null ? undefined : inputArgs[match.endIdx];
    if (match === null || lastArg === undefined) {
      // [INTENT]: All following non-hyphen tokens before the barrier lacked a closing fragment,
      // except `horizon - 1` when followed by a hyphen token (since `matchHyphenClosingFragment`
      // only matches at `j === start + 1`).
      let horizon = i + 1;
      while (horizon < inputArgs.length && !(inputArgs[horizon]?.startsWith('-') ?? true)) horizon++;
      const stoppedAtHyphen = horizon < inputArgs.length && inputArgs[horizon]?.startsWith('-') === true;
      deadScanHorizon = Math.max(deadScanHorizon, stoppedAtHyphen ? horizon - 2 : horizon - 1);
      if (out !== null) out.push(current);
      i++;
      continue;
    }
    out ??= inputArgs.slice(0, i);
    const pieces = [reassembleFragment(current.slice(0, -1), inputArgs.slice(i + 1, match.endIdx), lastArg, match)];
    let cursor = match.endIdx;
    while (true) {
      const tail = pieces[pieces.length - 1] ?? '';
      let nextPrefix: string | undefined;
      let leadWords: string[] | undefined;
      if (endsWithUnescapedBackslash(tail) && !checkIsPath(tail)) {
        nextPrefix = tail.slice(0, -1);
        leadWords = [];
      } else {
        const inlineOpen = extractTrailingInlineQuoteOpen(tail);
        if (inlineOpen !== null) {
          nextPrefix = inlineOpen.prefix;
          leadWords = [inlineOpen.leadWord];
        }
      }
      if (nextPrefix === undefined || leadWords === undefined) break;
      const nextMatch = findFragmentEnd(inputArgs, cursor, checkIsPath);
      const nextLast = nextMatch === null ? undefined : inputArgs[nextMatch.endIdx];
      if (nextMatch === null || nextLast === undefined) break;
      pieces[pieces.length - 1] = nextPrefix;
      const middle = leadWords.length > 0
        ? [...leadWords, ...inputArgs.slice(cursor + 1, nextMatch.endIdx)]
        : inputArgs.slice(cursor + 1, nextMatch.endIdx);
      pieces.push(reassembleFragment('', middle, nextLast, nextMatch));
      cursor = nextMatch.endIdx;
    }
    out.push(pieces.length === 1 ? (pieces[0] ?? '') : pieces.join(''));
    i = cursor + 1;
  }
  return out ?? inputArgs;
}

// [INVARIANT]: O(N) quote/backslash prefilter skips clean argv; `mergeSplitQuotes` must precede backslash-fragment reassembly.
export function healFragmentedQuotes(args: string[], cwd?: string): string[] {
  let hasQuoteStart = false;
  let hasTrailingBackslash = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a.length === 0) continue;
    const c0 = a.charCodeAt(0);
    if (!hasQuoteStart && (c0 === 34 || c0 === 39 || (c0 === 92 && a.length > 1 && a.charCodeAt(1) === 34))) {
      hasQuoteStart = true;
    }
    if (!hasTrailingBackslash && a.charCodeAt(a.length - 1) === 92) {
      hasTrailingBackslash = true;
    }
    if (hasQuoteStart && hasTrailingBackslash) break;
  }
  if (!hasQuoteStart && !hasTrailingBackslash) return args;
  let currentArgs = hasQuoteStart ? mergeSplitQuotes(args) : args;
  if (hasTrailingBackslash) currentArgs = healBackslashFragments(currentArgs, cwd);
  return currentArgs;
}
