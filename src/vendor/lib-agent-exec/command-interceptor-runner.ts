// @ts-nocheck
// [INTENT]: Dispatches built-in/custom command interceptors and runs wrapped inner-command shadow checks.
import { WRAPPER_OR_PM_CHAIN_SET, parseEnvSplitFlagArg } from './argv/tool-specs.js';
import { convertToWslPath } from './command-utils.js';
import {
  type ExecutionContext,
  cloudCliInterceptor,
  dockerInterceptor,
  gitInterceptor,
  packageManagerInterceptor,
  replTuiInterceptor,
  systemInterceptor,
} from './interceptors/index.js';
import { pmExecRewrittenToBunPayloads } from './interceptors/package-manager-js-rewrites.js';
import { unwrapShellWrapperChain } from './interceptors/repl-tui-constants.js';
import { exitBlockedInterceptor } from './interceptors/utils.js';
import type { ExecPayload } from './schema.js';
import { ANSI_RESET, ANSI_WARN } from './ansi.js';

export const customInterceptors: Array<(ctx: ExecutionContext) => void> = [];

const SHELL_RUNNER_SET = new Set(['pwsh', 'powershell', 'sh', 'bash', 'cmd', 'wsl']);
export const CMD_EXT_STRIP_RE = /\.(exe|cmd|bat|com|ps1)$/i;
const OUTER_DIR_FLAG_RE = /(?:^|[\s=])-(?:[a-zA-Z0-9]*[CDR]|-(?:dir|cwd|prefix|chdir|chroot|[cC][dD])(?:=|\s|$))/;
const INLINE_PM_C_FLAG_RE = /^-[a-bd-oq-zA-Z]*c$/;

function dispatchSingleCommandInterceptors(ctx: ExecutionContext, runSystem: boolean): void {
  if (runSystem) systemInterceptor(ctx);
  gitInterceptor(ctx);
  dockerInterceptor(ctx);
  packageManagerInterceptor(ctx);
  cloudCliInterceptor(ctx);
  replTuiInterceptor(ctx);
}

// [SIDE-EFFECT]: Exits via `exitWithError` (or `exitBlockedInterceptor(1)`) when wrapper nesting exceeds 16 levels.
function runWrappedInnerInterceptors(ctx: ExecutionContext, exitWithError?: (message: string) => never): void {
  if (ctx.payload.type !== 'command') return;
  const origBase = (ctx.cmdBasename.includes('/') || ctx.cmdBasename.includes('\\')
    ? ctx.cmdBasename.replace(/^.*[/\\]/, '')
    : ctx.cmdBasename).toLowerCase();
  if (!WRAPPER_OR_PM_CHAIN_SET.has(origBase)) return;
  const unwrapped = unwrapShellWrapperChain(origBase, ctx.args, pmExecRewrittenToBunPayloads.has(ctx.payload) ? true : 'exec-only');
  if (unwrapped.truncated === true) {
    const msg = 'Blocked excessively nested command wrapper chain (>16 levels). Simplify the invocation.';
    if (exitWithError) {
      exitWithError(msg);
    }
    console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: ${msg}${ANSI_RESET}`);
    exitBlockedInterceptor(1);
  }
  if (unwrapped.cmdBasename === origBase || unwrapped.cmdBasename.length === 0) return;
  const innerOffset = ctx.args.length - unwrapped.args.length;
  const origInnerLen = unwrapped.args.length;
  const isWslWrapper = origBase === 'wsl' || origBase === 'wsl.exe' || unwrapped.viaWsl;
  const prevFlag = innerOffset >= 2 ? (ctx.args[innerOffset - 2] ?? '') : '';
  const innerMatchesSlice = innerOffset >= 1
    && (ctx.args[innerOffset - 1] ?? '').replace(/^.*[/\\]/, '').toLowerCase().replace(CMD_EXT_STRIP_RE, '')
      === unwrapped.cmdBasename.replace(CMD_EXT_STRIP_RE, '')
    && unwrapped.args.every((a, i) => ctx.args[innerOffset + i] === a)
    && prevFlag !== '-c' && prevFlag !== '--call' && parseEnvSplitFlagArg(prevFlag) === null
    && !INLINE_PM_C_FLAG_RE.test(prevFlag);
  const shadowPayload: Extract<ExecPayload, { type: 'command' }> = {
    ...ctx.payload, type: 'command', command: unwrapped.cmdBasename, args: [...unwrapped.args], ...(isWslWrapper ? { target: 'wsl2' } : {}),
  };
  const shadowEnvOverrides: Record<string, string> = {};
  if (ctx.envOverrides['NODE_OPTIONS'] !== undefined) shadowEnvOverrides['NODE_OPTIONS'] = ctx.envOverrides['NODE_OPTIONS'];
  if (ctx.envOverrides['NODE_PATH'] !== undefined) shadowEnvOverrides['NODE_PATH'] = ctx.envOverrides['NODE_PATH'];
  const shadowCtx: ExecutionContext = {
    cmdBasename: unwrapped.cmdBasename, args: shadowPayload.args ?? [], envOverrides: shadowEnvOverrides, payload: shadowPayload, ...(ctx.cwd !== undefined ? { cwd: ctx.cwd } : {}),
  };
  dispatchSingleCommandInterceptors(shadowCtx, true);
  const cmdChanged = shadowCtx.cmdBasename !== unwrapped.cmdBasename;
  const cwdChanged = shadowPayload.cwd !== ctx.payload.cwd;
  const hasOuterDirFlag = innerOffset >= 2 && ctx.args.slice(0, innerOffset - 1).some(a => OUTER_DIR_FLAG_RE.test(a));
  // [INVARIANT]: Skip splicing shadow-rewritten inner args when an outer dir flag or WSL boundary shifts cwd semantics.
  const skipCwdSplice = cwdChanged && ((isWslWrapper && ctx.payload.target !== 'wsl2') || hasOuterDirFlag);
  const canReplaceCmd = cmdChanged && innerMatchesSlice && !skipCwdSplice;
  if (innerMatchesSlice && !skipCwdSplice && (!cmdChanged || canReplaceCmd)) {
    const mapWslPath = isWslWrapper && process.platform === 'win32' && ctx.payload.target !== 'wsl2';
    let unwrappedArgSet: Set<string> | null = null;
    const splicedArgs = mapWslPath ? shadowCtx.args.map(a => (/^[a-zA-Z]:[/\\]/.test(a) && !(unwrappedArgSet ??= new Set(unwrapped.args)).has(a) ? convertToWslPath(a) : a)) : shadowCtx.args;
    const nextCmd = canReplaceCmd && mapWslPath && /^[a-zA-Z]:[/\\]/.test(shadowCtx.cmdBasename) ? convertToWslPath(shadowCtx.cmdBasename) : shadowCtx.cmdBasename;
    if (canReplaceCmd) ctx.args.splice(innerOffset - 1, origInnerLen + 1, nextCmd, ...splicedArgs);
    else ctx.args.splice(innerOffset, origInnerLen, ...splicedArgs);
    ctx.payload.args = ctx.args;
  }
  if (!cmdChanged || canReplaceCmd || !innerMatchesSlice) {
    for (const k in shadowCtx.envOverrides) {
      if (!Object.hasOwn(shadowCtx.envOverrides, k)) continue;
      const v = shadowCtx.envOverrides[k];
      if (v !== undefined && ctx.envOverrides[k] !== v) ctx.envOverrides[k] = v;
    }
    if (innerMatchesSlice && !isWslWrapper && shadowPayload.target === 'wsl2') ctx.payload.target = 'wsl2';
    if (innerMatchesSlice && !hasOuterDirFlag && cwdChanged && shadowPayload.cwd !== undefined && (!isWslWrapper || ctx.payload.target === 'wsl2')) ctx.payload.cwd = shadowPayload.cwd;
    if (shadowPayload.timeoutMs !== undefined && ctx.payload.timeoutMs !== 0 && (ctx.payload.timeoutMs === undefined || shadowPayload.timeoutMs > ctx.payload.timeoutMs)) ctx.payload.timeoutMs = shadowPayload.timeoutMs;
    if (shadowPayload.bypassInterceptors !== undefined) ctx.payload.bypassInterceptors = shadowPayload.bypassInterceptors;
  }
}

function runBuiltInInterceptors(ctx: ExecutionContext, initialInterceptedBase: string, exitWithError?: (message: string) => never): void {
  const currentBase = ctx.cmdBasename.replace(CMD_EXT_STRIP_RE, '');
  const hasTemplateOverride = ctx.payload.templateOverride !== undefined;
  const isCmdRewrite = ctx.payload.type === 'command' && currentBase !== initialInterceptedBase && !SHELL_RUNNER_SET.has(currentBase);
  dispatchSingleCommandInterceptors(ctx, hasTemplateOverride || isCmdRewrite);
  runWrappedInnerInterceptors(ctx, exitWithError);
}

export function runCommandInterceptors(
  ctx: ExecutionContext,
  callerBypassed: boolean,
  isNestedAgentExec: boolean,
  initialInterceptedBase: string,
  exitWithError?: (message: string) => never,
): void {
  if (!isNestedAgentExec && !callerBypassed) {
    if (ctx.payload.templateOverride !== undefined && (ctx.payload.type === 'command' || ctx.payload.type === 'script')) {
      const shadowPayload: ExecPayload = { ...ctx.payload, type: 'command', command: ctx.cmdBasename, args: [...ctx.args] };
      const shadowCtx: ExecutionContext = { ...ctx, payload: shadowPayload, args: shadowPayload.args ?? [] };
      runBuiltInInterceptors(shadowCtx, '', exitWithError);
      ctx.cmdBasename = shadowCtx.cmdBasename;
      ctx.args = shadowCtx.args;
      ctx.payload.args = ctx.args;
      ctx.payload.target = shadowPayload.target;
      ctx.payload.cwd = shadowPayload.cwd;
      if (shadowPayload.timeoutMs !== undefined && ctx.payload.timeoutMs !== 0 && (ctx.payload.timeoutMs === undefined || shadowPayload.timeoutMs > ctx.payload.timeoutMs)) ctx.payload.timeoutMs = shadowPayload.timeoutMs;
      if (shadowPayload.bypassInterceptors !== undefined) ctx.payload.bypassInterceptors = shadowPayload.bypassInterceptors;
    } else {
      runBuiltInInterceptors(ctx, initialInterceptedBase, exitWithError);
    }
  }
  for (const interceptor of customInterceptors) interceptor(ctx);
}
