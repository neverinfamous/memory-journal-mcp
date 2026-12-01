// @ts-nocheck
import fs from 'node:fs';
import path from 'node:path';
import { convertToWindowsPath } from './path-convert.js';
import { healSqlTokenList } from './quote-sql-healer.js';

type FragmentKind = 'pure-slash' | 'multi-quote' | 'escaped-paren' | 'slash-paren' | 'leading-slash' | 'internal-slash' | 'internal-close';

interface FragmentBody {
  matchedType: FragmentKind;
  internalWord: string;
  internalRest: string;
}

interface FragmentMatch extends FragmentBody {
  endIdx: number;
}

type QuoteKind = 'escaped-double' | 'plain-double' | 'single';

function endsWithUnescapedBackslash(s: string): boolean {
  if (!s.endsWith('\\')) return false;
  let count = 0;
  for (let j = s.length - 1; j >= 0 && s[j] === '\\'; j--) {
    count++;
  }
  return count % 2 === 1;
}

const ROOT_REL_WIN_PATH_RE = /^[a-zA-Z0-9_-]+[\\/]/;
const STRIPPED_PATH_ESC_RE = /\\(?:[.*+?^${}()|[\]\\"'`~<>:;!@#%&=,\-_/wWdDsSbB0-9])/g;
const PATH_QUOTE_META_RE = /[|<>"`']/;
const WIN_MNT_PREFIX_RE = /^\/mnt\/[a-zA-Z](?:\/|$)/i;
const DRIVE_SLASH_PREFIX_RE = /^[a-zA-Z]:\\/i;
const REL_SLASH_PREFIX_RE = /^\.\.?\\/;

function startsWithUnescapedBackslash(s: string): boolean {
  if (!s.startsWith('\\') || s.startsWith('\\\\')) return false;
  // Ignore root-relative Windows directory paths like \Windows\System32 or \Users\
  return !ROOT_REL_WIN_PATH_RE.test(s.slice(1));
}

function strippedPathSeparators(s: string): string {
  const withoutTrailing = (s.endsWith('\\') || s.endsWith('/')) ? s.slice(0, -1) : s;
  return withoutTrailing.replace(STRIPPED_PATH_ESC_RE, '');
}

function isPathWithTrailingSlash(s: string, getBaseCwd: () => string | null): boolean {
  if (PATH_QUOTE_META_RE.test(s) || s.includes('===') || s.includes('!==')) {
    return false;
  }
  if (DRIVE_SLASH_PREFIX_RE.test(s) || REL_SLASH_PREFIX_RE.test(s) || s.startsWith('\\\\')) {
    return true;
  }
  if (s.includes('{{') || s.includes('}}')) {
    return false;
  }
  const hasTrailingSlash = s.endsWith('\\') || s.endsWith('/');
  const withoutTrailing = hasTrailingSlash ? s.slice(0, -1) : s;
  if (withoutTrailing.includes('/') || withoutTrailing.includes('\\')) {
    const strippedEscapes = withoutTrailing.replace(STRIPPED_PATH_ESC_RE, '');
    if (strippedEscapes.includes('\\') || strippedEscapes.includes('/')) {
      return true;
    }
  }
  if (hasTrailingSlash && withoutTrailing.length > 0 && !s.startsWith('-')) {
    const baseCwd = getBaseCwd();
    if (baseCwd === null) return false;
    try {
      const candidate = path.resolve(baseCwd, withoutTrailing);
      return fs.statSync(candidate, { throwIfNoEntry: false })?.isDirectory() === true;
    } catch (err: unknown) {
      const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
      if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'ENAMETOOLONG' && code !== 'EINVAL' && code !== 'EACCES') {
        console.error(`⚠️ Quote healer path probe error: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
  return false;
}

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

function hasOddPrecedingBackslashes(s: string, idx: number, minIdx = 0): boolean {
  let count = 0;
  for (let k = idx - 1; k >= minIdx && s.charCodeAt(k) === 92; k--) count++;
  return count % 2 === 1;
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

function mergeSplitQuotes(inputArgs: string[]): string[] {
  const unclosedKinds = new Set<QuoteKind>();
  let out: string[] | null = null;
  let quoteIdx = 0;
  while (quoteIdx < inputArgs.length) {
    const current = inputArgs[quoteIdx];
    const kind = current === undefined ? null : quoteKind(current);
    if (kind !== null && !unclosedKinds.has(kind)) {
      const matchingIdx = findClosingQuoteIndex(inputArgs, quoteIdx, kind);
      if (matchingIdx !== -1) {
        out ??= inputArgs.slice(0, quoteIdx);
        out.push(normalizeJoinedQuotes(inputArgs.slice(quoteIdx, matchingIdx + 1).join(' ')));
        quoteIdx = matchingIdx + 1;
        continue;
      }
      unclosedKinds.add(kind);
    }
    if (out !== null && current !== undefined) out.push(current);
    quoteIdx++;
  }
  return out ?? inputArgs;
}

function captureInnerSplit(next: string, matchedType: FragmentKind, pattern: RegExp): FragmentBody | null {
  const matched = next.match(pattern);
  if (matched === null || matched[1] === undefined || matched[2] === undefined) return null;
  return { matchedType, internalWord: matched[1], internalRest: matched[2] };
}

const MULTI_QUOTE_RE = /^([^\\]+)\\(.+)$/;
const INTERNAL_CLOSE_RE = /^([^\\]+)\\(\).*|[|:;,}\]].*)$/;
const INTERNAL_DELIM_SLASH_RE = /\\(?:\||\s)/;

function matchNextFragment(
  next: string,
  checkIsPath: (candidate: string) => boolean,
): FragmentBody | null {
  if (endsWithUnescapedBackslash(next) && !next.startsWith('-') && !next.includes('/')) {
    const hasInternalDelimSlash = INTERNAL_DELIM_SLASH_RE.test(next);
    if (
      !hasInternalDelimSlash
      && !DRIVE_SLASH_PREFIX_RE.test(next)
      && !REL_SLASH_PREFIX_RE.test(next)
      && !next.startsWith('\\\\')
      && !strippedPathSeparators(next).includes('\\')
      && !checkIsPath(next)
    ) {
      return { matchedType: 'pure-slash', internalWord: '', internalRest: '' };
    }
    const multi = captureInnerSplit(next, 'multi-quote', MULTI_QUOTE_RE);
    if (multi !== null && !checkIsPath(next)) return multi;
  }
  const internalClose = next.includes('\\') ? captureInnerSplit(next, 'internal-close', INTERNAL_CLOSE_RE) : null;
  if (internalClose !== null && !checkIsPath(next)) return internalClose;
  if (next.endsWith('\\)') && hasOddPrecedingBackslashes(next, next.length - 1)) {
    return { matchedType: 'escaped-paren', internalWord: '', internalRest: '' };
  }
  if (next.endsWith('/)')) {
    return { matchedType: 'slash-paren', internalWord: '', internalRest: '' };
  }
  if (startsWithUnescapedBackslash(next)) {
    return { matchedType: 'leading-slash', internalWord: '', internalRest: '' };
  }
  if (next.includes('\\ ')) {
    const slashSpaceIdx = next.indexOf('\\ ');
    return {
      matchedType: 'internal-slash',
      internalWord: next.slice(0, slashSpaceIdx),
      internalRest: next.slice(slashSpaceIdx + 1),
    };
  }
  return null;
}

const HYPHEN_INTERNAL_CLOSE_RE = /^(-[a-zA-Z0-9_-]+)\\([|):;,}\]].*)$/;

function matchHyphenClosingFragment(next: string): FragmentBody | null {
  if (endsWithUnescapedBackslash(next) && !next.includes('/') && !strippedPathSeparators(next).includes('\\')) {
    return { matchedType: 'pure-slash', internalWord: '', internalRest: '' };
  }
  return captureInnerSplit(next, 'internal-close', HYPHEN_INTERNAL_CLOSE_RE);
}

function findFragmentEnd(
  currentArgs: readonly string[],
  start: number,
  checkIsPath: (candidate: string) => boolean,
): FragmentMatch | null {
  for (let j = start + 1; j < currentArgs.length; j++) {
    const next = currentArgs[j];
    if (next === undefined) break;
    if (next.startsWith('-')) {
      if (j === start + 1) {
        const hyphenMatch = matchHyphenClosingFragment(next);
        if (hyphenMatch !== null) return { endIdx: j, ...hyphenMatch };
      }
      return null;
    }
    const matched = matchNextFragment(next, checkIsPath);
    if (matched !== null) return { endIdx: j, ...matched };
  }
  return null;
}

const MANGLED_QUOTE_LEFT_DELIMS = new Set([' ', '\t', '|', '=', ':', ',', ';', '(', '{', '!']);
const MANGLED_QUOTE_RIGHT_DELIMS = new Set([' ', '\t', '\r', '\n', '|', ')', ']', '}', ',', ';', ':']);
const REGEX_SINGLE_CHAR_ESCAPES = new Set([
  'b', 'B', 'd', 'D', 's', 'S', 'w', 'W', 'n', 'r', 't', 'f', 'v', '0', 'A', 'Z', 'z', 'G', 'K', 'R',
]);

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
 * [INTENT]: Restore PowerShell-mangled `\token\` quotes inside `internalRest` without corrupting
 * regex/JS backslash escapes (`\bresolution\b`, `\s*\.`, `[^\r\n]`, `\/\*`, `PRIMARY\s+KEY\b`).
 */
function healInternalMangledQuotes(rest: string): string {
  if (!rest.includes('\\')) return rest;
  let out = '';
  let lastCopied = 0;
  for (let i = 0; i < rest.length; i++) {
    if (rest.charCodeAt(i) !== 92) continue;
    const prevCh = i > 0 ? rest[i - 1] : undefined;
    if (prevCh !== undefined && (!MANGLED_QUOTE_LEFT_DELIMS.has(prevCh) || hasOddPrecedingBackslashes(rest, i - 1, lastCopied))) {
      continue;
    }
    let j = i + 1;
    let hasAlnum = false;
    while (j < rest.length && isMangledQuoteInnerChar(rest.charCodeAt(j))) {
      if (!hasAlnum && isAsciiAlnumCode(rest.charCodeAt(j))) hasAlnum = true;
      j++;
    }
    if (j === i + 1 || !hasAlnum || j >= rest.length || rest.charCodeAt(j) !== 92) continue;
    const nextCh = j + 1 < rest.length ? rest[j + 1] : undefined;
    if (nextCh !== undefined && !MANGLED_QUOTE_RIGHT_DELIMS.has(nextCh)) continue;
    const inner = rest.slice(i + 1, j);
    if (inner.length === 1 && REGEX_SINGLE_CHAR_ESCAPES.has(inner)) continue;
    out += `${rest.slice(lastCopied, i)}"${inner}"`;
    lastCopied = j + 1;
    i = j;
  }
  return lastCopied === 0 ? rest : out + rest.slice(lastCopied);
}

const TRAILING_EMPTY_QUOTE_RE = /(?<=[:=\s*])\\\\(?=$|[|\s),;])/g;

function healTrailingEmptyQuoteRemnants(s: string): string {
  return s.replace(TRAILING_EMPTY_QUOTE_RE, '""');
}

function reassembleKnownFragment(first: string, rawMiddle: string[], lastArg: string, match: FragmentMatch): string | null {
  if (match.matchedType === 'pure-slash') {
    const healedTokens = healSqlTokenList([...rawMiddle, lastArg.slice(0, -1)]);
    return `${first}"${healedTokens.join(' ')}"`;
  }
  if (match.matchedType === 'multi-quote' || match.matchedType === 'internal-slash' || match.matchedType === 'internal-close') {
    const healedRest = healTrailingEmptyQuoteRemnants(healInternalMangledQuotes(match.internalRest));
    const healedTokens = healSqlTokenList([...rawMiddle, match.internalWord]);
    return `${first}"${healedTokens.join(' ')}"${healedRest}`;
  }
  if (match.matchedType === 'escaped-paren') {
    const healedTokens = healSqlTokenList([...rawMiddle, lastArg.slice(0, -2)]);
    return `${first}"${healedTokens.join(' ')}")`;
  }
  if (match.matchedType === 'slash-paren') {
    const healedTokens = healSqlTokenList([...rawMiddle, lastArg.slice(0, -2)]);
    return `${first}"${healedTokens.join(' ')}/)`;
  }
  if (match.matchedType === 'leading-slash') {
    const last = healTrailingEmptyQuoteRemnants(lastArg.slice(1));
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
    return (cached = cwd !== undefined && cwd.length > 0
      ? (process.platform === 'win32' && WIN_MNT_PREFIX_RE.test(cwd) ? convertToWindowsPath(cwd) : cwd)
      : process.cwd());
  };
}

function healBackslashFragments(inputArgs: string[], cwd?: string): string[] {
  const pathCache = new Map<string, boolean>();
  const getBaseCwd = makeLazyBaseCwd(cwd);
  const checkIsPath = (candidate: string): boolean => {
    const hit = pathCache.get(candidate);
    if (hit !== undefined) return hit;
    const val = isPathWithTrailingSlash(candidate, getBaseCwd);
    pathCache.set(candidate, val);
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
      // [INTENT]: All following non-hyphen tokens before the barrier lacked a closing fragment, so skip re-scanning them from later trailing-`\` tokens.
      let horizon = i + 1;
      while (horizon < inputArgs.length && !(inputArgs[horizon]?.startsWith('-') ?? true)) horizon++;
      deadScanHorizon = horizon - 1;
      if (out !== null) out.push(current);
      i++;
      continue;
    }
    out ??= inputArgs.slice(0, i);
    const pieces = [reassembleFragment(current.slice(0, -1), inputArgs.slice(i + 1, match.endIdx), lastArg, match)];
    let cursor = match.endIdx;
    while (true) {
      const tail = pieces[pieces.length - 1] ?? '';
      if (!endsWithUnescapedBackslash(tail) || isPathWithTrailingSlash(tail, getBaseCwd)) break;
      const nextMatch = findFragmentEnd(inputArgs, cursor, checkIsPath);
      const nextLast = nextMatch === null ? undefined : inputArgs[nextMatch.endIdx];
      if (nextMatch === null || nextLast === undefined) break;
      pieces[pieces.length - 1] = tail.slice(0, -1);
      pieces.push(reassembleFragment('', inputArgs.slice(cursor + 1, nextMatch.endIdx), nextLast, nextMatch));
      cursor = nextMatch.endIdx;
    }
    out.push(pieces.length === 1 ? (pieces[0] ?? '') : pieces.join(''));
    i = cursor + 1;
  }
  return out ?? inputArgs;
}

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
