// @ts-nocheck
import { convertToWindowsPath, extractLeadingShortFlags, inspectCombinedShortFlag } from '../command-utils.js';
import { hasUnsafeWin32PathSyntax } from '../path-safety.js';
import { statPathKindOnDisk } from './search-path-utils.js';

const PS_ACTION_PARAM_NAMES = new Set(['-erroraction', '-warningaction', '-informationaction']);
const PS_ACTION_PREFERENCES = new Set(['silentlycontinue', 'ignore', 'continue', 'stop', 'inquire', 'suspend']);
const RG_SPLIT_GLOB_FLAG_KEYS: ReadonlySet<string> = new Set(['-g', '--glob', '--iglob', '--include', '--exclude']);
const RG_SHORT_GLOB_CLUSTER_RE = /^-[A-Za-z]+g$/;
const RG_SPLIT_GLOB_EXT_RE = /^\.[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/;
const RG_MNT_CWD_RE = /^\/mnt\/[a-zA-Z](?:\/|$)/i;
const EMPTY_REJOINED: ReadonlyArray<{ from: string; to: string }> = Object.freeze([]);

function isSplitGlobFlagPrefix(arg: string, eqIdx: number): boolean {
  if (eqIdx < 2 || eqIdx === arg.length - 1 || !arg.startsWith('-') || !arg.endsWith('*')) return false;
  const flagKey = arg.slice(0, eqIdx);
  if (RG_SPLIT_GLOB_FLAG_KEYS.has(flagKey)) return true;
  if (RG_SHORT_GLOB_CLUSTER_RE.test(flagKey)) {
    return extractLeadingShortFlags('rg', flagKey) === flagKey;
  }
  return false;
}

function resolveGlobProbeHostCwd(rawCwd: string | undefined, isWsl2: boolean): string | null | undefined {
  if (rawCwd === undefined || rawCwd.length === 0) return isWsl2 ? null : undefined;
  if (rawCwd.startsWith('~')) return null;
  let resolved = rawCwd;
  if (process.platform === 'win32') {
    if (RG_MNT_CWD_RE.test(rawCwd)) resolved = convertToWindowsPath(rawCwd);
    else if (rawCwd.startsWith('/')) return null;
  }
  return hasUnsafeWin32PathSyntax(resolved) ? null : resolved;
}

/**
 * [INTENT]: Windows PowerShell 5.1 splits unquoted `-g=*.ts` / `-g=!*.test.ts` / `--include=*.ts` at `.`
 * into `["-g=*", ".ts"]`, which otherwise turns `.ts` into the search pattern. Rejoin only when `hostCwd`
 * exists on disk and the suffix matches a bare extension token absent from disk (protecting `.github`/`.env`).
 */
export function rejoinSplitRipgrepGlobFlags(
  args: string[],
  rgValueFlags: ReadonlySet<string>,
  isExtendedBeforeFlag: (arg: string, nextArg: string | undefined) => boolean,
  rawCwd: string | undefined,
  isWsl2: boolean,
  getKindCache?: () => Map<string, 'dir' | 'file' | 'none'>,
): { args: string[]; rejoined: ReadonlyArray<{ from: string; to: string }> } {
  const hostCwd = resolveGlobProbeHostCwd(rawCwd, isWsl2);
  if (hostCwd === null) return { args, rejoined: EMPTY_REJOINED };
  let out: string[] | null = null;
  let rejoined: Array<{ from: string; to: string }> | null = null;
  let localCache: Map<string, 'dir' | 'file' | 'none'> | undefined;
  let hostCwdValid: boolean | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (arg === '--') {
      if (out !== null) out.push(...args.slice(i));
      break;
    }
    const eqIdx = arg.indexOf('=');
    if (arg.startsWith('-') && eqIdx === -1) {
      const info = inspectCombinedShortFlag('rg', arg, rgValueFlags);
      const mayDropBareR = arg === '-r' && args[i + 1]?.startsWith('-') === true;
      if (info.takesSeparateValue && !mayDropBareR && !isExtendedBeforeFlag(arg, args[i + 1]) && i + 1 < args.length) {
        if (out !== null) out.push(arg, args[i + 1] ?? '');
        i++;
        continue;
      }
    }
    const nextArg = args[i + 1];
    if (nextArg !== undefined && eqIdx >= 2 && isSplitGlobFlagPrefix(arg, eqIdx) && RG_SPLIT_GLOB_EXT_RE.test(nextArg)) {
      const cache = getKindCache !== undefined ? getKindCache() : (localCache ??= new Map<string, 'dir' | 'file' | 'none'>());
      if (hostCwdValid === undefined) {
        hostCwdValid = hostCwd === undefined ? true : statPathKindOnDisk(hostCwd, undefined, cache) === 'dir';
      }
      if (hostCwdValid && statPathKindOnDisk(nextArg, hostCwd, cache) === 'none') {
        out ??= args.slice(0, i);
        const merged = `${arg}${nextArg}`;
        out.push(merged);
        (rejoined ??= []).push({ from: `${arg} ${nextArg}`, to: merged });
        i++;
        continue;
      }
    }
    if (out !== null) out.push(arg);
  }
  return { args: out ?? args, rejoined: rejoined ?? EMPTY_REJOINED };
}

function matchPsActionCommonParam(
  args: readonly string[],
  idx: number,
): { paramName: string; prefValue: string; consumeCount: number } | null {
  const arg = args[idx];
  if (arg === undefined || arg.length < 12 || !arg.startsWith('-') || arg.startsWith('--')) return null;
  const lower = arg.toLowerCase();
  const colonIdx = lower.indexOf(':');
  const sepIdx = colonIdx !== -1 ? colonIdx : lower.indexOf('=');
  if (sepIdx !== -1) {
    const paramName = lower.slice(0, sepIdx);
    const prefValue = lower.slice(sepIdx + 1);
    return PS_ACTION_PARAM_NAMES.has(paramName) && PS_ACTION_PREFERENCES.has(prefValue)
      ? { paramName, prefValue, consumeCount: 1 }
      : null;
  }
  if (!PS_ACTION_PARAM_NAMES.has(lower)) return null;
  const next = args[idx + 1];
  if (next === undefined) return null;
  const nextLower = next.toLowerCase();
  return PS_ACTION_PREFERENCES.has(nextLower) ? { paramName: lower, prefValue: nextLower, consumeCount: 2 } : null;
}

export function hasNoMessagesFlagBeforeDoubleDash(args: readonly string[], rgValueFlags: ReadonlySet<string>): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    if (a === '--no-messages') return true;
    if (a.startsWith('-') && inspectCombinedShortFlag('rg', a, rgValueFlags).takesSeparateValue) i++;
  }
  return false;
}

/**
 * [INTENT]: Strip PowerShell common action parameters (`-ErrorAction SilentlyContinue`, etc.) passed to `rg`
 * before ripgrep misparses `-ErrorAction` as `-E rrorAction` (unknown encoding) and inject `--no-messages`
 * when `-ErrorAction` requested `SilentlyContinue` or `Ignore`.
 */
export function stripRipgrepPsCommonParams(
  args: string[],
  rgValueFlags: ReadonlySet<string>,
  isSplitRgExtendedCluster: (arg: string) => boolean,
): { args: string[]; stripped: boolean; injectedNoMessages: boolean } {
  let cleaned: string[] | null = null;
  let silenceMessages = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (arg === '--') {
      if (cleaned !== null) cleaned.push(...args.slice(i));
      break;
    }
    const psMatch = matchPsActionCommonParam(args, i);
    if (psMatch !== null) {
      cleaned ??= args.slice(0, i);
      if (psMatch.paramName === '-erroraction' && (psMatch.prefValue === 'silentlycontinue' || psMatch.prefValue === 'ignore')) {
        silenceMessages = true;
      }
      if (psMatch.consumeCount === 2) i++;
      continue;
    }
    if (arg.startsWith('-')) {
      const info = inspectCombinedShortFlag('rg', arg, rgValueFlags);
      const nextIsPsParam = i + 1 < args.length && matchPsActionCommonParam(args, i + 1) !== null;
      const mayDropFlagValue = arg === '-r' || (arg.includes('E') && isSplitRgExtendedCluster(arg));
      if (info.takesSeparateValue && i + 1 < args.length && !(mayDropFlagValue && nextIsPsParam)) {
        cleaned?.push(arg, args[i + 1] ?? '');
        i++;
        continue;
      }
    }
    cleaned?.push(arg);
  }
  if (cleaned === null) return { args, stripped: false, injectedNoMessages: false };
  let injectedNoMessages = false;
  if (silenceMessages && !hasNoMessagesFlagBeforeDoubleDash(cleaned, rgValueFlags)) {
    cleaned.unshift('--no-messages');
    injectedNoMessages = true;
  }
  return { args: cleaned, stripped: true, injectedNoMessages };
}
