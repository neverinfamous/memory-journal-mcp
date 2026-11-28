// @ts-nocheck
import { RG_VALUE_FLAGS as RG_VALUE_FLAGS_LIST, convertToWindowsPath, extractLeadingShortFlags, inspectCombinedShortFlag } from '../command-utils.js';
import { type ExecutionContext } from './types.js';
import { KNOWN_POSIX_ROOT_DIRS_REGEX, hasBackslashRegexEscape, hasUnambiguousRegexMeta, hasUnmistakableStructuredPathPrefix, hasUriOrNonDriveColon, isGlobPathArg, isLikelyDirectoryArg, isObviousDirectoryArg, isSecondExistingTargetOnly, statPathKindOnDisk } from './search-path-utils.js';

const RG_VALUE_FLAGS = new Set<string>(RG_VALUE_FLAGS_LIST);

function isRgSeparateValueFlag(arg: string): boolean {
  return inspectCombinedShortFlag('rg', arg, RG_VALUE_FLAGS).takesSeparateValue;
}

export const KNOWN_RG_LONG_FLAGS = new Set([
  '--auto-hybrid-regex', '--binary', '--block-buffered', '--byte-offset', '--case-sensitive',
  '--color', '--colors', '--column', '--context-separator', '--count', '--count-matches',
  '--crlf', '--debug', '--dfa-size-limit', '--engine', '--field-context-separator',
  '--field-match-separator', '--files', '--files-with-matches', '--files-without-match',
  '--fixed-strings', '--follow', '--generate', '--heading', '--hidden', '--hostname-bin',
  '--hyperlink-format', '--iglob', '--ignore-case', '--ignore-file-case-insensitive',
  '--include-zero', '--invert-match', '--json', '--line-buffered', '--line-number',
  '--line-regexp', '--max-columns-preview', '--mmap', '--multiline', '--multiline-dotall',
  '--no-auto-hybrid-regex', '--no-binary', '--no-block-buffered', '--no-byte-offset',
  '--no-column', '--no-config', '--no-context-separator', '--no-crlf',
  '--no-encoding', '--no-filename', '--no-fixed-strings', '--no-follow', '--no-heading',
  '--no-hidden', '--no-ignore', '--no-ignore-dot', '--no-ignore-exclude',
  '--no-ignore-files', '--no-ignore-global', '--no-ignore-messages', '--no-ignore-parent',
  '--no-ignore-vcs', '--no-line-buffered', '--no-line-number', '--no-max-columns-preview',
  '--no-messages', '--no-mmap', '--no-multiline', '--no-multiline-dotall', '--no-pcre2',
  '--no-pcre2-unicode', '--no-pre', '--no-require-git', '--no-search-zip', '--no-smart-case',
  '--no-sort-files', '--no-stats', '--no-text', '--no-trim', '--no-unicode', '--null',
  '--null-data', '--one-file-system', '--only-matching', '--passthru', '--path-separator',
  '--pcre2', '--pcre2-unicode', '--pcre2-version', '--pre', '--pre-glob', '--pretty',
  '--quiet', '--regex-size-limit', '--require-git', '--search-zip', '--smart-case',
  '--sort', '--sort-files', '--sortr', '--stats', '--stop-on-nonmatch', '--text',
  '--trace', '--trim', '--type-add', '--type-clear', '--type-list', '--unrestricted',
  '--vimgrep', '--with-filename', '--word-regexp',
]);

const RG_META_FLAGS = new Set(['-h', '--help', '-V', '--version', '--type-list', '--pcre2-version', '--files']);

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

function scanPreDoubleDashFlags(args: readonly string[]): { hasPatternFlag: boolean; hasFiles: boolean; hasGlob: boolean } {
  let hasPatternFlag = false, hasFiles = false, hasGlob = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined || arg === '--') break;
    if (arg === '--files') hasFiles = true;
    const shortInfo = inspectCombinedShortFlag('rg', arg, RG_VALUE_FLAGS);
    if (arg === '-g' || arg === '--glob' || arg === '--iglob' || arg.startsWith('-g=') || arg.startsWith('--glob=') || arg.startsWith('--iglob=') || shortInfo.tailChar === 'g') hasGlob = true;
    if (arg === '-e' || (arg.startsWith('-e') && !arg.startsWith('--')) || arg === '--regexp' || arg.startsWith('--regexp=') || arg === '-f' || (arg.startsWith('-f') && !arg.startsWith('--')) || arg === '--file' || arg.startsWith('--file=') || shortInfo.tailChar === 'e' || shortInfo.tailChar === 'f') {
      hasPatternFlag = true;
    }
    if (shortInfo.takesSeparateValue) i++;
  }
  return { hasPatternFlag, hasFiles, hasGlob };
}

function resolveCtxCwd(ctx: ExecutionContext): string | undefined {
  const raw = ctx.payload.cwd;
  if (raw !== undefined && raw.length > 0) {
    if (process.platform === 'win32') {
      if ((raw.startsWith('/') && !/^\/mnt\/[a-zA-Z](?:\/|$)/i.test(raw)) || raw.startsWith('~')) return ctx.cwd;
      if (/^\/mnt\/[a-zA-Z](?:\/|$)/i.test(raw)) return convertToWindowsPath(raw);
    }
    return raw;
  }
  return ctx.cwd;
}

function isRgHyphenCandidateFlag(arg: string): boolean {
  if (arg.startsWith('--')) {
    if (arg.length <= 2) return false;
    const eqIdx = arg.indexOf('=');
    const baseFlag = (eqIdx === -1 ? arg : arg.slice(0, eqIdx)).toLowerCase();
    return !RG_VALUE_FLAGS.has(baseFlag) && !KNOWN_RG_LONG_FLAGS.has(baseFlag);
  }
  return arg.length > 2 && !RG_VALUE_FLAGS.has(arg) && (RG_SINGLE_HYPHEN_META_RE.test(arg) || RG_SINGLE_HYPHEN_ESC_RE.test(arg));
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
      if (RG_META_FLAGS.has(arg)) hasHelpOrVersion = true;
      if (arg === '--files') hasFiles = true;
      const shortInfo = inspectCombinedShortFlag('rg', arg, RG_VALUE_FLAGS);
      if (arg === '-g' || arg === '--glob' || arg === '--iglob' || arg.startsWith('-g=') || arg.startsWith('--glob=') || arg.startsWith('--iglob=') || shortInfo.tailChar === 'g') hasGlob = true;
      const isSeparateE = arg === '-e' || arg === '--regexp';
      const isFileFlag = arg === '-f' || (arg.startsWith('-f') && !arg.startsWith('--')) || arg === '--file' || arg.startsWith('--file=');
      if (isSeparateE || (arg.startsWith('-e') && !arg.startsWith('--')) || arg.startsWith('--regexp=') || isFileFlag || shortInfo.tailChar === 'e' || shortInfo.tailChar === 'f') {
        hasPatternFlag = true;
        if (isFileFlag || shortInfo.tailChar === 'f') sawFileFlag = true;
      }
      if (!hasNonStandardDashArg && !RG_SHORT_FLAG_RE.test(arg) && !(arg.startsWith('--') && RG_LONG_FLAG_RE.test(arg))) hasNonStandardDashArg = true;
      if (!hasHyphenCandidate && !shortInfo.takesSeparateValue && isRgHyphenCandidateFlag(arg)) hasHyphenCandidate = true;
      if (shortInfo.takesSeparateValue) {
        if ((isSeparateE || (shortInfo.tailChar === 'e' && !isFileFlag)) && firstEValIdx === -1 && i + 1 < args.length) firstEValIdx = i + 1;
        i++;
      }
      continue;
    }
    if (!seenDoubleDash && !hasHyphenCandidate && (arg.startsWith('\\-') || ((arg.startsWith('"') || arg.startsWith("'")) && unquoteArg(arg).startsWith('-')))) hasHyphenCandidate = true;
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
    || /^[a-zA-Z]:[/\\]?/.test(arg)
    || /^\/mnt\/[a-zA-Z](?:\/|$)/.test(arg)
    || KNOWN_POSIX_ROOT_DIRS_REGEX.test(arg);
}

function isConfirmedDirForFiles(arg: string, cwd?: string, kindCache?: Map<string, 'dir' | 'file' | 'none'>): boolean {
  if (!isLikelyDirectoryArg(arg, cwd, kindCache)) return false;
  if (isAnchoredDirectoryArg(arg)) return true;
  const cachedKind = kindCache !== undefined ? cachedStatKind(arg, cwd, kindCache) : statPathKindOnDisk(arg, cwd);
  if (cachedKind !== 'none') return cachedKind === 'dir';
  return statPathKindOnDisk('.', cwd, kindCache) === 'none';
}

function cachedStatKind(arg: string, cwd: string | undefined, kindCache: Map<string, 'dir' | 'file' | 'none'>): 'dir' | 'file' | 'none' {
  return statPathKindOnDisk(arg, cwd, kindCache);
}

function isRipgrepPathLikeWithCache(arg: string, cwd: string | undefined, kindCache?: Map<string, 'dir' | 'file' | 'none'>): boolean {
  if (isGlobPathArg(arg, cwd, kindCache)) return true;
  if (!hasUriOrNonDriveColon(arg) && !/\s/.test(arg)) {
    if (hasUnmistakableStructuredPathPrefix(arg) && !hasUnambiguousRegexMeta(arg.replace(/[+[\]]/g, ''))) return true;
    if (!hasUnambiguousRegexMeta(arg)) {
      const isExplicitRelOrDrive = /^[a-zA-Z]:[/\\]/.test(arg) || /^\.{1,2}[/\\]/.test(arg);
      if ((isExplicitRelOrDrive || !hasBackslashRegexEscape(arg, cwd, kindCache)) && (
        arg === '.' || arg === '..'
        || arg.startsWith('./') || arg.startsWith('../')
        || arg.endsWith('/') || arg.endsWith('\\')
        || /^[a-zA-Z]:/.test(arg)
        || arg.startsWith('/mnt/')
        || (arg.startsWith('/') && arg.slice(1).includes('/'))
        || /\.[a-zA-Z0-9_-]+$/.test(arg)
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

function collectRgPositionalIndices(args: readonly string[]): number[] {
  const indices: number[] = [];
  let seenDoubleDash = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (!seenDoubleDash && arg === '--') { seenDoubleDash = true; continue; }
    if (!seenDoubleDash && isRgSeparateValueFlag(arg)) { i++; continue; }
    if (!seenDoubleDash && arg.startsWith('-')) continue;
    indices.push(i);
  }
  return indices;
}

function swapRipgrepReversedArgs(
  ctx: ExecutionContext,
  hasStdin: boolean,
  hasPatternFlag: boolean,
  hasFiles: boolean,
  positionalArgs: string[],
  kindCache: Map<string, 'dir' | 'file' | 'none'>,
): string[] {
  if (hasStdin || hasPatternFlag || hasFiles || positionalArgs.length !== 2) return positionalArgs;
  const first = positionalArgs[0];
  const second = positionalArgs[1];
  if (first === undefined || second === undefined) return positionalArgs;
  const cwd = resolveCtxCwd(ctx);
  if (isObviousDirectoryArg(second) || !isLikelyDirectoryArg(first, cwd, kindCache) || isLikelyDirectoryArg(second, cwd, kindCache)) return positionalArgs;
  if (isSecondExistingTargetOnly(first, second, cwd, kindCache)) return positionalArgs;
  const posIndices = collectRgPositionalIndices(ctx.args);
  const idx0 = posIndices[0];
  const idx1 = posIndices[1];
  if (idx0 === undefined || idx1 === undefined) return positionalArgs;
  const tmp = ctx.args[idx0];
  const secondVal = ctx.args[idx1];
  if (tmp === undefined || secondVal === undefined) return positionalArgs;
  ctx.args[idx0] = secondVal;
  ctx.args[idx1] = tmp;
  syncCommandArgs(ctx);
  console.error(`\n   🛠️ AUTONOMOUS HEALING: Detected reversed arguments in 'rg' (directory before pattern). Swapping arguments to place pattern first... (Frictionless Recovery)\x1b[0m`);
  return [second, first];
}

function injectRipgrepFilesForGlobs(
  ctx: ExecutionContext, hasStdin: boolean, hasPatternFlag: boolean, hasFiles: boolean, hasGlob: boolean,
  positionalArgs: string[], kindCache: Map<string, 'dir' | 'file' | 'none'>,
): string[] {
  if (hasStdin || hasPatternFlag || hasFiles || !hasGlob) return positionalArgs;
  const cwd = resolveCtxCwd(ctx);
  if (positionalArgs.length === 0) {
    ctx.args.unshift('--files');
    ctx.args.push('.');
    syncCommandArgs(ctx);
    console.error(`\n   🛠️ AUTONOMOUS HEALING: Detected 'rg' with glob flag but no search pattern. Auto-injecting '--files' and '.' to search filenames... (Frictionless Recovery)\x1b[0m`);
    return ['.'];
  }
  const onlyConfirmedDirs = positionalArgs.every((arg) => isConfirmedDirForFiles(arg, cwd, kindCache));
  if (positionalArgs.length === 1 && onlyConfirmedDirs) {
    ctx.args.unshift('--files');
    syncCommandArgs(ctx);
    console.error(`\n   🛠️ AUTONOMOUS HEALING: Detected 'rg' with glob flag and target path but no search pattern. Auto-injecting '--files' to search filenames... (Frictionless Recovery)\x1b[0m`);
    return positionalArgs;
  }
  if (positionalArgs.length >= 2 && onlyConfirmedDirs) {
    ctx.args.unshift('--files');
    syncCommandArgs(ctx);
    console.error(`\n   🛠️ AUTONOMOUS HEALING: Detected 'rg' with glob flag and directory targets but no search pattern. Auto-injecting '--files' to search filenames... (Frictionless Recovery)\x1b[0m`);
  }
  return positionalArgs;
}

function recombineRipgrepPositionalPattern(
  ctx: ExecutionContext, hasPatternFlag: boolean, hasFiles: boolean,
  positionalArgs: string[], kindCache: Map<string, 'dir' | 'file' | 'none'>,
): void {
  if (hasPatternFlag || hasFiles || positionalArgs.length <= 2) return;
  const lastArg = positionalArgs[positionalArgs.length - 1];
  const intermediateArgs = positionalArgs.slice(1, -1);
  const cwd = resolveCtxCwd(ctx);
  if (lastArg === undefined || !isRipgrepPathLikeWithCache(lastArg, cwd, kindCache)) return;
  if (intermediateArgs.some((arg) => isRipgrepPathLikeWithCache(arg, cwd, kindCache))) return;
  const patternParts = positionalArgs.slice(0, -1);
  const candidateIdxs = collectRgPositionalIndices(ctx.args).slice(0, patternParts.length);
  if (candidateIdxs.length !== patternParts.length) return;
  recombineIndexedPattern(ctx, candidateIdxs, patternParts);
}

const RG_SHORT_KV_RE = /^-[a-zA-Z0-9]+=/;
const RG_SHORT_FLAG_RE = /^-[a-zA-Z0-9]+$/;
const RG_LONG_FLAG_RE = /^--[a-zA-Z0-9-]+(?:=|$)/;
const RG_SINGLE_HYPHEN_META_RE = /[|()[\]^$+{}]/;
const RG_SINGLE_HYPHEN_ESC_RE = /\\[bBwWdDsS]/;
const OUTER_QUOTE_WRAP_RE = /^(['"])(.*)\1$/;

function collectNonFlagIndices(args: string[]): number[] {
  const nonFlagIndices: number[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (arg === '--') break;
    if (isRgSeparateValueFlag(arg)) { i++; continue; }
    const shortPrefix = arg.startsWith('-') && !arg.startsWith('--') ? extractLeadingShortFlags('rg', arg) : arg;
    if (RG_SHORT_KV_RE.test(arg) || shortPrefix.length < arg.length || RG_SHORT_FLAG_RE.test(arg) || (arg.startsWith('--') && RG_LONG_FLAG_RE.test(arg))) continue;
    nonFlagIndices.push(i);
  }
  return nonFlagIndices;
}

function recombineIndexedPattern(ctx: ExecutionContext, candidateIdxs: number[], patternParts: string[]): void {
  const combinedPattern = patternParts.join(' ');
  const firstIdx = candidateIdxs[0];
  const removeSet = new Set(candidateIdxs.slice(1));
  ctx.args = ctx.args.map((arg, idx) => (idx === firstIdx ? combinedPattern : arg)).filter((_arg, idx) => !removeSet.has(idx));
  syncCommandArgs(ctx);
  console.error(`\n   🛠️ AUTONOMOUS HEALING: Detected unquoted multi-word search pattern in 'rg'. Recombining into a single pattern... (Frictionless Recovery)\x1b[0m`);
}

function recombineRipgrepNonFlagPattern(
  ctx: ExecutionContext, hasPatternFlag: boolean, hasFiles: boolean, kindCache: Map<string, 'dir' | 'file' | 'none'>,
): void {
  if (hasPatternFlag || hasFiles || ctx.args.length < 3) return;
  const nonFlagIndices = collectNonFlagIndices(ctx.args);
  if (nonFlagIndices.length < 3) return;
  const lastPosIdx = nonFlagIndices[nonFlagIndices.length - 1];
  if (lastPosIdx === undefined) return;
  const lastArg = ctx.args[lastPosIdx];
  const cwd = resolveCtxCwd(ctx);
  if (lastArg === undefined || lastArg.startsWith('-') || !isRipgrepPathLikeWithCache(lastArg, cwd, kindCache)) return;
  const candidateIdxs = nonFlagIndices.slice(0, -1);
  const patternParts = candidateIdxs.map((idx) => ctx.args[idx]);
  const intermediateParts = patternParts.slice(1);
  if (intermediateParts.some((arg) => arg !== undefined && isRipgrepPathLikeWithCache(arg, cwd, kindCache))) return;
  const concreteParts = patternParts.filter((arg): arg is string => arg !== undefined);
  if (concreteParts.length !== patternParts.length) return;
  if (concreteParts[0]?.startsWith('-') === true) return;
  recombineIndexedPattern(ctx, candidateIdxs, concreteParts);
}

function unquoteArg(arg: string): string {
  return arg.replace(OUTER_QUOTE_WRAP_RE, '$2');
}

function listNonFlagArgs(args: string[]): string[] {
  const result: string[] = [];
  for (let idx = 0; idx < args.length; idx++) {
    const arg = args[idx];
    if (arg === undefined) continue;
    if (arg === '--') { result.push(...args.slice(idx + 1)); break; }
    if (isRgSeparateValueFlag(arg)) { idx++; continue; }
    if (!arg.startsWith('-')) result.push(arg);
  }
  return result;
}

function scanForHyphenPatternIndex(args: string[], getAreAllNonFlagPathsOrEmpty: () => boolean): number {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined || arg === '--') break;
    if (arg.startsWith('-') && isRgSeparateValueFlag(arg)) { i++; continue; }
    const unquoted = (arg.startsWith('"') || arg.startsWith("'")) ? unquoteArg(arg) : arg;
    if (unquoted !== arg && unquoted.startsWith('-')) return i;
    const isLong = unquoted.startsWith('--');
    let isUnknownLongFlag = false;
    if (isLong && unquoted.length > 2) {
      const eqIdx = unquoted.indexOf('=');
      const baseFlag = (eqIdx === -1 ? unquoted : unquoted.slice(0, eqIdx)).toLowerCase();
      isUnknownLongFlag = !RG_VALUE_FLAGS.has(baseFlag) && !KNOWN_RG_LONG_FLAGS.has(baseFlag);
    }
    const isSingleHyphenRegex = !isLong && unquoted.startsWith('-') && unquoted.length > 2
      && !RG_VALUE_FLAGS.has(unquoted) && (RG_SINGLE_HYPHEN_META_RE.test(unquoted) || RG_SINGLE_HYPHEN_ESC_RE.test(unquoted));
    if (unquoted.startsWith('\\-') || ((isUnknownLongFlag || isSingleHyphenRegex) && getAreAllNonFlagPathsOrEmpty())) return i;
  }
  return -1;
}

function resolveHyphenCandidate(ctx: ExecutionContext, patternIdx: number, getCache: () => Map<string, 'dir' | 'file' | 'none'>): number {
  const current = patternIdx !== -1 ? ctx.args[patternIdx] : undefined;
  const currentUnquoted = current !== undefined ? unquoteArg(current) : '';
  if (patternIdx !== -1 && currentUnquoted.startsWith('-')) return patternIdx;
  let cachedPathCheck: boolean | undefined;
  const getAreAllNonFlagPathsOrEmpty = (): boolean => {
    if (cachedPathCheck === undefined) {
      const nonFlagArgs = listNonFlagArgs(ctx.args);
      if (nonFlagArgs.length === 0) cachedPathCheck = true;
      else {
        const cwd = resolveCtxCwd(ctx);
        const kindCache = getCache();
        cachedPathCheck = nonFlagArgs.every((arg) => isRipgrepPathLikeWithCache(arg, cwd, kindCache));
      }
    }
    return cachedPathCheck;
  };
  return scanForHyphenPatternIndex(ctx.args, getAreAllNonFlagPathsOrEmpty);
}

function applyRipgrepHyphenSeparator(ctx: ExecutionContext, candidateIdx: number): void {
  if (candidateIdx === -1) return;
  const rawPat = ctx.args[candidateIdx];
  if (rawPat === undefined) return;
  const unquotedPat = unquoteArg(rawPat);
  if (unquotedPat.startsWith('\\-')) ctx.args[candidateIdx] = unquotedPat.slice(1);
  else if (unquotedPat.startsWith('-')) ctx.args[candidateIdx] = unquotedPat;
  else return;
  const hasTrailingFlag = ctx.args.slice(candidateIdx + 1).some(a => a.startsWith('-'));
  const sep = hasTrailingFlag ? '-e' : '--';
  ctx.args.splice(candidateIdx, 0, sep);
  syncCommandArgs(ctx);
  console.error(`\n   🛠️ AUTONOMOUS HEALING: Detected hyphen-prefixed search pattern in 'rg'. Injecting '${sep}' separator to prevent flag parsing errors... (Frictionless Recovery)\x1b[0m`);
}

function healRipgrepHyphenPatterns(
  ctx: ExecutionContext, hasPatternFlag: boolean, hasHelpOrVersion: boolean, hasDoubleDash: boolean, hasHyphenCandidate: boolean, patternIdx: number, getCache: () => Map<string, 'dir' | 'file' | 'none'>,
): void {
  if (hasHelpOrVersion || hasPatternFlag || hasDoubleDash || !hasHyphenCandidate) return;
  applyRipgrepHyphenSeparator(ctx, resolveHyphenCandidate(ctx, patternIdx, getCache));
}

export function healRipgrepPatternShape(
  ctx: ExecutionContext, hasStdin: boolean, flags: RipgrepSearchFlags,
  kindCacheOrGetter?: Map<string, 'dir' | 'file' | 'none'> | (() => Map<string, 'dir' | 'file' | 'none'>),
  state?: { mutated: boolean },
): boolean {
  let localCache: Map<string, 'dir' | 'file' | 'none'> | undefined = typeof kindCacheOrGetter === 'function' ? undefined : kindCacheOrGetter;
  const getCache = (): Map<string, 'dir' | 'file' | 'none'> => (localCache ??= typeof kindCacheOrGetter === 'function' ? kindCacheOrGetter() : new Map<string, 'dir' | 'file' | 'none'>());
  const preSwapFirst = ctx.args[0], preSwapSecond = ctx.args[1];
  const swapped = !hasStdin && !flags.hasPatternFlag && !flags.hasFiles && flags.positionalArgs.length === 2
    ? swapRipgrepReversedArgs(ctx, hasStdin, flags.hasPatternFlag, flags.hasFiles, flags.positionalArgs, getCache())
    : flags.positionalArgs;
  let mutated = ctx.args[0] !== preSwapFirst || ctx.args[1] !== preSwapSecond;
  const preGlobLen = ctx.args.length;
  const positionalArgs = !hasStdin && !flags.hasPatternFlag && !flags.hasFiles && flags.hasGlob
    ? injectRipgrepFilesForGlobs(ctx, hasStdin, flags.hasPatternFlag, flags.hasFiles, flags.hasGlob, swapped, getCache())
    : swapped;
  if (ctx.args.length !== preGlobLen) mutated = true;
  const hasFiles = flags.hasFiles || (ctx.args.length !== preGlobLen && scanPreDoubleDashFlags(ctx.args).hasFiles);
  const preRecombineLen = ctx.args.length;
  if (!flags.hasPatternFlag && !hasFiles && positionalArgs.length > 2) recombineRipgrepPositionalPattern(ctx, flags.hasPatternFlag, hasFiles, positionalArgs, getCache());
  const mayHaveNonStandardDash = !mutated ? flags.hasNonStandardDashArg : ctx.args.some(a => a.startsWith('-') && !RG_SHORT_FLAG_RE.test(a) && !(a.startsWith('--') && RG_LONG_FLAG_RE.test(a)));
  if (ctx.args.length === preRecombineLen && !flags.hasPatternFlag && !hasFiles && ctx.args.length >= 3 && (positionalArgs.length >= 3 || mayHaveNonStandardDash)) {
    recombineRipgrepNonFlagPattern(ctx, flags.hasPatternFlag, hasFiles, getCache());
  }
  if (ctx.args.length !== preRecombineLen) mutated = true;
  const hasHelpOrVersion = flags.hasHelpOrVersion || hasFiles;
  const preHyphenLen = ctx.args.length;
  const postShapeFlags = mutated ? readRipgrepSearchFlags(ctx) : flags;
  healRipgrepHyphenPatterns(ctx, flags.hasPatternFlag, hasHelpOrVersion, postShapeFlags.hasDoubleDash, postShapeFlags.hasHyphenCandidate, postShapeFlags.patternIdx, getCache);
  if (ctx.args.length !== preHyphenLen) mutated = true;
  if (state !== undefined && mutated) state.mutated = true;
  return hasHelpOrVersion;
}
