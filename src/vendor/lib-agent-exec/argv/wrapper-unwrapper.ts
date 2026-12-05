// @ts-nocheck
/**
 * [INTENT]: Unified CLI & shell wrapper-chain unwrapper (`sudo`, `env`, `env -S`, `su`, `doas`,
 * `timeout`, `wsl -e`, `taskset`, `chrt`, and `npm`/`pnpm`/`yarn`/`bun`/`npx`/`bunx` delegators).
 * Consolidates previously diverging unwrappers across `repl-tui-constants`, `system-runner-unwrap`,
 * `system-pipe-guard`, and `wsl-exec-unwrap`.
 */
import { tokenizeEnvSplitString } from '../wsl-env-sanitizer.js';
import {
  classifyTasksetFlag,
  isDoasInteractiveFlag,
  isSudoInteractiveFlag,
  isWrapperConsumingShortCluster,
  parseSuCommandShortFlag,
  resolveWrapperDoubleDashIndex,
  skipLeadingEnvOptionsAndAssigns,
  tokenizeShellSegment,
} from '../interceptors/repl-shell-quote-utils.js';
import { parseShortOptionCluster } from './argv-scanner.js';
import { classifyJsInlineShortFlag } from './shell-cli-parsers.js';
import {
  ENV_ASSIGN_RE,
  PM_DELEGATE_SUBCOMMANDS,
  PM_RUNNER_DIR_FLAGS,
  PM_SHORT_BOOL_CHARS,
  PM_WRAPPER_BASES,
  SYSTEM_WRAPPER_CHAIN_SET,
  SYSTEM_WRAPPER_VALUE_FLAGS,
  getPmShortValueChars,
  isPmCommonValueFlag,
  normalizeToolBasename,
  readEnvSplitFlagValue,
} from './tool-specs.js';

const CMD_WIN_EXT_RE = /\.(?:exe|cmd|bat)$/i;

export type PmIncludeMode = boolean | 'exec-only';

export interface PmDelegationResult {
  readonly rawTarget: string;
  readonly base: string;
  readonly args: string[];
  readonly targetIndex: number;
  readonly cwdOverride: string | undefined;
  readonly shellMode: boolean;
}

const WIN_DRIVE_PATH_START_RE = /^[a-zA-Z]:[/\\]/;

function isLikelyShellCommandStringWithSpaces(tok: string): boolean {
  let sawSpace = false;
  for (let i = 0; i < tok.length; i++) {
    const ch = tok[i];
    if (ch === ' ' || ch === '\t') { sawSpace = true; break; }
  }
  if (!sawSpace) return false;
  return !(tok.startsWith('/') || tok.startsWith('\\') || tok.startsWith('./') || tok.startsWith('../') || tok.startsWith('~') || WIN_DRIVE_PATH_START_RE.test(tok));
}

function extractCleanPmTargetBase(tok: string): string {
  const slash = isLikelyShellCommandStringWithSpaces(tok) ? -1 : Math.max(tok.lastIndexOf('/'), tok.lastIndexOf('\\'));
  const tail = slash >= 0 ? tok.slice(slash + 1) : tok;
  let end = tail.length;
  while (end > 0) {
    const ch = tail[end - 1];
    if (ch !== "'" && ch !== '"' && ch !== ')') break;
    end--;
  }
  return (end < tail.length ? tail.slice(0, end) : tail).replace(CMD_WIN_EXT_RE, '').toLowerCase();
}

function readPmCallFlag(
  t: string,
  nextTok: string | undefined,
  base: string,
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
  } else if (t.startsWith('-') && !t.startsWith('--') && t.includes('c')) {
    const cluster = parseShortOptionCluster(t, getPmShortValueChars(base), PM_SHORT_BOOL_CHARS);
    if (cluster === null || cluster.terminalChar !== 'c') return { matched: false };
    consumesNext = cluster.attachedValue === undefined;
    callStr = consumesNext ? nextTok : (cluster.attachedValue?.startsWith('=') ? cluster.attachedValue.slice(1) : cluster.attachedValue);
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

type ParsedPmCall = { rawTarget: string; base: string; args: string[] };

function resolvePmDoubleDash(
  restArgs: readonly string[],
  i: number,
  sawSub: boolean,
  implicitYarn: boolean,
  pendingCall: ParsedPmCall | null | undefined,
  cwdOverride: string | undefined,
  shellMode: boolean,
): PmDelegationResult | null {
  if ((!sawSub && !implicitYarn) || i + 1 >= restArgs.length) return null;
  if (pendingCall !== undefined) {
    return pendingCall === null ? null : { ...pendingCall, targetIndex: i + 1, cwdOverride, shellMode };
  }
  const rawTarget = restArgs[i + 1] ?? '';
  return { rawTarget, base: extractCleanPmTargetBase(rawTarget), args: restArgs.slice(i + 2), targetIndex: i + 1, cwdOverride, shellMode };
}

function tryConsumePmCallFlag(
  t: string,
  nextArg: string | undefined,
  i: number,
  sawSub: boolean,
  cwdOverride: string | undefined,
  shellMode: boolean,
  base: string,
): { matched: false } | { matched: true; immediate: true; result: PmDelegationResult | null } | { matched: true; immediate: false; pendingCall: ParsedPmCall | null; consumesNext: boolean } {
  const callTarget = readPmCallFlag(t, nextArg, base);
  if (!callTarget.matched) return { matched: false };
  if (sawSub) {
    return { matched: true, immediate: true, result: callTarget.parsed === null ? null : { ...callTarget.parsed, targetIndex: i, cwdOverride, shellMode } };
  }
  return { matched: true, immediate: false, pendingCall: callTarget.parsed, consumesNext: callTarget.consumesNext };
}

/**
 * [INTENT]: Inspect package-manager delegation (`npx`, `pnpx`, `bunx`, `pnpm exec/dlx/run`, `npm exec/run`,
 * `yarn`, `bun x/run`) with unified flag skipping, `--cwd`/`-C` extraction, `-c`/`--call` tokenization, and `--shell-mode`.
 */
const BUN_PRE_INLINE_STOP_FLAGS: ReadonlySet<string> = new Set(['-e', '--eval', '-p', '--print']);
const BUN_PRE_VALUE_FLAGS: ReadonlySet<string> = new Set(['-r', '--preload', '--env-file', '--tsconfig-override', '--conditions']);

function resolvePmFlagStep(
  firstBase: string,
  t: string,
  nextTok: string | undefined,
  sawSub: boolean,
): { stop?: boolean; cwdOverride?: string; consumesNext: boolean } {
  const dirInfo = extractDirFlagOverride(t, nextTok);
  if (dirInfo !== null) return { ...(dirInfo.dir !== undefined ? { cwdOverride: dirInfo.dir } : {}), consumesNext: dirInfo.consumesNext };
  const eqIdx = t.indexOf('=');
  const flagKey = eqIdx === -1 ? t : t.slice(0, eqIdx);
  if (firstBase === 'bun' && !sawSub && (BUN_PRE_INLINE_STOP_FLAGS.has(flagKey) || classifyJsInlineShortFlag('bun', flagKey) !== null)) {
    return { stop: true, consumesNext: false };
  }
  const shortValueChars = getPmShortValueChars(firstBase);
  const pmCluster = !t.startsWith('--') ? parseShortOptionCluster(t, shortValueChars, PM_SHORT_BOOL_CHARS) : null;
  const isClusterValue = pmCluster !== null && pmCluster.terminalChar !== 'c' && shortValueChars.has(pmCluster.terminalChar);
  const cwdOverride = isClusterValue && pmCluster.terminalChar === 'C' ? (pmCluster.attachedValue ?? nextTok) : undefined;
  const consumesNext = eqIdx === -1 && (
    isPmCommonValueFlag(firstBase, flagKey)
    || (firstBase === 'bun' && (flagKey === '-c' || (!sawSub && BUN_PRE_VALUE_FLAGS.has(flagKey))))
    || (isClusterValue && pmCluster.attachedValue === undefined)
  );
  return { ...(cwdOverride !== undefined ? { cwdOverride } : {}), consumesNext };
}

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
  let pendingCall: ParsedPmCall | null | undefined;
  let cwdOverride: string | undefined;
  let shellMode = false;

  for (let i = 0; i < restArgs.length; i++) {
    const t = restArgs[i];
    if (t === undefined) return null;
    if (t === '--') {
      return resolvePmDoubleDash(restArgs, i, sawSub, implicitYarn, pendingCall, cwdOverride, shellMode);
    }

    if (!sawSub && !t.startsWith('-')) {
      const low = t.toLowerCase();
      if (PM_DELEGATE_SUBCOMMANDS.has(low) && (allowRunSub || low !== 'run')) {
        if ((low === 'exec' || low === 'x') && pendingCall !== undefined) {
          return pendingCall === null ? null : { ...pendingCall, targetIndex: i, cwdOverride, shellMode };
        }
        sawSub = true;
        continue;
      }
    }

    if ((firstBase === 'pnpm' || firstBase === 'pnpx') && (t === '--shell-mode' || t === '--shell-mode=true' || (sawSub && (t === '-c' || t === '-s')))) {
      shellMode = true;
      continue;
    }

    if (supportsCall && (sawSub || firstBase === 'npm') && t.startsWith('-')) {
      const callStep = tryConsumePmCallFlag(t, restArgs[i + 1], i, sawSub, cwdOverride, shellMode, firstBase);
      if (callStep.matched) {
        if (callStep.immediate) return callStep.result;
        pendingCall = callStep.pendingCall;
        if (callStep.consumesNext) i++;
        continue;
      }
    }

    if (t.startsWith('-')) {
      const step = resolvePmFlagStep(firstBase, t, restArgs[i + 1], sawSub);
      if (step.stop === true) return null;
      if (step.cwdOverride !== undefined) cwdOverride = step.cwdOverride;
      if (step.consumesNext) i++;
      continue;
    }
    if (!sawSub && !implicitYarn) return null;
    return { rawTarget: t, base: extractCleanPmTargetBase(t), args: restArgs.slice(i + 1), targetIndex: i, cwdOverride, shellMode };
  }
  return null;
}

function unwrapEnvSplitOption(curArgs: readonly string[], idx: number): { cmdBasename: string; args: string[] } | null {
  const split = readEnvSplitFlagValue(curArgs[idx] ?? '', curArgs[idx + 1]);
  if (split === null) return null;
  const combined = [...tokenizeEnvSplitString(split.value), ...curArgs.slice(idx + (split.consumesNext ? 2 : 1))];
  const k = skipLeadingEnvOptionsAndAssigns(combined);
  if (k >= combined.length) return null;
  const inner = combined[k] ?? '';
  return { cmdBasename: inner.replace(/^.*[/\\]/, '').toLowerCase(), args: combined.slice(k + 1) };
}

export interface UnwrappedWrapperChain {
  readonly cmdBasename: string;
  readonly args: readonly string[];
  readonly viaWsl: boolean;
  readonly wasUnwrapped: boolean;
  readonly truncated?: boolean;
}

function tryUnwrapSuCommandFlag(curArgs: readonly string[], idx: number): { body: string | undefined } | null {
  const a = curArgs[idx] ?? '';
  if (a === '--command') return { body: curArgs[idx + 1] };
  if (a.startsWith('--command=')) return { body: a.slice('--command='.length) };
  const shortSu = parseSuCommandShortFlag(a);
  if (shortSu === null) return null;
  return { body: shortSu.attached.length > 0 ? shortSu.attached : curArgs[idx + 1] };
}

export function isWrapperOrPmCommand(cmdBasename: string, includePm = true): boolean {
  const slash = Math.max(cmdBasename.lastIndexOf('/'), cmdBasename.lastIndexOf('\\'));
  const curBase = (slash >= 0 ? cmdBasename.slice(slash + 1) : cmdBasename).toLowerCase();
  if (SYSTEM_WRAPPER_CHAIN_SET.has(curBase)) return true;
  return includePm && PM_WRAPPER_BASES.has(normalizeToolBasename(curBase));
}

/**
 * [INTENT]: Iteratively peel system wrappers (`sudo`, `env`, `env -S`, `su -c`, `timeout`, `wsl -e`, `taskset`, `chrt`, etc.)
 * and optional package-manager delegators (`npx`, `pnpm exec`, `bun x`) up to bounded depth 16.
 */
export function unwrapCommandWrapperChain(
  cmdBasename: string,
  args: readonly string[],
  includePm: PmIncludeMode = true,
): UnwrappedWrapperChain {
  const slash = Math.max(cmdBasename.lastIndexOf('/'), cmdBasename.lastIndexOf('\\'));
  let curBase = (slash >= 0 ? cmdBasename.slice(slash + 1) : cmdBasename).toLowerCase();
  let curArgs: readonly string[] = args;
  let clonedArgs: string[] | null = null;
  let viaWsl = false;
  let completedEarly = false;

  for (let depth = 0; depth < 16; depth++) {
    if (!SYSTEM_WRAPPER_CHAIN_SET.has(curBase)) {
      if (includePm === false) { completedEarly = true; break; }
      const pm = PM_WRAPPER_BASES.has(normalizeToolBasename(curBase)) ? inspectPmWrapperTokens(curBase, curArgs, includePm !== 'exec-only') : null;
      if (pm === null) { completedEarly = true; break; }
      curBase = pm.base; curArgs = pm.args; clonedArgs = pm.args;
      continue;
    }

    const noExt = normalizeToolBasename(curBase);
    if (noExt === 'wsl') viaWsl = true;
    const valFlags = SYSTEM_WRAPPER_VALUE_FLAGS[curBase] ?? SYSTEM_WRAPPER_VALUE_FLAGS[noExt];
    let skippedPosArg = false, sawPidFlag = false, nextIdx = -1;

    for (let i = 0; i < curArgs.length; i++) {
      const a = curArgs[i];
      if (a === undefined) break;
      if (a === '--') {
        if (noExt === 'su') { nextIdx = -1; break; }
        const c = resolveWrapperDoubleDashIndex(noExt, curArgs, i, skippedPosArg, sawPidFlag);
        nextIdx = c < curArgs.length ? c : -1;
        break;
      }
      if ((noExt === 'sudo' && isSudoInteractiveFlag(a)) || (noExt === 'doas' && isDoasInteractiveFlag(a))) {
        return { cmdBasename: 'bash', args: [], viaWsl, wasUnwrapped: true };
      }
      const suStep = noExt === 'su' ? tryUnwrapSuCommandFlag(curArgs, i) : null;
      if (suStep !== null) {
        if (suStep.body !== undefined) { curBase = 'sh'; clonedArgs = ['-c', suStep.body]; curArgs = clonedArgs; nextIdx = -2; }
        break;
      }
      const flagKey = noExt === 'wsl' ? a.toLowerCase() : a;
      if (noExt === 'wsl' && (flagKey === '-e' || flagKey === '--exec')) { nextIdx = i + 1; break; }
      if (noExt === 'env') {
        const envSplit = unwrapEnvSplitOption(curArgs, i);
        if (envSplit !== null) { curBase = envSplit.cmdBasename; curArgs = envSplit.args; clonedArgs = envSplit.args; nextIdx = -2; break; }
      }
      const tsFlag = noExt === 'taskset' ? classifyTasksetFlag(a) : 'none';
      if (tsFlag === 'pid' || (noExt === 'chrt' && (a === '-p' || a === '--pid'))) sawPidFlag = true;
      else if (tsFlag === 'cpu-attached') { skippedPosArg = true; continue; }
      if ((valFlags !== undefined && valFlags.has(flagKey)) || isWrapperConsumingShortCluster(noExt, a)) { i++; continue; }
      if (a.startsWith('-')) continue;
      if ((noExt === 'env' || noExt === 'sudo') && ENV_ASSIGN_RE.test(a)) continue;
      if (noExt === 'su') continue;
      if (!skippedPosArg && (noExt === 'timeout' || ((noExt === 'taskset' || noExt === 'chrt') && !sawPidFlag))) { skippedPosArg = true; continue; }
      nextIdx = i;
      break;
    }

    if (nextIdx === -2) continue;
    if (nextIdx === -1 || curArgs[nextIdx] === undefined) { completedEarly = true; break; }
    const innerCmd = curArgs[nextIdx] ?? '';
    const innerSlash = Math.max(innerCmd.lastIndexOf('/'), innerCmd.lastIndexOf('\\'));
    curBase = (innerSlash >= 0 ? innerCmd.slice(innerSlash + 1) : innerCmd).toLowerCase();
    clonedArgs = curArgs.slice(nextIdx + 1);
    curArgs = clonedArgs;
  }

  const truncated = !completedEarly && isWrapperOrPmCommand(curBase, includePm !== false);
  return { cmdBasename: curBase, args: clonedArgs ?? args, viaWsl, wasUnwrapped: clonedArgs !== null, ...(truncated ? { truncated: true } : {}) };
}
