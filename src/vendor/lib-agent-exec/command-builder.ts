// @ts-nocheck
// [INTENT]: Orchestrates command normalization, interceptor dispatch, and platform/WSL2 wrapping into spawn-ready args.
import fs from 'node:fs';
import path from 'node:path';
import { type ExecPayload, tokenizeCommandLine } from './schema.js';
import {
  type ExecutionContext,
  systemInterceptor,
} from './interceptors/index.js';
import { runWithInterceptorExitHandler } from './interceptors/utils.js';
import { CMD_EXT_STRIP_RE, customInterceptors, runCommandInterceptors } from './command-interceptor-runner.js';
import { WslEnvSanitizerError } from './wsl-env-sanitizer.js';
import { BUILT_INS, createNullProtoRecord, replaceIntegrationContext, recordAgentIssue } from './utils.js';
import { sanitizeBannerToken } from './ansi.js';
import { hasBalancedWrappingQuotes } from './regex-healer.js';
import { hasUnsafeWin32PathSyntax } from './path-safety.js';
import {
  convertToWindowsPath, sanitizeWslRegex, resolveWindowsCommand,
  findPatternExprIndex, scanSearchMatcherFlags,
} from './command-utils.js';
import { applyDefaultEnvOverrides } from './command-env-utils.js';
import { applyTemplateOverride } from './command-utils.js';
import { isNestedAgentExecArgs } from './nested-agent-exec.js';
import { handleWindowsUnixCommandWrappers } from './windows-wrapper-utils.js';
import { buildEvalPayload, buildScriptPayload, rejectUnsafePosixPipes } from './command-payload-builders.js';
import { normalizeWslCommandArgs, stripRedundantArgQuotes, wrapBuiltinOrShellCommand } from './wsl-command-wrapper.js';
import {
  applyPlatformAndBatchWraps,
  assertSafePayloadCwd,
  didArgsMutate,
  isNonHostPosixWslCwd,
  isPreQuoteStripDeferredCommand,
  reconcilePostInterceptorWslTarget,
  resolvePostBuildCwd,
} from './command-platform-wrap.js';
export { customInterceptors, stripRedundantArgQuotes };

function failBuildCommand(isJson: boolean, message: string): never {
  recordAgentIssue('FATAL_EXECUTION_ERROR', message);
  if (isJson) console.log(JSON.stringify({ status: 'error', message }));
  else console.error(`❌ Error: ${sanitizeBannerToken(message)}`);
  process.exit(1);
}
const EXIT_WITH_JSON_ERROR = (message: string): never => failBuildCommand(true, message);
const EXIT_WITH_TEXT_ERROR = (message: string): never => failBuildCommand(false, message);
const IDENTITY_TEMPLATE = (str: string): string => str;
function createExitWithError(isJson: boolean, onFatalError?: (message: string) => never): (message: string) => never { return onFatalError ?? (isJson ? EXIT_WITH_JSON_ERROR : EXIT_WITH_TEXT_ERROR); }

const MAX_EXPANDED_TEMPLATE_CHARS = 10 * 1024 * 1024;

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
    const newEnv = createNullProtoRecord<string>();
    for (const [k, v] of Object.entries(payload.env)) {
      const expanded = expandBounded(v);
      if (expanded.length > 32768 || /[\0\r\uFEFF]/.test(expanded)) {
        exitWithError(`Expanded env variable '${k}' exceeds 32768 characters or contains forbidden control characters (null/CR/BOM).`);
      }
      newEnv[k] = expanded;
    }
    payload.env = newEnv;
  }
  switch (payload.type) {
    case 'command':
      payload.command = expandBounded(payload.command);
      if (payload.command.trim().length === 0 || /^[/\\]{2}/.test(payload.command.trim()) || /[\r\n\0]/.test(payload.command)) exitWithError('Expanded command must not be empty, contain CR/LF/null bytes, or use UNC/Win32 device prefixes.');
      break;
    case 'script': {
      payload.scriptPath = expandBounded(payload.scriptPath);
      const trimmedScriptPath = payload.scriptPath.trim();
      const normScriptPath = path.posix.normalize(trimmedScriptPath);
      const isPosixInternalScript = payload.target === 'wsl2'
        && !/^[/\\]{2}/.test(trimmedScriptPath)
        && (
          (trimmedScriptPath.startsWith('/') && !/^\/mnt\/[a-zA-Z](?:\/|$)/i.test(normScriptPath))
          || (trimmedScriptPath.startsWith('~/') && !normScriptPath.startsWith('..') && !/(?:^|\/)mnt\/[a-zA-Z](?:\/|$)/i.test(normScriptPath))
        );
      if (trimmedScriptPath.length === 0 || /[\r\n\0]/.test(trimmedScriptPath) || /^[/\\]{2}/.test(trimmedScriptPath) || (!isPosixInternalScript && hasUnsafeWin32PathSyntax(payload.scriptPath))) {
        exitWithError('Expanded scriptPath must not be empty, contain CR/LF/null bytes, or use unsafe Win32 UNC/device/ADS syntax.');
      }
      break;
    }
    case 'eval': payload.code = expandBounded(payload.code); break;
  }
  if (payload.templateOverride !== undefined && payload.templateOverride.length > 0) payload.templateOverride = expandBounded(payload.templateOverride);
  if (payload.webhookHeaders !== undefined) {
    const expandedHeaders = createNullProtoRecord<string>();
    for (const [k, v] of Object.entries(payload.webhookHeaders)) {
      const expanded = expandBounded(v);
      if (expanded.length > 8192 || /[\r\n\0]/.test(expanded)) exitWithError(`Expanded webhookHeader '${k}' exceeds 8192 characters or contains CR, LF, or null bytes.`);
      expandedHeaders[k] = expanded;
    }
    payload.webhookHeaders = expandedHeaders;
  }
}

const BUILT_IN_SET: ReadonlySet<string> = new Set(BUILT_INS);
const BUNX_NAMES = new Set(['bunx', 'bunx.cmd', 'bunx.exe']);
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
  if (!(process.platform === 'win32' && hasUnsafeWin32PathSyntax(c))) {
    const cmdProbe = process.platform === 'win32' && /^\/mnt\/[a-zA-Z](?:\/|$)/i.test(c) ? convertToWindowsPath(c) : c;
    if (fs.existsSync(c)) return;
    if (cmdProbe !== c && fs.existsSync(cmdProbe)) return;
    if (!path.isAbsolute(c)) {
      const resolvedFromCwd = path.resolve(cwd, c);
      if (resolvedFromCwd !== path.resolve(c) && fs.existsSync(resolvedFromCwd)) return;
    }
  }
  if (
    process.platform === 'win32'
    && payload.target !== 'wsl2'
    && !hasUnsafeWin32PathSyntax(c)
    && !/[. ]$/.test(path.basename(c))
    && (c.includes('/') || c.includes('\\') || /\.(?:exe|cmd|bat|ps1|com)$/i.test(c))
  ) {
    if (resolveWindowsCommand(c, cwd, payload.env) !== c) return;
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
  if (!fixedStrings) {
    const innerPat = pat.slice(1, -1);
    const preserveWrappingQuotes =
      (hasBalancedWrappingQuotes(pat, '"') || hasBalancedWrappingQuotes(pat, "'"))
      && !/\s/.test(innerPat)
      && !innerPat.startsWith('^')
      && !innerPat.endsWith('$');
    localArgs[patternIdx] = sanitizeWslRegex(pat, { pcre2, preserveWrappingQuotes });
  }
}

function buildDirectCommandPayload(
  p: Extract<ExecPayload, { type: 'command' }>,
  replaceTemplates: (str: string) => string,
  callerBypassedInterceptors: boolean,
  cmdBaseLower?: string,
  alreadyStrippedQuotes = false,
): { cmd: string; args: string[] } {
  let localCmd = p.command;
  let localArgs = callerBypassedInterceptors ? [...(p.args ?? [])] : (p.args ?? []);
  if (p.target === 'wsl2') ({ cmd: localCmd, args: localArgs } = normalizeWslCommandArgs(localCmd, localArgs, alreadyStrippedQuotes));
  else sanitizeWinRgPattern(localCmd, localArgs, cmdBaseLower);
  if (p.templateOverride) {
    const wrapped = wrapBuiltinOrShellCommand(localCmd, localArgs, p.target);
    return applyTemplateOverride(p.templateOverride, wrapped.cmd, wrapped.args, replaceTemplates);
  }
  return { cmd: localCmd, args: localArgs };
}

interface FinalizedCommandParams {
  cmd: string; args: string[]; tempScriptPath: string | null; payload: ExecPayload; cwd: string;
  envOverrides: Record<string, string>; callerBypassedInterceptors: boolean; initialInterceptedBase: string;
  evalInterpreterDefaulted: boolean; exitWithError: (message: string) => never; cmdBaseLower?: string;
  alreadyStrippedQuotes?: boolean;
}

function finalizeBuiltCommand(params: FinalizedCommandParams): {
  cmd: string; args: string[]; tempScriptPath: string | null; envOverrides: Record<string, string>; resolvedCwd: string;
} {
  let { cmd, args } = params;
  const { tempScriptPath, payload, cwd, envOverrides, callerBypassedInterceptors, initialInterceptedBase, evalInterpreterDefaulted, exitWithError } = params;
  let alreadyStrippedQuotes = params.alreadyStrippedQuotes === true;

  const wasWsl = payload.target === 'wsl2';
  let origCmdBeforeWinResolve = cmd;
  let resolvedWinCmd: string | null = null;
  let deferredWinResolve = false;
  let cmdBaseLower = params.cmdBaseLower ?? path.basename(cmd).toLowerCase();
  if (!wasWsl) {
    if (BUNX_NAMES.has(cmdBaseLower)) { cmd = 'bun'; args = ['x', ...args]; cmdBaseLower = 'bun'; origCmdBeforeWinResolve = 'bun'; }
    const cmdBaseNoExe = cmdBaseLower.endsWith('.exe') ? cmdBaseLower.slice(0, -4) : cmdBaseLower;
    // [INTENT]: Defer Windows PATH resolution for docker/docker-compose until after interceptors run, since the Docker interceptor may reroute them to wsl2.
    if (!callerBypassedInterceptors && (cmdBaseNoExe === 'docker' || cmdBaseNoExe === 'docker-compose')) {
      deferredWinResolve = true;
    } else if (!BUILT_IN_SET.has(cmd.toLowerCase())) {
      const candidate = resolveWindowsCommand(cmd, cwd, payload.env);
      if (candidate !== cmd) { resolvedWinCmd = candidate; cmd = candidate; cmdBaseLower = path.basename(cmd).toLowerCase(); }
    }
  }
  applyDefaultEnvOverrides(envOverrides, payload.env);

  const cmdNoExe = cmdBaseLower.endsWith('.exe') ? cmdBaseLower.slice(0, -4) : cmdBaseLower;
  const wrapped = callerBypassedInterceptors ? { cmd, args } : handleWindowsUnixCommandWrappers(cmd, args, payload, cwd, cmdNoExe);
  if (wrapped.args !== args) alreadyStrippedQuotes = false;
  cmd = wrapped.cmd;
  args = wrapped.args;

  const cmdBasename = cmd === resolvedWinCmd || cmd === origCmdBeforeWinResolve ? cmdBaseLower : path.basename(cmd).toLowerCase();
  const preInterceptorCmd = cmd;
  const preInterceptorTarget = payload.target;
  const ctx: ExecutionContext = { cmdBasename, args, envOverrides, payload, cwd, evalInterpreterDefaulted };
  const preRunArgs = alreadyStrippedQuotes ? [...ctx.args] : undefined;
  const isNestedAgentExec = payload.type === 'command' && !isNonHostPosixWslCwd(payload.target, payload.cwd) &&
    CMD_RUNNERS.has(cmdBasename) && isNestedAgentExecArgs(cmdBasename, args, cwd);
  runCommandInterceptors(ctx, callerBypassedInterceptors, isNestedAgentExec, initialInterceptedBase, exitWithError);

  if (alreadyStrippedQuotes && (ctx.cmdBasename !== cmdBasename || didArgsMutate(preRunArgs, ctx.args))) {
    alreadyStrippedQuotes = false;
  }
  if (ctx.cmdBasename && ctx.cmdBasename !== cmdBasename && path.basename(cmd).toLowerCase() !== ctx.cmdBasename.toLowerCase()) {
    cmd = ctx.cmdBasename;
  }
  let finalCmdBaseLower = cmd === preInterceptorCmd ? cmdBasename : undefined;
  if (cmd !== preInterceptorCmd || payload.target !== preInterceptorTarget || (deferredWinResolve && payload.target !== 'wsl2')) {
    assertSafePayloadCwd(payload, exitWithError);
    const postWinCwd = payload.target !== 'wsl2' && payload.cwd !== undefined ? resolvePostBuildCwd(payload, cwd, exitWithError) : cwd;
    if (payload.target !== 'wsl2' && !BUILT_IN_SET.has(cmd.toLowerCase()) && (cmd !== preInterceptorCmd || preInterceptorTarget === 'wsl2' || deferredWinResolve)) {
      if (BUNX_NAMES.has(path.basename(cmd).toLowerCase())) {
        cmd = 'bun';
        ctx.args = ['x', ...ctx.args];
        if (payload.type === 'command') { payload.command = cmd; payload.args = ctx.args; }
      }
      const candidate = resolveWindowsCommand(cmd, postWinCwd, payload.env);
      if (candidate !== cmd) { resolvedWinCmd = candidate; cmd = candidate; }
    }
    const postWrapped = callerBypassedInterceptors ? { cmd, args: ctx.args } : handleWindowsUnixCommandWrappers(cmd, ctx.args, payload, postWinCwd);
    if (postWrapped.args !== ctx.args) alreadyStrippedQuotes = false;
    cmd = postWrapped.cmd;
    ctx.args = postWrapped.args;
    finalCmdBaseLower = undefined;
  }
  const reconciled = reconcilePostInterceptorWslTarget(cmd, ctx.args, wasWsl, resolvedWinCmd, origCmdBeforeWinResolve, payload, alreadyStrippedQuotes);
  if (reconciled.cmd !== cmd) finalCmdBaseLower = undefined;
  let platformWrapped: { cmd: string; args: string[] };
  try {
    const preNormalizedWsl = wasWsl && callerBypassedInterceptors && payload.type === 'command' && !payload.templateOverride;
    platformWrapped = applyPlatformAndBatchWraps(reconciled.cmd, reconciled.args, payload, cwd, envOverrides, tempScriptPath, callerBypassedInterceptors, finalCmdBaseLower, alreadyStrippedQuotes, preNormalizedWsl, exitWithError);
  } catch (err: unknown) {
    if (err instanceof WslEnvSanitizerError) exitWithError(err.message);
    throw err;
  }
  const resolvedCwd = resolvePostBuildCwd(payload, cwd, exitWithError);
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
  alreadyStrippedQuotes = false,
): { cmd: string; args: string[]; tempScriptPath: string | null } {
  switch (payload.type) {
    case 'command': return { ...buildDirectCommandPayload(payload, replaceTemplates, callerBypassedInterceptors, cmdBaseLower, alreadyStrippedQuotes), tempScriptPath: null };
    case 'script': return buildScriptPayload(payload, cwd, replaceTemplates, exitWithError);
    case 'eval': return buildEvalPayload(payload, cwd, envOverrides, callerBypassedInterceptors, exitWithError);
  }
}

function runInitialSystemInterceptor(
  payload: ExecPayload,
  cwd: string,
  envOverrides: Record<string, string>,
  cmdBaseLower: string,
  alreadyStrippedQuotes: boolean,
): { cmdBaseLower: string; initialInterceptedBase: string; alreadyStrippedQuotes: boolean } {
  // [INVARIANT]: Clone caller args before interceptors mutate `ctx.args` in place, even when copy-on-write healers return the input array unchanged.
  const ctxArgs = payload.args !== undefined ? [...payload.args] : [];
  const preSystemArgs = alreadyStrippedQuotes ? [...ctxArgs] : undefined;
  const initialCtx: ExecutionContext = { cmdBasename: cmdBaseLower, args: ctxArgs, envOverrides, payload, cwd };
  const preBase = cmdBaseLower.replace(CMD_EXT_STRIP_RE, '');
  systemInterceptor(initialCtx);
  let nextCmdBaseLower = cmdBaseLower;
  let initialInterceptedBase = preBase;
  let nextAlreadyStripped = alreadyStrippedQuotes;
  if (payload.type === 'command') {
    payload.args = initialCtx.args;
    if (nextAlreadyStripped && (initialCtx.cmdBasename !== cmdBaseLower || didArgsMutate(preSystemArgs, initialCtx.args))) {
      nextAlreadyStripped = false;
    }
    if (initialCtx.cmdBasename.length > 0 && initialCtx.cmdBasename !== cmdBaseLower) {
      if (path.basename(payload.command).toLowerCase() !== initialCtx.cmdBasename.toLowerCase()) {
        payload.command = initialCtx.cmdBasename;
      }
      nextCmdBaseLower = path.basename(payload.command).toLowerCase();
      // [INTENT]: `systemInterceptor` already executed the full inner pipeline when unwrapping `wsl -e`.
      if (preBase === 'wsl' && nextCmdBaseLower !== preBase) {
        initialInterceptedBase = nextCmdBaseLower.replace(CMD_EXT_STRIP_RE, '');
      }
    }
  }
  return { cmdBaseLower: nextCmdBaseLower, initialInterceptedBase, alreadyStrippedQuotes: nextAlreadyStripped };
}

// [SIDE-EFFECT]: Mutates `payload` in place (strips `bypassInterceptors`, rewrites command/args); snapshot beforehand for telemetry/rollback.
export function buildCommand(
  payload: ExecPayload,
  cwd: string,
  isJson: boolean = false,
  onFatalError?: (message: string) => never,
  onSilentExit?: () => never,
): { cmd: string; args: string[]; tempScriptPath: string | null; envOverrides: Record<string, string>; resolvedCwd?: string } {
  const exitWithError = createExitWithError(isJson, onFatalError);
  const envOverrides: Record<string, string> = {};
  const allowExternalBypass = process.env['AGENT_EXEC_ALLOW_BYPASS'] === '1';
  if (payload.bypassInterceptors === true && !allowExternalBypass) {
    delete payload.bypassInterceptors;
  }
  // [INVARIANT]: Preserve caller's explicit bypass flag (only when AGENT_EXEC_ALLOW_BYPASS=1) separately from runtime stall-bypass mutations (`payload.bypassInterceptors = true`) set inside interceptors.
  const callerBypassedInterceptors = Boolean(payload.bypassInterceptors) && allowExternalBypass;
  expandIntegrationTemplates(payload, exitWithError);
  assertSafePayloadCwd(payload, exitWithError);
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
  let alreadyStrippedQuotes = payload.type === 'command' && !callerBypassedInterceptors && !payload.templateOverride
    && payload.args !== undefined && payload.args.length > 0 && !isPreQuoteStripDeferredCommand(cmdBaseLower);
  if (alreadyStrippedQuotes && payload.args !== undefined) {
    const prevArgs = payload.args;
    const stripped = stripRedundantArgQuotes(cmdBaseLower, prevArgs, payload);
    payload.args = stripped;
    // [INTENT]: Only skip post-interceptor quote stripping (and clone snapshots for in-place mutation checks) when pre-strip actually rewrote quotes.
    alreadyStrippedQuotes = stripped !== prevArgs;
  }
  rejectUnsafePosixPipes(payload, isJson, exitWithError, cmdBaseLower, onSilentExit);

  return runWithInterceptorExitHandler(onSilentExit, () => {
    const evalInterpreterDefaulted = payload.type === 'eval' && (payload.interpreter === undefined || payload.interpreter.trim().length === 0);
    let initialInterceptedBase = '';
    if (!callerBypassedInterceptors) {
      const preResult = runInitialSystemInterceptor(payload, cwd, envOverrides, cmdBaseLower, alreadyStrippedQuotes);
      cmdBaseLower = preResult.cmdBaseLower;
      initialInterceptedBase = preResult.initialInterceptedBase;
      alreadyStrippedQuotes = preResult.alreadyStrippedQuotes;
    }
    const built = dispatchBuildPayload(payload, cwd, envOverrides, callerBypassedInterceptors, IDENTITY_TEMPLATE, exitWithError, cmdBaseLower, alreadyStrippedQuotes);
    const finalCmdBaseLower = payload.type === 'command' && !payload.templateOverride && built.cmd === payload.command ? cmdBaseLower : undefined;
    return finalizeBuiltCommand({
      cmd: built.cmd, args: built.args, tempScriptPath: built.tempScriptPath,
      payload, cwd, envOverrides, callerBypassedInterceptors, initialInterceptedBase, evalInterpreterDefaulted, exitWithError,
      alreadyStrippedQuotes,
      ...(finalCmdBaseLower !== undefined ? { cmdBaseLower: finalCmdBaseLower } : {}),
    });
  });
}
