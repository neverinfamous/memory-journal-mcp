// @ts-nocheck
import path from 'node:path';
import { convertToWslPath, extractLeadingShortFlags, FLAGS_WITH_ARG_BY_TOOL, inspectCombinedShortFlag } from '../command-utils.js';
import { hasUnsafeWin32PathSyntax } from '../path-safety.js';
import { emitInterceptBanner } from '../utils.js';
import { injectRecursiveGrepExclusions } from './grep-exclusions.js';
import { unbundleSearchCommandArgs } from './search-flag-unpack.js';
import {
  formatFragmentedSearchPatternError,
  hasBackslashRegexEscape,
  hasFragmentedBackslashPatternParts,
  hasUnambiguousRegexMeta,
  hasUnmistakableStructuredPathPrefix,
  hasUriOrNonDriveColon,
  isGlobPathArg,
  isLikelyDirectoryArg,
  isObviousDirectoryArg,
  isSecondExistingTargetOnly,
  joinRecombinedSearchPatternParts,
  statPathKindOnDisk,
} from './search-path-utils.js';
import { stripExeForWsl } from './system-command-context.js';
import { type ExecutionContext } from './types.js';
import { ANSI_RESET, ANSI_WARN } from '../ansi.js';
import { exitBlockedInterceptor } from './utils.js';

function routeGrepToWsl(ctx: ExecutionContext, hasStdin: boolean): void {
  if (process.platform === 'win32' && ctx.payload.target !== 'wsl2') {
    ctx.payload.target = 'wsl2';
    const msg = hasStdin
      ? `\n   💡 AGENT INTERCEPT: Search command with stdin detected. Switching execution target to WSL2... (Frictionless Recovery)`
      : `\n   💡 AGENT INTERCEPT: '${ctx.cmdBasename}' search command detected. Switching execution target to WSL2... (Frictionless Recovery)`;
    emitInterceptBanner(msg);
  }
  stripExeForWsl(ctx);
}

const DEFAULT_GREP_VALUE_FLAGS: ReadonlySet<string> = new Set(FLAGS_WITH_ARG_BY_TOOL['grep'] ?? []);
const GREP_VALUE_FLAG_MAP = new Map<string, ReadonlySet<string>>([
  ['grep', DEFAULT_GREP_VALUE_FLAGS],
  ['egrep', new Set(FLAGS_WITH_ARG_BY_TOOL['egrep'] ?? DEFAULT_GREP_VALUE_FLAGS)],
  ['fgrep', new Set(FLAGS_WITH_ARG_BY_TOOL['fgrep'] ?? DEFAULT_GREP_VALUE_FLAGS)],
]);

function getGrepValueFlags(cmdBasename: string): { base: string; valueFlags: ReadonlySet<string> } {
  const base = path.basename(cmdBasename).toLowerCase().replace(/\.exe$/, '');
  const valueFlags = GREP_VALUE_FLAG_MAP.get(base) ?? DEFAULT_GREP_VALUE_FLAGS;
  return { base, valueFlags };
}

interface GrepArgScan {
  hasHelpOrVersion: boolean;
  hasPatternFlag: boolean;
  isRecursive: boolean;
  isFixedStrings: boolean;
  positionalArgs: string[];
}

function isGrepPatternFlagToken(
  arg: string,
  shortPrefix: string,
  takesSeparateValue: boolean,
): { isPattern: boolean; consumesNext: boolean } {
  const isPattern =
    arg === '-e' || (arg.startsWith('-e') && !arg.startsWith('--')) ||
    arg === '--regexp' || arg.startsWith('--regexp=') ||
    arg === '-f' || (arg.startsWith('-f') && !arg.startsWith('--')) ||
    arg === '--file' || arg.startsWith('--file=') ||
    (shortPrefix.length > 1 && (shortPrefix.endsWith('e') || shortPrefix.endsWith('f')));
  return { isPattern, consumesNext: takesSeparateValue };
}

function scanGrepArgs(args: readonly string[], cmdBasename: string): GrepArgScan {
  const { base, valueFlags } = getGrepValueFlags(cmdBasename);
  const positionalArgs: string[] = [];
  let hasPatternFlag = false;
  let isRecursive = false;
  let isFixedStrings = base === 'fgrep';
  let seenDoubleDash = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (!seenDoubleDash && arg === '--') { seenDoubleDash = true; continue; }
    if (!seenDoubleDash && arg.startsWith('-')) {
      if (arg === '--help' || arg === '-V' || arg === '--version') {
        return { hasHelpOrVersion: true, hasPatternFlag, isRecursive, isFixedStrings, positionalArgs };
      }
      const shortInfo = inspectCombinedShortFlag(base, arg, valueFlags);
      if (!isFixedStrings && (arg === '-F' || arg === '--fixed-strings' || (shortInfo.shortPrefix.length > 1 && shortInfo.shortPrefix.includes('F')))) {
        isFixedStrings = true;
      }
      if (!isRecursive) {
        if (arg === '-r' || arg === '-R' || arg === '--recursive' || arg === '--dereference-recursive' || arg === '--directories=recurse' || arg === '-d=recurse' || arg === '-drecurse') {
          isRecursive = true;
        } else if ((arg === '-d' || arg === '--directories') && args[i + 1] === 'recurse') {
          isRecursive = true;
        } else if (shortInfo.shortPrefix.length > 1 && (shortInfo.shortPrefix.includes('r') || shortInfo.shortPrefix.includes('R'))) {
          isRecursive = true;
        }
      }
      const pat = isGrepPatternFlagToken(arg, shortInfo.shortPrefix, shortInfo.takesSeparateValue);
      if (pat.isPattern) hasPatternFlag = true;
      if (pat.consumesNext || valueFlags.has(arg)) i++;
      continue;
    }
    positionalArgs.push(arg);
  }
  return { hasHelpOrVersion: false, hasPatternFlag, isRecursive, isFixedStrings, positionalArgs };
}

function collectGrepPositionalIndices(cmdBasename: string, args: readonly string[]): { indices: number[]; doubleDashIdx: number } {
  const { base, valueFlags } = getGrepValueFlags(cmdBasename);
  const indices: number[] = [];
  let seenDoubleDash = false;
  let doubleDashIdx = -1;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (!seenDoubleDash && arg === '--') { seenDoubleDash = true; doubleDashIdx = i; continue; }
    if (!seenDoubleDash && arg.startsWith('-')) {
      const shortPrefix = !arg.startsWith('--') ? extractLeadingShortFlags(base, arg) : '';
      const lastShort = shortPrefix.length > 1 ? `-${shortPrefix[shortPrefix.length - 1]}` : '';
      const isSeparateValue = valueFlags.has(arg) || (arg.length === shortPrefix.length && lastShort !== '' && valueFlags.has(lastShort));
      if (isSeparateValue) i++;
      continue;
    }
    indices.push(i);
  }
  return { indices, doubleDashIdx };
}

function resolveGrepHostCwd(ctx: ExecutionContext): string | undefined {
  return ctx.payload.cwd !== undefined && ctx.payload.cwd.length > 0 ? ctx.payload.cwd : ctx.cwd;
}

function replacePositionalSlice(ctx: ExecutionContext, replaceCount: number, combinedPattern: string): void {
  const posIndices = collectGrepPositionalIndices(ctx.cmdBasename, ctx.args).indices.slice(0, replaceCount);
  const firstIdx = posIndices[0];
  if (firstIdx === undefined) return;
  const removeSet = new Set(posIndices.slice(1));
  ctx.args = ctx.args
    .map((arg, idx) => (idx === firstIdx ? combinedPattern : arg))
    .filter((_arg, idx) => !removeSet.has(idx));
}

function recombineGrepStdinPattern(
  ctx: ExecutionContext,
  hasStdin: boolean,
  hasPatternFlag: boolean,
  isFixedStrings: boolean,
  positionalArgs: string[],
): string[] {
  if (!hasStdin || hasPatternFlag || positionalArgs.length <= 1) return positionalArgs;
  if (hasFragmentedBackslashPatternParts(positionalArgs)) {
    console.error(formatFragmentedSearchPatternError(grepCommandName(ctx)));
    exitBlockedInterceptor(1);
  }
  const combinedPattern = isFixedStrings ? positionalArgs.join(' ') : joinRecombinedSearchPatternParts(positionalArgs);
  replacePositionalSlice(ctx, positionalArgs.length, combinedPattern);
  if (ctx.payload.type === 'command') ctx.payload.args = ctx.args;
  console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Grep with stdin detected multiple positional arguments. Recombining into single pattern to prevent file target misinterpretation... (Frictionless Recovery)${ANSI_RESET}`);
  return [combinedPattern];
}

function isGrepPathLike(arg: string, cwd?: string, kindCache?: Map<string, 'dir' | 'file' | 'none'>): boolean {
  if (isGlobPathArg(arg, cwd, kindCache)) return true;
  if (!hasUriOrNonDriveColon(arg) && !/\s/.test(arg)) {
    if (hasUnmistakableStructuredPathPrefix(arg) && !hasUnambiguousRegexMeta(arg.replace(/[+[\]]/g, ''))) return true;
    if (!hasUnambiguousRegexMeta(arg)) {
      const isExplicitRelOrDrive = /^[a-zA-Z]:[/\\]/.test(arg) || /^\.{1,2}[/\\]/.test(arg);
      if ((isExplicitRelOrDrive || !hasBackslashRegexEscape(arg, cwd, kindCache)) && (
        arg === '.' || arg === '..'
        || arg.includes('/')
        || arg.includes('\\')
        || /^[a-zA-Z]:/.test(arg)
        || /\.[a-zA-Z0-9_-]+$/.test(arg)
      )) {
        return true;
      }
    }
  }
  return statPathKindOnDisk(arg, cwd, kindCache) !== 'none';
}

function recombineGrepMultiwordPattern(
  ctx: ExecutionContext,
  hasStdin: boolean,
  hasPatternFlag: boolean,
  isFixedStrings: boolean,
  positionalArgs: string[],
  kindCache: Map<string, 'dir' | 'file' | 'none'>,
): string[] {
  if (hasStdin || hasPatternFlag || positionalArgs.length <= 2) return positionalArgs;
  const { indices: posIndices, doubleDashIdx } = collectGrepPositionalIndices(ctx.cmdBasename, ctx.args);
  if (doubleDashIdx !== -1 && posIndices.some((idx) => idx < doubleDashIdx) && posIndices.some((idx) => idx > doubleDashIdx)) {
    return positionalArgs;
  }
  const lastArg = positionalArgs[positionalArgs.length - 1];
  const intermediateArgs = positionalArgs.slice(1, -1);
  const cwd = resolveGrepHostCwd(ctx);
  if (lastArg === undefined || !isGrepPathLike(lastArg, cwd, kindCache)) return positionalArgs;
  if (intermediateArgs.some((arg) => isGrepPathLike(arg, cwd, kindCache))) return positionalArgs;
  const patternParts = positionalArgs.slice(0, -1);
  if (hasFragmentedBackslashPatternParts(patternParts)) {
    console.error(formatFragmentedSearchPatternError(grepCommandName(ctx)));
    exitBlockedInterceptor(1);
  }
  const combinedPattern = isFixedStrings ? patternParts.join(' ') : joinRecombinedSearchPatternParts(patternParts);
  replacePositionalSlice(ctx, patternParts.length, combinedPattern);
  if (ctx.payload.type === 'command') ctx.payload.args = ctx.args;
  console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Detected unquoted multi-word search pattern in '${ctx.cmdBasename}'. Recombining into a single pattern... (Frictionless Recovery)${ANSI_RESET}`);
  return collectGrepPositionalIndices(ctx.cmdBasename, ctx.args).indices.map(idx => ctx.args[idx] ?? '');
}

function swapGrepReversedArgs(
  ctx: ExecutionContext,
  hasStdin: boolean,
  hasPatternFlag: boolean,
  positionalArgs: string[],
  kindCache: Map<string, 'dir' | 'file' | 'none'>,
): string[] {
  if (hasStdin || hasPatternFlag || positionalArgs.length !== 2) return positionalArgs;
  const first = positionalArgs[0];
  const second = positionalArgs[1];
  if (first === undefined || second === undefined) return positionalArgs;
  const cwd = resolveGrepHostCwd(ctx);
  if (isObviousDirectoryArg(second) || !isLikelyDirectoryArg(first, cwd, kindCache) || isLikelyDirectoryArg(second, cwd, kindCache)) return positionalArgs;
  if (isSecondExistingTargetOnly(first, second, cwd, kindCache)) return positionalArgs;
  const { indices: posIndices, doubleDashIdx: ddIdx } = collectGrepPositionalIndices(ctx.cmdBasename, ctx.args);
  const idx0 = posIndices[0];
  const idx1 = posIndices[1];
  if (idx0 === undefined || idx1 === undefined) return positionalArgs;
  // [INVARIANT]: Never swap a post-`--` operand before `--` (would promote `-f/etc/passwd` into a live flag).
  if (ddIdx !== -1 && idx0 < ddIdx && idx1 > ddIdx) return positionalArgs;
  const tmp = ctx.args[idx0];
  const secondVal = ctx.args[idx1];
  if (tmp === undefined || secondVal === undefined) return positionalArgs;
  if (secondVal.startsWith('-') && (ddIdx === -1 || idx0 < ddIdx)) return positionalArgs;
  ctx.args[idx0] = secondVal;
  ctx.args[idx1] = tmp;
  if (ctx.payload.type === 'command') ctx.payload.args = ctx.args;
  console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Detected reversed arguments in '${ctx.cmdBasename}' (directory before pattern). Swapping arguments to place pattern first... (Frictionless Recovery)${ANSI_RESET}`);
  return [second, first];
}

function blockEmptyGrep(ctx: ExecutionContext, hasStdin: boolean, hasPatternFlag: boolean, positionalArgs: string[]): void {
  if (positionalArgs.length !== 0 || hasPatternFlag || hasStdin) return;
  console.error(`\n${ANSI_WARN}   💡 AGENT HINT: '${ctx.cmdBasename.replace(/\.exe$/, '')}' called without file arguments and no recursive flag. It will hang indefinitely.\n   🛠️ AUTONOMOUS HEALING: Execution blocked. Fix parameters or use grep_search.${ANSI_RESET}`);
  exitBlockedInterceptor(1);
}

function grepCommandName(ctx: ExecutionContext): string {
  return ctx.cmdBasename.replace(/\.exe$/, '');
}

function injectGrepMissingTarget(ctx: ExecutionContext, isRecursive: boolean): boolean {
  if (!isRecursive) {
    ctx.args.unshift('-r');
    ctx.args.push('.');
    if (ctx.payload.type === 'command') ctx.payload.args = ctx.args;
    console.error(`\n${ANSI_WARN}   💡 AGENT HINT: '${grepCommandName(ctx)}' called without file arguments and no recursive flag.${ANSI_RESET}`);
    console.error(`${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Auto-injecting '-r' and '.' to search current directory recursively... (Frictionless Recovery)${ANSI_RESET}`);
    return true;
  }
  ctx.args.push('.');
  if (ctx.payload.type === 'command') ctx.payload.args = ctx.args;
  emitInterceptBanner(`\n   💡 AGENT INTERCEPT: Recursive '${grepCommandName(ctx)}' missing target directory argument. Auto-appending '.' as target directory... (Frictionless Recovery)`);
  return isRecursive;
}

function ensureGrepRecursiveSearch(
  ctx: ExecutionContext,
  hasStdin: boolean,
  hasPatternFlag: boolean,
  positionalArgs: string[],
  kindCache: Map<string, 'dir' | 'file' | 'none'>,
  isRecursive: boolean,
): boolean {
  if (hasStdin) return isRecursive;
  const targetFileArgs = hasPatternFlag ? positionalArgs : positionalArgs.slice(1);
  if (targetFileArgs.length === 0) return injectGrepMissingTarget(ctx, isRecursive);
  const cwd = resolveGrepHostCwd(ctx);
  if (isRecursive || !targetFileArgs.some((arg) => isLikelyDirectoryArg(arg, cwd, kindCache))) return isRecursive;
  ctx.args.unshift('-r');
  if (ctx.payload.type === 'command') ctx.payload.args = ctx.args;
  console.error(`\n${ANSI_WARN}   💡 AGENT HINT: '${grepCommandName(ctx)}' called with a directory target without recursive flag.${ANSI_RESET}`);
  console.error(`${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Auto-injecting '-r' to search directory recursively... (Frictionless Recovery)${ANSI_RESET}`);
  return true;
}

// [INVARIANT]: Exempts -e/--regexp and the first positional pattern from convertToWslPath while converting -f file values.
function convertGrepPathsForWsl(ctx: ExecutionContext, initialHasPatternFlag = false): void {
  if (ctx.payload.target !== 'wsl2') return;
  let hasConvertible = false;
  for (let i = 0; i < ctx.args.length; i++) {
    const a = ctx.args[i];
    if (a !== undefined && (a.includes(':') || a.includes('\\'))) {
      hasConvertible = true;
      break;
    }
  }
  if (!hasConvertible) return;
  const { base, valueFlags } = getGrepValueFlags(ctx.cmdBasename);
  const exempt = new Set<number>();
  let seenDoubleDash = false;
  let patternSuppliedByFlag = initialHasPatternFlag;
  let ddIdx = -1;
  let foundPattern = false;
  for (let i = 0; i < ctx.args.length; i++) {
    const arg = ctx.args[i];
    if (arg === undefined) continue;
    if (!seenDoubleDash && arg === '--') {
      seenDoubleDash = true;
      ddIdx = i;
      if (foundPattern || patternSuppliedByFlag) break;
      continue;
    }
    if (!seenDoubleDash && arg.startsWith('-')) {
      const shortInfo = inspectCombinedShortFlag(base, arg, valueFlags);
      const isPatternValueFlag = arg === '-e' || arg === '--regexp'
        || (shortInfo.takesSeparateValue && shortInfo.tailChar === 'e');
      const isAttachedShortPattern = shortInfo.hasAttachedValue && shortInfo.tailChar === 'e';
      if (isPatternValueFlag && i + 1 < ctx.args.length) {
        exempt.add(i + 1);
        foundPattern = true;
        i++;
      } else if (shortInfo.takesSeparateValue && i + 1 < ctx.args.length) {
        if (arg === '-f' || arg === '--file' || shortInfo.tailChar === 'f') patternSuppliedByFlag = true;
        i++;
      } else if (isAttachedShortPattern || (arg.startsWith('-e') && arg.length > 2 && !arg.startsWith('--')) || arg.startsWith('--regexp=')) {
        exempt.add(i);
        patternSuppliedByFlag = true;
      } else if (shortInfo.hasAttachedValue && shortInfo.tailChar === 'f' || (arg.startsWith('-f') && arg.length > 2 && !arg.startsWith('--')) || arg.startsWith('--file=')) {
        patternSuppliedByFlag = true;
      }
      continue;
    }
    if (!patternSuppliedByFlag && !foundPattern) {
      exempt.add(i);
      foundPattern = true;
    }
    if (seenDoubleDash) break;
  }
  let out: string[] | null = null;
  for (let i = 0; i < ctx.args.length; i++) {
    const arg = ctx.args[i] ?? '';
    let converted = arg;
    if (!exempt.has(i)) {
      const isPreDd = ddIdx === -1 || i < ddIdx;
      const shortInfo = isPreDd && !arg.startsWith('--') && arg.startsWith('-') && arg.length > 2
        ? inspectCombinedShortFlag(base, arg, valueFlags)
        : null;
      if (shortInfo !== null && shortInfo.hasAttachedValue && shortInfo.tailChar === 'f') {
        const val = arg.slice(shortInfo.shortPrefix.length);
        converted = hasUnsafeWin32PathSyntax(val) ? arg : `${shortInfo.shortPrefix}${convertToWslPath(val)}`;
      } else if (isPreDd && arg.startsWith('--file=')) {
        const val = arg.slice('--file='.length);
        converted = hasUnsafeWin32PathSyntax(val) ? arg : `--file=${convertToWslPath(val)}`;
      } else {
        converted = hasUnsafeWin32PathSyntax(arg) ? arg : convertToWslPath(arg);
      }
    }
    if (converted !== arg && out === null) out = ctx.args.slice(0, i);
    if (out !== null) out.push(converted);
  }
  if (out !== null) {
    ctx.args = out;
    if (ctx.payload.type === 'command') ctx.payload.args = ctx.args;
  }
}

function applyRecursiveGrepGuards(ctx: ExecutionContext, isRecursive: boolean, targetPaths: readonly string[]): void {
  if (!isRecursive) return;
  const syncArgs = (): void => { if (ctx.payload.type === 'command') ctx.payload.args = ctx.args; };
  const { base, valueFlags } = getGrepValueFlags(ctx.cmdBasename);
  let hasSilentFlag = false;
  for (let i = 0; i < ctx.args.length; i++) {
    const a = ctx.args[i];
    if (a === undefined || a === '--') break;
    if (a === '-s' || a === '--no-messages') { hasSilentFlag = true; break; }
    const shortInfo = inspectCombinedShortFlag(base, a, valueFlags);
    if (shortInfo.shortPrefix.length > 1 && shortInfo.shortPrefix.includes('s')) { hasSilentFlag = true; break; }
    if (shortInfo.takesSeparateValue || valueFlags.has(a)) i++;
  }
  const needsSilent = !hasSilentFlag;
  if (needsSilent) {
    ctx.args.unshift('-s');
    syncArgs();
  }
  injectRecursiveGrepExclusions(ctx.args, targetPaths, syncArgs);
  if (ctx.payload.target === 'wsl2' && (ctx.payload.timeoutMs === undefined || (ctx.payload.timeoutMs > 0 && ctx.payload.timeoutMs <= 30000))) {
    ctx.payload.timeoutMs = 60000;
    syncArgs();
    console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Recursive grep on mounted filesystem detected. Auto-extending timeout to 60000ms to prevent premature aborts... (Frictionless Recovery)${ANSI_RESET}`);
  }
}

// [SIDE-EFFECT]: Runs recombine/swap healing before `convertGrepPathsForWsl` and `applyRecursiveGrepGuards`; terminates via `exitBlockedInterceptor(1)` on empty or fragmented-backslash grep invocations.
export function handleGrepInterception(ctx: ExecutionContext, hasStdin: boolean): void {
  const effectiveHasStdin = hasStdin || typeof ctx.payload.stdin === 'string';
  unbundleSearchCommandArgs(ctx);
  routeGrepToWsl(ctx, effectiveHasStdin);
  const scanned = scanGrepArgs(ctx.args, ctx.cmdBasename);
  if (scanned.hasHelpOrVersion) return;
  const { hasPatternFlag, isRecursive: preRecursive, isFixedStrings } = scanned;
  const kindCache = new Map<string, 'dir' | 'file' | 'none'>();
  let positionalArgs = recombineGrepStdinPattern(ctx, effectiveHasStdin, hasPatternFlag, isFixedStrings, scanned.positionalArgs);
  positionalArgs = recombineGrepMultiwordPattern(ctx, effectiveHasStdin, hasPatternFlag, isFixedStrings, positionalArgs, kindCache);
  positionalArgs = swapGrepReversedArgs(ctx, effectiveHasStdin, hasPatternFlag, positionalArgs, kindCache);
  blockEmptyGrep(ctx, effectiveHasStdin, hasPatternFlag, positionalArgs);
  const isRecursive = ensureGrepRecursiveSearch(ctx, effectiveHasStdin, hasPatternFlag, positionalArgs, kindCache, preRecursive);
  convertGrepPathsForWsl(ctx, hasPatternFlag);
  const targetPaths = hasPatternFlag ? positionalArgs : positionalArgs.slice(1);
  applyRecursiveGrepGuards(ctx, !effectiveHasStdin && isRecursive, targetPaths);
}
