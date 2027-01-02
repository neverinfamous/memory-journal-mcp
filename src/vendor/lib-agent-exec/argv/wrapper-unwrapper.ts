// @ts-nocheck
/**
 * [INTENT]: Unified CLI & shell wrapper-chain unwrapper (`sudo`, `env`, `env -S`, `su`, `doas`,
 * `timeout`, `wsl -e`, `taskset`, `chrt`, and `npm`/`pnpm`/`yarn`/`bun`/`npx`/`bunx` delegators).
 */
import { tokenizeEnvSplitString } from '../wsl-env-sanitizer.js';
import { tokenizeShellSegment } from '../shell-ir/shell-segment-tokenizer.js';
import { parseShortOptionCluster } from './argv-scanner.js';
import { classifyJsInlineShortFlag } from './shell-cli-parsers.js';
import {
  classifyTasksetFlag,
  isDoasInteractiveFlag,
  isSudoInteractiveFlag,
  isWrapperConsumingShortCluster,
  matchesLongValueFlagPrefix,
  resolveWrapperDoubleDashIndex,
  skipLeadingEnvOptionsAndAssigns,
  tryUnwrapSuCommandFlag,
} from './wrapper-helpers.js';
import {
  BUN_PRE_INLINE_STOP_FLAGS,
  BUN_PRE_VALUE_FLAGS,
  ENV_ASSIGN_RE,
  PM_DELEGATE_SUBCOMMANDS,
  PM_RUNNER_DIR_FLAGS,
  PM_SHORT_BOOL_CHARS,
  PM_WRAPPER_BASES,
  SYSTEM_WRAPPER_CHAIN_SET,
  SYSTEM_WRAPPER_SHORT_VALUE_CHARS,
  SYSTEM_WRAPPER_VALUE_FLAGS,
  WIN_EXEC_EXT_RE,
  getPmShortValueChars,
  isPmCommonValueFlag,
  normalizeToolBasename,
  readEnvSplitFlagValue,
} from './tool-specs.js';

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
  return (end < tail.length ? tail.slice(0, end) : tail).replace(WIN_EXEC_EXT_RE, '').toLowerCase();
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

function tryConsumePmDelegateSubcommand(
  t: string,
  allowRunSub: boolean,
  pendingCall: ParsedPmCall | null | undefined,
  targetIndex: number,
  cwdOverride: string | undefined,
  shellMode: boolean,
): { action: 'none' | 'continue' | 'return'; result?: PmDelegationResult | null } {
  if (t.startsWith('-')) return { action: 'none' };
  const low = t.toLowerCase();
  if (!PM_DELEGATE_SUBCOMMANDS.has(low) || (!allowRunSub && low === 'run')) return { action: 'none' };
  if ((low === 'exec' || low === 'x') && pendingCall !== undefined) {
    return { action: 'return', result: pendingCall === null ? null : { ...pendingCall, targetIndex, cwdOverride, shellMode } };
  }
  return { action: 'continue' };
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
  let pendingCall: ParsedPmCall | null | undefined;
  let cwdOverride: string | undefined;
  let shellMode = false;

  for (let i = 0; i < restArgs.length; i++) {
    const t = restArgs[i];
    if (t === undefined) return null;
    if (t === '--') {
      return resolvePmDoubleDash(restArgs, i, sawSub, implicitYarn, pendingCall, cwdOverride, shellMode);
    }

    if (!sawSub) {
      const subStep = tryConsumePmDelegateSubcommand(t, allowRunSub, pendingCall, i, cwdOverride, shellMode);
      if (subStep.action === 'return') return subStep.result ?? null;
      if (subStep.action === 'continue') { sawSub = true; continue; }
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
  const innerSlash = Math.max(inner.lastIndexOf('/'), inner.lastIndexOf('\\'));
  return { cmdBasename: (innerSlash >= 0 ? inner.slice(innerSlash + 1) : inner).toLowerCase(), args: combined.slice(k + 1) };
}

export interface UnwrappedWrapperChain {
  readonly cmdBasename: string;
  readonly args: readonly string[];
  readonly viaWsl: boolean;
  readonly wasUnwrapped: boolean;
  readonly truncated?: boolean;
}

function tryHandleEnvSplit(curArgs: readonly string[], i: number): { action: 'none' | 'continue' | 'unwrap'; envSplit?: { cmdBasename: string; args: string[] }; skipNext?: boolean } {
  const splitSpec = readEnvSplitFlagValue(curArgs[i] ?? '', curArgs[i + 1]);
  if (splitSpec === null) return { action: 'none' };
  const envSplit = unwrapEnvSplitOption(curArgs, i);
  if (envSplit !== null) return { action: 'unwrap', envSplit };
  return { action: 'continue', skipNext: splitSpec.consumesNext };
}

export function isWrapperOrPmCommand(cmdBasename: string, includePm = true): boolean {
  const slash = Math.max(cmdBasename.lastIndexOf('/'), cmdBasename.lastIndexOf('\\'));
  const curBase = (slash >= 0 ? cmdBasename.slice(slash + 1) : cmdBasename).toLowerCase();
  if (SYSTEM_WRAPPER_CHAIN_SET.has(curBase)) return true;
  if (!includePm) return false;
  return PM_WRAPPER_BASES.has(curBase.includes('.') ? normalizeToolBasename(curBase) : curBase);
}

type WrapperScanResult =
  | { kind: 'interactive' }
  | { kind: 'rewrite'; cmdBasename: string; args: string[] }
  | { kind: 'next'; index: number }
  | { kind: 'done' };

function hasTrailingWrapperCommand(noExt: string, curArgs: readonly string[], from: number): boolean {
  const valFlags = SYSTEM_WRAPPER_VALUE_FLAGS[noExt];
  for (let j = from; j < curArgs.length; j++) {
    const t = curArgs[j] ?? '';
    if (t === '--') return j + 1 < curArgs.length;
    if (t.startsWith('-') && t.length > 1) {
      if (valFlags?.has(t) === true || isWrapperConsumingShortCluster(noExt, t) || (valFlags !== undefined && matchesLongValueFlagPrefix(noExt, valFlags, t))) j++;
      continue;
    }
    if (ENV_ASSIGN_RE.test(t)) continue;
    return true;
  }
  return false;
}

function isWrapperEditFlag(noExt: string, a: string): boolean {
  if (noExt !== 'sudo') return false;
  if (a === '--edit') return true;
  if (!a.startsWith('-') || a.startsWith('--') || a.length < 2) return false;
  const valChars = SYSTEM_WRAPPER_SHORT_VALUE_CHARS['sudo'];
  for (let i = 1; i < a.length; i++) {
    const ch = a[i] ?? '';
    if (ch === 'e' || valChars?.has(ch) === true) return ch === 'e';
  }
  return false;
}

function trySpecialSystemWrapperStep(
  noExt: string,
  curArgs: readonly string[],
  i: number,
): WrapperScanResult | { kind: 'continue'; skipNext: boolean } | null {
  const a = curArgs[i];
  if (a === undefined) return { kind: 'done' };
  if ((noExt === 'sudo' && isSudoInteractiveFlag(a)) || (noExt === 'doas' && isDoasInteractiveFlag(a))) {
    // [INVARIANT]: `-i`/`-s`/`--login`/`--shell` are interactive only when no inner command follows (`sudo -i ls` is non-interactive); `sudoedit` (`-e`) always stays blocked.
    const consumesNext = isWrapperConsumingShortCluster(noExt, a);
    if (isWrapperEditFlag(noExt, a) || !hasTrailingWrapperCommand(noExt, curArgs, i + (consumesNext ? 2 : 1))) return { kind: 'interactive' };
    return { kind: 'continue', skipNext: consumesNext };
  }
  const suStep = noExt === 'su' ? tryUnwrapSuCommandFlag(curArgs, i) : null;
  if (suStep !== null) {
    return suStep.body !== undefined
      ? { kind: 'rewrite', cmdBasename: 'sh', args: ['-c', suStep.body] }
      : { kind: 'done' };
  }
  const flagKey = noExt === 'wsl' ? a.toLowerCase() : a;
  if (noExt === 'wsl' && (flagKey === '-e' || flagKey === '--exec')) {
    return i + 1 < curArgs.length ? { kind: 'next', index: i + 1 } : { kind: 'done' };
  }
  if (noExt === 'env') {
    const splitRes = tryHandleEnvSplit(curArgs, i);
    if (splitRes.action === 'unwrap' && splitRes.envSplit !== undefined) {
      return { kind: 'rewrite', cmdBasename: splitRes.envSplit.cmdBasename, args: splitRes.envSplit.args };
    }
    if (splitRes.action === 'continue') {
      return { kind: 'continue', skipNext: splitRes.skipNext === true };
    }
  }
  return null;
}

function scanSystemWrapperArgs(curBase: string, noExt: string, curArgs: readonly string[]): WrapperScanResult {
  const valFlags = SYSTEM_WRAPPER_VALUE_FLAGS[curBase] ?? SYSTEM_WRAPPER_VALUE_FLAGS[noExt];
  let skippedPosArg = false;
  let sawPidFlag = false;

  for (let i = 0; i < curArgs.length; i++) {
    const a = curArgs[i];
    if (a === undefined) break;
    if (a === '--') {
      if (noExt === 'su') return { kind: 'done' };
      const c = resolveWrapperDoubleDashIndex(noExt, curArgs, i, skippedPosArg, sawPidFlag);
      return c < curArgs.length ? { kind: 'next', index: c } : { kind: 'done' };
    }
    const special = trySpecialSystemWrapperStep(noExt, curArgs, i);
    if (special !== null) {
      if (special.kind === 'continue') {
        if (special.skipNext) i++;
        continue;
      }
      return special;
    }
    const flagKey = noExt === 'wsl' ? a.toLowerCase() : a;
    const tsFlag = noExt === 'taskset' ? classifyTasksetFlag(a) : 'none';
    // [INTENT]: Exclude chrt attached-value flags (-T/-P/-D) so a trailing 'p' inside their value is not misclassified as --pid.
    const isChrtPid = noExt === 'chrt' && (a === '-p' || a === '--pid' || (a.startsWith('-') && !a.startsWith('--') && /^-[^TPD]*p/.test(a)));
    if (tsFlag === 'pid' || isChrtPid) { sawPidFlag = true; }
    else if (tsFlag === 'cpu-attached') { skippedPosArg = true; continue; }
    if ((valFlags !== undefined && (valFlags.has(flagKey) || matchesLongValueFlagPrefix(noExt, valFlags, flagKey))) || isWrapperConsumingShortCluster(noExt, a)) { i++; continue; }
    if (a.startsWith('-')) continue;
    if ((noExt === 'env' || noExt === 'sudo') && a.includes('=') && ENV_ASSIGN_RE.test(a)) continue;
    if (noExt === 'su' || ((noExt === 'taskset' || noExt === 'chrt') && sawPidFlag)) continue;
    if (!skippedPosArg && (noExt === 'timeout' || ((noExt === 'taskset' || noExt === 'chrt') && !sawPidFlag))) { skippedPosArg = true; continue; }
    return { kind: 'next', index: i };
  }
  return { kind: 'done' };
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
      const pmKey = curBase.includes('.') ? normalizeToolBasename(curBase) : curBase;
      const pm = PM_WRAPPER_BASES.has(pmKey) ? inspectPmWrapperTokens(curBase, curArgs, includePm !== 'exec-only') : null;
      if (pm === null) { completedEarly = true; break; }
      curBase = pm.base; curArgs = pm.args; clonedArgs = pm.args;
      continue;
    }

    const noExt = curBase.includes('.') ? normalizeToolBasename(curBase) : curBase;
    if (noExt === 'wsl') viaWsl = true;
    const scan = scanSystemWrapperArgs(curBase, noExt, curArgs);
    if (scan.kind === 'interactive') {
      // [INVARIANT]: Normalize interactive sudo/doas flags (-i/-s/-e) to bare bash so downstream interactive-shell guards trigger.
      return { cmdBasename: 'bash', args: [], viaWsl, wasUnwrapped: true };
    }
    if (scan.kind === 'rewrite') {
      curBase = scan.cmdBasename;
      clonedArgs = scan.args;
      curArgs = scan.args;
      continue;
    }
    if (scan.kind === 'done' || curArgs[scan.index] === undefined) {
      completedEarly = true;
      break;
    }
    const innerCmd = curArgs[scan.index] ?? '';
    const innerRest = curArgs.slice(scan.index + 1);
    const isSpacedInner = innerRest.length === 0 && (innerCmd.includes(' ') || innerCmd.includes('\t'));
    const innerSlash = isSpacedInner ? -1 : Math.max(innerCmd.lastIndexOf('/'), innerCmd.lastIndexOf('\\'));
    curBase = (innerSlash >= 0 ? innerCmd.slice(innerSlash + 1) : innerCmd).toLowerCase();
    clonedArgs = innerRest;
    curArgs = clonedArgs;
  }

  const truncated = !completedEarly && isWrapperOrPmCommand(curBase, includePm !== false);
  return { cmdBasename: curBase, args: clonedArgs ?? args, viaWsl, wasUnwrapped: clonedArgs !== null, ...(truncated ? { truncated: true } : {}) };
}
