// @ts-nocheck
import { parseShortOptionCluster } from '../argv/argv-scanner.js';
import {
  CURL_SHORT_BOOL_CHARS,
  WGET_SHORT_BOOL_CHARS,
  charSetFrom,
  isPwshNoProfileFlag,
  isPwshNonInteractiveFlag,
  normalizePwshFlagToken,
  shouldSkipPwshValueOperand,
} from '../argv/tool-specs.js';
import { convertToWslPath } from '../command-utils.js';
import { emitInterceptBanner, resolveNativeBinary } from '../utils.js';
import { handleGrepInterception, handleRipgrepInterception, handleFindInterception } from './search-interceptor.js';
import { guardFindActions } from './find-interceptor.js';
import { assertNoUnsafeFdExecFlags, normalizeSearchPackageSpec } from './package-manager-tool-rewrites.js';
import { inspectPmWrapperTokens } from '../argv/wrapper-unwrapper.js';
import { isWrapperOrPmCommand, unwrapShellWrapperChain } from './repl-tui-constants.js';
import { assertNoUnsafeRipgrepExecFlags } from './ripgrep-interceptor.js';
import type { SystemCommandDerived } from './system-command-context.js';
import { INLINE_PWSH_VERSION_VAL_RE, isPwshFileFlag, isPwshInlineStopFlag, stripExeForWsl } from './system-command-context.js';
import { PM_EVAL_WRAPPER_BASES, guardPmSegmentCallAndShellMode, guardShellBodySearchExecFlags } from './system-eval-aliases.js';
import { convertWslCommandArgs, handleJqArm, healSedPowerShellRangeArgs } from './system-jq-sed-arms.js';
import { handleListArm } from './system-list-arm.js';
import type { ExecutionContext } from './types.js';
import { exitBlockedInterceptor, hasPreDoubleDashHelpOrVersion } from './utils.js';
import { ANSI_RESET, ANSI_WARN } from '../ansi.js';

const WRAPPER_SHELL_SET: ReadonlySet<string> = new Set(['sh', 'bash', 'pwsh', 'powershell', 'cmd']);
const CAT_ORIG_SET: ReadonlySet<string> = new Set(['cat', 'cat.exe', 'get-content']);
const GREP_ORIG_SET: ReadonlySet<string> = new Set(['grep', 'grep.exe', 'egrep', 'egrep.exe', 'fgrep', 'fgrep.exe', 'select-string', 'select-string.exe']);
const LIST_ORIG_SET: ReadonlySet<string> = new Set(['ls', 'ls.exe', 'dir', 'dir.exe', 'get-childitem', 'get-childitem.exe', 'gci', 'tree', 'tree.com']);
const CURL_ORIG_SET: ReadonlySet<string> = new Set(['curl', 'curl.exe', 'wget', 'wget.exe', 'invoke-webrequest', 'iwr']);
const POSIX_TOOL_CMD_SET: ReadonlySet<string> = new Set([
  'awk', 'gawk', 'sed', 'sed.exe', 'yq', 'yq.exe', 'find', 'find.exe',
  'tail', 'tail.exe', 'head', 'head.exe', 'wc', 'wc.exe', 'sort', 'sort.exe',
  'uniq', 'uniq.exe', 'tee', 'tee.exe',
]);
const PWSH_CMD_SET: ReadonlySet<string> = new Set(['pwsh', 'pwsh.exe', 'powershell', 'powershell.exe']);
const CURL_OUT_SHORT_VAL_SET: ReadonlySet<string> = charSetFrom('o');
const WGET_OUT_SHORT_VAL_SET: ReadonlySet<string> = charSetFrom('Oo');

// [SIDE-EFFECT]: Dispatches system command arms, mutating `ctx`/`derived`/`payload.target`, and may exit on blocked arms/guards.
export function runSystemCommandArms(ctx: ExecutionContext, derived: SystemCommandDerived, activePositionalArgs?: string[]): void {
  const { cmd, originalCmd, isCommand, hasStdin, embeddedArgs, cmdBasename } = derived;
  if (CAT_ORIG_SET.has(originalCmd)) {
    if (originalCmd === 'get-content') {
      if (embeddedArgs.length > 0 && ctx.args.length === 0) {
        ctx.args = [...embeddedArgs];
        embeddedArgs.length = 0;
        if (ctx.payload.type === 'command') ctx.payload.args = ctx.args;
      }
      ctx.cmdBasename = 'cat';
      if (ctx.payload.type === 'command') ctx.payload.command = 'cat';
      derived.args = ctx.args;
      derived.cmdBasename = ctx.cmdBasename;
    }
    handleCatArm(ctx, cmd, hasStdin, activePositionalArgs ?? derived.positionalArgs);
  } else if (GREP_ORIG_SET.has(originalCmd)) {
    handleGrepArm(ctx, derived, cmd, originalCmd, embeddedArgs, hasStdin);
  } else if (LIST_ORIG_SET.has(originalCmd)) {
    handleListArm(ctx, cmd, cmdBasename);
  } else if (CURL_ORIG_SET.has(originalCmd)) {
    handleCurlArm(ctx, cmdBasename);
  } else if (cmd === 'jq' || cmd === 'jq.exe') {
    handleJqArm(ctx, cmd);
  } else if (POSIX_TOOL_CMD_SET.has(cmd)) {
    handlePosixToolArm(ctx, cmdBasename);
  } else if (isCommand) {
    if (ctx.args.length === 0 && derived.embeddedArgs.length > 0) {
      guardShellBodySearchExecFlags(
        ctx.payload.type === 'command' && ctx.payload.command.trim().length > 0
          ? ctx.payload.command
          : ctx.cmdBasename,
        PWSH_CMD_SET.has(cmd),
      );
    }
    const normSearch = normalizeSearchPackageSpec(originalCmd)
      ?? (cmd === originalCmd ? null : normalizeSearchPackageSpec(cmd));
    if (normSearch === 'rg' || normSearch === 'ripgrep') {
      handleRgArm(ctx, cmd, hasStdin);
    } else if (normSearch === 'fd' || normSearch === 'fdfind') {
      assertNoUnsafeFdExecFlags(ctx.args.length === 0 && derived.embeddedArgs.length > 0 ? derived.embeddedArgs : ctx.args);
    } else if (PWSH_CMD_SET.has(cmd)) {
      handlePwshArm(ctx, cmdBasename, ctx.args);
    } else if (isWrapperOrPmCommand(cmd, false)) {
      handleWrappedSystemArm(ctx, cmd);
    }
  }
}

// [BOUNDARY]: Unwraps shell/PM wrapper chains (including one extra PM unwrap level) and enforces unsafe-exec guards for `rg`/`fd`/`find` and spaced shell bodies.
function handleWrappedSystemArm(ctx: ExecutionContext, cmd: string): void {
  const unwrapped = unwrapShellWrapperChain(cmd, ctx.args, false);
  if (!unwrapped.wasUnwrapped) return;
  const isSpacedUnwrapped = unwrapped.args.length === 0 && (unwrapped.cmdBasename.includes(' ') || unwrapped.cmdBasename.includes('\t'));
  let effBase = isSpacedUnwrapped
    ? unwrapped.cmdBasename
    : unwrapped.cmdBasename.replace(/^.*[/\\]/, '').toLowerCase().replace(/\.(?:exe|cmd|bat)$/i, '');
  let effArgs: string[] = [...unwrapped.args];
  if (PM_EVAL_WRAPPER_BASES.has(effBase)) {
    guardPmSegmentCallAndShellMode(effBase, effArgs, false, 0);
    const pm = inspectPmWrapperTokens(effBase, effArgs, true);
    if (pm !== null) {
      const pmInner = isWrapperOrPmCommand(pm.base, true)
        ? unwrapShellWrapperChain(pm.base, pm.args, true)
        : { cmdBasename: pm.base, args: pm.args };
      const isSpacedCmdStr = pmInner.args.length === 0 && (pmInner.cmdBasename.includes(' ') || pmInner.cmdBasename.includes('\t'));
      effBase = isSpacedCmdStr
        ? pmInner.cmdBasename
        : pmInner.cmdBasename.replace(/^.*[/\\]/, '').toLowerCase().replace(/\.(?:exe|cmd|bat)$/i, '');
      effArgs = [...pmInner.args];
    }
  }
  const unwrappedSearch = normalizeSearchPackageSpec(effBase);
  if (unwrappedSearch === 'rg' || unwrappedSearch === 'ripgrep') {
    assertNoUnsafeRipgrepExecFlags(effArgs);
  } else if (unwrappedSearch === 'fd' || unwrappedSearch === 'fdfind') {
    assertNoUnsafeFdExecFlags(effArgs);
  } else if (effBase === 'find') {
    const effCwd = ctx.payload.cwd ?? ctx.cwd;
    guardFindActions({
      cmdBasename: 'find',
      args: effArgs,
      envOverrides: ctx.envOverrides,
      ...(effCwd !== undefined ? { cwd: effCwd } : {}),
      payload: {
        type: 'command',
        command: 'find',
        args: effArgs,
        ...(effCwd !== undefined ? { cwd: effCwd } : {}),
        ...(ctx.payload.env !== undefined ? { env: ctx.payload.env } : {}),
        ...(ctx.payload.target !== undefined ? { target: ctx.payload.target } : {}),
      },
    }, 0, true);
  } else if (effArgs.length === 0 && (effBase.includes(' ') || effBase.includes('\t'))) {
    guardShellBodySearchExecFlags(effBase);
  }
}

function handleCatArm(ctx: ExecutionContext, cmd: string, hasStdin: boolean, activePositionalArgs: string[]): void {
  if (WRAPPER_SHELL_SET.has(cmd)) return;
  if (!hasPreDoubleDashHelpOrVersion(ctx.args) && !hasStdin && activePositionalArgs.length === 0) {
    console.error(`\n${ANSI_WARN}   💡 AGENT HINT: 'cat' called without file arguments and no stdin. It will hang indefinitely.\n   🛠️ AUTONOMOUS HEALING: Execution blocked. Provide a file argument or use view_file.${ANSI_RESET}`);
    exitBlockedInterceptor(1);
  }
  if (process.platform === 'win32' && ctx.payload.target !== 'wsl2') {
    ctx.payload.target = 'wsl2';
    emitInterceptBanner(`\n   💡 AGENT INTERCEPT: 'cat' file inspection command detected. Switching execution target to WSL2... (Frictionless Recovery)`);
  }
  stripExeForWsl(ctx);
  if (hasPreDoubleDashHelpOrVersion(ctx.args)) return;
  if (ctx.payload.target === 'wsl2') {
    convertAllCtxArgsToWsl(ctx);
  }
}

function handleGrepArm(
  ctx: ExecutionContext,
  derived: SystemCommandDerived,
  cmd: string,
  originalCmd: string,
  embeddedArgs: string[],
  hasStdin: boolean,
): void {
  if (WRAPPER_SHELL_SET.has(cmd)) return;
  if (embeddedArgs.length > 0 && ctx.args.length === 0) {
    ctx.args = [...embeddedArgs];
    embeddedArgs.length = 0;
    ctx.cmdBasename = originalCmd;
    if (ctx.payload.type === 'command') {
      ctx.payload.command = originalCmd;
      ctx.payload.args = ctx.args;
    }
  }
  if (ctx.cmdBasename.toLowerCase().startsWith('select-string')) {
    if (ctx.payload.type === 'command') ctx.payload.command = 'grep';
    ctx.cmdBasename = 'grep';
  }
  handleGrepInterception(ctx, hasStdin);
  derived.grepValidated = true;
}

const NUL_SUFFIX_RE = /nul$/i;

function isSeparateOutputFlag(arg: string, isWget: boolean): boolean {
  if (!arg.startsWith('-')) return false;
  if (isWget) {
    if (arg === '-O' || arg === '--output-document' || arg === '-o' || arg === '--output-file') return true;
    if (arg.startsWith('--') || (!arg.includes('o') && !arg.includes('O'))) return false;
    const c = parseShortOptionCluster(arg, WGET_OUT_SHORT_VAL_SET, WGET_SHORT_BOOL_CHARS);
    return c !== null && WGET_OUT_SHORT_VAL_SET.has(c.terminalChar) && c.attachedValue === undefined;
  }
  if (arg === '-o' || arg === '--output') return true;
  if (arg.startsWith('--') || !arg.includes('o')) return false;
  const c = parseShortOptionCluster(arg, CURL_OUT_SHORT_VAL_SET, CURL_SHORT_BOOL_CHARS);
  return c !== null && c.terminalChar === 'o' && c.attachedValue === undefined;
}

function rewriteAttachedNullOutputFlag(arg: string, isWget: boolean): string | null {
  if (arg.length < 5 || !arg.startsWith('-') || !NUL_SUFFIX_RE.test(arg)) return null;
  const low = arg.toLowerCase();
  if (isWget) {
    if (low === '--output-document=nul') return '--output-document=/dev/null';
    if (low === '--output-file=nul') return '--output-file=/dev/null';
    const c = parseShortOptionCluster(arg, WGET_OUT_SHORT_VAL_SET, WGET_SHORT_BOOL_CHARS);
    return c !== null && WGET_OUT_SHORT_VAL_SET.has(c.terminalChar) && c.attachedValue?.toLowerCase() === 'nul' ? `-${c.prefixFlags.join('')}${c.terminalChar}/dev/null` : null;
  }
  if (low === '--output=nul') return '--output=/dev/null';
  const c = parseShortOptionCluster(arg, CURL_OUT_SHORT_VAL_SET, CURL_SHORT_BOOL_CHARS);
  return c !== null && c.terminalChar === 'o' && c.attachedValue?.toLowerCase() === 'nul' ? `-${c.prefixFlags.join('')}${c.terminalChar}/dev/null` : null;
}

function normalizeCurlAndWslArgs(ctx: ExecutionContext, isWget: boolean): void {
  let out: string[] | null = null;
  let seenDoubleDash = false;
  for (let i = 0; i < ctx.args.length; i++) {
    const arg = ctx.args[i] ?? '';
    if (!seenDoubleDash && arg === '--') {
      seenDoubleDash = true;
      if (out !== null) out.push(arg);
      continue;
    }
    if (!seenDoubleDash && isSeparateOutputFlag(arg, isWget) && i + 1 < ctx.args.length) {
      const nextRaw = ctx.args[i + 1] ?? '';
      const nextMapped = nextRaw.toLowerCase() === 'nul' ? '/dev/null' : convertToWslPath(nextRaw);
      if (nextMapped !== nextRaw && out === null) out = ctx.args.slice(0, i);
      if (out !== null) out.push(arg, nextMapped);
      i++;
      continue;
    }
    const attachedNull = !seenDoubleDash ? rewriteAttachedNullOutputFlag(arg, isWget) : null;
    const nextArg = attachedNull ?? convertToWslPath(arg);
    if (nextArg !== arg && out === null) out = ctx.args.slice(0, i);
    if (out !== null) out.push(nextArg);
  }
  if (out !== null) {
    ctx.args = out;
    syncCtxPayloadArgs(ctx);
  }
}

function handleCurlArm(ctx: ExecutionContext, cmdBasename: string): void {
  const low = cmdBasename.toLowerCase();
  // [INTENT]: Explicit `curl.exe` / `wget.exe` bypass PowerShell's Invoke-WebRequest alias and
  // execute natively on Windows when installed (avoiding WSL2 interop exit-126 Permission denied).
  if ((low === 'curl.exe' || low === 'wget.exe') && process.platform === 'win32' && ctx.payload.target !== 'wsl2' && resolveNativeBinary(low) !== null) {
    return;
  }
  if (process.platform === 'win32' && ctx.payload.target !== 'wsl2') {
    ctx.payload.target = 'wsl2';
    emitInterceptBanner(`\n   💡 AGENT INTERCEPT: '${cmdBasename}' network command detected. Switching execution target to WSL2... (Frictionless Recovery)`);
  }
  if (low === 'invoke-webrequest' || low === 'iwr') {
    ctx.cmdBasename = 'curl';
    if (ctx.payload.type === 'command') ctx.payload.command = 'curl';
  }
  stripExeForWsl(ctx);
  if (ctx.payload.target === 'wsl2') {
    normalizeCurlAndWslArgs(ctx, ctx.cmdBasename.toLowerCase() === 'wget');
  }
}

function syncCtxPayloadArgs(ctx: ExecutionContext): void {
  if (ctx.payload.type === 'command') ctx.payload.args = ctx.args;
}

function convertAllCtxArgsToWsl(ctx: ExecutionContext): void {
  let out: string[] | null = null;
  for (let i = 0; i < ctx.args.length; i++) {
    const arg = ctx.args[i] ?? '';
    const converted = convertToWslPath(arg);
    if (converted !== arg && out === null) out = ctx.args.slice(0, i);
    if (out !== null) out.push(converted);
  }
  if (out !== null) {
    ctx.args = out;
    syncCtxPayloadArgs(ctx);
  }
}

function handlePosixToolArm(ctx: ExecutionContext, cmdBasename: string): void {
  if (process.platform === 'win32' && ctx.payload.target !== 'wsl2') {
    const low = cmdBasename.toLowerCase();
    // [INTENT]: Keep native `yq` / `yq.exe` on Windows when installed on PATH so host YAML queries avoid WSL2 exit-126 failures.
    if ((low === 'yq' || low === 'yq.exe') && resolveNativeBinary(low) !== null) {
      return;
    }
    ctx.payload.target = 'wsl2';
    emitInterceptBanner(`\n   💡 AGENT INTERCEPT: '${cmdBasename}' natively fails, lacks features, or is not installed on Windows. Switching execution target to WSL2... (Frictionless Recovery)`);
  }
  stripExeForWsl(ctx);
  const cmdLower = ctx.cmdBasename.toLowerCase();
  if (cmdLower === 'find') {
    handleFindInterception(ctx);
  } else if (cmdLower === 'sed') {
    healSedPowerShellRangeArgs(ctx);
  }
  if (ctx.payload.target === 'wsl2') {
    convertWslCommandArgs(ctx, ctx.cmdBasename);
  }
}

function handleRgArm(ctx: ExecutionContext, cmd: string, hasStdin: boolean): void {
  if (WRAPPER_SHELL_SET.has(cmd)) return;
  handleRipgrepInterception(ctx, hasStdin);
}

function handlePwshArm(ctx: ExecutionContext, cmdBasename: string, matchedArgs: string[]): void {
  if (ctx.payload.target === 'wsl2') return;
  let needsNonInteractive = true;
  let needsNoProfile = true;
  for (let i = 0; i < matchedArgs.length; i++) {
    const arg = matchedArgs[i] ?? '';
    const slashNorm = normalizePwshFlagToken(arg.toLowerCase());
    const colonIdx = slashNorm.indexOf(':');
    const head = colonIdx !== -1 ? slashNorm.slice(0, colonIdx) : slashNorm;
    if (head === '--' || isPwshInlineStopFlag(head) || isPwshFileFlag(head)) break;
    if (head === '-h' || head === '--help' || head === '-help' || head === '-?' || head === '/?' || head === '--version') return;
    if (head === '-v' || head === '-version') {
      if (colonIdx === -1 && INLINE_PWSH_VERSION_VAL_RE.test(matchedArgs[i + 1] ?? '')) { i++; continue; }
      if (colonIdx !== -1 && INLINE_PWSH_VERSION_VAL_RE.test(slashNorm.slice(colonIdx + 1))) continue;
      return;
    }
    if (isPwshNonInteractiveFlag(head)) needsNonInteractive = false;
    else if (isPwshNoProfileFlag(head)) needsNoProfile = false;
    if (!needsNonInteractive && !needsNoProfile) return;
    if (head.length >= 2 && '-version'.startsWith(head)) {
      if (colonIdx === -1 && INLINE_PWSH_VERSION_VAL_RE.test(matchedArgs[i + 1] ?? '')) i++;
      continue;
    }
    if (shouldSkipPwshValueOperand(head, colonIdx !== -1, matchedArgs[i + 1])) { i++; continue; }
    if (!slashNorm.startsWith('-')) break;
  }
  if (needsNonInteractive) ctx.args.unshift('-NonInteractive');
  if (needsNoProfile) ctx.args.unshift('-NoProfile');
  syncCtxPayloadArgs(ctx);
  if (needsNonInteractive) {
    console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Automatically injecting '-NonInteractive' into ${cmdBasename} command to prevent hanging... (Frictionless Recovery)${ANSI_RESET}`);
  }
}
