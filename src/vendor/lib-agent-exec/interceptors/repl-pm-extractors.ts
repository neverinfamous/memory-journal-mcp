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
): { matched: true; consumesNext: boolean; script: string | null } | { matched: false } {
  if (tok === '-c' || tok === '--call' || tok === '--call=' || tok === '-c=') return { matched: true, consumesNext: true, script: nextTok ?? null };
  if (tok.startsWith('--call=')) return { matched: true, consumesNext: false, script: tok.slice('--call='.length) };
  if (tok.startsWith('-c=')) return { matched: true, consumesNext: false, script: tok.slice(3) };
  if (!tok.startsWith('--') && tok.startsWith('-')) {
    const shortChars = getPmShortValueChars(baseNoExt);
    const cluster = parseShortOptionCluster(tok, shortChars, PM_SHORT_BOOL_CHARS);
    if (cluster !== null && cluster.terminalChar === 'c') {
      if (cluster.attachedValue === undefined) return { matched: true, consumesNext: true, script: nextTok ?? null };
      const inlineVal = cluster.attachedValue.startsWith('=') ? cluster.attachedValue.slice(1) : cluster.attachedValue;
      return { matched: true, consumesNext: false, script: inlineVal };
    }
  }
  return { matched: false };
}

export function extractPmWrapperBody(
  baseNoExt: string,
  args: readonly string[],
  joinArgvFn: (tokens: readonly string[]) => string,
  callOnly = false,
  allowPendingNpm = false,
): string | null {
  let sawDelegateSub = !(baseNoExt === 'pnpm' || baseNoExt === 'npm' || baseNoExt === 'bun');
  let skippedYarnSub = false;
  let pnpmShellMode = false;
  const callScripts: string[] = [];
  const pendingNpmCalls: string[] = [];
  const finishExtract = (tail?: string | null): string | null => {
    if (callScripts.includes('__BODY__') || (allowPendingNpm && pendingNpmCalls.includes('__BODY__'))) return '__BODY__';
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
    const acceptsCallFlag = baseNoExt === 'npx' || baseNoExt === 'bunx' || (baseNoExt === 'npm' && sawDelegateSub);
    if (acceptsCallFlag || (baseNoExt === 'npm' && !sawDelegateSub)) {
      const callArg = readPmCallArg(baseNoExt, a, args[i + 1]);
      if (callArg.matched) {
        if (callArg.script !== null && callArg.script.length > 0) (acceptsCallFlag ? callScripts : pendingNpmCalls).push(callArg.script);
        if (callArg.consumesNext) i++;
        continue;
      }
    } else if (baseNoExt === 'pnpm' || baseNoExt === 'pnpx') {
      if (a === '--shell-mode' || a === '--shell-mode=true' || (sawDelegateSub && (a === '-c' || a === '-s'))) {
        pnpmShellMode = true;
        continue;
      }
    } else if (a === '-c') {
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
      if (PM_DELEGATE_SUBCOMMANDS.has(low)) {
        if ((low === 'exec' || low === 'x') && pendingNpmCalls.length > 0) {
          callScripts.push(...pendingNpmCalls);
          pendingNpmCalls.length = 0;
        }
        sawDelegateSub = true;
        continue;
      }
      return null;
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
  return extractPmWrapperBody(base, [...segTokens.slice(cmdIdx + 1), '__BODY__'], joinArgvFn, true, true) === '__BODY__';
}
