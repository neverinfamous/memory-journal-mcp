// @ts-nocheck
import { FLAGS_WITH_ARG_BY_TOOL, RG_VALUE_FLAGS, extractLeadingShortFlags, inspectCombinedShortFlag } from '../command-utils.js';
import type { ExecPayload } from '../schema.js';
import { isGrepExtendedBeforeFlag, isKnownRgEncoding, shouldKeepBareRipgrepR, splitRgExtendedCluster } from './ripgrep-flag-normalize.js';
import { GREP_EXCLUDE_DIRS, collectTargetPathSegments } from './grep-exclusions.js';
import { splitFirstShellSegment } from './utils.js';
import { isLikelyDirectoryArg, isSecondExistingTargetOnly } from './search-path-utils.js';
import {
  isRedirectionToken,
  rebuildSegmentWithTokenReplacement,
  shellTokens,
  stripTokenQuotes,
  tokenizeShellSpansStrict,
  unbundleQuotedSearchFlags,
} from './system-eval-search-unbundle.js';
import { ANSI_RESET, ANSI_WARN } from '../ansi.js';

export { shellTokens, tokenizeShellSpansStrict, unbundleQuotedSearchFlags };

type EvalPayload = Extract<ExecPayload, { type: 'eval' }>;
const RG_VALUE_FLAG_SET: ReadonlySet<string> = new Set(RG_VALUE_FLAGS);
const GREP_VALUE_FLAG_SET: ReadonlySet<string> = new Set(FLAGS_WITH_ARG_BY_TOOL['grep'] ?? []);
const PATTERN_FLAG_SET: ReadonlySet<string> = new Set(['-e', '--regexp', '-f', '--file']);
const STANDALONE_REDIR_RE = /^(?:\d*>>?|\d*<<?|<&|>&|&>|&>>)$/;

function skipFlagOperand(tokens: readonly string[], i: number): number {
  const nextTok = tokens[i + 1];
  if (nextTok === undefined) return i;
  if (nextTok.startsWith('#')) return tokens.length;
  return isRedirectionToken(nextTok) ? i + (STANDALONE_REDIR_RE.test(nextTok) ? 2 : 1) : i + 1;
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
    if (tok.startsWith('#')) break;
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
      const consumesNext = !(isRg && isGrepExtendedBeforeFlag(tok, tokens[i + 1]))
        && (valueFlags.has(tok) || (tok.length === shortPrefix.length && lastShort !== '' && valueFlags.has(lastShort)));
      if (
        PATTERN_FLAG_SET.has(tok)
        || (isRg && tok === '--files')
        || tok.startsWith('--regexp=')
        || tok.startsWith('--file=')
        || (!tok.startsWith('--') && (/^-[a-zA-Z]*[ef]/.test(shortPrefix) && (tok.length > shortPrefix.length || shortPrefix.endsWith('e') || shortPrefix.endsWith('f'))))
      ) {
        hasPatternFlag = true;
      }
      if (consumesNext) i = skipFlagOperand(tokens, i);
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

// [SIDE-EFFECT]: Rewrites `payload.code` and bumps `payload.timeoutMs` to 60000 on broad recursive greps when undefined or in (0, 30000] (preserving 0).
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
        `\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Detected reversed arguments in eval grep (directory before pattern). Swapping arguments to place pattern first... (Frictionless Recovery)${ANSI_RESET}`,
        true,
        cwd,
        banners,
        kindCache,
      );
  const withRecursive = injectEvalGrepRecursive(swapped.segment, swapped.nonFlagTokens, hasPatternFlag, hasRecursiveFlag, isDir, banners);
  const updatedSegment = injectBroadGrepGuards(payload, withRecursive, tokens, swapped.nonFlagTokens, hasPatternFlag, hasRecursiveFlag || withRecursive !== swapped.segment, banners);
  if (updatedSegment !== trimmedSegment) {
    payload.code = `${leadingWs}${updatedSegment}${remainder}`;
  }
  for (const banner of banners) console.error(banner);
}

export function healEvalRgSegment(
  payload: EvalPayload,
  baseCwd?: string | (() => string),
  getSplit: (code: string) => { firstSegment: string; remainder: string } = splitFirstShellSegment,
  preTokens?: string[],
): void {
  const { firstSegment, remainder } = getSplit(payload.code);
  const trimmedSegment = firstSegment.trimStart();
  const rgMatch = EVAL_RG_PREFIX_RE.exec(trimmedSegment);
  if (rgMatch === null) return;
  const leadingWs = firstSegment.slice(0, firstSegment.length - trimmedSegment.length);
  const rawTokens = preTokens ?? shellTokens(trimmedSegment.slice(rgMatch[0].length));
  if (rawTokens === null) return;
  const banners: string[] = [];
  const { segment: postRSeg, tokens: postRTokens } = stripEvalRgBareRecursiveFlag(trimmedSegment, rawTokens, banners);
  const { segment: updatedRgSegment0, tokens: postTokens } = rewriteRgExtendedFlag(postRSeg, postRTokens, banners);
  const { nonFlagTokens, nonFlagIndices, hasPatternFlag, doubleDashIdx } = extractEvalSearchPositionals(postTokens, true);
  let swapped: { segment: string; nonFlagTokens: string[] };
  if (hasPatternFlag || nonFlagTokens.length !== 2) {
    swapped = { segment: updatedRgSegment0, nonFlagTokens };
  } else {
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
    swapped = swapReversedDirAndPattern(
      updatedRgSegment0,
      nonFlagTokens,
      nonFlagIndices,
      doubleDashIdx,
      isDir,
      `\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Detected reversed arguments in eval 'rg' (directory before pattern). Swapping arguments to place pattern first... (Frictionless Recovery)${ANSI_RESET}`,
      false,
      cwd,
      banners,
      kindCache,
    );
  }
  const updatedRgSegment = swapped.segment;
  if (updatedRgSegment !== trimmedSegment) {
    payload.code = `${leadingWs}${updatedRgSegment}${remainder}`;
  }
  for (const banner of banners) console.error(banner);
}

function stripEvalRgBareRecursiveFlag(segment: string, tokens: readonly string[], banners: string[]): { segment: string; tokens: readonly string[] } {
  if (!segment.includes('-r')) return { segment, tokens };
  let cachedSummary: { count: number; hasPatternFlag: boolean } | undefined;
  const getSummary = (): { count: number; hasPatternFlag: boolean } => {
    if (cachedSummary === undefined) {
      const p = extractEvalSearchPositionals(tokens, true);
      cachedSummary = { count: p.nonFlagTokens.length, hasPatternFlag: p.hasPatternFlag };
    }
    return cachedSummary;
  };
  const removedIndices: number[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok === undefined || tok === '--' || tok.startsWith('#')) break;
    if (isRedirectionToken(tok)) {
      if (STANDALONE_REDIR_RE.test(tok)) i++;
      continue;
    }
    if (tok === '-r') {
      const rawNext = tokens[i + 1];
      const keep = rawNext !== undefined && !rawNext.startsWith('#') && !isRedirectionToken(rawNext)
        && shouldKeepBareRipgrepR(['-r', stripTokenQuotes(rawNext)], 0, getSummary);
      if (keep) { i++; continue; }
      removedIndices.push(i);
      continue;
    }
    if (
      PATTERN_FLAG_SET.has(tok)
      || (!isGrepExtendedBeforeFlag(tok, tokens[i + 1]) && inspectCombinedShortFlag('rg', tok, RG_VALUE_FLAG_SET).takesSeparateValue)
    ) {
      i = skipFlagOperand(tokens, i);
    }
  }
  if (removedIndices.length === 0) return { segment, tokens };
  let curSeg = segment;
  const removedSet = new Set<number>();
  for (let r = removedIndices.length - 1; r >= 0; r--) {
    const idx = removedIndices[r];
    if (idx === undefined) continue;
    const nextSeg = rebuildSegmentWithTokenReplacement(curSeg, idx + 1, '');
    if (nextSeg === curSeg) continue;
    curSeg = nextSeg;
    removedSet.add(idx);
  }
  if (removedSet.size === 0) return { segment, tokens };
  const curToks = tokens.filter((_, idx) => !removedSet.has(idx));
  banners.push(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Stripped grep-style recursive '-r' flag in eval 'rg' (ripgrep searches recursively by default)... (Frictionless Recovery)${ANSI_RESET}`);
  return { segment: curSeg, tokens: curToks };
}

function stepRgExtendedRewrite(
  segment: string,
  tokens: readonly string[],
): { segment: string; kind: 'stripped' | 'rewrote' } | null {
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok === undefined || tok === '--' || tok.startsWith('#')) break;
    if (isRedirectionToken(tok)) {
      if (STANDALONE_REDIR_RE.test(tok)) i++;
      continue;
    }
    const eSplit = splitRgExtendedCluster(tok);
    if (eSplit === null) {
      if (PATTERN_FLAG_SET.has(tok) || inspectCombinedShortFlag('rg', tok, RG_VALUE_FLAG_SET).takesSeparateValue) {
        i = skipFlagOperand(tokens, i);
      }
      continue;
    }
    const leadPrefix = eSplit.leadFlags;
    const next = tokens[i + 1];
    if (next === undefined || next.startsWith('-') || next.startsWith('#') || isRedirectionToken(next)) {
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
    const nextTokens = shellTokens(currentSegment.replace(EVAL_RG_PREFIX_RE, ''));
    if (nextTokens === null) break;
    currentTokens = nextTokens;
  }
  if (strippedAny) banners.push(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Stripped incomplete/ambiguous '-E' encoding flag in eval 'rg'... (Frictionless Recovery)${ANSI_RESET}`);
  if (rewroteAny) banners.push(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Detected grep-style '-E' flag in eval 'rg'. Rewriting to '-e'... (Frictionless Recovery)${ANSI_RESET}`);
  return { segment: currentSegment, tokens: currentTokens };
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
  cwd: string | undefined,
  banners: string[],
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
  // [INVARIANT]: Never swap a post-`--` operand before `--` (would promote a hyphen-prefixed operand into a live flag).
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
  if (rejectAbsolutePattern && stripTokenQuotes(second).startsWith('/')) {
    return { segment, nonFlagTokens };
  }
  const replaced = swapTokenSpansByIndex(segment, idx0, idx1);
  if (replaced === null || replaced === segment) {
    return { segment, nonFlagTokens };
  }
  banners.push(message);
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
  banners.push(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Detected directory target in eval grep without recursive flag. Auto-injecting '-r'... (Frictionless Recovery)${ANSI_RESET}`);
  return segment.replace(/^(grep|egrep|fgrep)\b/i, '$1 -r');
}

function collectEvalGrepFlags(tokens: readonly string[]): { excludeDirs: Set<string>; hasBinaryFilesFlag: boolean } {
  const excludeDirs = new Set<string>();
  let hasBinaryFilesFlag = false;
  for (let i = 0; i < tokens.length; i++) {
    const raw = tokens[i];
    if (raw === undefined || raw === '--' || raw.startsWith('#')) break;
    if (isRedirectionToken(raw)) {
      if (STANDALONE_REDIR_RE.test(raw)) i++;
      continue;
    }
    const tok = stripTokenQuotes(raw);
    const shortInfo = tok.startsWith('-') && !tok.startsWith('--')
      ? inspectCombinedShortFlag('grep', tok, GREP_VALUE_FLAG_SET)
      : null;
    if (!hasBinaryFilesFlag && shortInfo !== null && shortInfo.shortPrefix.includes('I')) {
      hasBinaryFilesFlag = true;
    }
    if (tok.startsWith('--binary-files=')) { hasBinaryFilesFlag = true; }
    else if (tok === '--binary-files') {
      hasBinaryFilesFlag = true;
      i = skipFlagOperand(tokens, i);
    } else if (tok.startsWith('--exclude-dir=')) { excludeDirs.add(stripTokenQuotes(tok.slice(tok.indexOf('=') + 1)).toLowerCase()); }
    else if (tok === '--exclude-dir') {
      const next = tokens[i + 1];
      if (next === undefined || next.startsWith('#')) break;
      if (isRedirectionToken(next)) {
        i += STANDALONE_REDIR_RE.test(next) ? 2 : 1;
      } else {
        excludeDirs.add(stripTokenQuotes(next).toLowerCase());
        i++;
      }
    } else if (GREP_VALUE_FLAG_SET.has(tok) || shortInfo?.takesSeparateValue === true) {
      i = skipFlagOperand(tokens, i);
    }
  }
  return { excludeDirs, hasBinaryFilesFlag };
}

function injectBroadGrepGuards(
  payload: EvalPayload, segment: string, tokens: readonly string[], nonFlagTokens: string[],
  hasPatternFlag: boolean, hasRecursiveFlag: boolean, banners: string[],
): string {
  const targetPaths = hasPatternFlag ? nonFlagTokens : nonFlagTokens.slice(1);
  if (!isRecursiveBroadGrep(hasRecursiveFlag, targetPaths)) return segment;
  const existing = collectEvalGrepFlags(tokens);
  let updated = injectMissingExcludeDirs(segment, targetPaths, existing.excludeDirs, banners);
  if (!existing.hasBinaryFilesFlag) updated = updated.replace(/^(grep|egrep|fgrep)\b/i, '$1 --binary-files=without-match');
  if (payload.timeoutMs === undefined || (payload.timeoutMs > 0 && payload.timeoutMs <= 30000)) payload.timeoutMs = 60000;
  return updated;
}

function isRecursiveBroadGrep(hasRecursiveFlag: boolean, targetPaths: string[]): boolean {
  if (!hasRecursiveFlag) return false;
  return targetPaths.length === 0 || targetPaths.some(token => isBroadGrepPath(stripTokenQuotes(token).trim()));
}

function isBroadGrepPath(clean: string): boolean {
  return clean === '.' || clean === './' || clean === '..' || clean === '../'
    || clean.startsWith('./.') || clean.startsWith('.agents') || /^\/mnt\//i.test(clean) || /^[a-zA-Z]:/.test(clean);
}

const GREP_EXCLUDE_META = GREP_EXCLUDE_DIRS.map((dir) => ({ dir, low: dir.toLowerCase(), eqPrefix: `--exclude-dir=${dir}` }));

function injectMissingExcludeDirs(segment: string, targetPaths: readonly string[], existingExcludeDirs: ReadonlySet<string>, banners: string[]): string {
  const targetSegments = collectTargetPathSegments(targetPaths);
  const injectedDirs: string[] = [];
  let excludeFlags = '';
  for (const entry of GREP_EXCLUDE_META) {
    if (targetSegments.has(entry.low) || existingExcludeDirs.has(entry.low)) continue;
    injectedDirs.push(entry.dir);
    excludeFlags = excludeFlags.length === 0 ? entry.eqPrefix : `${excludeFlags} ${entry.eqPrefix}`;
  }
  if (excludeFlags.length === 0) return segment;
  const hasMntOrDrive = targetPaths.some((p) => {
    const clean = stripTokenQuotes(p).trim();
    return /^\/mnt\//i.test(clean) || /^[a-zA-Z]:/.test(clean);
  });
  const scopeDesc = hasMntOrDrive ? 'mounted Windows filesystem' : 'broad directory tree';
  banners.push(
    `\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Recursive grep on ${scopeDesc} detected. Auto-injecting --exclude-dir (${injectedDirs.join(', ')}) to prevent timeouts... (Frictionless Recovery)${ANSI_RESET}`,
  );
  return segment.replace(/^(grep|egrep|fgrep)\b/i, `$1 ${excludeFlags}`);
}
