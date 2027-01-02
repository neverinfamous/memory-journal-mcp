// @ts-nocheck
import fs from 'node:fs';
import path from 'node:path';
import { sanitizeBannerToken } from './ansi.js';
import { hasUnsafeWin32PathSyntax } from './path-safety.js';

export type FragmentKind =
  | 'pure-slash'
  | 'multi-quote'
  | 'escaped-paren'
  | 'slash-paren'
  | 'leading-slash'
  | 'internal-slash'
  | 'internal-close';

export interface FragmentBody {
  matchedType: FragmentKind;
  internalWord: string;
  internalRest: string;
}

export interface FragmentMatch extends FragmentBody {
  endIdx: number;
}

export const WIN_MNT_PREFIX_RE = /^\/mnt\/[a-zA-Z](?:\/|$)/i;
export const MANGLED_QUOTE_LEFT_DELIMS: ReadonlySet<string> = new Set([
  ' ', '\t', '|', '=', ':', ',', ';', '(', '{', '[', '!', '*', '+', '?',
]);
export const REGEX_SINGLE_CHAR_ESCAPES: ReadonlySet<string> = new Set([
  'b', 'B', 'd', 'D', 's', 'S', 'w', 'W', 'n', 'r', 't', 'f', 'v', 'A', 'Z', 'z', 'G', 'K', 'R',
]);

const ROOT_REL_WIN_PATH_RE = /^\\[a-zA-Z0-9_-]+[\\/]/;
const STRIPPED_PATH_ESC_RE = /\\(?:[.*+?^${}()|[\]\\"'`~<>:;!@#%&=,\-_/wWdDsSbBnrtfvxuAZzGKR0-9])/g;
const PATH_QUOTE_META_RE = /[|<>"`']/;
const DRIVE_SLASH_PREFIX_RE = /^[a-zA-Z]:\\/i;
const REL_SLASH_PREFIX_RE = /^\.\.?\\/;
const UNC_OR_DEVICE_PATH_RE = /^\\\\(?:[?.]|[A-Za-z0-9._-]+)\\[^\\*?<>|"]/;

function isUncOrDevicePath(s: string): boolean {
  return s.startsWith('\\\\') && UNC_OR_DEVICE_PATH_RE.test(s);
}
const MULTI_QUOTE_RE = /^([^\\]+)\\(.+)$/;
const INTERNAL_CLOSE_DELIMS: ReadonlySet<string> = new Set([')', '|', ':', ';', ',', '}', ']']);
const HYPHEN_INTERNAL_CLOSE_RE = /^(-[a-zA-Z0-9_-]+)\\([|):;,}\]].*|\\[)\]}|].*)$/;
const MULTI_QUOTE_POST_CLOSE_DELIMS: ReadonlySet<string> = new Set(['|', ',', ';', ':', ' ', '\t', ')', ']', '}']);
const LEADING_QUOTE_CLOSE_DELIMS: ReadonlySet<string> = new Set(['|', ')', ']', '}', ',', ';', ':', ' ', '\t']);
export const LEADING_QUOTE_ESC_CLOSE_CHARS: ReadonlySet<string> = new Set([']', ')', '}', '|']);

/**
 * [INTENT]: Detect a fragment starting with a closing-quote `\` immediately followed either by
 * a separator/closing delimiter (`\|tags:...`, `\ + x`) or by a regex-escaped closing delimiter
 * (`\\]`, `\\)|...`, `\\}`, `\\|`), excluding `escaped-paren` endings (`\|\)`).
 */
function isLeadingClosingQuoteCandidate(next: string): boolean {
  if (next.length < 2 || next.charCodeAt(0) !== 92) return false;
  if (next.endsWith('\\)') && hasOddPrecedingBackslashes(next, next.length - 1)) return false;
  const c1 = next[1];
  if (c1 === undefined) return false;
  if (LEADING_QUOTE_CLOSE_DELIMS.has(c1)) return true;
  if (c1 === '\\' && next.length >= 3) {
    const c2 = next[2];
    return c2 !== undefined && LEADING_QUOTE_ESC_CLOSE_CHARS.has(c2);
  }
  return false;
}

/**
 * [INTENT]: Locate an internal closing-quote backslash inside a token that also ends with `\`,
 * ignoring regex escapes (`\w`, `\(id\)`, `\[a\]`, `\{1,2\}`) so `get_\w+\(id\)\` stays `pure-slash`
 * while `/c\, \0\` and `foo\): \bar\` split at the exact delimiter backslash.
 */
function findInternalMultiQuoteSplit(next: string): FragmentBody | null {
  const limit = next.length - 2;
  let escParenDepth = 0;
  let escBracketDepth = 0;
  let escBraceDepth = 0;
  for (let i = 0; i < limit; i++) {
    if (next.charCodeAt(i) !== 92) continue;
    const ch = next[i + 1];
    if (ch === undefined) break;
    if (ch === '\\') { i++; continue; }
    if (ch === '(') { escParenDepth++; i++; continue; }
    if (ch === '[') { escBracketDepth++; i++; continue; }
    if (ch === '{') { escBraceDepth++; i++; continue; }
    if (i === 0) { i++; continue; }
    const after = next[i + 2];
    const isDirectDelim = ch === '|' || ch === ',' || ch === ';' || ch === ' ' || ch === '\t';
    const isColonDelim = ch === ':' && (after === ' ' || after === '\t' || after === '\\');
    const isPairedClose = (ch === ')' && escParenDepth > 0)
      || (ch === ']' && escBracketDepth > 0)
      || (ch === '}' && escBraceDepth > 0);
    if (isPairedClose) {
      if (ch === ')') escParenDepth--;
      else if (ch === ']') escBracketDepth--;
      else escBraceDepth--;
      i++;
      continue;
    }
    const isUnpairedCloseDelim = (
      (ch === ')' && escParenDepth === 0)
      || (ch === ']' && escBracketDepth === 0)
      || (ch === '}' && escBraceDepth === 0)
    ) && after !== undefined && MULTI_QUOTE_POST_CLOSE_DELIMS.has(after);
    if (isDirectDelim || isColonDelim || isUnpairedCloseDelim) {
      return { matchedType: 'multi-quote', internalWord: next.slice(0, i), internalRest: next.slice(i + 1) };
    }
  }
  return null;
}

function isAsciiLetterCode(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isAsciiWordCode(code: number): boolean {
  return isAsciiLetterCode(code) || (code >= 48 && code <= 57) || code === 95;
}

/**
 * [INTENT]: Distinguish a Windows drive prefix (`C:\dir`) from a JSON/JS colon delimiter (`key:\val\`)
 * so `:` in `MANGLED_QUOTE_LEFT_DELIMS` never rewrites `C:\tmp` into `C:"tmp"`.
 */
export function isWinDriveColonBeforeSlash(str: string, slashIdx: number): boolean {
  if (slashIdx < 2 || str.charCodeAt(slashIdx - 1) !== 58) return false;
  if (!isAsciiLetterCode(str.charCodeAt(slashIdx - 2))) return false;
  return slashIdx === 2 || !isAsciiWordCode(str.charCodeAt(slashIdx - 3));
}

export function endsWithUnescapedBackslash(s: string): boolean {
  if (!s.endsWith('\\')) return false;
  let count = 0;
  for (let j = s.length - 1; j >= 0 && s[j] === '\\'; j--) {
    count++;
  }
  return count % 2 === 1;
}

export function hasOddPrecedingBackslashes(s: string, idx: number, minIdx = 0): boolean {
  let count = 0;
  for (let k = idx - 1; k >= minIdx && s.charCodeAt(k) === 92; k--) count++;
  return count % 2 === 1;
}

function startsWithUnescapedBackslash(s: string): boolean {
  // [INVARIANT]: `\"` is an escaped double-quote fragment (e.g. `\" + name + \"`), never a standalone closing-quote `\`.
  if (!s.startsWith('\\') || s.startsWith('\\\\') || s.startsWith('\\"')) return false;
  // Ignore root-relative Windows directory paths like \Windows\System32 or \Users\
  return !ROOT_REL_WIN_PATH_RE.test(s);
}

function strippedPathSeparators(s: string): string {
  const withoutTrailing = (s.endsWith('\\') || s.endsWith('/')) ? s.slice(0, -1) : s;
  return withoutTrailing.replace(STRIPPED_PATH_ESC_RE, '');
}

function isLeadingSlashNonMnt(s: string): boolean {
  return s.startsWith('/') && !s.startsWith('//') && !WIN_MNT_PREFIX_RE.test(s);
}

function isLeadingSlashTrailingBackslashQuote(s: string): boolean {
  return s.endsWith('\\') && isLeadingSlashNonMnt(s);
}

export function isPathWithTrailingSlash(s: string, getBaseCwd: () => string | null): boolean {
  if (PATH_QUOTE_META_RE.test(s) || s.includes('===') || s.includes('!==')) {
    return false;
  }
  if (DRIVE_SLASH_PREFIX_RE.test(s) || REL_SLASH_PREFIX_RE.test(s) || isUncOrDevicePath(s)) {
    return true;
  }
  if (s.includes('{{') || s.includes('}}')) {
    return false;
  }
  // [INTENT]: Leading '/' with trailing '\' (e.g. `"/c\"` from PowerShell splitting `"'/c'|\"/c\""`)
  // is neither a valid Win32 path nor a POSIX directory path (which uses trailing '/').
  if (isLeadingSlashTrailingBackslashQuote(s)) {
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
    if (baseCwd === null || hasUnsafeWin32PathSyntax(withoutTrailing)) {
      return false;
    }
    try {
      const candidate = path.resolve(baseCwd, withoutTrailing);
      if (hasUnsafeWin32PathSyntax(candidate)) return false;
      return fs.statSync(candidate, { throwIfNoEntry: false })?.isDirectory() === true;
    } catch (err: unknown) {
      const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
      if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'ENAMETOOLONG' && code !== 'EINVAL' && code !== 'EACCES') {
        console.error(`⚠️ Quote healer path probe error: ${sanitizeBannerToken(err instanceof Error ? err.message : String(err))}`);
      }
    }
  }
  return false;
}

/**
 * [INTENT]: Locate an internal closing-quote backslash inside a non-trailing-slash token
 * (`foo\|bar`, `\\^%\|/d /v:off /s /c`, `test\\]`) while skipping escaped backslash pairs (`\\`)
 * and balanced regex-escaped bracket pairs (`\(id\)`, `\[a\]`, `\{1,2\}`) in one linear pass.
 */
function findInternalCloseSplit(next: string): FragmentBody | null {
  if (next.length < 3 || !next.includes('\\') || isUncOrDevicePath(next)) return null;
  let escParenDepth = 0;
  let escBracketDepth = 0;
  let escBraceDepth = 0;
  let charClassStart = -1;
  for (let i = 0; i < next.length - 1; i++) {
    const code = next.charCodeAt(i);
    if (code !== 92) {
      if (charClassStart === -1 && code === 91) {
        charClassStart = i;
      } else if (charClassStart !== -1 && code === 93) {
        const isLeadingClose = i === charClassStart + 1 || (i === charClassStart + 2 && next.charCodeAt(charClassStart + 1) === 94);
        if (!isLeadingClose) charClassStart = -1;
      }
      continue;
    }
    const c1 = next[i + 1];
    if (c1 === undefined) break;
    if (i === 0) {
      if (c1 === '(') escParenDepth++;
      else if (c1 === '[') escBracketDepth++;
      else if (c1 === '{') escBraceDepth++;
      i++;
      continue;
    }
    if (c1 === '\\') {
      const c2 = next[i + 2];
      if (c2 !== undefined && LEADING_QUOTE_ESC_CLOSE_CHARS.has(c2) && !(charClassStart !== -1 && c2 === ']')) {
        return { matchedType: 'internal-close', internalWord: next.slice(0, i), internalRest: next.slice(i + 1) };
      }
      i++;
      continue;
    }
    if (c1 === '(') { escParenDepth++; i++; continue; }
    if (c1 === '[') { escBracketDepth++; i++; continue; }
    if (c1 === '{') { escBraceDepth++; i++; continue; }
    if (c1 === ')' && (escParenDepth > 0 || next[i - 1] === '(')) {
      if (escParenDepth > 0) escParenDepth--;
      i++;
      continue;
    }
    if (c1 === ']' && (escBracketDepth > 0 || next[i - 1] === '[')) {
      if (escBracketDepth > 0) escBracketDepth--;
      i++;
      continue;
    }
    if (c1 === '}' && (escBraceDepth > 0 || next[i - 1] === '{')) {
      if (escBraceDepth > 0) escBraceDepth--;
      i++;
      continue;
    }
    if (INTERNAL_CLOSE_DELIMS.has(c1)) {
      return { matchedType: 'internal-close', internalWord: next.slice(0, i), internalRest: next.slice(i + 1) };
    }
    i++;
  }
  return null;
}

function captureInnerSplit(next: string, matchedType: FragmentKind, pattern: RegExp): FragmentBody | null {
  const matched = next.match(pattern);
  if (matched === null || matched[1] === undefined || matched[2] === undefined) return null;
  return { matchedType, internalWord: matched[1], internalRest: matched[2] };
}

/**
 * [INTENT]: Verify a trailing `\)` is an unpaired closing-quote backslash before `)`
 * (e.g. `func(\"a b\")` -> `world\)`) rather than a regex-escaped literal `\(\)` pair
 * (e.g. `vi\.resetModules\(\)`).
 */
function hasUnpairedTrailingEscapedParen(s: string): boolean {
  if (!s.endsWith('\\)') || !hasOddPrecedingBackslashes(s, s.length - 1)) return false;
  let escParenDepth = 0;
  const limit = s.length - 2;
  for (let i = 0; i < limit; i++) {
    if (s.charCodeAt(i) !== 92) continue;
    const nextCh = s[i + 1];
    if (nextCh === '\\') {
      i++;
      continue;
    }
    if (nextCh === '(') {
      escParenDepth++;
      i++;
      continue;
    }
    if (nextCh === ')') {
      if (escParenDepth > 0) escParenDepth--;
      i++;
      continue;
    }
    i++;
  }
  return escParenDepth === 0;
}

function matchNextFragment(
  next: string,
  checkIsPath: (candidate: string) => boolean,
  currentArgs: readonly string[],
  j: number,
  allowTrailingLookahead: boolean,
  lookaheadState: { exhausted: boolean },
): FragmentBody | null {
  const hasTrailingSlash = endsWithUnescapedBackslash(next);
  if (isLeadingClosingQuoteCandidate(next)) {
    if (!hasTrailingSlash) {
      return { matchedType: 'leading-slash', internalWord: '', internalRest: '' };
    }
    if (allowTrailingLookahead) {
      let hasFollowing = false;
      if (next.length === 3 && next.charCodeAt(2) === 92) {
        const imm = currentArgs[j + 1];
        hasFollowing = imm !== undefined && (imm === '\\' || (isLeadingClosingQuoteCandidate(imm) && !endsWithUnescapedBackslash(imm)));
      // [INVARIANT]: Once trailing lookahead misses, only re-arm immediately before a `-`-prefixed flag token (O(N) bound).
      } else if (!lookaheadState.exhausted || currentArgs[j + 1]?.startsWith('-') === true) {
        hasFollowing = findFragmentEnd(currentArgs, j, checkIsPath, false) !== null;
        if (!hasFollowing) lookaheadState.exhausted = true;
      }
      if (hasFollowing) {
        return { matchedType: 'leading-slash', internalWord: '', internalRest: '' };
      }
    }
  }
  if (hasTrailingSlash && !next.startsWith('-') && (!next.includes('/') || isLeadingSlashTrailingBackslashQuote(next))) {
    const internalSplit = findInternalMultiQuoteSplit(next);
    if (internalSplit !== null && !checkIsPath(next)) return internalSplit;
    if (
      internalSplit === null
      && !DRIVE_SLASH_PREFIX_RE.test(next)
      && !REL_SLASH_PREFIX_RE.test(next)
      && !isUncOrDevicePath(next)
      && !(next.startsWith('\\\\') && next.length >= 3 && LEADING_QUOTE_ESC_CLOSE_CHARS.has(next[2] ?? ''))
      && !strippedPathSeparators(next).includes('\\')
      && !checkIsPath(next)
    ) {
      return { matchedType: 'pure-slash', internalWord: '', internalRest: '' };
    }
    const multi = captureInnerSplit(next, 'multi-quote', MULTI_QUOTE_RE);
    if (multi !== null && !checkIsPath(next)) return multi;
  }
  const internalClose = findInternalCloseSplit(next);
  if (internalClose !== null && (isLeadingSlashNonMnt(internalClose.internalWord) || !checkIsPath(next))) {
    return internalClose;
  }
  if (hasUnpairedTrailingEscapedParen(next)) {
    return { matchedType: 'escaped-paren', internalWord: '', internalRest: '' };
  }
  if (next.endsWith('/)')) {
    return { matchedType: 'slash-paren', internalWord: '', internalRest: '' };
  }
  if (startsWithUnescapedBackslash(next)) {
    return { matchedType: 'leading-slash', internalWord: '', internalRest: '' };
  }
  const slashSpaceIdx = next.indexOf('\\ ');
  if (slashSpaceIdx !== -1) {
    return {
      matchedType: 'internal-slash',
      internalWord: next.slice(0, slashSpaceIdx),
      internalRest: next.slice(slashSpaceIdx + 1),
    };
  }
  return null;
}

function matchHyphenClosingFragment(next: string): FragmentBody | null {
  if (!next.includes('\\')) return null;
  if (endsWithUnescapedBackslash(next) && !next.includes('/') && !strippedPathSeparators(next).includes('\\')) {
    return { matchedType: 'pure-slash', internalWord: '', internalRest: '' };
  }
  return captureInnerSplit(next, 'internal-close', HYPHEN_INTERNAL_CLOSE_RE);
}

export function findFragmentEnd(
  currentArgs: readonly string[],
  start: number,
  checkIsPath: (candidate: string) => boolean,
  allowTrailingLookahead = true,
): FragmentMatch | null {
  const lookaheadState = { exhausted: false };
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
    const matched = matchNextFragment(next, checkIsPath, currentArgs, j, allowTrailingLookahead, lookaheadState);
    if (matched !== null) return { endIdx: j, ...matched };
  }
  return null;
}

function isInlineOpenWordChar(code: number): boolean {
  return (code >= 97 && code <= 122)
    || (code >= 65 && code <= 90)
    || (code >= 48 && code <= 57)
    || code === 95 || code === 46 || code === 42 || code === 45;
}

function isAsciiAlnum(code: number): boolean {
  return (code >= 97 && code <= 122) || (code >= 65 && code <= 90) || (code >= 48 && code <= 57);
}

/**
 * [INTENT]: Detect a trailing unescaped inline quote opening glued to its first word
 * (e.g. `...executeReadQuery(\SELECT` after PowerShell splits multiple SQL strings in `-e`),
 * so `healBackslashFragments` continues reassembling subsequent strings in one linear pass.
 */
export function extractTrailingInlineQuoteOpen(tail: string): { prefix: string; leadWord: string } | null {
  if (tail.length < 2) return null;
  let k = tail.length - 1;
  let hasAlnum = false;
  while (k >= 0 && isInlineOpenWordChar(tail.charCodeAt(k))) {
    if (!hasAlnum && isAsciiAlnum(tail.charCodeAt(k))) hasAlnum = true;
    k--;
  }
  if (!hasAlnum || k < 0 || tail.charCodeAt(k) !== 92 || hasOddPrecedingBackslashes(tail, k)) {
    return null;
  }
  const prevCh = k > 0 ? tail[k - 1] : undefined;
  if (prevCh !== undefined && (!MANGLED_QUOTE_LEFT_DELIMS.has(prevCh) || isWinDriveColonBeforeSlash(tail, k))) {
    return null;
  }
  const leadWord = tail.slice(k + 1);
  if (leadWord.length === 1 && REGEX_SINGLE_CHAR_ESCAPES.has(leadWord)) {
    return null;
  }
  return { prefix: tail.slice(0, k), leadWord };
}
