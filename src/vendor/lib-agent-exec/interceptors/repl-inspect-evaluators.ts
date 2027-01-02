// @ts-nocheck
import { type PmDelegationResult, inspectPmWrapperTokens } from '../argv/wrapper-unwrapper.js';
import { PM_WRAPPER_BASES, POSIX_SHELL_BASE_SET as POSIX_SHELL_BASES } from '../argv/tool-specs.js';
import { DB_CLIENT_BASE_NAMES } from './repl-db-ssh-parsers.js';
import { NODE_VALUE_FLAGS, inspectJsShortCluster, isNodeShortEvalCluster } from './repl-runtime-parsers.js';
import { type BodyInvocation, parsePosixShellInvocation } from './repl-shell-wrapper-peeler.js';

const BUN_DENO_SUBCMDS: ReadonlySet<string> = new Set(['run', 'test', 'bench', 'serve', 'task', 'eval', 'x', 'exec']);

const pmDelegationCache = new WeakMap<BodyInvocation, PmDelegationResult | null>();

export function getCachedPmDelegation(inv: BodyInvocation): PmDelegationResult | null {
  let cached = pmDelegationCache.get(inv);
  if (cached === undefined) {
    let resolved: PmDelegationResult | null = null;
    if (PM_WRAPPER_BASES.has(inv.base)) {
      let curBase = inv.base;
      let curArgs: readonly string[] = inv.args;
      for (let hop = 0; hop < 16; hop++) {
        const pm = inspectPmWrapperTokens(curBase, curArgs, true);
        if (pm === null) break;
        resolved = pm;
        if (!PM_WRAPPER_BASES.has(pm.base)) break;
        curBase = pm.base;
        curArgs = pm.args;
      }
    }
    cached = resolved;
    pmDelegationCache.set(inv, cached);
  }
  return cached;
}

export function normalizeLongFlag(rawKey: string): string {
  const low = rawKey.toLowerCase();
  return low.startsWith('--') ? `--${low.slice(2).replaceAll('_', '-')}` : low;
}

function isInspectorLongFlag(normKey: string): boolean {
  return normKey === '--inspect'
    || normKey === '--inspect-brk'
    || normKey === '--inspect-wait'
    || normKey === '--inspect-port'
    || normKey === '--debug-port';
}

function scanPythonShortCluster(
  arg: string,
  nextArg: string | undefined,
): 'interactive' | 'stop-false' | 'consume-next' | 'skip-rest' | 'continue' {
  for (let k = 1; k < arg.length; k++) {
    const ch = arg.charAt(k);
    if (ch === 'i') return 'interactive';
    if (ch === 'c') return 'stop-false';
    if (ch === 'm') {
      const modName = k + 1 < arg.length ? arg.slice(k + 1) : nextArg;
      return modName?.toLowerCase() === 'pdb' ? 'interactive' : 'stop-false';
    }
    if (ch === 'W' || ch === 'X') {
      return k === arg.length - 1 ? 'consume-next' : 'skip-rest';
    }
  }
  return 'continue';
}

function checkPythonInteractiveFlags(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') return false;
    const eq = a.indexOf('=');
    const rawKey = eq === -1 ? a : a.slice(0, eq);
    if (rawKey.toLowerCase() === '--interactive') return true;
    if (rawKey === '--check-hash-based-pycs') {
      if (eq === -1) i += 1;
      continue;
    }
    if (a.startsWith('--')) continue;
    if (a.startsWith('-') && a.length > 1) {
      const clusterRes = scanPythonShortCluster(a, args[i + 1]);
      if (clusterRes === 'interactive') return true;
      if (clusterRes === 'stop-false') return false;
      if (clusterRes === 'consume-next') i += 1;
      continue;
    }
    return false;
  }
  return false;
}

function checkJsOrReplInspectorFlags(base: string, args: readonly string[], replBaseSet: ReadonlySet<string>): boolean {
  const isNode = base === 'node';
  const isBunOrDeno = base === 'bun' || base === 'deno';
  const isJs = isNode || isBunOrDeno || base === 'tsx' || base === 'ts-node';
  if (!isJs && !replBaseSet.has(base)) return false;

  let skippedSubcmd = !isBunOrDeno;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') return false;
    const eq = a.indexOf('=');
    const rawKey = eq === -1 ? a : a.slice(0, eq);
    const normKey = normalizeLongFlag(rawKey);
    if (isInspectorLongFlag(normKey)) return true;
    const jsShort = isJs && eq === -1 ? inspectJsShortCluster(rawKey, isBunOrDeno) : null;
    if (isJs && (normKey === '--interactive' || jsShort?.hasInteractive === true)) return true;
    if (rawKey === '-e' || rawKey === '-p' || normKey === '--eval' || normKey === '--print' || jsShort?.consumesNext === true) {
      if (eq === -1) i += 1;
      continue;
    }
    if (a.startsWith('-')) {
      if (eq === -1 && (NODE_VALUE_FLAGS.has(rawKey) || NODE_VALUE_FLAGS.has(normKey) || (isBunOrDeno && rawKey === '-c'))) {
        i += 1;
      }
      continue;
    }
    if (!skippedSubcmd && BUN_DENO_SUBCMDS.has(a.toLowerCase())) {
      skippedSubcmd = true;
      continue;
    }
    return false;
  }
  return false;
}

const PYTHON_BASE_RE = /^python(?:3(?:\.\d+)?)?$/;

/** [INTENT]: Match interactive/inspector flags (`-i`, `--interactive`, `--inspect*`, `--debug-port`, `python -m pdb`) across parsed `BodyInvocation`s. */
export function findInteractiveFlagInInvocations(
  invocations: readonly BodyInvocation[],
  replBaseSet: ReadonlySet<string>,
): string | null {
  for (const inv of invocations) {
    const { base, args, rawCmd } = inv;
    if (POSIX_SHELL_BASES.has(base)) {
      if (parsePosixShellInvocation(args).sawInteractive) return rawCmd;
      continue;
    }
    if (PYTHON_BASE_RE.test(base)) {
      if (checkPythonInteractiveFlags(args)) return rawCmd;
      continue;
    }
    if (!DB_CLIENT_BASE_NAMES.has(base) && checkJsOrReplInspectorFlags(base, args, replBaseSet)) {
      return rawCmd;
    }
    const pm = getCachedPmDelegation(inv);
    if (pm !== null) {
      if (POSIX_SHELL_BASES.has(pm.base) && parsePosixShellInvocation(pm.args).sawInteractive) return pm.rawTarget;
      if (PYTHON_BASE_RE.test(pm.base) && checkPythonInteractiveFlags(pm.args)) return pm.rawTarget;
      if (!DB_CLIENT_BASE_NAMES.has(pm.base) && checkJsOrReplInspectorFlags(pm.base, pm.args, replBaseSet)) return pm.rawTarget;
    }
  }
  return null;
}

function hasNodeInspectFirstPositional(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') return false;
    const eq = a.indexOf('=');
    const rawKey = eq === -1 ? a : a.slice(0, eq);
    const normKey = normalizeLongFlag(rawKey);
    if (rawKey === '-e' || rawKey === '-p' || normKey === '--eval' || normKey === '--print' || normKey === '--run' || isNodeShortEvalCluster(rawKey)) {
      return false;
    }
    if (a.startsWith('-')) {
      if (eq === -1 && (NODE_VALUE_FLAGS.has(rawKey) || NODE_VALUE_FLAGS.has(normKey))) i += 1;
      continue;
    }
    return a.toLowerCase() === 'inspect';
  }
  return false;
}

export function isPrePositionalWatchHelp(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--help' || a === '--version' || a === '-h' || a === '-v') return true;
    if (a === undefined || a === '--' || !a.startsWith('-')) return false;
    if (a === '-n' || a === '--interval') i++;
  }
  return false;
}

export function findNodeInspectSubcmdInInvocations(invocations: readonly BodyInvocation[]): string | null {
  for (const inv of invocations) {
    if (inv.base === 'node' && hasNodeInspectFirstPositional(inv.args)) return inv.rawCmd;
    const pm = getCachedPmDelegation(inv);
    if (pm !== null && pm.base === 'node' && hasNodeInspectFirstPositional(pm.args)) return pm.rawTarget;
  }
  return null;
}
