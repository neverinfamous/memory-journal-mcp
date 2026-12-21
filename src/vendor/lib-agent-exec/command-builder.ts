// @ts-nocheck
import fs from 'node:fs';
import path from 'node:path';
import { type ExecPayload, tokenizeCommandLine } from './schema.js';
import {
  type ExecutionContext,
  replTuiInterceptor,
  systemInterceptor,
} from './interceptors/index.js';
import { CMD_EXT_STRIP_RE, customInterceptors, runCommandInterceptors } from './command-interceptor-runner.js';
import { WRAPPER_OR_PM_CHAIN_SET } from './argv/tool-specs.js';
import { isNestedAgentExecArgs } from './nested-agent-exec.js';
import { WslEnvSanitizerError } from './wsl-env-sanitizer.js';
import { BUILT_INS, createNullProtoRecord, replaceIntegrationContext, emitInterceptBanner, recordAgentIssue } from './utils.js';
import { ANSI_RESET, ANSI_WARN, sanitizeBannerToken } from './ansi.js';
import {
  isCmd, buildPwshWrapper, resolveNodeCmdShim, applyTemplateOverride,
  convertToWindowsPath, formatForCmdExe, sanitizeWslRegex, resolveWindowsCommand,
  findPatternExprIndex, scanSearchMatcherFlags,
} from './command-utils.js';
import { findCmdExeCommandSwitchIndex, WIN_BATCH_TOOLS } from './path-convert.js';
import { applyDefaultEnvOverrides } from './command-env-utils.js';
import { hasUnsafeWin32PathSyntax } from './path-safety.js';
import { handleWindowsUnixCommandWrappers } from './windows-wrapper-utils.js';
import { buildEvalPayload, buildScriptPayload, rejectUnsafePosixPipes } from './command-payload-builders.js';
import { injectUuidIntoDirectWslArgs } from './process-manager.js';
import { normalizeWslCommandArgs, stripRedundantArgQuotes, wrapBuiltinOrShellCommand, wrapFinalWslCommand } from './wsl-command-wrapper.js';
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
    const expandedHeaders = createNullProtoRecord<string>();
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
    if (resolveWindowsCommand(c, cwd) !== c) return;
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

function reconcilePostInterceptorWslTarget(
  cmd: string, args: string[], wasWsl: boolean, resolvedWinCmd: string | null, origCmdBeforeWinResolve: string, payload: ExecPayload,
  alreadyStrippedQuotes = false,
): { cmd: string; args: string[] } {
  if (wasWsl || payload.target !== 'wsl2' || payload.type !== 'command') return { cmd, args };
  let nextCmd = cmd;
  if ((resolvedWinCmd !== null && nextCmd === resolvedWinCmd) || /^[a-zA-Z]:[/\\]/.test(nextCmd)) {
    const raw = (resolvedWinCmd !== null && nextCmd === resolvedWinCmd) ? origCmdBeforeWinResolve : nextCmd;
    nextCmd = path.basename(raw).replace(/\.(?:exe|cmd|bat)$/i, '');
  }
  return normalizeWslCommandArgs(nextCmd, args, alreadyStrippedQuotes);
}

function classifyPayloadCwd(rawCwd: string, target?: string): { rawPayloadCwd: string; isMntPath: boolean; isPosixInternalCwd: boolean } {
  const rawPayloadCwd = rawCwd.trim().replace(/^['"]|['"]$/g, '').trim();
  const isMntPath = rawPayloadCwd.length > 0 && /^\/mnt\/[a-zA-Z](?:\/|$)/i.test(rawPayloadCwd);
  const isPosixInternalCwd = target === 'wsl2' && rawPayloadCwd.length > 0 && !isMntPath && (rawPayloadCwd.startsWith('/') || rawPayloadCwd.startsWith('~'));
  return { rawPayloadCwd, isMntPath, isPosixInternalCwd };
}

function assertSafePayloadCwd(payload: ExecPayload, exitWithError: (message: string) => never): void {
  if (payload.cwd === undefined) return;
  const { rawPayloadCwd, isPosixInternalCwd } = classifyPayloadCwd(payload.cwd, payload.target);
  if (!isPosixInternalCwd && rawPayloadCwd.length > 0 && hasUnsafeWin32PathSyntax(rawPayloadCwd)) {
    exitWithError(`Invalid cwd '${rawPayloadCwd}': must not use UNC/device prefixes, alternate data streams, or reserved DOS device names.`);
  }
}

interface FinalizedCommandParams {
  cmd: string; args: string[]; tempScriptPath: string | null; payload: ExecPayload; cwd: string;
  envOverrides: Record<string, string>; callerBypassedInterceptors: boolean; initialInterceptedBase: string;
  evalInterpreterDefaulted: boolean; exitWithError: (message: string) => never; cmdBaseLower?: string;
  alreadyStrippedQuotes?: boolean;
}

function mergeShimNodePath(
  shimNodePath: string,
  envOverrides: Record<string, string>,
): string {
  const parts = [shimNodePath, envOverrides['NODE_PATH'], process.env['NODE_PATH']]
    .flatMap(v => (v !== undefined && v.length > 0 ? v.split(path.delimiter) : []))
    .filter(seg => seg.length > 0);
  return [...new Set(parts)].join(path.delimiter);
}

function wrapWindowsBatchOrPs1(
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

function resolvePostBuildCwd(payload: ExecPayload, cwd: string, exitWithError: (message: string) => never): string {
  if (payload.cwd === undefined || (payload.cwd === cwd && path.isAbsolute(cwd) && payload.target !== 'wsl2')) return cwd;
  const { rawPayloadCwd, isMntPath, isPosixInternalCwd } = classifyPayloadCwd(payload.cwd, payload.target);
  if (isPosixInternalCwd || rawPayloadCwd.length === 0) return cwd;
  if (hasUnsafeWin32PathSyntax(rawPayloadCwd)) {
    exitWithError(`Invalid cwd '${rawPayloadCwd}': must not use UNC/device prefixes, alternate data streams, or reserved DOS device names.`);
  }
  return path.resolve(cwd, isMntPath && process.platform === 'win32' ? convertToWindowsPath(rawPayloadCwd) : rawPayloadCwd);
}

function applyPlatformAndBatchWraps(
  cmdIn: string, argsIn: string[], payload: ExecPayload, cwd: string, envOverrides: Record<string, string>,
  tempScriptPath: string | null, callerBypassedInterceptors: boolean, preCmdBase?: string,
  alreadyStrippedQuotes = false, preNormalizedWsl = false,
): { cmd: string; args: string[] } {
  let cmd = cmdIn, args = argsIn;
  let wrappedByBuiltin = false;
  if (payload.type === 'command' && !payload.templateOverride) {
    const beforeCmd = cmd;
    ({ cmd, args } = wrapBuiltinOrShellCommand(cmd, args, payload.target));
    wrappedByBuiltin = cmd !== beforeCmd || args !== argsIn;
    if (payload.target === 'wsl2' && !callerBypassedInterceptors && cmd === 'sh' && args[0] === '-c' && (beforeCmd !== 'sh' || argsIn[0] !== '-c')) {
      replTuiInterceptor({ cmdBasename: 'sh', args, envOverrides, payload, cwd });
    }
  }
  const cmdBase = cmd === cmdIn && preCmdBase !== undefined ? preCmdBase : path.basename(cmd).toLowerCase();
  if (!callerBypassedInterceptors && !payload.templateOverride && (!alreadyStrippedQuotes || wrappedByBuiltin)) {
    args = stripRedundantArgQuotes(cmdBase, args, payload);
  }
  if (payload.target !== 'wsl2' && isCmd(cmdBase) && findCmdExeCommandSwitchIndex(args) !== -1) args = formatForCmdExe(args);
  if (payload.target !== 'wsl2') ({ cmd, args } = wrapWindowsBatchOrPs1(cmd, args, cwd, envOverrides));
  if (payload.target === 'wsl2') ({ cmd, args } = wrapFinalWslCommand(cmd, args, payload, cwd, envOverrides, tempScriptPath, preNormalizedWsl && !wrappedByBuiltin));
  else if (path.basename(cmd).toLowerCase().replace(/\.exe$/, '') === 'wsl') args = injectUuidIntoDirectWslArgs(args);
  return { cmd, args };
}

function isNonHostPosixWslCwd(target?: string, rawCwd?: string): boolean {
  return target === 'wsl2' && rawCwd !== undefined &&
    (rawCwd.startsWith('~') || (rawCwd.startsWith('/') && !/^\/mnt\/[a-zA-Z](?:\/|$)/i.test(rawCwd)));
}

function isPreQuoteStripDeferredCommand(cmdBaseLower: string): boolean {
  const cmdNoExe = cmdBaseLower.replace(CMD_EXT_STRIP_RE, '');
  return cmdNoExe === 'wsl' || WRAPPER_OR_PM_CHAIN_SET.has(cmdNoExe);
}

function didArgsMutate(before: readonly string[] | undefined, after: readonly string[]): boolean {
  if (before === undefined) return after.length > 0;
  if (before.length !== after.length) return true;
  for (let i = 0; i < before.length; i++) {
    if (before[i] !== after[i]) return true;
  }
  return false;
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
  let alreadyStrippedQuotes = params.alreadyStrippedQuotes === true;

  const wasWsl = payload.target === 'wsl2';
  const origCmdBeforeWinResolve = cmd;
  let resolvedWinCmd: string | null = null;
  let deferredWinResolve = false;
  let cmdBaseLower = params.cmdBaseLower ?? path.basename(cmd).toLowerCase();
  if (!wasWsl) {
    if (BUNX_NAMES.has(cmdBaseLower)) { cmd = 'bun'; args = ['x', ...args]; cmdBaseLower = 'bun'; }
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
  cmd = wrapped.cmd;
  args = wrapped.args;

  const cmdBasename = cmd === resolvedWinCmd || cmd === origCmdBeforeWinResolve ? cmdBaseLower : path.basename(cmd).toLowerCase();
  const preInterceptorCmd = cmd;
  const preInterceptorTarget = payload.target;
  const ctx: ExecutionContext = { cmdBasename, args, envOverrides, payload, cwd, evalInterpreterDefaulted };
  const preRunArgs = alreadyStrippedQuotes ? [...ctx.args] : undefined;
  const isNestedAgentExec = payload.type === 'command' && !isNonHostPosixWslCwd(payload.target, payload.cwd) &&
    CMD_RUNNERS.has(cmdBasename) && isNestedAgentExecArgs(cmdBasename, args, cwd);
  runCommandInterceptors(ctx, callerBypassedInterceptors, isNestedAgentExec, initialInterceptedBase);

  if (alreadyStrippedQuotes && (ctx.cmdBasename !== cmdBasename || didArgsMutate(preRunArgs, ctx.args))) {
    alreadyStrippedQuotes = false;
  }
  if (ctx.cmdBasename && ctx.cmdBasename !== cmdBasename && path.basename(cmd).toLowerCase() !== ctx.cmdBasename.toLowerCase()) {
    cmd = ctx.cmdBasename;
  }
  let finalCmdBaseLower = cmd === preInterceptorCmd ? cmdBasename : undefined;
  if (cmd !== preInterceptorCmd || payload.target !== preInterceptorTarget || (deferredWinResolve && payload.target !== 'wsl2')) {
    assertSafePayloadCwd(payload, exitWithError);
    if (payload.target !== 'wsl2' && !BUILT_IN_SET.has(cmd.toLowerCase()) && (cmd !== preInterceptorCmd || preInterceptorTarget === 'wsl2' || deferredWinResolve)) {
      if (BUNX_NAMES.has(path.basename(cmd).toLowerCase())) {
        cmd = 'bun';
        ctx.args = ['x', ...ctx.args];
        if (payload.type === 'command') { payload.command = cmd; payload.args = ctx.args; }
      }
      const candidate = resolveWindowsCommand(cmd, cwd, payload.env);
      if (candidate !== cmd) { resolvedWinCmd = candidate; cmd = candidate; }
    }
    const postWrapped = callerBypassedInterceptors ? { cmd, args: ctx.args } : handleWindowsUnixCommandWrappers(cmd, ctx.args, payload, cwd);
    cmd = postWrapped.cmd;
    ctx.args = postWrapped.args;
    finalCmdBaseLower = undefined;
  }
  const reconciled = reconcilePostInterceptorWslTarget(cmd, ctx.args, wasWsl, resolvedWinCmd, origCmdBeforeWinResolve, payload, alreadyStrippedQuotes);
  if (reconciled.cmd !== cmd) finalCmdBaseLower = undefined;
  let platformWrapped: { cmd: string; args: string[] };
  try {
    const preNormalizedWsl = wasWsl && callerBypassedInterceptors && payload.type === 'command' && !payload.templateOverride;
    platformWrapped = applyPlatformAndBatchWraps(reconciled.cmd, reconciled.args, payload, cwd, envOverrides, tempScriptPath, callerBypassedInterceptors, finalCmdBaseLower, alreadyStrippedQuotes, preNormalizedWsl);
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

  const evalInterpreterDefaulted = payload.type === 'eval' && (payload.interpreter === undefined || payload.interpreter.trim().length === 0);
  let initialInterceptedBase = '';
  if (!callerBypassedInterceptors) {
    const preResult = runInitialSystemInterceptor(payload, cwd, envOverrides, cmdBaseLower, alreadyStrippedQuotes);
    cmdBaseLower = preResult.cmdBaseLower;
    initialInterceptedBase = preResult.initialInterceptedBase;
    alreadyStrippedQuotes = preResult.alreadyStrippedQuotes;
  }
  const built = dispatchBuildPayload(payload, cwd, envOverrides, callerBypassedInterceptors, replaceTemplates, exitWithError, cmdBaseLower, alreadyStrippedQuotes);
  const finalCmdBaseLower = payload.type === 'command' && !payload.templateOverride && built.cmd === payload.command ? cmdBaseLower : undefined;
  return finalizeBuiltCommand({
    cmd: built.cmd, args: built.args, tempScriptPath: built.tempScriptPath,
    payload, cwd, envOverrides, callerBypassedInterceptors, initialInterceptedBase, evalInterpreterDefaulted, exitWithError,
    alreadyStrippedQuotes,
    ...(finalCmdBaseLower !== undefined ? { cmdBaseLower: finalCmdBaseLower } : {}),
  });
}
