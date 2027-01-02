// @ts-nocheck
import { convertToWindowsPath, extractLeadingShortFlags, hasSearchFixedStringsFlag, inspectCombinedShortFlag } from '../command-utils.js';
import { hasContentSearchFlag, stripConflictingRipgrepFilesFlag } from './ripgrep-files-flag.js';
import {
  KNOWN_RG_LONG_FLAGS,
  RG_VALUE_FLAG_SET,
  healRipgrepHyphenPatterns,
  isRgHyphenCandidateFlag,
  unquoteRgArg,
} from './ripgrep-hyphen-heal.js';
import { type ExecutionContext } from './types.js';
import { KNOWN_POSIX_ROOT_DIRS_REGEX, formatFragmentedSearchPatternError, hasBackslashRegexEscape, hasFragmentedBackslashPatternParts, hasUnambiguousRegexMeta, hasUnmistakableStructuredPathPrefix, hasUriOrNonDriveColon, isGlobPathArg, isLikelyDirectoryArg, isObviousDirectoryArg, isSecondExistingTargetOnly, joinRecombinedSearchPatternParts, statPathKindOnDisk } from './search-path-utils.js';
import { ANSI_RESET, ANSI_WARN } from '../ansi.js';
import { exitBlockedInterceptor } from './utils.js';

export { KNOWN_RG_LONG_FLAGS };

const RG_HELP_OR_VERSION_FLAGS = new Set(['-h', '--help', '-V', '--version', '--type-list', '--pcre2-version']);
const RG_SHORT_KV_RE = /^-[a-zA-Z0-9]+=/;
const RG_SHORT_FLAG_RE = /^-[a-zA-Z0-9]+$/;
const RG_LONG_FLAG_RE = /^--[a-zA-Z0-9-]+(?:=|$)/;
const WIN_MNT_CWD_RE = /^\/mnt\/[a-zA-Z](?:\/|$)/i;
const WIN_DRIVE_OPT_SLASH_RE = /^[a-zA-Z]:[/\\]?/;
const WIN_DRIVE_SLASH_RE = /^[a-zA-Z]:[/\\]/;
const WIN_DRIVE_COLON_RE = /^[a-zA-Z]:/;
const REL_DOT_SLASH_RE = /^\.{1,2}[/\\]/;
const PATH_EXT_TAIL_RE = /\.[a-zA-Z0-9_-]+$/;
const WS_CHAR_RE = /\s/;
const STRIP_STRUCTURED_META_RE = /[+[\]]/g;

function isRgSeparateValueFlag(arg: string): boolean {
  const info = inspectCombinedShortFlag('rg', arg, RG_VALUE_FLAG_SET);
  return info.takesSeparateValue && (arg.startsWith('--') || RG_SHORT_FLAG_RE.test(info.shortPrefix));
}

export interface RipgrepSearchFlags {
  hasPatternFlag: boolean;
  hasFiles: boolean;
  hasGlob: boolean;
  hasHelpOrVersion: boolean;
  hasDoubleDash: boolean;
  hasNonStandardDashArg: boolean;
  hasHyphenCandidate: boolean;
  positionalArgs: string[];
  patternIdx: number;
}

function resolveCtxCwd(ctx: ExecutionContext): string | undefined {
  return ctx.payload.cwd !== undefined && ctx.payload.cwd.length > 0 ? ctx.payload.cwd : ctx.cwd;
}

export function readRipgrepSearchFlags(ctx: ExecutionContext): RipgrepSearchFlags {
  const args = ctx.args;
  let hasPatternFlag = false, hasFiles = false, hasGlob = false, hasHelpOrVersion = false, seenDoubleDash = false, hasNonStandardDashArg = false, hasHyphenCandidate = false;
  let firstPositionalIdx = -1, firstEValIdx = -1, sawFileFlag = false;
  const positionalArgs: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (!seenDoubleDash && arg === '--') { seenDoubleDash = true; continue; }
    if (!seenDoubleDash && arg.startsWith('-')) {
      if (RG_HELP_OR_VERSION_FLAGS.has(arg)) hasHelpOrVersion = true;
      if (arg === '--files') hasFiles = true;
      const shortInfo = inspectCombinedShortFlag('rg', arg, RG_VALUE_FLAG_SET);
      const validShortCluster = !arg.startsWith('--') && RG_SHORT_FLAG_RE.test(shortInfo.shortPrefix);
      const shortTailChar = validShortCluster ? shortInfo.tailChar : undefined;
      const shortTakesSeparateValue = shortInfo.takesSeparateValue && (arg.startsWith('--') || validShortCluster);
      if (arg === '-g' || arg === '--glob' || arg === '--iglob' || arg.startsWith('-g=') || arg.startsWith('--glob=') || arg.startsWith('--iglob=') || shortTailChar === 'g') hasGlob = true;
      const isSeparateE = arg === '-e' || arg === '--regexp';
      const isFileFlag = arg === '-f' || (arg.startsWith('-f') && !arg.startsWith('--')) || arg === '--file' || arg.startsWith('--file=');
      if (isSeparateE || (arg.startsWith('-e') && !arg.startsWith('--')) || arg.startsWith('--regexp=') || isFileFlag || shortTailChar === 'e' || shortTailChar === 'f') {
        hasPatternFlag = true;
        if (isFileFlag || shortTailChar === 'f') sawFileFlag = true;
      }
      if (!hasNonStandardDashArg && !(arg.startsWith('--') ? RG_LONG_FLAG_RE.test(arg) : RG_SHORT_FLAG_RE.test(arg))) hasNonStandardDashArg = true;
      if (!hasHyphenCandidate && !shortTakesSeparateValue && isRgHyphenCandidateFlag(arg)) hasHyphenCandidate = true;
      if (shortTakesSeparateValue) {
        if ((isSeparateE || (shortTailChar === 'e' && !isFileFlag)) && firstEValIdx === -1 && i + 1 < args.length) firstEValIdx = i + 1;
        i++;
      }
      continue;
    }
    if (!seenDoubleDash && !hasHyphenCandidate && (arg.startsWith('\\-') || ((arg.startsWith('"') || arg.startsWith("'")) && unquoteRgArg(arg).startsWith('-')))) hasHyphenCandidate = true;
    if (firstPositionalIdx === -1) firstPositionalIdx = i;
    positionalArgs.push(arg);
  }
  const patternIdx = hasFiles ? -1 : (firstEValIdx !== -1 ? firstEValIdx : (sawFileFlag || hasPatternFlag ? -1 : firstPositionalIdx));
  return { positionalArgs, hasPatternFlag, hasFiles, hasGlob, hasHelpOrVersion, hasDoubleDash: seenDoubleDash, hasNonStandardDashArg, hasHyphenCandidate, patternIdx };
}

function isAnchoredDirectoryArg(arg: string): boolean {
  return arg === '.' || arg === '..'
    || arg.startsWith('./') || arg.startsWith('../')
    || arg.startsWith('.\\') || arg.startsWith('..\\')
    || arg.endsWith('/') || arg.endsWith('\\')
    || WIN_DRIVE_OPT_SLASH_RE.test(arg)
    || WIN_MNT_CWD_RE.test(arg)
    || KNOWN_POSIX_ROOT_DIRS_REGEX.test(arg);
}

function isConfirmedDirForFiles(arg: string, cwd?: string, kindCache?: Map<string, 'dir' | 'file' | 'none'>): boolean {
  if (!isLikelyDirectoryArg(arg, cwd, kindCache)) return false;
  if (isAnchoredDirectoryArg(arg)) return true;
  const cachedKind = statPathKindOnDisk(arg, cwd, kindCache);
  if (cachedKind !== 'none') return cachedKind === 'dir';
  // [INVARIANT]: When cwd itself is absent on disk, unanchored likely-dir args fall through as confirmed rather than failing closed.
  return statPathKindOnDisk('.', cwd, kindCache) === 'none';
}

function isRipgrepPathLikeWithCache(arg: string, cwd: string | undefined, kindCache?: Map<string, 'dir' | 'file' | 'none'>): boolean {
  if (isGlobPathArg(arg, cwd, kindCache)) return true;
  if (!hasUriOrNonDriveColon(arg) && !WS_CHAR_RE.test(arg)) {
    if (hasUnmistakableStructuredPathPrefix(arg) && !hasUnambiguousRegexMeta(arg.replace(STRIP_STRUCTURED_META_RE, ''))) return true;
    if (!hasUnambiguousRegexMeta(arg)) {
      const isExplicitRelOrDrive = (arg.includes(':') && WIN_DRIVE_SLASH_RE.test(arg))
        || (arg.charCodeAt(0) === 46 && REL_DOT_SLASH_RE.test(arg));
      if ((isExplicitRelOrDrive || !hasBackslashRegexEscape(arg, cwd, kindCache)) && (
        arg === '.' || arg === '..'
        || arg.startsWith('./') || arg.startsWith('../') || arg.startsWith('.\\') || arg.startsWith('..\\')
        || arg.endsWith('/') || arg.endsWith('\\')
        || WIN_DRIVE_COLON_RE.test(arg)
        || arg.startsWith('/mnt/')
        || (arg.startsWith('/') && arg.indexOf('/', 1) !== -1)
        || PATH_EXT_TAIL_RE.test(arg)
      )) {
        return true;
      }
    }
  }
  return statPathKindOnDisk(arg, cwd, kindCache) !== 'none';
}

export function isRipgrepPathLike(arg: string, cwd?: string): boolean {
  return isRipgrepPathLikeWithCache(arg, cwd);
}

function syncCommandArgs(ctx: ExecutionContext): void {
  if (ctx.payload.type === 'command') {
    ctx.payload.args = [...ctx.args];
  }
}

function collectRgPositionalIndices(args: readonly string[]): { indices: number[]; doubleDashIdx: number } {
  const indices: number[] = [];
  let seenDoubleDash = false;
  let doubleDashIdx = -1;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (!seenDoubleDash && arg === '--') { seenDoubleDash = true; doubleDashIdx = i; continue; }
    if (!seenDoubleDash && isRgSeparateValueFlag(arg)) { i++; continue; }
    if (!seenDoubleDash && arg.startsWith('-')) continue;
    indices.push(i);
  }
  return { indices, doubleDashIdx };
}

function swapRipgrepReversedArgs(
  ctx: ExecutionContext,
  hasStdin: boolean,
  hasPatternFlag: boolean,
  hasFiles: boolean,
  positionalArgs: string[],
  getCache: () => Map<string, 'dir' | 'file' | 'none'>,
): string[] {
  if (hasStdin || hasPatternFlag || hasFiles || positionalArgs.length !== 2) return positionalArgs;
  const first = positionalArgs[0];
  const second = positionalArgs[1];
  if (first === undefined || second === undefined) return positionalArgs;
  if (isObviousDirectoryArg(second)) return positionalArgs;
  const cwd = resolveCtxCwd(ctx);
  const kindCache = getCache();
  if (!isLikelyDirectoryArg(first, cwd, kindCache) || isLikelyDirectoryArg(second, cwd, kindCache)) return positionalArgs;
  if (isSecondExistingTargetOnly(first, second, cwd, kindCache)) return positionalArgs;
  const { indices: posIndices, doubleDashIdx: ddIdx } = collectRgPositionalIndices(ctx.args);
  const idx0 = posIndices[0];
  const idx1 = posIndices[1];
  if (idx0 === undefined || idx1 === undefined) return positionalArgs;
  // [INVARIANT]: Never swap a post-`--` operand before `--` (would promote `--pre=evil` into a live flag).
  if (ddIdx !== -1 && idx0 < ddIdx && idx1 > ddIdx) return positionalArgs;
  const tmp = ctx.args[idx0];
  const secondVal = ctx.args[idx1];
  if (tmp === undefined || secondVal === undefined) return positionalArgs;
  if (secondVal.startsWith('-') && (ddIdx === -1 || idx0 < ddIdx)) return positionalArgs;
  ctx.args[idx0] = secondVal;
  ctx.args[idx1] = tmp;
  syncCommandArgs(ctx);
  console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Detected reversed arguments in 'rg' (directory before pattern). Swapping arguments to place pattern first... (Frictionless Recovery)${ANSI_RESET}`);
  return [second, first];
}

function injectRipgrepFilesForGlobs(
  ctx: ExecutionContext, hasStdin: boolean, hasPatternFlag: boolean, hasFiles: boolean, hasGlob: boolean,
  positionalArgs: string[], getCache: () => Map<string, 'dir' | 'file' | 'none'>,
): string[] {
  if (hasStdin || hasPatternFlag || hasFiles || !hasGlob || hasContentSearchFlag(ctx.args)) return positionalArgs;
  if (positionalArgs.length === 0) {
    ctx.args.unshift('--files');
    ctx.args.push('.');
    syncCommandArgs(ctx);
    console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Detected 'rg' with glob flag but no search pattern. Auto-injecting '--files' and '.' to search filenames... (Frictionless Recovery)${ANSI_RESET}`);
    return ['.'];
  }
  const cwd = resolveCtxCwd(ctx);
  const kindCache = getCache();
  const onlyConfirmedDirs = positionalArgs.every((arg) => isConfirmedDirForFiles(arg, cwd, kindCache));
  if (positionalArgs.length === 1 && onlyConfirmedDirs) {
    ctx.args.unshift('--files');
    syncCommandArgs(ctx);
    console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Detected 'rg' with glob flag and target path but no search pattern. Auto-injecting '--files' to search filenames... (Frictionless Recovery)${ANSI_RESET}`);
    return positionalArgs;
  }
  if (positionalArgs.length >= 2 && onlyConfirmedDirs) {
    ctx.args.unshift('--files');
    syncCommandArgs(ctx);
    console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Detected 'rg' with glob flag and directory targets but no search pattern. Auto-injecting '--files' to search filenames... (Frictionless Recovery)${ANSI_RESET}`);
  }
  return positionalArgs;
}

function recombineRipgrepPositionalPattern(
  ctx: ExecutionContext, hasPatternFlag: boolean, hasFiles: boolean,
  positionalArgs: string[], getCache: () => Map<string, 'dir' | 'file' | 'none'>,
): void {
  if (hasPatternFlag || hasFiles || positionalArgs.length <= 2) return;
  const lastArg = positionalArgs[positionalArgs.length - 1];
  const cwd = resolveCtxCwd(ctx);
  const kindCache = getCache();
  if (lastArg === undefined || !isRipgrepPathLikeWithCache(lastArg, cwd, kindCache)) return;
  for (let i = 1; i < positionalArgs.length - 1; i++) {
    const intermediate = positionalArgs[i];
    if (intermediate !== undefined && isRipgrepPathLikeWithCache(intermediate, cwd, kindCache)) return;
  }
  const patternParts = positionalArgs.slice(0, -1);
  const { indices, doubleDashIdx } = collectRgPositionalIndices(ctx.args);
  const candidateIdxs = indices.slice(0, patternParts.length);
  if (candidateIdxs.length !== patternParts.length) return;
  if (doubleDashIdx !== -1 && (candidateIdxs[0] ?? -1) < doubleDashIdx && (candidateIdxs[candidateIdxs.length - 1] ?? -1) > doubleDashIdx) return;
  recombineIndexedPattern(ctx, candidateIdxs, patternParts);
}

function collectNonFlagIndices(args: readonly string[]): number[] {
  const nonFlagIndices: number[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (arg === '--') break;
    if (isRgSeparateValueFlag(arg)) { i++; continue; }
    const shortPrefix = arg.startsWith('-') && !arg.startsWith('--') ? extractLeadingShortFlags('rg', arg) : arg;
    const isShortWithAttached = arg.startsWith('-') && !arg.startsWith('--') && shortPrefix.length < arg.length && RG_SHORT_FLAG_RE.test(shortPrefix);
    if (RG_SHORT_KV_RE.test(arg) || isShortWithAttached || RG_SHORT_FLAG_RE.test(arg) || (arg.startsWith('--') && RG_LONG_FLAG_RE.test(arg))) continue;
    nonFlagIndices.push(i);
  }
  return nonFlagIndices;
}

// [SIDE-EFFECT]: Mutates ctx.args/ctx.payload.args and exits (exitBlockedInterceptor(1)) on fragmented backslash pattern parts.
function recombineIndexedPattern(ctx: ExecutionContext, candidateIdxs: readonly number[], patternParts: readonly string[]): void {
  if (hasFragmentedBackslashPatternParts(patternParts)) {
    console.error(formatFragmentedSearchPatternError('rg'));
    exitBlockedInterceptor(1);
  }
  const combinedPattern = hasSearchFixedStringsFlag('rg', ctx.args) ? patternParts.join(' ') : joinRecombinedSearchPatternParts(patternParts);
  const firstIdx = candidateIdxs[0];
  const removeSet = new Set(candidateIdxs.slice(1));
  ctx.args = ctx.args.map((arg, idx) => (idx === firstIdx ? combinedPattern : arg)).filter((_arg, idx) => !removeSet.has(idx));
  syncCommandArgs(ctx);
  console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Detected unquoted multi-word search pattern in 'rg'. Recombining into a single pattern... (Frictionless Recovery)${ANSI_RESET}`);
}

function recombineRipgrepNonFlagPattern(
  ctx: ExecutionContext, hasPatternFlag: boolean, hasFiles: boolean, getCache: () => Map<string, 'dir' | 'file' | 'none'>,
): void {
  if (hasPatternFlag || hasFiles || ctx.args.length < 3) return;
  const nonFlagIndices = collectNonFlagIndices(ctx.args);
  if (nonFlagIndices.length < 3) return;
  const lastPosIdx = nonFlagIndices[nonFlagIndices.length - 1];
  const firstPosIdx = nonFlagIndices[0];
  if (lastPosIdx === undefined || firstPosIdx === undefined) return;
  const firstArg = ctx.args[firstPosIdx];
  const lastArg = ctx.args[lastPosIdx];
  if (firstArg === undefined || firstArg.startsWith('-') || lastArg === undefined || lastArg.startsWith('-')) return;
  const cwd = resolveCtxCwd(ctx);
  const kindCache = getCache();
  if (!isRipgrepPathLikeWithCache(lastArg, cwd, kindCache)) return;
  for (let i = 1; i < nonFlagIndices.length - 1; i++) {
    const idx = nonFlagIndices[i];
    const part = idx === undefined ? undefined : ctx.args[idx];
    if (part === undefined || isRipgrepPathLikeWithCache(part, cwd, kindCache)) return;
  }
  const candidateIdxs = nonFlagIndices.slice(0, -1);
  const concreteParts: string[] = [];
  for (const idx of candidateIdxs) {
    const part = ctx.args[idx];
    if (part === undefined) return;
    concreteParts.push(part);
  }
  recombineIndexedPattern(ctx, candidateIdxs, concreteParts);
}

function findFirstExplicitRgRegexpWithPrecedingPositional(args: readonly string[]): number {
  let hasPositionalBeforeE = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined || arg === '--') break;
    if (!arg.startsWith('-')) {
      hasPositionalBeforeE = true;
      continue;
    }
    if (arg === '-e' || arg === '--regexp' || arg.startsWith('--regexp=')) {
      return hasPositionalBeforeE ? i : -1;
    }
    const info = inspectCombinedShortFlag('rg', arg, RG_VALUE_FLAG_SET);
    if (!arg.startsWith('--') && info.tailChar === 'e') {
      return hasPositionalBeforeE ? i : -1;
    }
    if (info.takesSeparateValue) i++;
  }
  return -1;
}

/**
 * [INTENT]: Promote non-existent non-path positional pattern(s) passed BEFORE `-e`/`--regexp`
 * (e.g. `rg -n -F isJsonWhere -e isWhere src/`) to `-e <pattern>` so ripgrep does not treat them
 * as missing paths and `pruneNonExistentMultiTargets` does not silently drop them.
 */
function promoteMixedPositionalPatternBeforeE(
  ctx: ExecutionContext,
  flags: RipgrepSearchFlags,
  getCache: () => Map<string, 'dir' | 'file' | 'none'>,
): boolean {
  if (!flags.hasPatternFlag || flags.hasFiles || flags.hasHelpOrVersion || ctx.payload.target === 'wsl2') return false;
  const firstEIdx = findFirstExplicitRgRegexpWithPrecedingPositional(ctx.args);
  if (firstEIdx <= 0) return false;
  const rawCwd = resolveCtxCwd(ctx);
  if (process.platform === 'win32' && rawCwd !== undefined && ((rawCwd.startsWith('/') && !WIN_MNT_CWD_RE.test(rawCwd)) || rawCwd.startsWith('~'))) {
    return false;
  }
  const hostCwd = rawCwd !== undefined && process.platform === 'win32' && WIN_MNT_CWD_RE.test(rawCwd)
    ? convertToWindowsPath(rawCwd)
    : rawCwd;
  const cache = getCache();
  if (statPathKindOnDisk(hostCwd ?? '.', undefined, cache) === 'none') return false;
  let promoteIndices: Set<number> | undefined;
  for (let i = 0; i < firstEIdx; i++) {
    const arg = ctx.args[i];
    if (arg === undefined) continue;
    if (arg.startsWith('-')) {
      if (isRgSeparateValueFlag(arg)) i++;
      continue;
    }
    if (arg.length === 0 || arg === '~' || arg.startsWith('~/')) continue;
    if (process.platform === 'win32' && arg.startsWith('/') && !WIN_MNT_CWD_RE.test(arg)) continue;
    const hasSep = arg === '.' || arg === '..' || arg.includes('/') || arg.includes('\\') || WIN_DRIVE_COLON_RE.test(arg);
    if ((hasSep || statPathKindOnDisk(arg, hostCwd, cache) !== 'none') && isRipgrepPathLikeWithCache(arg, hostCwd, cache)) continue;
    (promoteIndices ??= new Set<number>()).add(i);
  }
  if (promoteIndices === undefined) return false;
  const nextArgs: string[] = [];
  for (let i = 0; i < ctx.args.length; i++) {
    const arg = ctx.args[i];
    if (arg === undefined) continue;
    if (promoteIndices.has(i)) nextArgs.push('-e');
    nextArgs.push(arg);
  }
  ctx.args = nextArgs;
  syncCommandArgs(ctx);
  console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Detected positional search pattern before '-e'/'--regexp' in 'rg'. Prefixing with '-e' so it is not treated as a file path... (Frictionless Recovery)${ANSI_RESET}`);
  return true;
}

export interface RipgrepPatternShapeState {
  mutated: boolean;
  flags?: RipgrepSearchFlags;
}

// [INTENT]: Ordered multi-pass rewrite pipeline; returns `hasHelpOrVersion || hasFiles` to suppress downstream pattern-mode and `--no-messages` rewrites, and returns early if `promoteMixedPositionalPatternBeforeE` mutates.
export function healRipgrepPatternShape(
  ctx: ExecutionContext, hasStdin: boolean, flags: RipgrepSearchFlags,
  kindCacheOrGetter?: Map<string, 'dir' | 'file' | 'none'> | (() => Map<string, 'dir' | 'file' | 'none'>),
  state?: RipgrepPatternShapeState,
): boolean {
  if (flags.hasHelpOrVersion) return true;
  let localCache: Map<string, 'dir' | 'file' | 'none'> | undefined = typeof kindCacheOrGetter === 'function' ? undefined : kindCacheOrGetter;
  const getCache = (): Map<string, 'dir' | 'file' | 'none'> => (localCache ??= typeof kindCacheOrGetter === 'function' ? kindCacheOrGetter() : new Map<string, 'dir' | 'file' | 'none'>());
  let activeFlags = flags;
  const strippedFiles = stripConflictingRipgrepFilesFlag(ctx, {
    hasPatternFlag: activeFlags.hasPatternFlag,
    hasFiles: activeFlags.hasFiles,
    positionalArgs: activeFlags.positionalArgs,
    rawCwd: resolveCtxCwd(ctx),
    getCache,
    isPathLike: isRipgrepPathLikeWithCache,
    syncArgs: () => syncCommandArgs(ctx),
  });
  if (strippedFiles) activeFlags = readRipgrepSearchFlags(ctx);
  if (promoteMixedPositionalPatternBeforeE(ctx, activeFlags, getCache)) {
    if (state !== undefined) {
      state.mutated = true;
      state.flags = readRipgrepSearchFlags(ctx);
    }
    return activeFlags.hasHelpOrVersion || activeFlags.hasFiles;
  }
  const swapped = !hasStdin && !activeFlags.hasPatternFlag && !activeFlags.hasFiles && activeFlags.positionalArgs.length === 2
    ? swapRipgrepReversedArgs(ctx, hasStdin, activeFlags.hasPatternFlag, activeFlags.hasFiles, activeFlags.positionalArgs, getCache)
    : activeFlags.positionalArgs;
  let mutated = strippedFiles || swapped !== activeFlags.positionalArgs;
  const preGlobLen = ctx.args.length;
  const positionalArgs = !hasStdin && !activeFlags.hasPatternFlag && !activeFlags.hasFiles && activeFlags.hasGlob
    ? injectRipgrepFilesForGlobs(ctx, hasStdin, activeFlags.hasPatternFlag, activeFlags.hasFiles, activeFlags.hasGlob, swapped, getCache)
    : swapped;
  if (ctx.args.length !== preGlobLen) mutated = true;
  const hasFiles = activeFlags.hasFiles || (ctx.args.length !== preGlobLen && ctx.args[0] === '--files');
  const preRecombineLen = ctx.args.length;
  const ddNow = ctx.args.indexOf('--'); const preDdLimit = ddNow === -1 ? ctx.args.length : ddNow;
  const mayHaveNonStandardDash = !mutated ? activeFlags.hasNonStandardDashArg : ctx.args.slice(0, preDdLimit).some(a => a.startsWith('-') && !RG_SHORT_FLAG_RE.test(a) && !(a.startsWith('--') && RG_LONG_FLAG_RE.test(a)));
  const canRecombine = !activeFlags.hasPatternFlag && !hasFiles;
  if (mayHaveNonStandardDash && canRecombine && ctx.args.length >= 3) recombineRipgrepNonFlagPattern(ctx, activeFlags.hasPatternFlag, hasFiles, getCache);
  if (ctx.args.length === preRecombineLen && canRecombine && positionalArgs.length > 2) recombineRipgrepPositionalPattern(ctx, activeFlags.hasPatternFlag, hasFiles, positionalArgs, getCache);
  if (ctx.args.length === preRecombineLen && !mayHaveNonStandardDash && canRecombine && ctx.args.length >= 3 && positionalArgs.length > 2 && activeFlags.hasDoubleDash) recombineRipgrepNonFlagPattern(ctx, activeFlags.hasPatternFlag, hasFiles, getCache);
  if (ctx.args.length !== preRecombineLen) mutated = true;
  const hasHelpOrVersion = activeFlags.hasHelpOrVersion || hasFiles;
  const preHyphenLen = ctx.args.length;
  const postShapeFlags = mutated ? readRipgrepSearchFlags(ctx) : activeFlags;
  let cachedCwd: ReturnType<typeof resolveCtxCwd>;
  let resolvedCwdOnce = false;
  const getCtxCwd = (): ReturnType<typeof resolveCtxCwd> => {
    if (!resolvedCwdOnce) { resolvedCwdOnce = true; cachedCwd = resolveCtxCwd(ctx); }
    return cachedCwd;
  };
  healRipgrepHyphenPatterns(
    ctx,
    activeFlags.hasPatternFlag,
    hasHelpOrVersion,
    postShapeFlags.hasDoubleDash,
    postShapeFlags.hasHyphenCandidate,
    postShapeFlags.patternIdx,
    (arg) => isRipgrepPathLikeWithCache(arg, getCtxCwd(), getCache()),
  );
  const hyphenMutated = ctx.args.length !== preHyphenLen;
  if (hyphenMutated) mutated = true;
  if (state !== undefined && mutated) {
    state.mutated = true;
    state.flags = hyphenMutated ? readRipgrepSearchFlags(ctx) : postShapeFlags;
  }
  return hasHelpOrVersion;
}
