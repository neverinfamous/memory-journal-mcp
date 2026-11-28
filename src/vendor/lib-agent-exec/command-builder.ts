// @ts-nocheck
import fs from 'node:fs';
import path from 'node:path';
import { type ExecPayload, tokenizeCommandLine } from './schema.js';
import {
  type ExecutionContext,
  gitInterceptor,
  dockerInterceptor,
  packageManagerInterceptor,
  cloudCliInterceptor,
  replTuiInterceptor,
  systemInterceptor,
} from './interceptors/index.js';
import { unwrapShellWrapperChain } from './interceptors/repl-tui-constants.js';
import { pmExecRewrittenToBunPayloads } from './interceptors/package-manager-js-rewrites.js';
import { BUILT_INS, replaceIntegrationContext, emitInterceptBanner, recordAgentIssue } from './utils.js';
import {
  isCmd, buildPwshWrapper, resolveNodeCmdShim, applyTemplateOverride,
  convertToWindowsPath, convertToWslPath, formatForCmdExe, sanitizeWslRegex, resolveWindowsCommand,
  findPatternExprIndex, scanSearchMatcherFlags,
} from './command-utils.js';
import { findCmdExeCommandSwitchIndex } from './path-convert.js';
import { applyDefaultEnvOverrides } from './command-env-utils.js';
import { hasUnsafeWin32PathSyntax } from './path-safety.js';
import { handleWindowsUnixCommandWrappers, isNestedAgentExecArgs } from './windows-wrapper-utils.js';
import { buildEvalPayload, buildScriptPayload, rejectUnsafePosixPipes } from './command-payload-builders.js';
import { injectUuidIntoDirectWslArgs } from './process-manager.js';
import { normalizeWslCommandArgs, stripRedundantArgQuotes, wrapBuiltinOrShellCommand, wrapFinalWslCommand } from './wsl-command-wrapper.js';
export { stripRedundantArgQuotes };

export const customInterceptors: Array<(ctx: ExecutionContext) => void> = [];

function failBuildCommand(isJson: boolean, message: string): never {
  recordAgentIssue('FATAL_EXECUTION_ERROR', message);
  if (isJson) console.log(JSON.stringify({ status: 'error', message }));
  else console.error(`❌ Error: ${message}`);
  process.exit(1);
}
const EXIT_WITH_JSON_ERROR = (message: string): never => failBuildCommand(true, message);
const EXIT_WITH_TEXT_ERROR = (message: string): never => failBuildCommand(false, message);
const IDENTITY_TEMPLATE = (str: string): string => str;
function createExitWithError(isJson: boolean): (message: string) => never { return isJson ? EXIT_WITH_JSON_ERROR : EXIT_WITH_TEXT_ERROR; }

const MAX_EXPANDED_TEMPLATE_CHARS = 10 * 1024 * 1024;
const OUTER_DIR_FLAG_RE = /(?:^|[\s=])-(?:[a-zA-Z0-9]*[CDR]|-(?:dir|cwd|prefix|chdir|chroot|[cC][dD])(?:=|\s|$))/;

function expandIntegrationTemplates(payload: ExecPayload, exitWithError: (message: string) => never): void {
  if (!('integrationContext' in payload) || payload.integrationContext === undefined) return;
  const contextStr = JSON.stringify(payload.integrationContext);
  const MAX_WINDOWS_ENV_SIZE = 32000;
  if (contextStr.length > MAX_WINDOWS_ENV_SIZE) exitWithError(`integrationContext stringified size exceeds ${MAX_WINDOWS_ENV_SIZE} bytes limit on Windows.`);
  let totalExpanded = 0;
  const expandBounded = (raw: string): string => {
    const remaining = MAX_EXPANDED_TEMPLATE_CHARS - totalExpanded;
    let out: string;
    try { out = replaceIntegrationContext(raw, payload, remaining); }
    catch (err: unknown) { exitWithError(err instanceof Error ? err.message : String(err)); }
    totalExpanded += out.length;
    if (totalExpanded > MAX_EXPANDED_TEMPLATE_CHARS) exitWithError(`Expanded template payload exceeds ${MAX_EXPANDED_TEMPLATE_CHARS} character limit.`);
    return out;
  };
  if (payload.args !== undefined) payload.args = payload.args.map(a => expandBounded(a));
  if (payload.env !== undefined) {
    const newEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(payload.env)) newEnv[k] = expandBounded(v);
    payload.env = newEnv;
  }
  switch (payload.type) {
    case 'command':
      payload.command = expandBounded(payload.command);
      if (payload.command.trim().length === 0 || /^[/\\]{2}/.test(payload.command.trim()) || payload.command.includes('\n')) exitWithError('Expanded command must not be empty, contain LF, or use UNC/Win32 device prefixes.');
      break;
    case 'script':
      payload.scriptPath = expandBounded(payload.scriptPath);
      if (payload.scriptPath.trim().length === 0 || hasUnsafeWin32PathSyntax(payload.scriptPath)) exitWithError('Expanded scriptPath must not be empty or use unsafe Win32 UNC/device/ADS syntax.');
      break;
    case 'eval': payload.code = expandBounded(payload.code); break;
  }
  if (payload.templateOverride !== undefined && payload.templateOverride.length > 0) payload.templateOverride = expandBounded(payload.templateOverride);
  if (payload.webhookHeaders !== undefined) {
    const expandedHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(payload.webhookHeaders)) {
      const expanded = expandBounded(v);
      if (/[\r\n\0]/.test(expanded)) exitWithError(`Expanded webhookHeader '${k}' must not contain CR, LF, or null bytes.`);
      expandedHeaders[k] = expanded;
    }
    payload.webhookHeaders = expandedHeaders;
  }
}

const BUILT_IN_SET: ReadonlySet<string> = new Set(BUILT_INS);
const BUNX_NAMES = new Set(['bunx', 'bunx.cmd', 'bunx.exe']);
const SHELL_RUNNER_BASES = new Set(['pwsh', 'powershell', 'sh', 'bash', 'cmd', 'wsl']);
const WIN_BATCH_TOOLS = new Set(['pnpm', 'npm', 'yarn', 'npx', 'pnpx']);
const CMD_RUNNERS = new Set(['bun', 'bun.exe', 'node', 'node.exe', 'tsx', 'tsx.cmd', 'ts-node', 'ts-node.cmd', 'pnpm', 'pnpm.cmd', 'pnpm.exe', 'npm', 'npm.cmd', 'npm.exe', 'npx', 'npx.cmd', 'npx.exe', 'yarn', 'yarn.cmd', 'yarn.exe', 'bunx', 'bunx.cmd', 'bunx.exe', 'pnpx', 'pnpx.cmd', 'pnpx.exe']);

function splitEmbeddedCommandTokens(payload: ExecPayload, cwd: string): void {
  if (payload.type !== 'command') return;
  let c = payload.command.trim();
  let checkWholeCmdSyntax = false;
  if (c !== payload.command) payload.command = c;
  const firstCh = c[0];
  if (c.length >= 2 && (firstCh === '"' || firstCh === "'")) {
    const quoted = firstCh === '"' ? c.match(/^"([^"]+)"(?:\s+([\s\S]*))?$/) : c.match(/^'([^']+)'(?:\s+([\s\S]*))?$/);
    if (quoted !== null && quoted[1] !== undefined) {
      payload.command = quoted[1];
      if (quoted[2]) { payload.args = [...tokenizeCommandLine(quoted[2]), ...(payload.args ?? [])]; return; }
      const isWslSpaced = payload.target === 'wsl2' && /^\/(?!mnt\/[a-zA-Z](?:\/|$))/i.test(quoted[1])
        && quoted[1].lastIndexOf('/') > quoted[1].indexOf(' ') && !/[;&|<>`$()\t\r\n]/.test(quoted[1]) && !/^\/(?:usr\/(?:local\/)?)?s?bin\/[^/\s]+\s/.test(quoted[1]);
      if (!/[ \t\n\r]/.test(quoted[1]) || isWslSpaced) return;
      c = quoted[1];
      checkWholeCmdSyntax = true;
    }
  }
  if (!/[ \t\n\r]/.test(c)) return;
  const syntaxTarget = checkWholeCmdSyntax ? c : c.slice(0, c.search(/[ \t\n\r]/));
  if (/^[/\\]{2}/.test(c) || (process.platform === 'win32' && hasUnsafeWin32PathSyntax(syntaxTarget))) return;
  const cmdProbe = process.platform === 'win32' && /^\/mnt\/[a-zA-Z](?:\/|$)/i.test(c) ? convertToWindowsPath(c) : c;
  if (fs.existsSync(c)) return;
  if (cmdProbe !== c && fs.existsSync(cmdProbe)) return;
  if (!path.isAbsolute(c)) {
    const resolvedFromCwd = path.resolve(cwd, c);
    if (resolvedFromCwd !== path.resolve(c) && fs.existsSync(resolvedFromCwd)) return;
  }
  if (process.platform === 'win32' && payload.target !== 'wsl2' && !hasUnsafeWin32PathSyntax(c) && !/[. ]$/.test(path.basename(c))) {
    const winResolved = resolveWindowsCommand(c, cwd);
    if (winResolved !== c && fs.existsSync(winResolved)) return;
  }
  const tokens = tokenizeCommandLine(c);
  if (tokens.length > 1 && tokens[0] !== undefined) {
    payload.command = tokens[0];
    payload.args = [...tokens.slice(1), ...(payload.args ?? [])];
  }
}

const RG_REGEX_OR_QUOTE_META_RE = /[()[\]{}\\?*+"']/;

function sanitizeWinRgPattern(localCmd: string, localArgs: string[], base?: string): void {
  const b = base ?? path.basename(localCmd).toLowerCase();
  if (b !== 'rg' && b !== 'rg.exe') return;
  const patternIdx = findPatternExprIndex(localCmd, localArgs);
  if (patternIdx === -1) return;
  const pat = localArgs[patternIdx] ?? '';
  if (!RG_REGEX_OR_QUOTE_META_RE.test(pat)) return;
  const { fixedStrings, pcre2 } = scanSearchMatcherFlags(localCmd, localArgs);
  if (!fixedStrings) localArgs[patternIdx] = sanitizeWslRegex(pat, { pcre2 });
}

function buildDirectCommandPayload(
  p: Extract<ExecPayload, { type: 'command' }>,
  replaceTemplates: (str: string) => string,
  callerBypassedInterceptors: boolean,
  cmdBaseLower?: string,
): { cmd: string; args: string[] } {
  let localCmd = p.command;
  let localArgs = callerBypassedInterceptors ? [...(p.args ?? [])] : (p.args ?? []);
  if (p.target === 'wsl2') ({ cmd: localCmd, args: localArgs } = normalizeWslCommandArgs(localCmd, localArgs));
  else sanitizeWinRgPattern(localCmd, localArgs, cmdBaseLower);
  if (p.templateOverride) {
    const wrapped = wrapBuiltinOrShellCommand(localCmd, localArgs, p.target);
    return applyTemplateOverride(p.templateOverride, wrapped.cmd, wrapped.args, replaceTemplates);
  }
  return { cmd: localCmd, args: localArgs };
}

const CMD_EXT_STRIP_RE = /\.(exe|cmd|bat|com|ps1)$/i;

function dispatchSingleCommandInterceptors(ctx: ExecutionContext, runSystem: boolean): void {
  if (runSystem) systemInterceptor(ctx);
  gitInterceptor(ctx);
  dockerInterceptor(ctx);
  packageManagerInterceptor(ctx);
  cloudCliInterceptor(ctx);
  replTuiInterceptor(ctx);
}

const INLINE_ENV_S_FLAG_RE = /^-[i0v]*S$/;
const INLINE_PM_C_FLAG_RE = /^-[a-bd-oq-zA-Z]*c$/;

function runWrappedInnerInterceptors(ctx: ExecutionContext): void {
  if (ctx.payload.type !== 'command') return;
  const origBase = ctx.cmdBasename.replace(/^.*[/\\]/, '').toLowerCase();
  const unwrapped = unwrapShellWrapperChain(origBase, ctx.args, pmExecRewrittenToBunPayloads.has(ctx.payload) ? true : 'exec-only');
  if (unwrapped.cmdBasename === origBase || unwrapped.cmdBasename.length === 0) return;
  const innerOffset = ctx.args.length - unwrapped.args.length;
  const origInnerLen = unwrapped.args.length;
  const isWslWrapper = origBase === 'wsl' || origBase === 'wsl.exe' || unwrapped.viaWsl;
  const prevFlag = innerOffset >= 2 ? (ctx.args[innerOffset - 2] ?? '') : '';
  const innerMatchesSlice = innerOffset >= 1
    && (ctx.args[innerOffset - 1] ?? '').replace(/^.*[/\\]/, '').toLowerCase() === unwrapped.cmdBasename
    && unwrapped.args.every((a, i) => ctx.args[innerOffset + i] === a)
    && prevFlag !== '-c' && prevFlag !== '--call' && prevFlag !== '-S' && prevFlag !== '--split-string'
    && !INLINE_ENV_S_FLAG_RE.test(prevFlag) && !INLINE_PM_C_FLAG_RE.test(prevFlag);
  const shadowPayload: Extract<ExecPayload, { type: 'command' }> = {
    ...ctx.payload, type: 'command', command: unwrapped.cmdBasename, args: [...unwrapped.args], ...(isWslWrapper ? { target: 'wsl2' } : {}),
  };
  const shadowCtx: ExecutionContext = {
    cmdBasename: unwrapped.cmdBasename, args: shadowPayload.args ?? [], envOverrides: { ...ctx.envOverrides }, payload: shadowPayload, ...(ctx.cwd !== undefined ? { cwd: ctx.cwd } : {}),
  };
  dispatchSingleCommandInterceptors(shadowCtx, true);
  const cmdChanged = shadowCtx.cmdBasename !== unwrapped.cmdBasename;
  const cwdChanged = shadowPayload.cwd !== ctx.payload.cwd;
  const hasOuterDirFlag = innerOffset >= 2 && ctx.args.slice(0, innerOffset - 1).some(a => OUTER_DIR_FLAG_RE.test(a));
  const skipCwdSplice = cwdChanged && ((isWslWrapper && ctx.payload.target !== 'wsl2') || hasOuterDirFlag);
  const canReplaceCmd = cmdChanged && innerMatchesSlice && !skipCwdSplice;
  if (innerMatchesSlice && !skipCwdSplice && (!cmdChanged || canReplaceCmd)) {
    const mapWslPath = isWslWrapper && process.platform === 'win32' && ctx.payload.target !== 'wsl2';
    const splicedArgs = mapWslPath ? shadowCtx.args.map(a => (/^[a-zA-Z]:[/\\]/.test(a) && !unwrapped.args.includes(a) ? convertToWslPath(a) : a)) : shadowCtx.args;
    const nextCmd = canReplaceCmd && mapWslPath && /^[a-zA-Z]:[/\\]/.test(shadowCtx.cmdBasename) ? convertToWslPath(shadowCtx.cmdBasename) : shadowCtx.cmdBasename;
    if (canReplaceCmd) ctx.args.splice(innerOffset - 1, origInnerLen + 1, nextCmd, ...splicedArgs);
    else ctx.args.splice(innerOffset, origInnerLen, ...splicedArgs);
    ctx.payload.args = ctx.args;
  }
  if (!cmdChanged || canReplaceCmd || !innerMatchesSlice) {
    Object.assign(ctx.envOverrides, shadowCtx.envOverrides);
    if (!isWslWrapper && shadowPayload.target === 'wsl2') ctx.payload.target = 'wsl2';
    if (innerMatchesSlice && !hasOuterDirFlag && cwdChanged && shadowPayload.cwd !== undefined && (!isWslWrapper || ctx.payload.target === 'wsl2')) ctx.payload.cwd = shadowPayload.cwd;
    if (shadowPayload.timeoutMs !== undefined && ctx.payload.timeoutMs !== 0 && (ctx.payload.timeoutMs === undefined || shadowPayload.timeoutMs > ctx.payload.timeoutMs)) ctx.payload.timeoutMs = shadowPayload.timeoutMs;
    if (shadowPayload.bypassInterceptors !== undefined) ctx.payload.bypassInterceptors = shadowPayload.bypassInterceptors;
  }
}

function runBuiltInInterceptors(ctx: ExecutionContext, initialInterceptedBase: string): void {
  const currentBase = ctx.cmdBasename.replace(CMD_EXT_STRIP_RE, '');
  const hasTemplateOverride = ctx.payload.templateOverride !== undefined;
  const isCmdRewrite = ctx.payload.type === 'command' && currentBase !== initialInterceptedBase && !SHELL_RUNNER_SET.has(currentBase);
  dispatchSingleCommandInterceptors(ctx, hasTemplateOverride || isCmdRewrite);
  runWrappedInnerInterceptors(ctx);
}

function runCommandInterceptors(
  ctx: ExecutionContext,
  callerBypassed: boolean,
  isNestedAgentExec: boolean,
  initialInterceptedBase: string,
): void {
  if (!isNestedAgentExec && !callerBypassed) {
    if (ctx.payload.templateOverride !== undefined && (ctx.payload.type === 'command' || ctx.payload.type === 'script')) {
      const shadowPayload: ExecPayload = { ...ctx.payload, type: 'command', command: ctx.cmdBasename, args: [...ctx.args] };
      const shadowCtx: ExecutionContext = { ...ctx, payload: shadowPayload };
      runBuiltInInterceptors(shadowCtx, '');
      ctx.cmdBasename = shadowCtx.cmdBasename;
      ctx.args = shadowCtx.args;
      ctx.payload.target = shadowPayload.target;
      ctx.payload.cwd = shadowPayload.cwd;
      if (shadowPayload.timeoutMs !== undefined && ctx.payload.timeoutMs !== 0 && (ctx.payload.timeoutMs === undefined || shadowPayload.timeoutMs > ctx.payload.timeoutMs)) ctx.payload.timeoutMs = shadowPayload.timeoutMs;
      if (shadowPayload.bypassInterceptors !== undefined) ctx.payload.bypassInterceptors = shadowPayload.bypassInterceptors;
    } else {
      runBuiltInInterceptors(ctx, initialInterceptedBase);
    }
  }
  for (const interceptor of customInterceptors) interceptor(ctx);
}

const BUNX_RUNNER_SET = BUNX_NAMES;
const SHELL_RUNNER_SET = SHELL_RUNNER_BASES;

function reconcilePostInterceptorWslTarget(
  cmd: string, args: string[], wasWsl: boolean, resolvedWinCmd: string | null, origCmdBeforeWinResolve: string, payload: ExecPayload,
): { cmd: string; args: string[] } {
  if (wasWsl || payload.target !== 'wsl2' || payload.type !== 'command') return { cmd, args };
  let nextCmd = cmd;
  if ((resolvedWinCmd !== null && nextCmd === resolvedWinCmd) || /^[a-zA-Z]:[/\\]/.test(nextCmd)) {
    const raw = (resolvedWinCmd !== null && nextCmd === resolvedWinCmd) ? origCmdBeforeWinResolve : nextCmd;
    nextCmd = path.basename(raw).replace(/\.(?:exe|cmd|bat)$/i, '');
  }
  return normalizeWslCommandArgs(nextCmd, args);
}

function assertSafePayloadCwd(payload: ExecPayload, exitWithError: (message: string) => never): void {
  if (payload.cwd === undefined) return;
  const rawPayloadCwd = payload.cwd.trim().replace(/^['"]|['"]$/g, '').trim();
  const isMntPath = rawPayloadCwd.length > 0 && /^\/mnt\/[a-zA-Z](?:\/|$)/i.test(rawPayloadCwd);
  const isPosixInternalCwd = payload.target === 'wsl2' && rawPayloadCwd.length > 0 && !isMntPath && (rawPayloadCwd.startsWith('/') || rawPayloadCwd.startsWith('~'));
  if (!isPosixInternalCwd && rawPayloadCwd.length > 0 && hasUnsafeWin32PathSyntax(rawPayloadCwd)) {
    exitWithError(`Invalid cwd '${rawPayloadCwd}': must not use UNC/device prefixes, alternate data streams, or reserved DOS device names.`);
  }
}

interface FinalizedCommandParams {
  cmd: string; args: string[]; tempScriptPath: string | null; payload: ExecPayload; cwd: string;
  envOverrides: Record<string, string>; callerBypassedInterceptors: boolean; initialInterceptedBase: string;
  evalInterpreterDefaulted: boolean; exitWithError: (message: string) => never; cmdBaseLower?: string;
}

function applyPlatformAndBatchWraps(
  cmdIn: string, argsIn: string[], payload: ExecPayload, cwd: string, envOverrides: Record<string, string>,
  tempScriptPath: string | null, callerBypassedInterceptors: boolean, preCmdBase?: string,
): { cmd: string; args: string[] } {
  let cmd = cmdIn, args = argsIn;
  if (payload.type === 'command' && !payload.templateOverride) {
    const beforeCmd = cmd;
    ({ cmd, args } = wrapBuiltinOrShellCommand(cmd, args, payload.target));
    if (payload.target === 'wsl2' && !callerBypassedInterceptors && cmd === 'sh' && args[0] === '-c' && (beforeCmd !== 'sh' || argsIn[0] !== '-c')) {
      replTuiInterceptor({ cmdBasename: 'sh', args, envOverrides, payload, cwd });
    }
  }
  const cmdBase = cmd === cmdIn && preCmdBase !== undefined ? preCmdBase : path.basename(cmd).toLowerCase();
  if (!callerBypassedInterceptors && !payload.templateOverride) args = stripRedundantArgQuotes(cmdBase, args, payload);
  if (payload.target !== 'wsl2' && isCmd(cmdBase) && findCmdExeCommandSwitchIndex(args) !== -1) args = formatForCmdExe(args);
  if (payload.target !== 'wsl2') {
    const lowerCmd = cmd.toLowerCase();
    const isWinBatch = lowerCmd.endsWith('.bat') || lowerCmd.endsWith('.cmd') || lowerCmd.endsWith('.ps1') || (process.platform === 'win32' && WIN_BATCH_TOOLS.has(lowerCmd));
    if (isWinBatch) {
      const shimResolved = lowerCmd.endsWith('.cmd') ? resolveNodeCmdShim(cmd) : null;
      if (shimResolved !== null) {
        cmd = shimResolved.cmd;
        args = [...shimResolved.argsPrefix, ...args];
        if (shimResolved.nodePath !== undefined && envOverrides['NODE_PATH'] === undefined) {
          const baseNp = process.env['NODE_PATH'];
          envOverrides['NODE_PATH'] = baseNp !== undefined && baseNp.length > 0 ? `${shimResolved.nodePath}${path.delimiter}${baseNp}` : shimResolved.nodePath;
        }
      } else if (lowerCmd.endsWith('.ps1')) {
        emitInterceptBanner(`\n   💡 AGENT HINT: Intercepted PowerShell script execution. Routing through pwsh to prevent spawn failures and quote vulnerabilities.`);
        ({ cmd, args } = buildPwshWrapper(cmd, args));
      } else {
        emitInterceptBanner(`\n   💡 AGENT HINT: Intercepted Windows batch file execution. Routing directly through cmd.exe with safe argument escaping.`);
        args = formatForCmdExe(['/c', cmd, ...args]);
        cmd = resolveWindowsCommand('cmd.exe', cwd);
      }
    }
  }
  if (payload.target === 'wsl2') ({ cmd, args } = wrapFinalWslCommand(cmd, args, payload, cwd, envOverrides, tempScriptPath));
  else if (path.basename(cmd).toLowerCase().replace(/\.exe$/, '') === 'wsl') args = injectUuidIntoDirectWslArgs(args);
  return { cmd, args };
}

function isNonHostPosixWslCwd(target?: string, rawCwd?: string): boolean {
  return target === 'wsl2' && rawCwd !== undefined &&
    (rawCwd.startsWith('~') || (rawCwd.startsWith('/') && !/^\/mnt\/[a-zA-Z](?:\/|$)/i.test(rawCwd)));
}

function finalizeBuiltCommand(params: FinalizedCommandParams): {
  cmd: string;
  args: string[];
  tempScriptPath: string | null;
  envOverrides: Record<string, string>;
  resolvedCwd: string;
} {
  let { cmd, args } = params;
  const { tempScriptPath, payload, cwd, envOverrides, callerBypassedInterceptors, initialInterceptedBase, evalInterpreterDefaulted, exitWithError } = params;

  const wasWsl = payload.target === 'wsl2';
  const origCmdBeforeWinResolve = cmd;
  let resolvedWinCmd: string | null = null;
  let cmdBaseLower = params.cmdBaseLower ?? path.basename(cmd).toLowerCase();
  if (!wasWsl) {
    if (BUNX_RUNNER_SET.has(cmdBaseLower)) {
      cmd = 'bun';
      args = ['x', ...args];
      cmdBaseLower = 'bun';
    }
    if (!BUILT_IN_SET.has(cmd.toLowerCase())) {
      const candidate = resolveWindowsCommand(cmd, cwd, payload.env);
      if (candidate !== cmd) {
        resolvedWinCmd = candidate;
        cmd = candidate;
        cmdBaseLower = path.basename(cmd).toLowerCase();
      }
    }
  }
  applyDefaultEnvOverrides(envOverrides, payload.env);

  const cmdNoExe = cmdBaseLower.endsWith('.exe') ? cmdBaseLower.slice(0, -4) : cmdBaseLower;
  const wrapped = callerBypassedInterceptors ? { cmd, args } : handleWindowsUnixCommandWrappers(cmd, args, payload, cwd, cmdNoExe);
  cmd = wrapped.cmd;
  args = wrapped.args;

  const cmdBasename = cmd === resolvedWinCmd || cmd === origCmdBeforeWinResolve ? cmdBaseLower : path.basename(cmd).toLowerCase();
  const preInterceptorCmd = cmd;
  const preInterceptorTarget = payload.target;
  const ctx: ExecutionContext = { cmdBasename, args, envOverrides, payload, cwd, evalInterpreterDefaulted };
  const isNestedAgentExec = payload.type === 'command' && !isNonHostPosixWslCwd(payload.target, payload.cwd) &&
    CMD_RUNNERS.has(cmdBasename) && isNestedAgentExecArgs(cmdBasename, args, cwd);
  runCommandInterceptors(ctx, callerBypassedInterceptors, isNestedAgentExec, initialInterceptedBase);

  if (ctx.cmdBasename && ctx.cmdBasename !== cmdBasename) cmd = ctx.cmdBasename;
  let finalCmdBaseLower = cmd === preInterceptorCmd ? cmdBasename : undefined;
  if (cmd !== preInterceptorCmd || payload.target !== preInterceptorTarget) {
    assertSafePayloadCwd(payload, exitWithError);
    if (payload.target !== 'wsl2' && !BUILT_IN_SET.has(cmd.toLowerCase()) && (cmd !== preInterceptorCmd || preInterceptorTarget === 'wsl2')) {
      if (BUNX_RUNNER_SET.has(path.basename(cmd).toLowerCase())) {
        cmd = 'bun';
        ctx.args = ['x', ...ctx.args];
        if (payload.type === 'command') {
          payload.command = cmd;
          payload.args = ctx.args;
        }
      }
      const candidate = resolveWindowsCommand(cmd, cwd, payload.env);
      if (candidate !== cmd) {
        resolvedWinCmd = candidate;
        cmd = candidate;
      }
    }
    const postWrapped = callerBypassedInterceptors ? { cmd, args: ctx.args } : handleWindowsUnixCommandWrappers(cmd, ctx.args, payload, cwd);
    cmd = postWrapped.cmd;
    ctx.args = postWrapped.args;
    finalCmdBaseLower = undefined;
  }
  const reconciled = reconcilePostInterceptorWslTarget(cmd, ctx.args, wasWsl, resolvedWinCmd, origCmdBeforeWinResolve, payload);
  if (reconciled.cmd !== cmd) finalCmdBaseLower = undefined;
  const platformWrapped = applyPlatformAndBatchWraps(reconciled.cmd, reconciled.args, payload, cwd, envOverrides, tempScriptPath, callerBypassedInterceptors, finalCmdBaseLower);
  let resolvedCwd = cwd;
  if (payload.cwd !== undefined && !(payload.cwd === cwd && path.isAbsolute(cwd) && payload.target !== 'wsl2')) {
    const rawPayloadCwd = payload.cwd.trim().replace(/^['"]|['"]$/g, '').trim();
    const isMntPath = rawPayloadCwd.length > 0 && /^\/mnt\/[a-zA-Z](?:\/|$)/i.test(rawPayloadCwd);
    const isPosixInternalCwd = payload.target === 'wsl2' && rawPayloadCwd.length > 0 && !isMntPath && (rawPayloadCwd.startsWith('/') || rawPayloadCwd.startsWith('~'));
    if (!isPosixInternalCwd && rawPayloadCwd.length > 0 && hasUnsafeWin32PathSyntax(rawPayloadCwd)) {
      exitWithError(`Invalid cwd '${rawPayloadCwd}': must not use UNC/device prefixes, alternate data streams, or reserved DOS device names.`);
    }
    if (!isPosixInternalCwd && rawPayloadCwd.length > 0) resolvedCwd = path.resolve(cwd, isMntPath && process.platform === 'win32' ? convertToWindowsPath(rawPayloadCwd) : rawPayloadCwd);
  }
  return { cmd: platformWrapped.cmd, args: platformWrapped.args, tempScriptPath, envOverrides, resolvedCwd };
}

function dispatchBuildPayload(
  payload: ExecPayload,
  cwd: string,
  envOverrides: Record<string, string>,
  callerBypassedInterceptors: boolean,
  replaceTemplates: (str: string) => string,
  exitWithError: (message: string) => never,
  cmdBaseLower?: string,
): { cmd: string; args: string[]; tempScriptPath: string | null } {
  switch (payload.type) {
    case 'command': return { ...buildDirectCommandPayload(payload, replaceTemplates, callerBypassedInterceptors, cmdBaseLower), tempScriptPath: null };
    case 'script': return buildScriptPayload(payload, cwd, replaceTemplates, exitWithError);
    case 'eval': return buildEvalPayload(payload, cwd, envOverrides, callerBypassedInterceptors, exitWithError);
  }
}

export function buildCommand(
  payload: ExecPayload,
  cwd: string,
  isJson: boolean = false,
): { cmd: string; args: string[]; tempScriptPath: string | null; envOverrides: Record<string, string>; resolvedCwd?: string } {
  const exitWithError = createExitWithError(isJson);
  const envOverrides: Record<string, string> = {};
  const allowExternalBypass = process.env['AGENT_EXEC_ALLOW_BYPASS'] === '1';
  if (payload.bypassInterceptors === true && !allowExternalBypass) {
    delete payload.bypassInterceptors;
  }
  // [INVARIANT]: Preserve caller's explicit bypass flag (only when AGENT_EXEC_ALLOW_BYPASS=1) separately from runtime stall-bypass mutations (`payload.bypassInterceptors = true`) set inside interceptors.
  const callerBypassedInterceptors = Boolean(payload.bypassInterceptors) && allowExternalBypass;
  const needsTemplates = ('integrationContext' in payload && payload.integrationContext !== undefined)
    || ('templateOverride' in payload && Boolean(payload.templateOverride));
  let overrideTemplateChars = 0;
  const replaceTemplates = needsTemplates
    ? (str: string): string => {
      const remaining = MAX_EXPANDED_TEMPLATE_CHARS - overrideTemplateChars;
      try {
        const out = replaceIntegrationContext(str, payload, remaining);
        overrideTemplateChars += out.length;
        return out;
      } catch (err: unknown) {
        return exitWithError(err instanceof Error ? err.message : String(err));
      }
    }
    : IDENTITY_TEMPLATE;

  expandIntegrationTemplates(payload, exitWithError);
  splitEmbeddedCommandTokens(payload, cwd);
  if (payload.type === 'command') {
    const trimmedCmd = payload.command.trim();
    if (
      trimmedCmd.length === 0
      || /^[/\\]{2}/.test(trimmedCmd)
      || (payload.target !== 'wsl2' && (hasUnsafeWin32PathSyntax(trimmedCmd) || /[. ]$/.test(path.basename(trimmedCmd))))
    ) {
      exitWithError(`Invalid command '${trimmedCmd}': must not be empty, end with dots/spaces, or use unsafe Win32 UNC/device/ADS/drive-relative syntax.`);
    }
  }
  let cmdBaseLower = payload.type === 'command' ? path.basename(payload.command).toLowerCase() : '';
  if (payload.type === 'command' && !callerBypassedInterceptors && !payload.templateOverride && payload.args !== undefined && payload.args.length > 0) {
    payload.args = stripRedundantArgQuotes(cmdBaseLower, payload.args, payload);
  }
  rejectUnsafePosixPipes(payload, isJson, exitWithError, cmdBaseLower);

  const evalInterpreterDefaulted = payload.type === 'eval' && (payload.interpreter === undefined || payload.interpreter.trim().length === 0);
  let initialInterceptedBase = '';
  if (!callerBypassedInterceptors) {
    const initialCtx: ExecutionContext = { cmdBasename: cmdBaseLower, args: payload.args !== undefined ? [...payload.args] : [], envOverrides, payload, cwd };
    systemInterceptor(initialCtx);
    initialInterceptedBase = cmdBaseLower.replace(CMD_EXT_STRIP_RE, '');
    if (payload.type === 'command') {
      payload.args = initialCtx.args;
      if (initialCtx.cmdBasename.length > 0 && initialCtx.cmdBasename !== cmdBaseLower) {
        payload.command = initialCtx.cmdBasename;
        cmdBaseLower = path.basename(payload.command).toLowerCase();
      }
    }
  }
  const built = dispatchBuildPayload(payload, cwd, envOverrides, callerBypassedInterceptors, replaceTemplates, exitWithError, cmdBaseLower);
  const finalCmdBaseLower = payload.type === 'command' && !payload.templateOverride && built.cmd === payload.command ? cmdBaseLower : undefined;
  return finalizeBuiltCommand({
    cmd: built.cmd, args: built.args, tempScriptPath: built.tempScriptPath,
    payload, cwd, envOverrides, callerBypassedInterceptors, initialInterceptedBase, evalInterpreterDefaulted, exitWithError,
    ...(finalCmdBaseLower !== undefined ? { cmdBaseLower: finalCmdBaseLower } : {}),
  });
}
