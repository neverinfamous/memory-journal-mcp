// @ts-nocheck
import path from 'node:path';
import { normalizeToolBasename } from '../argv/tool-specs.js';
import { NESTED_NODE_ONLY_VALUE_FLAGS, NESTED_SAFE_BOOL_FLAGS, NESTED_SAFE_VALUE_FLAGS } from '../nested-agent-exec.js';

const NESTED_RUNNER_SUBCMDS = new Set(['run', 'exec', 'x', 'dlx']);
const NESTED_JS_WRAPPERS = new Set(['bun', 'node', 'tsx', 'ts-node']);
const NESTED_DISALLOWED_FLAGS = new Set([
  '-r', '--require', '--import', '--preload', '--env-file', '--env-file-if-exists',
  '--loader', '--experimental-loader', '-c', '--config', '--config-file',
  '--experimental-config-file', '--experimental-default-config-file', '--openssl-config',
  '--snapshot-blob', '--build-snapshot-config', '--build-sea', '--experimental-sea-config',
  '--vfs-load', '--experimental-vfs', '--experimental-package-map', '--tls-keylog', '--localstorage-file',
  '--redirect-warnings', '--experimental-policy', '--policy-integrity',
  '--test', '--test-global-setup', '--test-reporter', '--test-reporter-destination',
  '--watch', '--hot', '--inspect', '--inspect-brk', '--inspect-wait', '--inspect-port', '--debug-port',
  '-e', '--eval', '--print', '--run', '-d', '--define', '--tsconfig', '--tsconfig-override',
]);
const CANONICAL_AGENT_EXEC_SUFFIX_RE = /(?:^|\/)(?:\.agents\/(?:scripts|dist\/agent-exec)|bin|dist)\/agent-exec\.(?:ts|js)$/;
const NESTED_PKG_NAME_SET = new Set(['tsx', 'ts-node']);
const INNER_BIN_EXT_RE = /\.(?:exe|cmd)$/i;
const NESTED_SHORT_UNSAFE_RE = /[epridc]/i;
const WIN_DRIVE_ABS_RE = /^[a-zA-Z]:[/\\]/;

function isStrictAbsoluteScriptPath(arg: string): boolean {
  return process.platform === 'win32' ? WIN_DRIVE_ABS_RE.test(arg) : arg.startsWith('/');
}

function isBareWrapperToken(arg: string): boolean {
  return !arg.includes('/') && !arg.includes('\\') && !arg.includes(':');
}

const AGENT_EXEC_HINT_RE = /agent-exec/i;

/** [BOUNDARY]: Fail-closed matcher for canonical agent-exec.{ts,js} invocations; returns null on unsafe runtime flags, --, -, or non-canonical script paths. */
export function findNestedAgentExecScript(
  args: readonly string[],
  startIdx = 0,
  outerCmdBasename?: string,
): { script: string; usedPackageFlag: boolean } | null {
  let hasAgentExecHint = false;
  for (let i = startIdx; i < args.length; i++) {
    const a = args[i];
    if (a !== undefined && AGENT_EXEC_HINT_RE.test(a)) { hasAgentExecHint = true; break; }
  }
  if (!hasAgentExecHint) return null;
  let sawSubcmd = false, sawBunX = false, sawWrapper = false, usedPackageFlag = false, sawFilter = false;
  const outerBase = outerCmdBasename !== undefined ? normalizeToolBasename(outerCmdBasename) : undefined;
  const isOuterJsRuntime = outerBase !== undefined && NESTED_JS_WRAPPERS.has(outerBase);
  const isConditionsRunner = outerBase === 'node' || outerBase === 'bun' || outerBase === 'tsx';
  const isPkgExecOuter = outerBase === 'npx' || outerBase === 'pnpx' || outerBase === 'bunx';
  const isPmOuter = outerBase === 'pnpm' || outerBase === 'npm' || outerBase === 'yarn';
  for (let i = startIdx; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    const low = arg.toLowerCase();
    if (arg === '--' || arg === '-') return null;
    if (!arg.startsWith('-')) {
      const allowSubcmd = outerBase === undefined ? NESTED_RUNNER_SUBCMDS.has(low) : ((outerBase === 'bun' && (low === 'run' || low === 'x')) || (isPmOuter && (low === 'exec' || low === 'dlx')));
      if (!sawSubcmd && !sawWrapper && allowSubcmd) { sawSubcmd = true; sawBunX = outerBase === 'bun' && low === 'x'; continue; }
      const base = path.posix.basename(arg.replace(/\\/g, '/')).toLowerCase();
      if (base === 'agent-exec.ts' || base === 'agent-exec.js') {
        if (sawFilter && !isStrictAbsoluteScriptPath(arg)) return null;
        const normArgPath = arg.replace(/\\/g, '/').toLowerCase();
        const canon = normArgPath === 'agent-exec.ts' || normArgPath === 'agent-exec.js' || CANONICAL_AGENT_EXEC_SUFFIX_RE.test(normArgPath);
        return canon ? { script: arg, usedPackageFlag } : null;
      }
      const allowInner = outerBase === undefined || isPkgExecOuter || (isPmOuter && sawSubcmd) || sawBunX;
      if (!sawWrapper && allowInner && isBareWrapperToken(arg)) {
        const noExt = base.replace(INNER_BIN_EXT_RE, '');
        if (NESTED_JS_WRAPPERS.has(noExt)) { sawWrapper = true; continue; }
      }
      return null;
    }
    const eqIdx = low.indexOf('=');
    const origRawFlag = eqIdx === -1 ? arg : arg.slice(0, eqIdx);
    const rawFlag = eqIdx === -1 ? low : low.slice(0, eqIdx);
    const normFlag = rawFlag.startsWith('--')
      ? (rawFlag.includes('_') ? `--${rawFlag.slice(2).replaceAll('_', '-')}` : rawFlag)
      : origRawFlag;
    if (NESTED_DISALLOWED_FLAGS.has(rawFlag) || NESTED_DISALLOWED_FLAGS.has(normFlag) || normFlag.startsWith('--inspect-') || normFlag.startsWith('--watch-')) return null;
    if (rawFlag === '-p' || normFlag === '--package') {
      if (isOuterJsRuntime || sawWrapper || !isPkgExecOuter) return null;
      const pkgVal = (eqIdx === -1 ? args[++i] : low.slice(eqIdx + 1))?.toLowerCase();
      if (pkgVal === undefined || !NESTED_PKG_NAME_SET.has(pkgVal)) return null;
      usedPackageFlag = true;
      continue;
    }
    if (!rawFlag.startsWith('--') && rawFlag.length >= 2 && NESTED_SHORT_UNSAFE_RE.test(rawFlag.slice(1))) return null;
    const isFilter = !sawSubcmd && !sawWrapper && (rawFlag === '--filter' || normFlag === '--filter' || origRawFlag === '-F');
    if (isFilter && outerBase !== 'pnpm') return null;
    const isSafeCond = (isConditionsRunner || eqIdx !== -1)
      && (NESTED_SAFE_VALUE_FLAGS.has(origRawFlag) || NESTED_SAFE_VALUE_FLAGS.has(rawFlag) || NESTED_SAFE_VALUE_FLAGS.has(normFlag));
    const isNodeOnlyVal = (outerBase === 'node' || eqIdx !== -1)
      && (NESTED_NODE_ONLY_VALUE_FLAGS.has(rawFlag) || NESTED_NODE_ONLY_VALUE_FLAGS.has(normFlag));
    if (isSafeCond || isNodeOnlyVal || isFilter) {
      if (isFilter) sawFilter = true;
      if (eqIdx === -1) {
        const nextVal = args[i + 1];
        if (nextVal === undefined || nextVal.startsWith('-')) return null;
        i++;
      }
      continue;
    }
    const boolKey = origRawFlag.startsWith('--') ? normFlag : origRawFlag;
    if (eqIdx === -1 && NESTED_SAFE_BOOL_FLAGS.has(boolKey)) continue;
    return null;
  }
  return null;
}

export function nestedAgentExec(args: readonly string[], startIdx = 0, outerCmdBasename?: string): boolean {
  return findNestedAgentExecScript(args, startIdx, outerCmdBasename) !== null;
}
