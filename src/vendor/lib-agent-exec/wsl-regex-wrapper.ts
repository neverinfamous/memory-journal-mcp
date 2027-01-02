// @ts-nocheck
import path from 'node:path';
import { hasBalancedWrappingQuotes } from './regex-healer.js';
import {
  FLAGS_WITH_ARG_SET_BY_TOOL,
  sanitizeWslRegex,
  inspectCombinedShortFlag,
} from './command-utils.js';

const GREP_BASENAMES = new Set(['grep', 'grep.exe']);
const GREP_MATCHER_FLAGS: ReadonlySet<string> = new Set([
  '-E', '--extended-regexp', '-G', '--basic-regexp', '-P', '--perl-regexp', '-F', '--fixed-strings',
]);
const GREP_SHORT_MATCHER_CLUSTER_RE = /^-[0-9a-zA-DH-OQ-Z]*[EGPF][0-9a-zA-Z]*$/;

function countGrepPatternOptions(cmd: string, args: readonly string[]): number {
  const base = path.basename(cmd).toLowerCase().replace(/\.exe$/, '');
  const valueFlags = Object.hasOwn(FLAGS_WITH_ARG_SET_BY_TOOL, base) ? FLAGS_WITH_ARG_SET_BY_TOOL[base] : undefined;
  let count = 0;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    if (a === '-e' || a === '-f' || a === '--regexp' || a === '--file') {
      count += 1;
      i += 1;
      continue;
    }
    if (a.startsWith('--regexp=') || a.startsWith('--file=')) {
      count += 1;
      continue;
    }
    const shortInfo = inspectCombinedShortFlag(base, a, valueFlags);
    if (shortInfo.shortPrefix.length > 1) {
      if (shortInfo.shortPrefix.includes('e') || shortInfo.shortPrefix.includes('f')) {
        count += 1;
      }
      if (shortInfo.takesSeparateValue) i += 1;
      continue;
    }
    if (shortInfo.takesSeparateValue) i += 1;
  }
  return count;
}

export function hasOddTrailingBackslashes(pattern: string): boolean {
  if (!pattern.endsWith('$')) return false;
  let slashes = 0;
  for (let i = pattern.length - 2; i >= 0 && pattern[i] === '\\'; i--) slashes += 1;
  return slashes % 2 === 1;
}

export interface SearchMatcherFlags {
  hasFixedStrings: boolean;
  hasBasicRegexp: boolean;
  hasPcre2: boolean;
  hasAnyExplicitGrepMatcher: boolean;
}

export function scanWslSearchMatcherFlags(cmd: string, args: readonly string[]): SearchMatcherFlags {
  const base = path.basename(cmd).toLowerCase().replace(/\.exe$/, '');
  const valueFlags = Object.hasOwn(FLAGS_WITH_ARG_SET_BY_TOOL, base) ? FLAGS_WITH_ARG_SET_BY_TOOL[base] : undefined;
  let hasFixedStrings = false;
  let hasBasicRegexp = false;
  let hasPcre2 = false;
  let hasAnyExplicitGrepMatcher = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    if (GREP_MATCHER_FLAGS.has(a)) hasAnyExplicitGrepMatcher = true;
    if (a === '-F' || a === '--fixed-strings') hasFixedStrings = true;
    else if (a === '-G' || a === '--basic-regexp') hasBasicRegexp = true;
    else if (a === '-P' || a === '--pcre2' || a === '--perl-regexp') hasPcre2 = true;
    const shortInfo = inspectCombinedShortFlag(base, a, valueFlags);
    const head = shortInfo.shortPrefix;
    if (head.length > 1 && GREP_SHORT_MATCHER_CLUSTER_RE.test(head)) {
      hasAnyExplicitGrepMatcher = true;
      if (head.includes('F')) hasFixedStrings = true;
      if (head.includes('G')) hasBasicRegexp = true;
      if (head.includes('P')) hasPcre2 = true;
    }
    if (shortInfo.takesSeparateValue) i++;
  }
  return { hasFixedStrings, hasBasicRegexp, hasPcre2, hasAnyExplicitGrepMatcher };
}

/**
 * [INTENT]: Switch grep matcher flags to PCRE2 (`-P`) when possible.
 * [SIDE-EFFECT]: Mutates `args` in place; returns `true` only when `-P` was prepended (callers must increment `patternIdx`), not when `-E` was rewritten in place.
 */
export function switchGrepMatcherToPcre2(cmd: string, args: string[]): boolean {
  const base = path.basename(cmd).toLowerCase().replace(/\.exe$/, '');
  const valueFlags = Object.hasOwn(FLAGS_WITH_ARG_SET_BY_TOOL, base) ? FLAGS_WITH_ARG_SET_BY_TOOL[base] : undefined;
  let switched = false;
  let hasPcre2 = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    const shortInfo = inspectCombinedShortFlag(base, a, valueFlags);
    const head = shortInfo.shortPrefix;
    const isShortCluster = head.length > 1 && GREP_SHORT_MATCHER_CLUSTER_RE.test(head);
    if (isShortCluster && head.includes('E') && head.lastIndexOf('E') > head.lastIndexOf('P')) {
      args[i] = head.replaceAll('E', 'P') + a.slice(head.length);
      switched = true;
    } else if (a === '-P' || a === '--perl-regexp' || (isShortCluster && head.includes('P'))) {
      hasPcre2 = true;
    } else if (a === '-E' || a === '--extended-regexp') {
      args[i] = '-P';
      switched = true;
    }
    if (shortInfo.takesSeparateValue) i++;
  }
  if (!switched && !hasPcre2) {
    args.unshift('-P');
    return true;
  }
  return false;
}

const BRE_TO_ERE_META_RE = /[()+?|{]/;
const BRE_TO_ERE_META_SET: ReadonlySet<string> = new Set(['(', ')', '+', '?', '|', '{']);
const BRE_ESCAPED_OP_SET: ReadonlySet<string> = new Set(['(', ')', '+', '?', '|', '{', '}']);

function skipPosixBracketExpr(
  pattern: string,
  i: number,
  missed: { colon: boolean; eq: boolean; dot: boolean },
): number {
  const delim = pattern[i + 1];
  const alreadyMissed = (delim === ':' && missed.colon) || (delim === '=' && missed.eq) || (delim === '.' && missed.dot);
  if (alreadyMissed || (delim !== ':' && delim !== '=' && delim !== '.')) return -1;
  const close = pattern.indexOf(`${delim}]`, i + 2);
  if (close !== -1) return close + 1;
  if (delim === ':') missed.colon = true;
  else if (delim === '=') missed.eq = true;
  else missed.dot = true;
  return -1;
}

function hasBreEscapedOperator(pattern: string): boolean {
  if (!pattern.includes('\\')) return false;
  let escaped = false;
  let charClassStart = -1;
  const missed = { colon: false, eq: false, dot: false };
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === undefined) continue;
    if (escaped) {
      escaped = false;
      if (charClassStart === -1 && BRE_ESCAPED_OP_SET.has(ch)) return true;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (charClassStart === -1 && ch === '[') {
      charClassStart = i;
      missed.colon = false;
      missed.eq = false;
      missed.dot = false;
      continue;
    }
    if (charClassStart !== -1 && ch === '[') {
      const nextIdx = skipPosixBracketExpr(pattern, i, missed);
      if (nextIdx !== -1) i = nextIdx;
      continue;
    }
    if (charClassStart !== -1 && ch === ']') {
      const isLeadingLiteralClose = i === charClassStart + 1
        || (i === charClassStart + 2 && pattern[charClassStart + 1] === '^');
      if (!isLeadingLiteralClose) charClassStart = -1;
    }
  }
  return false;
}

function escapeBreLiteralsForEre(pattern: string): string {
  if (!BRE_TO_ERE_META_RE.test(pattern)) return pattern;
  let out = '';
  let lastCopied = 0;
  let escaped = false;
  let charClassStart = -1;
  const missed = { colon: false, eq: false, dot: false };
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === undefined) continue;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (charClassStart === -1) {
      if (ch === '[') {
        charClassStart = i;
        missed.colon = false;
        missed.eq = false;
        missed.dot = false;
        continue;
      }
      if (BRE_TO_ERE_META_SET.has(ch)) {
        out += pattern.slice(lastCopied, i) + '\\' + ch;
        lastCopied = i + 1;
      }
      continue;
    }
    if (ch === '[') {
      const nextIdx = skipPosixBracketExpr(pattern, i, missed);
      if (nextIdx !== -1) i = nextIdx;
      continue;
    }
    const isLeadingLiteralClose = i === charClassStart + 1
      || (i === charClassStart + 2 && pattern[charClassStart + 1] === '^');
    if (ch === ']' && !isLeadingLiteralClose) charClassStart = -1;
  }
  return lastCopied === 0 ? pattern : out + pattern.slice(lastCopied);
}

// [INTENT]: Run `sanitizeWslRegex` (preserving bare-grep BRE literals until promoted to `-E`/`-P`) and rewrite trailing `$` to `\r?$` for WSL2 CRLF inputs, promoting `grep`/`-E`/`egrep` (or `rg` when `!pcre2`) to `-P` while skipping fixed-string modes, `grep`/`egrep -G`, multi-pattern `grep`/`egrep`, and bare `grep` with BRE-escaped operators.
export function escapeWslRegexLineEndings(localCmd: string, localArgs: string[], patternIdx: number): { cmd: string; args: string[]; mutated: boolean } {
  const base = path.basename(localCmd).toLowerCase();
  if (patternIdx === -1 || base === 'fgrep' || base === 'fgrep.exe') return { cmd: localCmd, args: localArgs, mutated: false };
  const matcherFlags = scanWslSearchMatcherFlags(localCmd, localArgs);
  if (matcherFlags.hasFixedStrings) return { cmd: localCmd, args: localArgs, mutated: false };
  const isGrepBase = GREP_BASENAMES.has(base);
  const isBasicRegexp = matcherFlags.hasBasicRegexp;
  if (isGrepBase && isBasicRegexp) {
    return { cmd: localCmd, args: localArgs, mutated: false };
  }
  const originalPattern = localArgs[patternIdx];
  if (originalPattern === undefined) return { cmd: localCmd, args: localArgs, mutated: false };
  const pcre2 = matcherFlags.hasPcre2;
  const isBareGrep = isGrepBase && !matcherFlags.hasAnyExplicitGrepMatcher;
  const innerPat = originalPattern.slice(1, -1);
  const preserveWrappingQuotes =
    (hasBalancedWrappingQuotes(originalPattern, '"') || hasBalancedWrappingQuotes(originalPattern, "'"))
    && !/\s/.test(innerPat)
    && !innerPat.startsWith('^')
    && !innerPat.endsWith('$');
  let updatedPattern = sanitizeWslRegex(originalPattern, { pcre2, preserveWrappingQuotes, skipLiteralBraces: isBareGrep });
  let nextArgs: string[] | null = null;
  if (updatedPattern !== originalPattern) {
    nextArgs = [...localArgs];
    nextArgs[patternIdx] = updatedPattern;
  }

  let activeIdx = patternIdx;
  let promotedBareGrep = false;
  if (updatedPattern !== originalPattern && isBareGrep && !hasBreEscapedOperator(originalPattern)) {
    nextArgs ??= [...localArgs];
    updatedPattern = escapeBreLiteralsForEre(updatedPattern);
    nextArgs[patternIdx] = updatedPattern;
    nextArgs.unshift('-E');
    activeIdx += 1;
    promotedBareGrep = true;
  }

  updatedPattern = (nextArgs ?? localArgs)[activeIdx] ?? updatedPattern;
  if (!updatedPattern.endsWith('$') || updatedPattern.endsWith('\\r?$') || hasOddTrailingBackslashes(updatedPattern)) {
    return { cmd: localCmd, args: nextArgs ?? localArgs, mutated: nextArgs !== null };
  }

  const isEgrep = base === 'egrep' || base === 'egrep.exe';
  const isGrepOrEgrep = isGrepBase || isEgrep;
  const isRg = base === 'rg' || base === 'rg.exe';
  let resolvedCmd = localCmd;
  if (isGrepOrEgrep) {
    if (isBasicRegexp) return { cmd: localCmd, args: nextArgs ?? localArgs, mutated: nextArgs !== null };
    if (isBareGrep && !promotedBareGrep && hasBreEscapedOperator(updatedPattern)) {
      return { cmd: localCmd, args: nextArgs ?? localArgs, mutated: nextArgs !== null };
    }
    // [INVARIANT]: GNU grep `-P` accepts a single pattern, so multi-pattern (`-e A -e B`, `-ie A -ie B`, or `-f` paired with another `-e`/`-f` option) invocations must not be promoted to PCRE.
    if (countGrepPatternOptions(localCmd, nextArgs ?? localArgs) > 1) {
      return { cmd: localCmd, args: nextArgs ?? localArgs, mutated: nextArgs !== null };
    }
    nextArgs ??= [...localArgs];
    if (switchGrepMatcherToPcre2(localCmd, nextArgs)) {
      activeIdx += 1;
    }
    if (isEgrep) resolvedCmd = 'grep';
  } else if (isRg && !pcre2) {
    // [INVARIANT]: Never rewrite ripgrep `-E` (--encoding) into `-P`; prepend `-P` cleanly instead.
    nextArgs ??= [...localArgs];
    nextArgs.unshift('-P');
    activeIdx += 1;
  }
  const current = (nextArgs ?? localArgs)[activeIdx];
  if (current !== undefined) {
    nextArgs ??= [...localArgs];
    const promoted = isBareGrep && !promotedBareGrep ? escapeBreLiteralsForEre(current) : current;
    nextArgs[activeIdx] = promoted.replace(/\$$/, () => '\\r?$');
  }
  return { cmd: resolvedCmd, args: nextArgs ?? localArgs, mutated: nextArgs !== null };
}
