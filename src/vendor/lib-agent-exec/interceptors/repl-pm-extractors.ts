// @ts-nocheck
/** [INTENT]: Extract package-manager delegation (`exec`, `dlx`, `x`, `-c`/`--call`, `--shell-mode`) shell bodies using shared SSoTs. */
import { parseShortOptionCluster } from '../argv/argv-scanner.js';
import { PM_DELEGATE_SUBCOMMANDS, PM_SHORT_BOOL_CHARS, getPmShortValueChars, isPmCommonValueFlag } from '../argv/tool-specs.js';

const PM_CALL_CAPABLE_BASES: ReadonlySet<string> = new Set(['npx', 'bunx', 'npm']);

function isPmShortValueConsumingNext(baseNoExt: string, arg: string, allowShortC: boolean): boolean {
  if (arg.startsWith('--') || !arg.startsWith('-')) return false;
  const shortChars = getPmShortValueChars(baseNoExt);
  const cluster = parseShortOptionCluster(arg, shortChars, PM_SHORT_BOOL_CHARS);
  return cluster !== null
    && shortChars.has(cluster.terminalChar)
    && cluster.attachedValue === undefined
    && (allowShortC || cluster.terminalChar !== 'c');
}

function readPmCallArg(
  baseNoExt: string,
  tok: string,
  nextTok: string | undefined,
  isTrailingSentinelNext = false,
): { matched: true; consumesNext: boolean; script: string | null; hitSentinel?: boolean } | { matched: false } {
  if (tok === '-c' || tok === '--call') {
    return { matched: true, consumesNext: true, script: nextTok ?? null, hitSentinel: isTrailingSentinelNext && nextTok === '__BODY__' };
  }
  if (tok === '--call=' || tok === '-c=') {
    return isTrailingSentinelNext && nextTok === '__BODY__'
      ? { matched: true, consumesNext: true, script: '__BODY__', hitSentinel: true }
      : { matched: true, consumesNext: false, script: '' };
  }
  if (tok.startsWith('--call=')) return { matched: true, consumesNext: false, script: tok.slice('--call='.length) };
  if (tok.startsWith('-c=')) return { matched: true, consumesNext: false, script: tok.slice(3) };
  if (!tok.startsWith('--') && tok.startsWith('-')) {
    const shortChars = getPmShortValueChars(baseNoExt);
    const cluster = parseShortOptionCluster(tok, shortChars, PM_SHORT_BOOL_CHARS);
    if (cluster !== null && cluster.terminalChar === 'c') {
      if (cluster.attachedValue === undefined) {
        return { matched: true, consumesNext: true, script: nextTok ?? null, hitSentinel: isTrailingSentinelNext && nextTok === '__BODY__' };
      }
      const inlineVal = cluster.attachedValue.startsWith('=') ? cluster.attachedValue.slice(1) : cluster.attachedValue;
      if (inlineVal.length === 0 && isTrailingSentinelNext && nextTok === '__BODY__') {
        return { matched: true, consumesNext: true, script: '__BODY__', hitSentinel: true };
      }
      return { matched: true, consumesNext: false, script: inlineVal };
    }
  }
  return { matched: false };
}

function stepPmCallFlag(
  baseNoExt: string,
  a: string,
  nextArg: string | undefined,
  sawDelegateSub: boolean,
  callScripts: string[],
  pendingNpmCalls: string[],
  isTrailingSentinelNext: boolean,
): { matched: boolean; consumesNext: boolean; hitSentinel: boolean; hitPendingSentinel: boolean } {
  const acceptsCallFlag = baseNoExt === 'npx' || baseNoExt === 'bunx' || (baseNoExt === 'npm' && sawDelegateSub);
  if (!acceptsCallFlag && !(baseNoExt === 'npm' && !sawDelegateSub)) {
    return { matched: false, consumesNext: false, hitSentinel: false, hitPendingSentinel: false };
  }
  const callArg = readPmCallArg(baseNoExt, a, nextArg, isTrailingSentinelNext);
  if (!callArg.matched) return { matched: false, consumesNext: false, hitSentinel: false, hitPendingSentinel: false };
  if (callArg.script !== null && callArg.script.length > 0) (acceptsCallFlag ? callScripts : pendingNpmCalls).push(callArg.script);
  return {
    matched: true,
    consumesNext: callArg.consumesNext,
    hitSentinel: Boolean(callArg.hitSentinel && acceptsCallFlag),
    hitPendingSentinel: Boolean(callArg.hitSentinel && !acceptsCallFlag),
  };
}

export function extractPmWrapperBody(
  baseNoExt: string,
  args: readonly string[],
  joinArgvFn: (tokens: readonly string[]) => string,
  callOnly = false,
  allowPendingNpm = false,
  probeSentinel = false,
): string | null {
  let sawDelegateSub = !(baseNoExt === 'pnpm' || baseNoExt === 'npm' || baseNoExt === 'bun');
  let skippedYarnSub = false;
  let pnpmShellMode = false;
  let matchedTrailingSentinel = false;
  let matchedPendingSentinel = false;
  const callScripts: string[] = [];
  const pendingNpmCalls: string[] = [];
  // [INVARIANT]: Only `probeSentinel: true` callers treat the trailing appended `'__BODY__'` sentinel as a probe hit so literal `__BODY__` in real argv cannot drop subsequent flags.
  const finishExtract = (tail?: string | null): string | null => {
    if (probeSentinel && (matchedTrailingSentinel || (allowPendingNpm && matchedPendingSentinel))) return '__BODY__';
    if (callOnly) return null;
    const parts = tail !== undefined && tail !== null && tail.length > 0 ? [...callScripts, tail] : callScripts;
    return parts.length > 0 ? parts.join('; ') : null;
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined) continue;
    if (a === '--') {
      if (callScripts.length === 0 && pendingNpmCalls.length > 0) callScripts.push(...pendingNpmCalls);
      const tail = callOnly || i + 1 >= args.length ? null : (pnpmShellMode ? args.slice(i + 1).join(' ') : joinArgvFn(args.slice(i + 1)));
      return finishExtract(tail);
    }
    const isTrailingSentinelNext = probeSentinel && i + 1 === args.length - 1;
    const callStep = stepPmCallFlag(baseNoExt, a, args[i + 1], sawDelegateSub, callScripts, pendingNpmCalls, isTrailingSentinelNext);
    if (callStep.matched) {
      if (callStep.hitSentinel) matchedTrailingSentinel = true;
      if (callStep.hitPendingSentinel) matchedPendingSentinel = true;
      if (callStep.consumesNext) i++;
      continue;
    }
    if ((baseNoExt === 'pnpm' || baseNoExt === 'pnpx') && (a === '--shell-mode' || a === '--shell-mode=true' || (sawDelegateSub && (a === '-c' || a === '-s')))) {
      pnpmShellMode = true;
      continue;
    }
    if (baseNoExt !== 'pnpm' && baseNoExt !== 'pnpx' && baseNoExt !== 'npx' && baseNoExt !== 'bunx' && baseNoExt !== 'npm' && a === '-c') {
      i++;
      continue;
    }
    const eqIdx = a.indexOf('=');
    const flagKey = eqIdx === -1 ? a : a.slice(0, eqIdx);
    if ((eqIdx === -1 && isPmCommonValueFlag(baseNoExt, flagKey)) || isPmShortValueConsumingNext(baseNoExt, a, false)) { i++; continue; }
    if (a.startsWith('-')) continue;
    const low = a.toLowerCase();
    if (!sawDelegateSub) {
      if (low === 'test') return callOnly ? null : `${baseNoExt} ${joinArgvFn(args.slice(i))}`;
      if (!PM_DELEGATE_SUBCOMMANDS.has(low)) return null;
      if ((low === 'exec' || low === 'x') && pendingNpmCalls.length > 0) {
        callScripts.push(...pendingNpmCalls);
        pendingNpmCalls.length = 0;
      }
      sawDelegateSub = true;
      continue;
    }
    if (baseNoExt === 'yarn' && !skippedYarnSub && PM_DELEGATE_SUBCOMMANDS.has(low)) { skippedYarnSub = true; continue; }
    const posTail = callOnly ? null : (low === 'test' ? `${baseNoExt} ${joinArgvFn(args.slice(i))}` : (pnpmShellMode ? args.slice(i).join(' ') : joinArgvFn(args.slice(i))));
    return finishExtract(posTail);
  }
  return finishExtract();
}

export function isDirectPmCallPrefixWithFinder(
  base: string,
  segTokens: readonly string[],
  segCmdIdx: number,
  findCmdIdx: (tokens: readonly string[]) => number,
  joinArgvFn: (tokens: readonly string[]) => string,
): boolean {
  if (!PM_CALL_CAPABLE_BASES.has(base)) return false;
  const cmdIdx = segCmdIdx >= 0 ? segCmdIdx : findCmdIdx(segTokens);
  if (cmdIdx < 0 || cmdIdx >= segTokens.length) return false;
  return extractPmWrapperBody(base, [...segTokens.slice(cmdIdx + 1), '__BODY__'], joinArgvFn, true, true, true) === '__BODY__';
}
