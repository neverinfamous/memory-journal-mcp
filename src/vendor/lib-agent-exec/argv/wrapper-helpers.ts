// @ts-nocheck
/**
 * [INTENT]: Pure leaf-layer wrapper flag/index helpers shared by `src/argv/wrapper-unwrapper.ts`
 * and `src/interceptors/` without creating circular `src/argv/ -> src/interceptors/` imports.
 */
import { ENV_ASSIGN_RE, SYSTEM_WRAPPER_SHORT_VALUE_CHARS, isEnvSplitLongFlagHead } from './tool-specs.js';

const SU_C_FLAG_RE = /^-[lmpt]*c([\s\S]*)$/;
const SUDO_SHORT_VALUE_CHARS: ReadonlySet<string> = new Set(['u', 'g', 'h', 'p', 'r', 't', 'C', 'D', 'T', 'U', 'R', 'a']);
const DOAS_SHORT_VALUE_CHARS: ReadonlySet<string> = SYSTEM_WRAPPER_SHORT_VALUE_CHARS['doas'] ?? new Set();
const ENV_OPT_VALUE_SHORT: ReadonlySet<string> = new Set(['C', 'u', 'a']);

export function isShortClusterConsumingNext(arg: string, chars: ReadonlySet<string>, minLen: number): boolean {
  if (!arg.startsWith('-') || arg.startsWith('--') || arg.length < minLen) return false;
  for (let i = 1; i < arg.length; i++) {
    const ch = arg[i] ?? '';
    if (chars.has(ch)) return i === arg.length - 1;
  }
  return false;
}

export function isSudoInteractiveFlag(arg: string): boolean {
  if (arg === '--login' || arg === '--shell' || arg === '--edit') return true;
  if (!arg.startsWith('-') || arg.startsWith('--') || arg.length < 2) return false;
  for (let i = 1; i < arg.length; i++) {
    const ch = arg[i] ?? '';
    if (ch === 'i' || ch === 's' || ch === 'e') return true;
    if (SUDO_SHORT_VALUE_CHARS.has(ch)) return false;
  }
  return false;
}

export function isDoasInteractiveFlag(arg: string): boolean {
  if (!arg.startsWith('-') || arg.startsWith('--') || arg.length < 2) return false;
  for (let i = 1; i < arg.length; i++) {
    const ch = arg[i] ?? '';
    if (ch === 's') return true;
    if (DOAS_SHORT_VALUE_CHARS.has(ch)) return false;
  }
  return false;
}

export function isWrapperConsumingShortCluster(wrapperNoExt: string, arg: string): boolean {
  const chars = SYSTEM_WRAPPER_SHORT_VALUE_CHARS[wrapperNoExt];
  return chars !== undefined && isShortClusterConsumingNext(arg, chars, 3);
}

/** [INTENT]: Classify taskset -p/--pid and attached -c<list>/--cpu-list=<list> flags (bare -c is boolean). */
export function classifyTasksetFlag(arg: string): 'none' | 'pid' | 'cpu-attached' {
  if (arg === '--pid') return 'pid';
  if (arg.startsWith('--cpu-list=')) return 'cpu-attached';
  if (!arg.startsWith('-') || arg.startsWith('--') || arg.length < 2) return 'none';
  let sawPid = false;
  for (let k = 1; k < arg.length; k++) {
    const ch = arg.charAt(k);
    if (ch === 'c') return k < arg.length - 1 ? 'cpu-attached' : (sawPid ? 'pid' : 'none');
    if (ch === 'p') sawPid = true;
  }
  return sawPid ? 'pid' : 'none';
}

/** [INTENT]: Resolve target command index after `--`, handling `env -- -` / `env -- VAR=val` and positional mask wrappers. */
export function resolveWrapperDoubleDashIndex(
  wrapperNoExt: string,
  args: readonly string[],
  ddIdx: number,
  skippedPosArg: boolean,
  sawPidFlag: boolean,
): number {
  let nextIdx = ddIdx + 1;
  if (wrapperNoExt === 'env') {
    if (args[nextIdx] === '-') nextIdx++;
    while (nextIdx < args.length && ENV_ASSIGN_RE.test(args[nextIdx] ?? '')) nextIdx++;
    return nextIdx;
  }
  if (!skippedPosArg && (wrapperNoExt === 'timeout' || ((wrapperNoExt === 'taskset' || wrapperNoExt === 'chrt') && !sawPidFlag))) {
    nextIdx++;
  }
  return nextIdx;
}

export function parseSuCommandShortFlag(tok: string): { attached: string } | null {
  const m = SU_C_FLAG_RE.exec(tok);
  return m !== null ? { attached: m[1] ?? '' } : null;
}

/** [INTENT]: Skip GNU env options (incl. short clusters, --unset/--chdir/--argv0, --, -) and KEY=val assigns to locate inner command. */
export function skipLeadingEnvOptionsAndAssigns(tokens: readonly string[]): number {
  let i = 0;
  for (; i < tokens.length; i++) {
    const t = tokens[i] ?? '';
    if (t === '--') { i++; if (tokens[i] === '-') i++; break; }
    if (t === '-') { i++; break; }
    if (!t.startsWith('-')) { if (ENV_ASSIGN_RE.test(t)) continue; return i; }
    if (t.startsWith('--')) {
      const head = t.includes('=') ? t.slice(0, t.indexOf('=')) : t;
      if (!t.includes('=') && (isEnvSplitLongFlagHead(head) || (head.length >= 3 && ('--unset'.startsWith(head) || '--chdir'.startsWith(head) || '--argv0'.startsWith(head))))) i++;
      continue;
    }
    for (let k = 1; k < t.length; k++) {
      const ch = t.charAt(k);
      if (ch === 'S') { if (k === t.length - 1) i++; break; }
      if (ENV_OPT_VALUE_SHORT.has(ch)) { if (k === t.length - 1) i++; break; }
    }
  }
  while (i < tokens.length && ENV_ASSIGN_RE.test(tokens[i] ?? '')) i++;
  return i;
}
