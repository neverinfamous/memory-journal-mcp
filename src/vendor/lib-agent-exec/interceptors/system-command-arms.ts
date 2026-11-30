// @ts-nocheck
import { FLAGS_WITH_ARG_SET_BY_TOOL, convertToWindowsPath, convertToWslPath, getPositionalArgs, inspectCombinedShortFlag } from '../command-utils.js';
import { collectWslPathExemptIndices } from '../wsl-command-wrapper.js';
import { emitInterceptBanner, resolveNativeBinary } from '../utils.js';
import { handleGrepInterception, handleRipgrepInterception, handleFindInterception } from './search-interceptor.js';
import type { SystemCommandDerived } from './system-command-context.js';
import { isPwshFileFlag, isPwshInlineStopFlag } from './system-command-context.js';
import { handleListArm } from './system-list-arm.js';
import type { ExecutionContext } from './types.js';
import { hasPreDoubleDashHelpOrVersion, scanJqExternalFlags } from './utils.js';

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
const ATTACHED_JQ_MNT_RE = /^(-[a-zA-Z]*[fL])(\/mnt\/[a-zA-Z](?:\/.*|$))/i;

export function runSystemCommandArms(ctx: ExecutionContext, derived: SystemCommandDerived, activePositionalArgs?: string[]): void {
  const { cmd, originalCmd, isCommand, hasStdin, embeddedArgs, cmdBasename } = derived;
  if (CAT_ORIG_SET.has(originalCmd)) {
    if (originalCmd === 'get-content') {
      ctx.cmdBasename = 'cat';
      if (ctx.payload.type === 'command') ctx.payload.command = 'cat';
    }
    handleCatArm(ctx, cmd, hasStdin, activePositionalArgs ?? derived.positionalArgs);
  } else if (GREP_ORIG_SET.has(originalCmd)) {
    handleGrepArm(ctx, derived, cmd, cmdBasename, originalCmd, embeddedArgs, hasStdin);
  } else if (LIST_ORIG_SET.has(originalCmd)) {
    handleListArm(ctx, cmd, cmdBasename);
  } else if (CURL_ORIG_SET.has(originalCmd)) {
    handleCurlArm(ctx, cmdBasename);
  } else if (cmd === 'jq' || cmd === 'jq.exe') {
    handleJqArm(ctx, cmd);
  } else if (POSIX_TOOL_CMD_SET.has(cmd)) {
    handlePosixToolArm(ctx, cmdBasename);
  } else if (isCommand && (originalCmd === 'rg' || originalCmd === 'rg.exe')) {
    handleRgArm(ctx, cmd, hasStdin);
  } else if (isCommand && PWSH_CMD_SET.has(cmd)) {
    handlePwshArm(ctx, cmdBasename, ctx.args);
  }
}

function handleCatArm(ctx: ExecutionContext, cmd: string, hasStdin: boolean, activePositionalArgs: string[]): void {
  if (WRAPPER_SHELL_SET.has(cmd)) return;
  if (process.platform === 'win32' && ctx.payload.target !== 'wsl2') {
    ctx.payload.target = 'wsl2';
    emitInterceptBanner(`\n   💡 AGENT INTERCEPT: 'cat' file inspection command detected. Switching execution target to WSL2... (Frictionless Recovery)`);
  }
  if (hasPreDoubleDashHelpOrVersion(ctx.args)) return;
  if (!hasStdin && activePositionalArgs.length === 0) {
    console.error(`\n   💡 AGENT HINT: 'cat' called without file arguments and no stdin. It will hang indefinitely.\n\x1b[38;5;208m   🛠️ AUTONOMOUS HEALING: Execution blocked. Provide a file argument or use view_file.\x1b[0m`);
    process.exit(1);
  }
  if (ctx.payload.target === 'wsl2') {
    convertAllCtxArgsToWsl(ctx);
  }
}

function handleGrepArm(
  ctx: ExecutionContext,
  derived: SystemCommandDerived,
  cmd: string,
  cmdBasename: string,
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
  if (cmdBasename.toLowerCase().startsWith('select-string')) {
    if (ctx.payload.type === 'command') ctx.payload.command = 'grep';
    ctx.cmdBasename = 'grep';
  }
  handleGrepInterception(ctx, hasStdin);
  derived.grepValidated = true;
}

function handleCurlArm(ctx: ExecutionContext, cmdBasename: string): void {
  if (process.platform === 'win32' && ctx.payload.target !== 'wsl2') {
    ctx.payload.target = 'wsl2';
    emitInterceptBanner(`\n   💡 AGENT INTERCEPT: '${cmdBasename}' network command detected. Switching execution target to WSL2... (Frictionless Recovery)`);
  }
  const low = cmdBasename.toLowerCase();
  if (low === 'invoke-webrequest' || low === 'iwr') {
    ctx.cmdBasename = 'curl';
    if (ctx.payload.type === 'command') ctx.payload.command = 'curl';
  }
  if (ctx.payload.target === 'wsl2') {
    convertAllCtxArgsToWsl(ctx);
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

function convertWslCommandArgs(ctx: ExecutionContext, cmdBasename: string): void {
  if (!ctx.args.some(a => a.includes(':') || a.includes('\\'))) return;
  const exempt = collectWslPathExemptIndices(cmdBasename, ctx.args);
  const isJq = cmdBasename.toLowerCase().replace(/\.exe$/, '') === 'jq';
  const jqValueFlags = isJq ? FLAGS_WITH_ARG_SET_BY_TOOL['jq'] : undefined;
  const ddIdx = ctx.args.indexOf('--');
  let out: string[] | null = null;
  for (let i = 0; i < ctx.args.length; i++) {
    const arg = ctx.args[i] ?? '';
    let converted = arg;
    if (!exempt.has(i)) {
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

function handleJqArm(ctx: ExecutionContext, cmd: string): void {
  if (WRAPPER_SHELL_SET.has(cmd)) return;
  if (process.platform === 'win32' && ctx.payload.target !== 'wsl2') {
    routeWindowsJq(ctx);
    return;
  }
  if (ctx.payload.target === 'wsl2') {
    convertWslCommandArgs(ctx, ctx.cmdBasename);
  }
}

const POSIX_MNT_ARG_RE = /^\/mnt\/[a-zA-Z](?:\/|$)/i;

function collectJqExternalFiles(args: readonly string[], posArgs: readonly string[]): string[] {
  const { hasFromFile, files, libraryPaths } = scanJqExternalFlags(args);
  return [...(hasFromFile ? posArgs : posArgs.slice(1)), ...files, ...libraryPaths];
}

function routeWindowsJq(ctx: ExecutionContext): void {
  if (resolveNativeBinary('jq') === null) {
    ctx.payload.target = 'wsl2';
    convertWslCommandArgs(ctx, ctx.cmdBasename);
    emitInterceptBanner(`\n   💡 AGENT INTERCEPT: No native 'jq' binary on PATH. Switching execution target to WSL2... (Frictionless Recovery)`);
    return;
  }
  if (ctx.args.some(a => a.includes('/'))) {
    const jqPosArgs = getPositionalArgs('jq', ctx.args);
    const jqFileArgs = collectJqExternalFiles(ctx.args, jqPosArgs);
    const targetsLinuxOnlyPath = jqFileArgs.some(arg =>
      arg.startsWith('/') && !arg.startsWith('//') && !POSIX_MNT_ARG_RE.test(arg),
    );
    if (targetsLinuxOnlyPath) {
      ctx.payload.target = 'wsl2';
      convertWslCommandArgs(ctx, ctx.cmdBasename);
      emitInterceptBanner(`\n   💡 AGENT INTERCEPT: 'jq' targets a Linux-only POSIX path. Switching execution target to WSL2... (Frictionless Recovery)`);
      return;
    }
  }
  if (!ctx.args.some(a => /\/mnt\//i.test(a))) return;
  const exempt = collectWslPathExemptIndices(ctx.cmdBasename, ctx.args);
  let out: string[] | null = null;
  for (let idx = 0; idx < ctx.args.length; idx++) {
    const arg = ctx.args[idx] ?? '';
    let nextArg = arg;
    if (!exempt.has(idx) && (arg.startsWith('--from-file=') || arg.startsWith('--library-path='))) {
      const eqIdx = arg.indexOf('=');
      const flagHead = arg.slice(0, eqIdx + 1);
      const val = arg.slice(eqIdx + 1);
      if (POSIX_MNT_ARG_RE.test(val)) nextArg = `${flagHead}${convertToWindowsPath(val)}`;
    } else if (!exempt.has(idx) && !arg.startsWith('--')) {
      const attached = ATTACHED_JQ_MNT_RE.exec(arg);
      const prefix = attached?.[1];
      const val = attached?.[2];
      if (prefix !== undefined && val !== undefined && prefix.search(/[fL]/) === prefix.length - 1) {
        nextArg = `${prefix}${convertToWindowsPath(val)}`;
      } else if (POSIX_MNT_ARG_RE.test(arg)) {
        nextArg = convertToWindowsPath(arg);
      }
    } else if (!exempt.has(idx) && POSIX_MNT_ARG_RE.test(arg)) {
      nextArg = convertToWindowsPath(arg);
    }
    if (nextArg !== arg && out === null) out = ctx.args.slice(0, idx);
    if (out !== null) out.push(nextArg);
  }
  if (out !== null) {
    ctx.args = out;
    syncCtxPayloadArgs(ctx);
  }
}

function handlePosixToolArm(ctx: ExecutionContext, cmdBasename: string): void {
  if (process.platform === 'win32' && ctx.payload.target !== 'wsl2') {
    ctx.payload.target = 'wsl2';
    emitInterceptBanner(`\n   💡 AGENT INTERCEPT: '${cmdBasename}' natively fails, lacks features, or is not installed on Windows. Switching execution target to WSL2... (Frictionless Recovery)`);
  }
  const cmdLower = cmdBasename.toLowerCase();
  if (cmdLower === 'find' || cmdLower === 'find.exe') {
    handleFindInterception(ctx);
  }
  if (ctx.payload.target === 'wsl2') {
    convertWslCommandArgs(ctx, cmdBasename);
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
  for (const arg of matchedArgs) {
    const low = arg.toLowerCase();
    const colonIdx = low.indexOf(':');
    const head = colonIdx !== -1 ? low.slice(0, colonIdx) : low;
    if (head === '/c' || isPwshInlineStopFlag(head) || isPwshFileFlag(head)) break;
    if (head === '-noninteractive') needsNonInteractive = false;
    else if (head === '-noprofile') needsNoProfile = false;
    if (!needsNonInteractive && !needsNoProfile) return;
  }
  if (needsNonInteractive) ctx.args.unshift('-NonInteractive');
  if (needsNoProfile) ctx.args.unshift('-NoProfile');
  syncCtxPayloadArgs(ctx);
  if (needsNonInteractive) {
    console.error(`\n   🛠️ AUTONOMOUS HEALING: Automatically injecting '-NonInteractive' into ${cmdBasename} command to prevent hanging.... (Frictionless Recovery)`);
  }
}
