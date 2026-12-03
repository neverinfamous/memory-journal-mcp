// @ts-nocheck
/**
 * [INTENT]: Unified CLI & shell wrapper-chain unwrapper (`sudo`, `env`, `env -S`, `su`, `doas`,
 * `timeout`, `wsl -e`, `taskset`, `chrt`, and `npm`/`pnpm`/`yarn`/`bun`/`npx`/`bunx` delegators).
 * Consolidates previously diverging unwrappers across `repl-tui-constants`, `system-runner-unwrap`,
 * `system-pipe-guard`, and `wsl-exec-unwrap`.
 */
import { tokenizeEnvSplitString } from '../wsl-env-sanitizer.js';
import {
  ENV_ASSIGN_RE,
  classifyTasksetFlag,
  isDoasInteractiveFlag,
  isSudoInteractiveFlag,
  isWrapperConsumingShortCluster,
  parseEnvSplitShortFlag,
  resolveWrapperDoubleDashIndex,
  skipLeadingEnvOptionsAndAssigns,
  tokenizeShellSegment,
} from '../interceptors/repl-shell-quote-utils.js';
import { parseShortOptionCluster } from './argv-scanner.js';
import {
  PM_COMMON_VALUE_FLAGS,
  PM_DELEGATE_SUBCOMMANDS,
  PM_RUNNER_DIR_FLAGS,
  PM_WRAPPER_BASES,
  SYSTEM_WRAPPER_VALUE_FLAGS,
  charSetFrom,
  normalizeToolBasename,
} from './tool-specs.js';

const TRAILING_CMD_DELIMS_RE = /['")]+$/;
const CMD_WIN_EXT_RE = /\.(?:exe|cmd|bat)$/i;

const SYSTEM_WRAPPER_CHAIN_SET: ReadonlySet<string> = new Set([
  'sudo', 'sudo.exe', 'env', 'env.exe', 'timeout', 'timeout.exe', 'doas', 'nohup', 'stdbuf',
  'time', 'exec', 'wsl', 'wsl.exe', 'nice', 'nice.exe', 'ionice', 'ionice.exe', 'setsid', 'chrt', 'taskset',
]);

const PM_SHORT_C_BOOL_CHARS: ReadonlySet<string> = charSetFrom('abdefghijklmnoqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ');
const PM_SHORT_P_BOOL_CHARS: ReadonlySet<string> = charSetFrom('abcdefghijklmnoqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ');
const PM_SHORT_C_VAL_SET: ReadonlySet<string> = new Set(['c']);
const PM_SHORT_P_VAL_SET: ReadonlySet<string> = new Set(['p']);

export type PmIncludeMode = boolean | 'exec-only';

export interface PmDelegationResult {
  readonly rawTarget: string;
  readonly base: string;
  readonly args: string[];
  readonly targetIndex: number;
  readonly cwdOverride: string | undefined;
  readonly shellMode: boolean;
}

function extractCleanPmTargetBase(tok: string): string {
  const slash = Math.max(tok.lastIndexOf('/'), tok.lastIndexOf('\\'));
  const tail = slash >= 0 ? tok.slice(slash + 1) : tok;
  return tail.replace(TRAILING_CMD_DELIMS_RE, '').replace(CMD_WIN_EXT_RE, '').toLowerCase();
}

function readPmCallFlag(
  t: string,
  nextTok: string | undefined,
): { matched: true; consumesNext: boolean; parsed: { rawTarget: string; base: string; args: string[] } | null } | { matched: false } {
  let callStr: string | undefined;
  let consumesNext = false;
  if (t === '-c' || t === '--call' || t === '--call=' || t === '-c=') {
    consumesNext = t === '-c' || t === '--call';
    callStr = consumesNext ? nextTok : '';
  } else if (t.startsWith('--call=')) {
    callStr = t.slice(7);
  } else if (t.startsWith('-c=')) {
    callStr = t.slice(3);
  } else if (!t.startsWith('--')) {
    const cluster = parseShortOptionCluster(t, PM_SHORT_C_VAL_SET, PM_SHORT_C_BOOL_CHARS);
    if (cluster === null || cluster.terminalChar !== 'c') return { matched: false };
    consumesNext = cluster.attachedValue === undefined;
    callStr = consumesNext ? nextTok : cluster.attachedValue;
  } else {
    return { matched: false };
  }
  if (callStr === undefined) return { matched: true, consumesNext, parsed: null };
  const innerToks = tokenizeShellSegment(callStr);
  const head = innerToks[0];
  if (head === undefined) return { matched: true, consumesNext, parsed: null };
  return {
    matched: true,
    consumesNext,
    parsed: { rawTarget: head, base: extractCleanPmTargetBase(head), args: innerToks.slice(1) },
  };
}

function extractDirFlagOverride(arg: string, nextArg: string | undefined): { dir: string | undefined; consumesNext: boolean } | null {
  if (PM_RUNNER_DIR_FLAGS.has(arg)) return { dir: nextArg, consumesNext: true };
  if (arg.startsWith('--cwd=') || arg.startsWith('--dir=') || arg.startsWith('--prefix=') || arg.startsWith('-C=')) {
    const eq = arg.indexOf('=');
    return { dir: arg.slice(eq + 1), consumesNext: false };
  }
  if (arg.startsWith('-C') && arg.length > 2) {
    return { dir: arg.slice(2), consumesNext: false };
  }
  return null;
}

/**
 * [INTENT]: Inspect package-manager delegation (`npx`, `pnpx`, `bunx`, `pnpm exec/dlx/run`, `npm exec/run`,
 * `yarn`, `bun x/run`) with unified flag skipping, `--cwd`/`-C` extraction, `-c`/`--call` tokenization, and `--shell-mode`.
 */
export function inspectPmWrapperTokens(
  cmdOrFirstToken: string,
  restArgs: readonly string[],
  allowRunSub = true,
): PmDelegationResult | null {
  const firstBase = extractCleanPmTargetBase(cmdOrFirstToken);
  if (!PM_WRAPPER_BASES.has(firstBase)) return null;

  let sawSub = firstBase === 'npx' || firstBase === 'pnpx' || firstBase === 'bunx';
  const implicitYarn = firstBase === 'yarn' && allowRunSub;
  const supportsCall = firstBase === 'npx' || firstBase === 'bunx' || firstBase === 'npm';
  let pendingCall: { rawTarget: string; base: string; args: string[] } | null | undefined;
  let cwdOverride: string | undefined;
  let shellMode = false;

  for (let i = 0; i < restArgs.length; i++) {
    const t = restArgs[i];
    if (t === undefined) return null;
    if (t === '--') {
      if ((!sawSub && !implicitYarn) || i + 1 >= restArgs.length) return null;
      if (pendingCall !== undefined) {
        return pendingCall === null ? null : { ...pendingCall, targetIndex: i + 1, cwdOverride, shellMode };
      }
      const rawTarget = restArgs[i + 1] ?? '';
      return { rawTarget, base: extractCleanPmTargetBase(rawTarget), args: restArgs.slice(i + 2), targetIndex: i + 1, cwdOverride, shellMode };
    }

    const low = t.toLowerCase();
    if (!sawSub && PM_DELEGATE_SUBCOMMANDS.has(low) && (allowRunSub || low !== 'run')) {
      if ((low === 'exec' || low === 'x') && pendingCall !== undefined) {
        return pendingCall === null ? null : { ...pendingCall, targetIndex: i, cwdOverride, shellMode };
      }
      sawSub = true;
      continue;
    }

    if ((firstBase === 'pnpm' || firstBase === 'pnpx') && (t === '--shell-mode' || t === '--shell-mode=true' || (sawSub && (t === '-c' || t === '-s')))) {
      shellMode = true;
      continue;
    }

    if (supportsCall && (sawSub || firstBase === 'npm')) {
      const callTarget = readPmCallFlag(t, restArgs[i + 1]);
      if (callTarget.matched) {
        if (sawSub) {
          return callTarget.parsed === null ? null : { ...callTarget.parsed, targetIndex: i, cwdOverride, shellMode };
        }
        pendingCall = callTarget.parsed;
        if (callTarget.consumesNext) i++;
        continue;
      }
    }

    const dirInfo = extractDirFlagOverride(t, restArgs[i + 1]);
    if (dirInfo !== null) {
      cwdOverride = dirInfo.dir;
      if (dirInfo.consumesNext) i++;
      continue;
    }

    const eqIdx = t.indexOf('=');
    const flagKey = eqIdx === -1 ? t : t.slice(0, eqIdx);
    const pkgCluster = sawSub && !t.startsWith('--') ? parseShortOptionCluster(t, PM_SHORT_P_VAL_SET, PM_SHORT_P_BOOL_CHARS) : null;
    const isBundledPkgShort = pkgCluster !== null && pkgCluster.terminalChar === 'p' && pkgCluster.attachedValue === undefined;
    if (PM_COMMON_VALUE_FLAGS.has(flagKey) || (firstBase === 'bun' && flagKey === '-c') || isBundledPkgShort) {
      if (eqIdx === -1) i++;
      continue;
    }
    if (t.startsWith('-')) continue;
    if (!sawSub && !implicitYarn) return null;
    return { rawTarget: t, base: extractCleanPmTargetBase(t), args: restArgs.slice(i + 1), targetIndex: i, cwdOverride, shellMode };
  }
  return null;
}

function unwrapEnvSplitOption(curArgs: readonly string[], idx: number): { cmdBasename: string; args: string[] } | null {
  const a = curArgs[idx] ?? '';
  const splitOpt = a === '--split-string' || a.startsWith('--split-string=') ? null : parseEnvSplitShortFlag(a);
  const splitVal = a.startsWith('--split-string=')
    ? a.slice('--split-string='.length)
    : (a === '--split-string' ? curArgs[idx + 1] : (splitOpt !== null ? (splitOpt.attached.length > 0 ? splitOpt.attached : curArgs[idx + 1]) : undefined));
  if (splitVal === undefined) return null;
  const consumesNext = a === '--split-string' || splitOpt?.attached.length === 0;
  const combined = [...tokenizeEnvSplitString(splitVal), ...curArgs.slice(idx + (consumesNext ? 2 : 1))];
  const k = skipLeadingEnvOptionsAndAssigns(combined);
  if (k >= combined.length) return null;
  const inner = combined[k] ?? '';
  return { cmdBasename: inner.replace(/^.*[/\\]/, '').toLowerCase(), args: combined.slice(k + 1) };
}

export interface UnwrappedWrapperChain {
  readonly cmdBasename: string;
  readonly args: string[];
  readonly viaWsl: boolean;
  readonly wasUnwrapped: boolean;
}

/**
 * [INTENT]: Iteratively peel system wrappers (`sudo`, `env`, `env -S`, `timeout`, `wsl -e`, `taskset`, `chrt`, etc.)
 * and optional package-manager delegators (`npx`, `pnpm exec`, `bun x`) up to bounded depth 16.
 */
export function unwrapCommandWrapperChain(
  cmdBasename: string,
  args: readonly string[],
  includePm: PmIncludeMode = true,
): UnwrappedWrapperChain {
  const slashNorm = cmdBasename.includes('/') || cmdBasename.includes('\\') ? cmdBasename.replace(/^.*[/\\]/, '') : cmdBasename;
  let curBase = slashNorm.toLowerCase();
  let curArgs: readonly string[] = args;
  let cloned = false;
  let viaWsl = false;

  for (let depth = 0; depth < 16; depth++) {
    if (!SYSTEM_WRAPPER_CHAIN_SET.has(curBase)) {
      if (includePm === false) break;
      const pm = inspectPmWrapperTokens(curBase, curArgs, includePm !== 'exec-only');
      if (pm === null) break;
      curBase = pm.base;
      curArgs = pm.args;
      cloned = true;
      continue;
    }

    const noExt = normalizeToolBasename(curBase);
    if (noExt === 'wsl') viaWsl = true;
    const valFlags = SYSTEM_WRAPPER_VALUE_FLAGS[curBase] ?? SYSTEM_WRAPPER_VALUE_FLAGS[noExt];
    let skippedPosArg = false;
    let sawPidFlag = false;
    let nextIdx = -1;

    for (let i = 0; i < curArgs.length; i++) {
      const a = curArgs[i];
      if (a === undefined) break;
      if (a === '--') {
        const c = resolveWrapperDoubleDashIndex(noExt, curArgs, i, skippedPosArg, sawPidFlag);
        nextIdx = c < curArgs.length ? c : -1;
        break;
      }
      if ((noExt === 'sudo' && isSudoInteractiveFlag(a)) || (noExt === 'doas' && isDoasInteractiveFlag(a))) {
        return { cmdBasename: 'bash', args: [], viaWsl, wasUnwrapped: true };
      }
      const flagKey = noExt === 'wsl' ? a.toLowerCase() : a;
      if (noExt === 'wsl' && (flagKey === '-e' || flagKey === '--exec')) { nextIdx = i + 1; break; }
      if (noExt === 'env') {
        const envSplit = unwrapEnvSplitOption(curArgs, i);
        if (envSplit !== null) { curBase = envSplit.cmdBasename; curArgs = envSplit.args; cloned = true; nextIdx = -2; break; }
      }
      const tsFlag = noExt === 'taskset' ? classifyTasksetFlag(a) : 'none';
      if (tsFlag === 'pid' || (noExt === 'chrt' && (a === '-p' || a === '--pid'))) sawPidFlag = true;
      else if (tsFlag === 'cpu-attached') { skippedPosArg = true; continue; }
      if ((valFlags !== undefined && valFlags.has(flagKey)) || isWrapperConsumingShortCluster(noExt, a)) { i++; continue; }
      if (a.startsWith('-')) continue;
      if ((noExt === 'env' || noExt === 'sudo') && ENV_ASSIGN_RE.test(a)) continue;
      if (!skippedPosArg && (noExt === 'timeout' || ((noExt === 'taskset' || noExt === 'chrt') && !sawPidFlag))) { skippedPosArg = true; continue; }
      nextIdx = i;
      break;
    }

    if (nextIdx === -2) continue;
    if (nextIdx === -1 || curArgs[nextIdx] === undefined) break;
    const innerCmd = curArgs[nextIdx] ?? '';
    curBase = (innerCmd.includes('/') || innerCmd.includes('\\') ? innerCmd.replace(/^.*[/\\]/, '') : innerCmd).toLowerCase();
    curArgs = curArgs.slice(nextIdx + 1);
    cloned = true;
  }

  return { cmdBasename: curBase, args: cloned ? [...curArgs] : [...args], viaWsl, wasUnwrapped: cloned };
}
