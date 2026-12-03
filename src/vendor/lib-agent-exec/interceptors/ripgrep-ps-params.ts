// @ts-nocheck
import { inspectCombinedShortFlag } from '../command-utils.js';

const PS_ACTION_PARAM_NAMES = new Set(['-erroraction', '-warningaction', '-informationaction']);
const PS_ACTION_PREFERENCES = new Set(['silentlycontinue', 'ignore', 'continue', 'stop', 'inquire', 'suspend']);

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

function hasNoMessagesFlagBeforeDoubleDash(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') break;
    if (a === '--no-messages') return true;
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
  if (silenceMessages && !hasNoMessagesFlagBeforeDoubleDash(cleaned)) {
    cleaned.unshift('--no-messages');
    injectedNoMessages = true;
  }
  return { args: cleaned, stripped: true, injectedNoMessages };
}
