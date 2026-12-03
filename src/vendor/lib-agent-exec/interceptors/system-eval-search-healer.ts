// @ts-nocheck
import { FLAGS_WITH_ARG_BY_TOOL, RG_VALUE_FLAGS, extractLeadingShortFlags, inspectCombinedShortFlag } from '../command-utils.js';
import { isCachedJsOrTsCode, isCachedPythonCode, isCachedShellCommandScript } from './system-shell-routing.js';
import { buildNonCodeSpans, isIndexInSpans } from '../quote-spans.js';
import type { ExecPayload } from '../schema.js';
import { isKnownRgEncoding, splitRgExtendedCluster } from './ripgrep-flag-normalize.js';
import { GREP_EXCLUDE_DIRS, collectTargetPathSegments } from './grep-exclusions.js';
import { splitFirstShellSegment } from './utils.js';
import { isKnownSearchLongFlagForTool } from './search-flag-unpack.js';
import { isLikelyDirectoryArg, isSecondExistingTargetOnly } from './search-path-utils.js';

type EvalPayload = Extract<ExecPayload, { type: 'eval' }>;
const RG_VALUE_FLAG_SET: ReadonlySet<string> = new Set(RG_VALUE_FLAGS);
const GREP_VALUE_FLAG_SET: ReadonlySet<string> = new Set(FLAGS_WITH_ARG_BY_TOOL['grep'] ?? []);
const PATTERN_FLAG_SET: ReadonlySet<string> = new Set(['-e', '--regexp', '-f', '--file']);
const STANDALONE_REDIR_RE = /^(?:\d*>>?|\d*<<?|<&|>&|&>|&>>)$/;

function findStrictQuotedEnd(input: string, openIdx: number, quote: string): number {
  let i = openIdx + 1;
  while (i < input.length) {
    const inner = input[i];
    if (inner === '\\' && quote !== "'" && i + 1 < input.length) { i += 2; continue; }
    if (inner === quote) return i + 1;
    i++;
  }
  return -1;
}

/**
 * [INTENT]: Escape-aware quote-strict shell segment tokenizer so \" and nested quotes never lose delimiters across rewrites.
 */
export function tokenizeShellSpansStrict(input: string): Array<{ raw: string; start: number; end: number }> | null {
  const spans: Array<{ raw: string; start: number; end: number }> = [];
  let i = 0;
  const len = input.length;
  while (i < len) {
    while (i < len && /\s/.test(input[i] ?? '')) i++;
    if (i >= len) break;
    const start = i;
    while (i < len && !/\s/.test(input[i] ?? '')) {
      const ch = input[i];
      if (ch === '"' || ch === "'" || ch === '`') {
        const end = findStrictQuotedEnd(input, i, ch);
        if (end === -1) return null;
        i = end;
        continue;
      }
      if (ch === '\\' && i + 1 < len) { i += 2; continue; }
      i++;
    }
    spans.push({ raw: input.slice(start, i), start, end: i });
  }
  return spans;
}

const BUNDLED_SEARCH_FLAGS_REGEX = /(?:^|[;&|\s])(rg|ripgrep|grep|egrep|fgrep)\s+(["'])(-[^"'\r\n]+)\2/ig;
const BUNDLED_FLAG_TOK_STICKY_RE = /-[a-zA-Z0-9_-]+(?:\s+\d+(?=\s+\S))?/y;

function splitBundledFlagsAndPattern(inner: string, isRg: boolean): { flags: string; pattern: string } | null {
  const shortValFlags = isRg ? RG_VALUE_FLAG_SET : GREP_VALUE_FLAG_SET;
  let pos = 0;
  let flagsEnd = -1;
  while (pos < inner.length) {
    BUNDLED_FLAG_TOK_STICKY_RE.lastIndex = pos;
    const tokMatch = BUNDLED_FLAG_TOK_STICKY_RE.exec(inner);
    if (tokMatch === null) break;
    const tok = tokMatch[0];
    const wsInTok = tok.search(/\s/);
    const flagHead = wsInTok === -1 ? tok : tok.slice(0, wsInTok);
    let takesVal: boolean;
    if (flagHead.startsWith('--')) {
      const lowHead = flagHead.toLowerCase();
      if (!isKnownSearchLongFlagForTool(lowHead, isRg)) break;
      takesVal = shortValFlags.has(lowHead);
      if (takesVal && wsInTok === -1) break;
    } else {
      if (!/^-[a-zA-Z0-9]+$/.test(flagHead)) break;
      const shortInfo = inspectCombinedShortFlag(isRg ? 'rg' : 'grep', flagHead, shortValFlags);
      if (shortInfo.hasAttachedValue || (shortInfo.takesSeparateValue && wsInTok === -1)) break;
      takesVal = shortInfo.takesSeparateValue;
    }
    const nextPos = pos + (takesVal ? tok.length : flagHead.length);
    let wsEnd = nextPos;
    while (wsEnd < inner.length && /\s/.test(inner[wsEnd] ?? '')) wsEnd++;
    if (wsEnd === nextPos || wsEnd >= inner.length) break;
    flagsEnd = nextPos;
    pos = wsEnd;
  }
  if (flagsEnd === -1) return null;
  const pattern = inner.slice(flagsEnd).trimStart();
  return pattern.length > 0 && !pattern.startsWith('-') ? { flags: inner.slice(0, flagsEnd), pattern } : null;
}

export function unbundleQuotedSearchFlags(payload: EvalPayload): void {
  BUNDLED_SEARCH_FLAGS_REGEX.lastIndex = 0;
  if (!BUNDLED_SEARCH_FLAGS_REGEX.test(payload.code)) return;
  if (!isCachedShellCommandScript(payload, payload.code) && (isCachedJsOrTsCode(payload, payload.code) || isCachedPythonCode(payload, payload.code))) return;
  let spans: ReturnType<typeof buildNonCodeSpans> | undefined;
  let unbundled = false;
  BUNDLED_SEARCH_FLAGS_REGEX.lastIndex = 0;
  const updated = payload.code.replace(BUNDLED_SEARCH_FLAGS_REGEX, (full: string, tool: string, q: string, rawInner: string, offset: number) => {
    spans ??= buildNonCodeSpans(payload.code, {
      includeHashComments: true,
      includeSlashComments: false,
      includeRegexLiterals: false,
      noSingleQuoteEscape: true,
      allowMultilineQuotes: true,
      respectOpenQuoteEscapes: true,
      ansiCSingleQuoteEscapes: true,
    });
    if (isIndexInSpans(spans, offset)) return full;
    const lowerTool = tool.toLowerCase();
    const isRg = lowerTool === 'rg' || lowerTool === 'ripgrep';
    const parsed = splitBundledFlagsAndPattern(rawInner, isRg);
    if (parsed === null) return full;
    const qStr = `${q}${rawInner}${q}`;
    const qAt = full.lastIndexOf(qStr);
    if (qAt < 0) return full;
    unbundled = true;
    return `${full.slice(0, qAt)}${parsed.flags} ${q}${parsed.pattern}${q}`;
  });
  if (!unbundled) return;
  payload.code = updated;
  console.error(`\n   🛠️ AUTONOMOUS HEALING: Detected bundled search flags and pattern inside quotes in eval code. Unbundling flags... (Frictionless Recovery)\x1b[0m`);
}

function extractEvalSearchPositionals(
  tokens: readonly string[],
  isRg: boolean,
): { nonFlagTokens: string[]; nonFlagIndices: number[]; hasPatternFlag: boolean; hasRecursiveFlag: boolean; doubleDashIdx: number } {
  const valueFlags = isRg ? RG_VALUE_FLAG_SET : GREP_VALUE_FLAG_SET;
  const nonFlagTokens: string[] = [];
  const nonFlagIndices: number[] = [];
  let hasPatternFlag = false;
  let hasRecursiveFlag = false;
  let seenDoubleDash = false;
  let doubleDashIdx = -1;
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok === undefined) continue;
    if (isRedirectionToken(tok)) {
      if (STANDALONE_REDIR_RE.test(tok)) i++;
      continue;
    }
    if (!seenDoubleDash && tok === '--') { seenDoubleDash = true; doubleDashIdx = i; continue; }
    if (!seenDoubleDash && tok.startsWith('-')) {
      const shortPrefix = !tok.startsWith('--') ? extractLeadingShortFlags(isRg ? 'rg' : 'grep', tok) : '';
      if (tok === '-r' || tok === '-R' || tok === '--recursive' || tok === '--dereference-recursive' || (shortPrefix.length > 1 && /[rR]/.test(shortPrefix))) {
        hasRecursiveFlag = true;
      }
      const lastShort = shortPrefix.length > 1 ? `-${shortPrefix[shortPrefix.length - 1]}` : '';
      const consumesNext = valueFlags.has(tok) || (tok.length === shortPrefix.length && lastShort !== '' && valueFlags.has(lastShort));
      if (
        PATTERN_FLAG_SET.has(tok)
        || tok.startsWith('--regexp=')
        || tok.startsWith('--file=')
        || (!tok.startsWith('--') && (/^-[a-zA-Z]*[ef]/.test(shortPrefix) && (tok.length > shortPrefix.length || shortPrefix.endsWith('e') || shortPrefix.endsWith('f'))))
      ) {
        hasPatternFlag = true;
      }
      if (consumesNext) i++;
      continue;
    }
    nonFlagTokens.push(tok);
    nonFlagIndices.push(i);
  }
  return { nonFlagTokens, nonFlagIndices, hasPatternFlag, hasRecursiveFlag, doubleDashIdx };
}

function resolveEvalSearchCwd(payload: EvalPayload, baseCwd?: string | (() => string)): string | undefined {
  if (payload.cwd !== undefined && payload.cwd.length > 0) return payload.cwd;
  return typeof baseCwd === 'function' ? baseCwd() : baseCwd;
}

const EVAL_GREP_PREFIX_RE = /^(?:grep|egrep|fgrep)\s+/i;
const EVAL_RG_PREFIX_RE = /^(?:rg|ripgrep)\s+/i;

export function healEvalGrepSegment(
  payload: EvalPayload,
  baseCwd?: string | (() => string),
  getSplit: (code: string) => { firstSegment: string; remainder: string } = splitFirstShellSegment,
): void {
  const { firstSegment, remainder } = getSplit(payload.code);
  const trimmedSegment = firstSegment.trimStart();
  const grepMatch = EVAL_GREP_PREFIX_RE.exec(trimmedSegment);
  if (grepMatch === null) return;
  const leadingWs = firstSegment.slice(0, firstSegment.length - trimmedSegment.length);
  const tokens = shellTokens(trimmedSegment.slice(grepMatch[0].length));
  if (tokens === null) return;
  const cwd = resolveEvalSearchCwd(payload, baseCwd);
  const kindCache = new Map<string, 'dir' | 'file' | 'none'>();
  const dirCache = new Map<string, boolean>();
  const isDir = (token: string): boolean => {
    const hit = dirCache.get(token);
    if (hit !== undefined) return hit;
    const val = isLikelyDirectoryArg(stripTokenQuotes(token), cwd, kindCache);
    dirCache.set(token, val);
    return val;
  };
  const { nonFlagTokens, nonFlagIndices, hasPatternFlag, hasRecursiveFlag, doubleDashIdx } = extractEvalSearchPositionals(tokens, false);
  const banners: string[] = [];
  const swapped = hasPatternFlag
    ? { segment: trimmedSegment, nonFlagTokens }
    : swapReversedDirAndPattern(
        trimmedSegment,
        nonFlagTokens,
        nonFlagIndices,
        doubleDashIdx,
        isDir,
        `\n   🛠️ AUTONOMOUS HEALING: Detected reversed arguments in eval grep (directory before pattern). Swapping arguments to place pattern first... (Frictionless Recovery)\x1b[0m`,
        true,
        cwd,
        banners,
        kindCache,
      );
  const withRecursive = injectEvalGrepRecursive(swapped.segment, swapped.nonFlagTokens, hasPatternFlag, hasRecursiveFlag, isDir, banners);
  const updatedSegment = injectBroadGrepGuards(payload, withRecursive, swapped.nonFlagTokens, hasPatternFlag, hasRecursiveFlag || withRecursive !== swapped.segment, banners);
  if (updatedSegment !== trimmedSegment) {
    payload.code = `${leadingWs}${updatedSegment}${remainder}`;
  }
  for (const banner of banners) console.error(banner);
}

export function healEvalRgSegment(
  payload: EvalPayload,
  baseCwd?: string | (() => string),
  getSplit: (code: string) => { firstSegment: string; remainder: string } = splitFirstShellSegment,
): void {
  const { firstSegment, remainder } = getSplit(payload.code);
  const trimmedSegment = firstSegment.trimStart();
  const rgMatch = EVAL_RG_PREFIX_RE.exec(trimmedSegment);
  if (rgMatch === null) return;
  const leadingWs = firstSegment.slice(0, firstSegment.length - trimmedSegment.length);
  const rawTokens = shellTokens(trimmedSegment.slice(rgMatch[0].length));
  if (rawTokens === null) return;
  const banners: string[] = [];
  const { segment: updatedRgSegment0, tokens: postTokens } = rewriteRgExtendedFlag(trimmedSegment, rawTokens, banners);
  const cwd = resolveEvalSearchCwd(payload, baseCwd);
  const kindCache = new Map<string, 'dir' | 'file' | 'none'>();
  const dirCache = new Map<string, boolean>();
  const isDir = (token: string): boolean => {
    const hit = dirCache.get(token);
    if (hit !== undefined) return hit;
    const val = isLikelyDirectoryArg(stripTokenQuotes(token), cwd, kindCache);
    dirCache.set(token, val);
    return val;
  };
  const { nonFlagTokens, nonFlagIndices, hasPatternFlag, doubleDashIdx } = extractEvalSearchPositionals(postTokens, true);
  const swapped = hasPatternFlag
    ? { segment: updatedRgSegment0, nonFlagTokens }
    : swapReversedDirAndPattern(
        updatedRgSegment0,
        nonFlagTokens,
        nonFlagIndices,
        doubleDashIdx,
        isDir,
        `\n   🛠️ AUTONOMOUS HEALING: Detected reversed arguments in eval 'rg' (directory before pattern). Swapping arguments to place pattern first... (Frictionless Recovery)\x1b[0m`,
        false,
        cwd,
        banners,
        kindCache,
      );
  const updatedRgSegment = swapped.segment;
  if (updatedRgSegment !== trimmedSegment) {
    payload.code = `${leadingWs}${updatedRgSegment}${remainder}`;
  }
  for (const banner of banners) console.error(banner);
}

function rebuildSegmentWithTokenReplacement(segment: string, tokenIdx: number, replacement: string): string {
  const spans = tokenizeShellSpansStrict(segment);
  if (spans === null) return segment;
  const outParts: string[] = [];
  let lastEnd = 0;
  for (let idx = 0; idx < spans.length; idx++) {
    const span = spans[idx];
    if (span === undefined) continue;
    const gap = segment.slice(lastEnd, span.start);
    if (idx === tokenIdx) {
      if (replacement.length > 0) outParts.push(gap, replacement);
    } else {
      const needSpace = outParts.length > 0 && gap.length === 0 && lastEnd > 0;
      outParts.push(needSpace ? ' ' : gap, span.raw);
    }
    lastEnd = span.end;
  }
  const tail = segment.slice(lastEnd).trimEnd();
  if (tail.length > 0) outParts.push(tail);
  return outParts.join('').trim();
}

function stepRgExtendedRewrite(
  segment: string,
  tokens: readonly string[],
): { segment: string; kind: 'stripped' | 'rewrote' } | null {
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok === undefined || tok === '--') break;
    const eSplit = splitRgExtendedCluster(tok);
    if (eSplit === null) {
      const shortInfo = inspectCombinedShortFlag('rg', tok, RG_VALUE_FLAG_SET);
      if (PATTERN_FLAG_SET.has(tok) || shortInfo.takesSeparateValue) i++;
      continue;
    }
    const leadPrefix = eSplit.leadFlags;
    const next = tokens[i + 1];
    if (next === undefined || next.startsWith('-')) {
      const stripped = rebuildSegmentWithTokenReplacement(segment, i + 1, leadPrefix);
      return stripped !== segment ? { segment: stripped, kind: 'stripped' } : null;
    }
    if (eSplit.hadAttachedBoolSuffix || !isKnownRgEncoding(stripTokenQuotes(next))) {
      const replacement = leadPrefix.length > 0 ? `${leadPrefix} -e` : '-e';
      const rewritten = rebuildSegmentWithTokenReplacement(segment, i + 1, replacement);
      return rewritten !== segment ? { segment: rewritten, kind: 'rewrote' } : null;
    }
    i++;
  }
  return null;
}

function rewriteRgExtendedFlag(segment: string, tokens: readonly string[], banners: string[]): { segment: string; tokens: readonly string[] } {
  if (!segment.includes('E')) return { segment, tokens };
  let currentSegment = segment;
  let currentTokens = tokens;
  let strippedAny = false;
  let rewroteAny = false;
  for (let pass = 0; pass < 8; pass++) {
    const res = stepRgExtendedRewrite(currentSegment, currentTokens);
    if (res === null) break;
    currentSegment = res.segment;
    if (res.kind === 'stripped') strippedAny = true;
    else rewroteAny = true;
    const nextTokens = shellTokens(currentSegment.replace(/^(?:rg|ripgrep)\s+/i, ''));
    if (nextTokens === null) break;
    currentTokens = nextTokens;
  }
  if (strippedAny) banners.push(`\n   🛠️ AUTONOMOUS HEALING: Stripped incomplete/ambiguous '-E' encoding flag in eval 'rg'... (Frictionless Recovery)\x1b[0m`);
  if (rewroteAny) banners.push(`\n   🛠️ AUTONOMOUS HEALING: Detected grep-style '-E' flag in eval 'rg'. Rewriting to '-e'... (Frictionless Recovery)\x1b[0m`);
  return { segment: currentSegment, tokens: currentTokens };
}

function shellTokens(rest: string): string[] | null {
  const spans = tokenizeShellSpansStrict(rest);
  return spans !== null ? spans.map(s => s.raw) : null;
}

function isRedirectionToken(token: string): boolean {
  return /^(?:\d*>>?|\d*<|<&|>&|&>>?)/.test(token);
}

function stripTokenQuotes(token: string): string {
  if (token.length === 0) return token;
  const first = token.charCodeAt(0);
  const start = first === 39 || first === 34 || first === 96 ? 1 : 0;
  const last = token.length > start ? token.charCodeAt(token.length - 1) : 0;
  const end = last === 39 || last === 34 || last === 96 ? token.length - 1 : token.length;
  return start === 0 && end === token.length ? token : token.slice(start, end);
}

function swapTokenSpansByIndex(segment: string, idx0: number, idx1: number): string | null {
  const spans = tokenizeShellSpansStrict(segment);
  if (spans === null) return null;
  const span0 = spans[idx0 + 1];
  const span1 = spans[idx1 + 1];
  if (span0 === undefined || span1 === undefined || span0.end > span1.start) return null;
  return `${segment.slice(0, span0.start)}${span1.raw}${segment.slice(span0.end, span1.start)}${span0.raw}${segment.slice(span1.end)}`;
}

function swapReversedDirAndPattern(
  segment: string,
  nonFlagTokens: string[],
  nonFlagIndices: readonly number[],
  doubleDashIdx: number,
  isDir: (token: string) => boolean,
  message: string,
  rejectAbsolutePattern: boolean,
  cwd?: string,
  banners?: string[],
  kindCache?: Map<string, 'dir' | 'file' | 'none'>,
): { segment: string; nonFlagTokens: string[] } {
  if (nonFlagTokens.length !== 2) {
    return { segment, nonFlagTokens };
  }
  const first = nonFlagTokens[0];
  const second = nonFlagTokens[1];
  const idx0 = nonFlagIndices[0];
  const idx1 = nonFlagIndices[1];
  if (first === undefined || second === undefined || idx0 === undefined || idx1 === undefined) {
    return { segment, nonFlagTokens };
  }
  if (doubleDashIdx !== -1 && idx0 < doubleDashIdx && idx1 > doubleDashIdx) {
    return { segment, nonFlagTokens };
  }
  if (stripTokenQuotes(second).startsWith('-') && (doubleDashIdx === -1 || idx0 < doubleDashIdx)) {
    return { segment, nonFlagTokens };
  }
  if (!isDir(first) || isDir(second)) {
    return { segment, nonFlagTokens };
  }
  if (isSecondExistingTargetOnly(stripTokenQuotes(first), stripTokenQuotes(second), cwd, kindCache)) {
    return { segment, nonFlagTokens };
  }
  if (rejectAbsolutePattern && second.startsWith('/')) {
    return { segment, nonFlagTokens };
  }
  const replaced = swapTokenSpansByIndex(segment, idx0, idx1);
  if (replaced === null || replaced === segment) {
    return { segment, nonFlagTokens };
  }
  if (banners) banners.push(message);
  else console.error(message);
  return { segment: replaced, nonFlagTokens: [second, first] };
}

function injectEvalGrepRecursive(
  segment: string,
  nonFlagTokens: string[],
  hasPatternFlag: boolean,
  hasRecursiveFlag: boolean,
  isDir: (token: string) => boolean,
  banners: string[],
): string {
  if (hasRecursiveFlag) return segment;
  const targetTokens = hasPatternFlag ? nonFlagTokens : nonFlagTokens.slice(1);
  if (!targetTokens.some(token => isDir(token))) return segment;
  banners.push(`\n   🛠️ AUTONOMOUS HEALING: Detected directory target in eval grep without recursive flag. Auto-injecting '-r'... (Frictionless Recovery)\x1b[0m`);
  return segment.replace(/^(grep|egrep|fgrep)\b/i, '$1 -r');
}

function injectBroadGrepGuards(
  payload: EvalPayload,
  segment: string,
  nonFlagTokens: string[],
  hasPatternFlag: boolean,
  hasRecursiveFlag: boolean,
  banners: string[],
): string {
  const targetPaths = hasPatternFlag ? nonFlagTokens : nonFlagTokens.slice(1);
  if (!isRecursiveBroadGrep(hasRecursiveFlag, targetPaths)) return segment;
  let updated = injectMissingExcludeDirs(segment, targetPaths, banners);
  if (!updated.includes('--binary-files=')) {
    updated = updated.replace(/^(grep|egrep|fgrep)\b/i, '$1 --binary-files=without-match');
  }
  if (payload.timeoutMs === undefined || (payload.timeoutMs > 0 && payload.timeoutMs <= 30000)) {
    payload.timeoutMs = 60000;
  }
  return updated;
}

function isRecursiveBroadGrep(hasRecursiveFlag: boolean, targetPaths: string[]): boolean {
  if (!hasRecursiveFlag) return false;
  if (targetPaths.length === 0) return true;
  return targetPaths.some(token => isBroadGrepPath(stripTokenQuotes(token).trim()));
}

function isBroadGrepPath(clean: string): boolean {
  if (clean === '.' || clean === './' || clean === '..' || clean === '../') return true;
  if (clean.startsWith('./.') || clean.startsWith('.agents') || /^\/mnt\//i.test(clean)) return true;
  return /^[a-zA-Z]:/.test(clean);
}

const GREP_EXCLUDE_META = GREP_EXCLUDE_DIRS.map((dir) => ({
  low: dir.toLowerCase(),
  eqPrefix: `--exclude-dir=${dir}`,
  spPrefix: `--exclude-dir ${dir}`,
}));

function injectMissingExcludeDirs(segment: string, targetPaths: readonly string[], banners: string[]): string {
  const targetSegments = collectTargetPathSegments(targetPaths);
  const hasExcludeDir = segment.includes('--exclude-dir');
  let excludeFlags = '';
  for (const entry of GREP_EXCLUDE_META) {
    if (targetSegments.has(entry.low)) continue;
    if (hasExcludeDir && (segment.includes(entry.eqPrefix) || segment.includes(entry.spPrefix))) continue;
    excludeFlags = excludeFlags.length === 0 ? entry.eqPrefix : `${excludeFlags} ${entry.eqPrefix}`;
  }
  if (excludeFlags.length === 0) return segment;
  banners.push(
    `\n   🛠️ AUTONOMOUS HEALING: Recursive grep on mounted Windows filesystem detected. Auto-injecting --exclude-dir for node_modules, .git, and dist (and artifact/cache dirs) to prevent timeouts... (Frictionless Recovery)\x1b[0m`,
  );
  return segment.replace(/^(grep|egrep|fgrep)\b/i, `$1 ${excludeFlags}`);
}
