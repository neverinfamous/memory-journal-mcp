// @ts-nocheck
/**
 * [INTENT]: Post-interceptor platform wrapping, Win32 batch/PS1 routing, WSL2 target reconciliation,
 * and payload CWD safety validation.
 * [BOUNDARY]: Rejects unsafe Win32 UNC/device/ADS/reserved CWD syntax before spawning.
 * [SIDE-EFFECT]: May mutate `envOverrides['NODE_PATH']`, re-enter `runCommandInterceptors` on synthesized WSL2 `sh -c` wrappers (mutating `payload` or exiting), and emit interception banners on stderr.
 */
import path from 'node:path';
import type { ExecPayload } from './schema.js';
import { CMD_EXT_STRIP_RE, runCommandInterceptors } from './command-interceptor-runner.js';
import { exitBlockedInterceptor } from './interceptors/utils.js';
import { WRAPPER_OR_PM_CHAIN_SET } from './argv/tool-specs.js';
import { emitInterceptBanner } from './utils.js';
import { ANSI_RESET, ANSI_WARN, sanitizeBannerToken } from './ansi.js';
import {
  isCmd, buildPwshWrapper, resolveNodeCmdShim, formatForCmdExe, resolveWindowsCommand, convertToWindowsPath,
} from './command-utils.js';
import { findCmdExeCommandSwitchIndex, WIN_BATCH_TOOLS } from './path-convert.js';
import { hasUnsafeWin32PathSyntax } from './path-safety.js';
import { injectUuidIntoDirectWslArgs } from './process-manager.js';
import { normalizeWslCommandArgs, stripRedundantArgQuotes, wrapBuiltinOrShellCommand, wrapFinalWslCommand } from './wsl-command-wrapper.js';

export function reconcilePostInterceptorWslTarget(
  cmd: string, args: string[], wasWsl: boolean, resolvedWinCmd: string | null, origCmdBeforeWinResolve: string, payload: ExecPayload,
  alreadyStrippedQuotes = false,
): { cmd: string; args: string[] } {
  if (wasWsl || payload.target !== 'wsl2' || payload.type !== 'command') return { cmd, args };
  let nextCmd = cmd;
  if ((resolvedWinCmd !== null && nextCmd === resolvedWinCmd) || /^[a-zA-Z]:[/\\]/.test(nextCmd)) {
    const raw = (resolvedWinCmd !== null && nextCmd === resolvedWinCmd) ? origCmdBeforeWinResolve : nextCmd;
    nextCmd = path.basename(raw.replace(/\\/g, '/')).replace(/\.(?:exe|cmd|bat)$/i, '');
  }
  return normalizeWslCommandArgs(nextCmd, args, alreadyStrippedQuotes);
}

const OUTER_QUOTE_RE = /^['"]|['"]$/g;
const WSL_MNT_PATH_RE = /^\/mnt\/[a-zA-Z](?:\/|$)/i;

export function classifyPayloadCwd(rawCwd: string, target?: string): { rawPayloadCwd: string; isMntPath: boolean; isPosixInternalCwd: boolean } {
  const rawPayloadCwd = rawCwd.trim().replace(OUTER_QUOTE_RE, '').trim();
  const isMntPath = rawPayloadCwd.length > 0 && WSL_MNT_PATH_RE.test(rawPayloadCwd);
  const isPosixInternalCwd = target === 'wsl2' && rawPayloadCwd.length > 0
    && (rawPayloadCwd.startsWith('~') || (rawPayloadCwd.startsWith('/') && !isMntPath && rawPayloadCwd[1] !== '/' && rawPayloadCwd[1] !== '\\'));
  return { rawPayloadCwd, isMntPath, isPosixInternalCwd };
}

export function assertSafePayloadCwd(payload: ExecPayload, exitWithError: (message: string) => never): void {
  if (payload.cwd === undefined) return;
  const { rawPayloadCwd, isPosixInternalCwd } = classifyPayloadCwd(payload.cwd, payload.target);
  if (!isPosixInternalCwd && rawPayloadCwd.length > 0 && hasUnsafeWin32PathSyntax(rawPayloadCwd)) {
    exitWithError(`Invalid cwd '${rawPayloadCwd}': must not use UNC/device prefixes, alternate data streams, or reserved DOS device names.`);
  }
}

export function mergeShimNodePath(
  shimNodePath: string,
  envOverrides: Record<string, string>,
): string {
  const parts = [shimNodePath, envOverrides['NODE_PATH'], process.env['NODE_PATH']]
    .flatMap(v => (v !== undefined && v.length > 0 ? v.split(path.delimiter) : []))
    .filter(seg => seg.length > 0);
  return [...new Set(parts)].join(path.delimiter);
}

export function wrapWindowsBatchOrPs1(
  cmd: string,
  args: string[],
  cwd: string,
  envOverrides: Record<string, string>,
): { cmd: string; args: string[] } {
  const lowerCmd = cmd.toLowerCase();
  const isWinBatch = lowerCmd.endsWith('.bat') || lowerCmd.endsWith('.cmd') || lowerCmd.endsWith('.ps1') || (process.platform === 'win32' && WIN_BATCH_TOOLS.has(lowerCmd));
  if (!isWinBatch) return { cmd, args };
  const shimResolved = lowerCmd.endsWith('.cmd') ? resolveNodeCmdShim(cmd) : null;
  if (shimResolved !== null) {
    if (shimResolved.nodePath !== undefined) {
      const merged = mergeShimNodePath(shimResolved.nodePath, envOverrides);
      if (merged.length > 0) envOverrides['NODE_PATH'] = merged;
    }
    return { cmd: shimResolved.cmd, args: [...shimResolved.argsPrefix, ...args] };
  }
  if (lowerCmd.endsWith('.ps1')) {
    emitInterceptBanner(`\n${ANSI_WARN}   💡 AGENT HINT: Intercepted PowerShell script execution. Routing through pwsh to prevent spawn failures and quote vulnerabilities.${ANSI_RESET}`);
    return buildPwshWrapper(cmd, args);
  }
  emitInterceptBanner(`\n${ANSI_WARN}   💡 AGENT HINT: Intercepted Windows batch file execution. Routing directly through cmd.exe with safe argument escaping.${ANSI_RESET}`);
  return { cmd: resolveWindowsCommand('cmd.exe', cwd), args: formatForCmdExe(['/c', cmd, ...args], true) };
}

export function resolvePostBuildCwd(payload: ExecPayload, cwd: string, exitWithError: (message: string) => never): string {
  if (payload.cwd === undefined || (payload.cwd === cwd && path.isAbsolute(cwd) && payload.target !== 'wsl2')) return cwd;
  const { rawPayloadCwd, isMntPath, isPosixInternalCwd } = classifyPayloadCwd(payload.cwd, payload.target);
  if (isPosixInternalCwd || rawPayloadCwd.length === 0) return cwd;
  if (hasUnsafeWin32PathSyntax(rawPayloadCwd)) {
    exitWithError(`Invalid cwd '${rawPayloadCwd}': must not use UNC/device prefixes, alternate data streams, or reserved DOS device names.`);
  }
  return path.resolve(cwd, isMntPath && process.platform === 'win32' ? convertToWindowsPath(rawPayloadCwd) : rawPayloadCwd);
}

export function applyPlatformAndBatchWraps(
  cmdIn: string, argsIn: string[], payload: ExecPayload, cwd: string, envOverrides: Record<string, string>,
  tempScriptPath: string | null, callerBypassedInterceptors: boolean, preCmdBase?: string,
  alreadyStrippedQuotes = false, preNormalizedWsl = false,
  exitWithError?: (message: string) => never,
): { cmd: string; args: string[] } {
  let cmd = cmdIn, args = argsIn;
  let wrappedByBuiltin = false;
  if (payload.type === 'command' && !payload.templateOverride) {
    const beforeCmd = cmd;
    ({ cmd, args } = wrapBuiltinOrShellCommand(cmd, args, payload.target));
    wrappedByBuiltin = cmd !== beforeCmd || args !== argsIn;
    if (payload.target === 'wsl2' && !callerBypassedInterceptors && cmd === 'sh' && args[0] === '-c' && (beforeCmd !== 'sh' || argsIn[0] !== '-c')) {
      const fail = exitWithError ?? ((msg: string): never => { console.error(`❌ Error: ${sanitizeBannerToken(msg)}`); exitBlockedInterceptor(1); });
      const wrapCtx = { cmdBasename: 'sh', args, envOverrides, payload, cwd };
      runCommandInterceptors(wrapCtx, callerBypassedInterceptors, false, '', fail);
      cmd = wrapCtx.cmdBasename;
      args = wrapCtx.args;
    }
  }
  const cmdBase = cmd === cmdIn && preCmdBase !== undefined ? preCmdBase : path.basename(cmd).toLowerCase();
  if (!callerBypassedInterceptors && !payload.templateOverride && (!alreadyStrippedQuotes || wrappedByBuiltin)) {
    args = stripRedundantArgQuotes(cmdBase, args, payload);
  }
  if (payload.target !== 'wsl2' && isCmd(cmdBase) && findCmdExeCommandSwitchIndex(args) !== -1) args = formatForCmdExe(args);
  const preWrapCmd = cmd;
  if (payload.target !== 'wsl2') ({ cmd, args } = wrapWindowsBatchOrPs1(cmd, args, cwd, envOverrides));
  if (payload.target === 'wsl2') ({ cmd, args } = wrapFinalWslCommand(cmd, args, payload, cwd, envOverrides, tempScriptPath, preNormalizedWsl && !wrappedByBuiltin));
  else if (cmd === preWrapCmd ? (cmdBase === 'wsl' || cmdBase === 'wsl.exe') : (path.basename(cmd).toLowerCase() === 'wsl' || path.basename(cmd).toLowerCase() === 'wsl.exe')) args = injectUuidIntoDirectWslArgs(args);
  return { cmd, args };
}

export function isNonHostPosixWslCwd(target?: string, rawCwd?: string): boolean {
  if (target !== 'wsl2' || rawCwd === undefined) return false;
  return classifyPayloadCwd(rawCwd, target).isPosixInternalCwd;
}

export function isPreQuoteStripDeferredCommand(cmdBaseLower: string): boolean {
  const cmdNoExe = cmdBaseLower.replace(CMD_EXT_STRIP_RE, '');
  return cmdNoExe === 'wsl' || WRAPPER_OR_PM_CHAIN_SET.has(cmdNoExe);
}

export function didArgsMutate(before: readonly string[] | undefined, after: readonly string[]): boolean {
  if (before === undefined) return after.length > 0;
  if (before.length !== after.length) return true;
  for (let i = 0; i < before.length; i++) {
    if (before[i] !== after[i]) return true;
  }
  return false;
}
