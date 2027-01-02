// @ts-nocheck
import { parseShortOptionCluster } from '../argv/argv-scanner.js';
import { SHORT_VALUE_CHAR_SET_BY_TOOL, charSetFrom } from '../argv/tool-specs.js';
import {
  FLAGS_WITH_ARG_SET_BY_TOOL,
  convertToWindowsPath,
  convertToWslPath,
  getPositionalArgIndices,
  inspectCombinedShortFlag,
} from '../command-utils.js';
import { emitInterceptBanner, resolveNativeBinary } from '../utils.js';
import { collectWslPathExemptIndices } from '../wsl-command-wrapper.js';
import { findJqArgsStopIndex } from './jq-sanitizer.js';
import { stripExeForWsl } from './system-command-context.js';
import type { ExecutionContext } from './types.js';
import { findJqDoubleDashIndex, scanJqExternalFlags } from './utils.js';
import { ANSI_RESET, ANSI_WARN } from '../ansi.js';

const WRAPPER_SHELL_SET: ReadonlySet<string> = new Set(['sh', 'bash', 'pwsh', 'powershell', 'cmd']);
const SED_SPLIT_RANGE_RE = /^(\d+)\s+(\d+|\$)([pd=!q])$/;
const SED_WS_RE = /\s/;
const JQ_SHORT_VAL_SET: ReadonlySet<string> = SHORT_VALUE_CHAR_SET_BY_TOOL.get('jq') ?? charSetFrom('Lf');
const POSIX_MNT_ARG_RE = /^\/mnt\/[a-zA-Z](?:\/|$)/i;
const MNT_SUBSTR_RE = /\/mnt\//i;

function syncCtxPayloadArgs(ctx: ExecutionContext): void {
  if (ctx.payload.type === 'command') ctx.payload.args = ctx.args;
}

export function convertWslCommandArgs(ctx: ExecutionContext, cmdBasename: string): void {
  if (!ctx.args.some(a => a.includes(':') || a.includes('\\'))) return;
  const exempt = collectWslPathExemptIndices(cmdBasename, ctx.args);
  const isJq = cmdBasename.toLowerCase().replace(/\.exe$/, '') === 'jq';
  const jqValueFlags = isJq ? FLAGS_WITH_ARG_SET_BY_TOOL['jq'] : undefined;
  const ddIdx = isJq ? findJqDoubleDashIndex(ctx.args) : ctx.args.indexOf('--');
  const jqArgsStopIdx = isJq ? findJqArgsStopIndex(ctx.args) : -1;
  let out: string[] | null = null;
  for (let i = 0; i < ctx.args.length; i++) {
    const arg = ctx.args[i] ?? '';
    let converted = arg;
    const afterJqArgs = jqArgsStopIdx !== -1 && i >= jqArgsStopIdx;
    if (!exempt.has(i) && !afterJqArgs) {
      const beforeDd = ddIdx === -1 || i < ddIdx;
      const shortInfo = isJq && beforeDd && !arg.startsWith('--') && arg.startsWith('-') && arg.length > 2
        ? inspectCombinedShortFlag('jq', arg, jqValueFlags)
        : null;
      converted = shortInfo !== null && shortInfo.hasAttachedValue && (shortInfo.tailChar === 'f' || shortInfo.tailChar === 'L')
        ? `${shortInfo.shortPrefix}${convertToWslPath(arg.slice(shortInfo.shortPrefix.length))}`
        : convertToWslPath(arg);
    }
    if (converted !== arg && out === null) out = ctx.args.slice(0, i);
    if (out !== null) out.push(converted);
  }
  if (out !== null) {
    ctx.args = out;
    syncCtxPayloadArgs(ctx);
  }
}

// [SIDE-EFFECT]: Switches `ctx.payload.target` to `wsl2` on missing native `jq`/POSIX targets and rewrites `/mnt/<drive>/` paths for native `jq`.
export function handleJqArm(ctx: ExecutionContext, cmd: string): void {
  if (WRAPPER_SHELL_SET.has(cmd)) return;
  if (process.platform === 'win32' && ctx.payload.target !== 'wsl2') {
    routeWindowsJq(ctx);
    return;
  }
  if (ctx.payload.target === 'wsl2') {
    stripExeForWsl(ctx);
    convertWslCommandArgs(ctx, ctx.cmdBasename);
  }
}

function isLinuxOnlyPosixPath(arg: string): boolean {
  return arg.startsWith('/') && !arg.startsWith('//') && !POSIX_MNT_ARG_RE.test(arg);
}

function hasLinuxOnlyJqTarget(args: string[], precomputedStopIdx?: number): boolean {
  const { hasFromFile, files, libraryPaths } = scanJqExternalFlags(args);
  for (const f of files) if (isLinuxOnlyPosixPath(f)) return true;
  for (const p of libraryPaths) if (isLinuxOnlyPosixPath(p)) return true;
  const argsStopIdx = precomputedStopIdx !== undefined ? precomputedStopIdx : findJqArgsStopIndex(args);
  const posIndices = getPositionalArgIndices('jq', args);
  const filePosIndices = argsStopIdx === -1 ? posIndices : posIndices.filter((idx) => idx < argsStopIdx);
  for (let i = hasFromFile ? 0 : 1; i < filePosIndices.length; i++) {
    const idx = filePosIndices[i];
    const a = idx !== undefined ? args[idx] : undefined;
    if (a !== undefined && isLinuxOnlyPosixPath(a)) return true;
  }
  return false;
}

function routeWindowsJq(ctx: ExecutionContext): void {
  if (resolveNativeBinary('jq') === null) {
    ctx.payload.target = 'wsl2';
    stripExeForWsl(ctx);
    convertWslCommandArgs(ctx, ctx.cmdBasename);
    emitInterceptBanner(`\n   💡 AGENT INTERCEPT: No native 'jq' binary on PATH. Switching execution target to WSL2... (Frictionless Recovery)`);
    return;
  }
  let argsStopIdx: number | undefined;
  const needsLinuxCheck = ctx.args.some(a => a.startsWith('/') || a.includes('=/') || (a.startsWith('-') && a.includes('/')));
  if (needsLinuxCheck) {
    argsStopIdx = findJqArgsStopIndex(ctx.args);
    if (hasLinuxOnlyJqTarget(ctx.args, argsStopIdx)) {
      ctx.payload.target = 'wsl2';
      stripExeForWsl(ctx);
      convertWslCommandArgs(ctx, ctx.cmdBasename);
      emitInterceptBanner(`\n   💡 AGENT INTERCEPT: 'jq' targets a Linux-only POSIX path. Switching execution target to WSL2... (Frictionless Recovery)`);
      return;
    }
  }
  if (!ctx.args.some(a => a.includes('/') && MNT_SUBSTR_RE.test(a))) return;
  const exempt = collectWslPathExemptIndices(ctx.cmdBasename, ctx.args);
  const ddIdx = findJqDoubleDashIndex(ctx.args);
  const stopIdx = argsStopIdx !== undefined ? argsStopIdx : findJqArgsStopIndex(ctx.args);
  let out: string[] | null = null;
  for (let idx = 0; idx < ctx.args.length; idx++) {
    const arg = ctx.args[idx] ?? '';
    const preDd = ddIdx === -1 || idx < ddIdx;
    const afterJqArgs = stopIdx !== -1 && idx >= stopIdx;
    let nextArg = arg;
    if (afterJqArgs) {
      // Leave literal $ARGS.positional operands untouched.
    } else if (!exempt.has(idx) && preDd && (arg.startsWith('--from-file=') || arg.startsWith('--library-path='))) {
      const eqIdx = arg.indexOf('=');
      const val = arg.slice(eqIdx + 1);
      if (POSIX_MNT_ARG_RE.test(val)) nextArg = `${arg.slice(0, eqIdx + 1)}${convertToWindowsPath(val)}`;
    } else if (!exempt.has(idx) && preDd && !arg.startsWith('--')) {
      const cluster = parseShortOptionCluster(arg, JQ_SHORT_VAL_SET);
      if (cluster !== null && JQ_SHORT_VAL_SET.has(cluster.terminalChar) && cluster.attachedValue !== undefined && POSIX_MNT_ARG_RE.test(cluster.attachedValue)) {
        nextArg = `-${cluster.prefixFlags.join('')}${cluster.terminalChar}${convertToWindowsPath(cluster.attachedValue)}`;
      } else if (POSIX_MNT_ARG_RE.test(arg)) nextArg = convertToWindowsPath(arg);
    } else if (!exempt.has(idx) && !preDd && POSIX_MNT_ARG_RE.test(arg)) nextArg = convertToWindowsPath(arg);
    if (nextArg !== arg && out === null) out = ctx.args.slice(0, idx);
    if (out !== null) out.push(nextArg);
  }
  if (out !== null) {
    ctx.args = out;
    syncCtxPayloadArgs(ctx);
  }
}

function healSedSplitRangeToken(expr: string): string | null {
  const m = SED_SPLIT_RANGE_RE.exec(expr);
  return m !== null && m[1] !== undefined && m[2] !== undefined && m[3] !== undefined
    ? `${m[1]},${m[2]}${m[3]}`
    : null;
}

function healSedNextArg(args: readonly string[], idx: number, setAt: (i: number, v: string) => void): void {
  const next = args[idx];
  if (next === undefined) return;
  const healed = healSedSplitRangeToken(next);
  if (healed !== null) setAt(idx, healed);
}

function inspectSedFlagArg(
  args: readonly string[],
  i: number,
  arg: string,
  sedValueFlags: ReadonlySet<string> | undefined,
  setAt: (idx: number, val: string) => void,
): { hasExplicitScript: boolean; advance: number } {
  if (arg.startsWith('--expression=')) {
    const healed = healSedSplitRangeToken(arg.slice('--expression='.length));
    if (healed !== null) setAt(i, `--expression=${healed}`);
    return { hasExplicitScript: true, advance: 0 };
  }
  if (arg.startsWith('--file=')) return { hasExplicitScript: true, advance: 0 };
  if (arg === '-e' || arg === '--expression') {
    healSedNextArg(args, i + 1, setAt);
    return { hasExplicitScript: true, advance: 1 };
  }
  if (arg === '-f' || arg === '--file') return { hasExplicitScript: true, advance: 1 };
  const shortInfo = inspectCombinedShortFlag('sed', arg, sedValueFlags);
  if (shortInfo.tailChar === 'e') {
    if (shortInfo.hasAttachedValue) {
      const healed = healSedSplitRangeToken(arg.slice(shortInfo.shortPrefix.length));
      if (healed !== null) setAt(i, `${shortInfo.shortPrefix}${healed}`);
      return { hasExplicitScript: true, advance: 0 };
    }
    if (shortInfo.takesSeparateValue) {
      healSedNextArg(args, i + 1, setAt);
      return { hasExplicitScript: true, advance: 1 };
    }
    return { hasExplicitScript: true, advance: 0 };
  }
  if (shortInfo.tailChar === 'f') {
    return { hasExplicitScript: true, advance: shortInfo.takesSeparateValue ? 1 : 0 };
  }
  return { hasExplicitScript: false, advance: shortInfo.takesSeparateValue ? 1 : 0 };
}

// [SIDE-EFFECT]: Restores the comma in PowerShell-split sed address ranges (e.g., '1 2p' -> '1,2p') only in -e/--expression or the first positional script.
export function healSedPowerShellRangeArgs(ctx: ExecutionContext): void {
  if (!ctx.args.some((a) => SED_WS_RE.test(a))) return;
  const sedValueFlags = FLAGS_WITH_ARG_SET_BY_TOOL['sed'];
  let out: string[] | null = null;
  let hasExplicitScriptFlag = false;
  let firstPosIdx = -1;
  let seenDoubleDash = false;
  const setAt = (idx: number, val: string): void => {
    out ??= [...ctx.args];
    out[idx] = val;
  };
  for (let i = 0; i < ctx.args.length; i++) {
    const arg = ctx.args[i];
    if (arg === undefined) continue;
    if (!seenDoubleDash && arg === '--') { seenDoubleDash = true; continue; }
    if (!seenDoubleDash && arg.startsWith('-') && arg.length > 1) {
      const res = inspectSedFlagArg(ctx.args, i, arg, sedValueFlags, setAt);
      if (res.hasExplicitScript) hasExplicitScriptFlag = true;
      i += res.advance;
      continue;
    }
    if (firstPosIdx === -1) firstPosIdx = i;
  }
  if (!hasExplicitScriptFlag && firstPosIdx !== -1) {
    const healed = healSedSplitRangeToken(ctx.args[firstPosIdx] ?? '');
    if (healed !== null) setAt(firstPosIdx, healed);
  }
  if (out !== null) {
    ctx.args = out;
    syncCtxPayloadArgs(ctx);
    console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Restored comma in PowerShell-split sed address range... (Frictionless Recovery)${ANSI_RESET}`);
  }
}
