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
import { BUILT_INS, replaceIntegrationContext, emitInterceptBanner, recordAgentIssue } from './utils.js';
import { DEFAULT_ENV_ENTRIES, DEFAULT_ENV_VARS, IMMUTABLE_ENV_OVERRIDES } from './environment.js';
import {
  isCmd, isPwsh, buildPwshWrapper, resolveNodeCmdShim, applyTemplateOverride,
  convertToWindowsPath, formatForCmdExe, sanitizeWslRegex, resolveWindowsCommand,
  findPatternExprIndex, scanSearchMatcherFlags,
} from './command-utils.js';
import { handleWindowsUnixCommandWrappers } from './windows-wrapper-utils.js';
import { buildEvalPayload, buildScriptPayload, rejectUnsafePosixPipes } from './command-payload-builders.js';
import { collectArgJsonValueIndices, findWslShellInlineScriptIndex, normalizeWslCommandArgs, wrapBuiltinOrShellCommand, wrapFinalWslCommand } from './wsl-command-wrapper.js';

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

function expandIntegrationTemplates(
  payload: ExecPayload,
  replaceTemplates: (str: string) => string,
  exitWithError: (message: string) => never,
): void {
  if (!('integrationContext' in payload) || payload.integrationContext === undefined) return;
  const contextStr = JSON.stringify(payload.integrationContext);
  const MAX_WINDOWS_ENV_SIZE = 32000;
  if (contextStr.length > MAX_WINDOWS_ENV_SIZE) {
    exitWithError(`integrationContext stringified size exceeds ${MAX_WINDOWS_ENV_SIZE} bytes limit on Windows.`);
  }
  if (payload.args !== undefined) {
    payload.args = payload.args.map(a => replaceTemplates(a));
  }
  if (payload.env !== undefined) {
    const newEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(payload.env)) newEnv[k] = replaceTemplates(v);
    payload.env = newEnv;
  }
  switch (payload.type) {
    case 'command': payload.command = replaceTemplates(payload.command); break;
    case 'script': payload.scriptPath = replaceTemplates(payload.scriptPath); break;
    case 'eval': payload.code = replaceTemplates(payload.code); break;
  }
  if (payload.templateOverride !== undefined && payload.templateOverride.length > 0) payload.templateOverride = replaceTemplates(payload.templateOverride);
  if (payload.webhookHeaders !== undefined) {
    payload.webhookHeaders = Object.fromEntries(Object.entries(payload.webhookHeaders).map(([k, v]) => [k, replaceTemplates(v)]));
  }
}

const BUILT_IN_SET: ReadonlySet<string> = new Set(BUILT_INS);
const BUNX_NAMES = new Set(['bunx', 'bunx.cmd', 'bunx.exe']);
const SHELL_RUNNER_BASES = new Set(['pwsh', 'powershell', 'sh', 'bash', 'cmd', 'wsl']);
const WIN_BATCH_TOOLS = new Set(['pnpm', 'npm', 'yarn', 'npx', 'pnpx']);
const CMD_RUNNERS = new Set(['bun', 'bun.exe', 'node', 'node.exe', 'tsx', 'tsx.cmd', 'ts-node', 'ts-node.cmd', 'pnpm', 'pnpm.cmd', 'pnpm.exe', 'npm', 'npm.cmd', 'npm.exe', 'npx', 'npx.cmd', 'npx.exe', 'yarn', 'yarn.cmd', 'yarn.exe', 'bunx', 'bunx.cmd', 'bunx.exe', 'pnpx', 'pnpx.cmd', 'pnpx.exe']);

function splitEmbeddedCommandTokens(payload: ExecPayload, cwd: string): void {
  if (payload.type !== 'command') return;
  const c = payload.command.trim();
  if (c !== payload.command) payload.command = c;
  const firstCh = c[0];
  if (c.length >= 2 && (firstCh === '"' || firstCh === "'")) {
    const quoted = firstCh === '"'
      ? c.match(/^"([^"]+)"(?:\s+(.*))?$/)
      : c.match(/^'([^']+)'(?:\s+(.*))?$/);
    if (quoted !== null && quoted[1] !== undefined) {
      payload.command = quoted[1];
      if (quoted[2]) payload.args = [...tokenizeCommandLine(quoted[2]), ...(payload.args ?? [])];
      return;
    }
  }
  if (!c.includes(' ')) return;
  const cmdProbe = process.platform === 'win32' && /^\/mnt\/[a-zA-Z](?:\/|$)/i.test(c) ? convertToWindowsPath(c) : c;
  if (fs.existsSync(c)) return;
  if (cmdProbe !== c && fs.existsSync(cmdProbe)) return;
  if (!path.isAbsolute(c)) {
    const resolvedFromCwd = path.resolve(cwd, c);
    if (resolvedFromCwd !== path.resolve(c) && fs.existsSync(resolvedFromCwd)) return;
  }
  const tokens = tokenizeCommandLine(c);
  if (tokens.length > 1 && tokens[0] !== undefined) {
    payload.command = tokens[0];
    payload.args = [...tokens.slice(1), ...(payload.args ?? [])];
  }
}

const RG_REGEX_OR_QUOTE_META_RE = /[()[\]{}\\?*+"']/;
const DEFAULT_ENV_UPPER_SET: ReadonlySet<string> = new Set(DEFAULT_ENV_ENTRIES.map(([, , upper]) => upper));
const DEFAULT_ENV_KEY_SET: ReadonlySet<string> = new Set(DEFAULT_ENV_ENTRIES.map(([k]) => k));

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

function applyDefaultEnvFastPath(envOverrides: Record<string, string>): void {
  const existingKeys = Object.keys(envOverrides);
  if (existingKeys.length === 0) { Object.assign(envOverrides, DEFAULT_ENV_VARS); return; }
  const prevNodeOpts = envOverrides['NODE_OPTIONS'];
  const preserved: Array<[string, string]> = [];
  for (const k of existingKeys) { const val = envOverrides[k]; if (k !== 'NODE_OPTIONS' && val !== undefined) preserved.push([k, val]); }
  Object.assign(envOverrides, DEFAULT_ENV_VARS);
  for (const [k, val] of preserved) envOverrides[k] = val;
  if (prevNodeOpts !== undefined && prevNodeOpts.length > 0) {
    const defNodeOpts = DEFAULT_ENV_VARS['NODE_OPTIONS'] ?? '';
    envOverrides['NODE_OPTIONS'] = prevNodeOpts.includes(defNodeOpts) ? prevNodeOpts : `${defNodeOpts} ${prevNodeOpts}`;
  }
}

function collectOverlappingEnvKeys(payloadEnv: ExecPayload['env'], isWin: boolean): Set<string> | null {
  if (payloadEnv === undefined) return null;
  for (const k in payloadEnv) {
    if (!Object.hasOwn(payloadEnv, k) || payloadEnv[k] === undefined) continue;
    const norm = isWin ? k.toUpperCase() : k;
    if (!(isWin ? DEFAULT_ENV_UPPER_SET.has(norm) : DEFAULT_ENV_KEY_SET.has(norm))) continue;
    const keys = new Set<string>();
    for (const k2 in payloadEnv) if (Object.hasOwn(payloadEnv, k2) && payloadEnv[k2] !== undefined) keys.add(isWin ? k2.toUpperCase() : k2);
    return keys;
  }
  return null;
}

function applyDefaultEnvOverrides(envOverrides: Record<string, string>, payloadEnv: ExecPayload['env']): void {
  const isWin = process.platform === 'win32';
  const explicitKeys = collectOverlappingEnvKeys(payloadEnv, isWin);
  if (explicitKeys === null) { applyDefaultEnvFastPath(envOverrides); return; }
  for (const [k, v, upper] of DEFAULT_ENV_ENTRIES) {
    const overriddenByPayload = explicitKeys.has(isWin ? upper : k) && !IMMUTABLE_ENV_OVERRIDES.has(upper);
    if (k === 'NODE_OPTIONS' && envOverrides[k] !== undefined && envOverrides[k].length > 0) {
      if (!envOverrides[k].includes(v)) envOverrides[k] = `${v} ${envOverrides[k]}`;
    } else if (!overriddenByPayload && !(k in envOverrides)) {
      envOverrides[k] = v;
    }
  }
}

function runCommandInterceptors(
  ctx: ExecutionContext,
  callerBypassed: boolean,
  isNestedAgentExec: boolean,
  initialInterceptedBase: string,
): void {
  if (callerBypassed || isNestedAgentExec) return;
  const currentBase = ctx.cmdBasename.replace(CMD_EXT_STRIP_RE, '');
  if (ctx.payload.type === 'command' && currentBase !== initialInterceptedBase && !SHELL_RUNNER_SET.has(currentBase)) {
    systemInterceptor(ctx);
  }
  gitInterceptor(ctx);
  dockerInterceptor(ctx);
  packageManagerInterceptor(ctx);
  cloudCliInterceptor(ctx);
  replTuiInterceptor(ctx);
  for (const interceptor of customInterceptors) interceptor(ctx);
}

const BUNX_RUNNER_SET = BUNX_NAMES;
const SHELL_RUNNER_SET = SHELL_RUNNER_BASES;

const PWSH_QUOTE_EXEMPT_BOUNDARY_FLAGS: ReadonlySet<string> = new Set([
  '--', '-file', '-f', '-encodedcommand', '-ec', '-en',
]);

function findPwshInlineScriptStartIndex(cmd: string, args: readonly string[]): number {
  if (!isPwsh(path.basename(cmd))) return -1;
  for (let i = 0; i < args.length; i++) {
    const low = (args[i] ?? '').toLowerCase();
    const head = low.includes(':') ? low.slice(0, low.indexOf(':')) : low;
    if (PWSH_QUOTE_EXEMPT_BOUNDARY_FLAGS.has(head)) return -1;
    if (head === '-c' || head === '-command') return i + 1;
  }
  return -1;
}

export function stripRedundantArgQuotes(cmd: string, args: string[], payload?: ExecPayload): string[] {
  if (!args.some((a) => a.length >= 2 && (a[0] === '"' || a[0] === "'"))) return args;
  const exemptArgJson = collectArgJsonValueIndices(cmd, args);
  const inlineScriptIdx = findWslShellInlineScriptIndex(cmd, args);
  const pwshInlineStart = findPwshInlineScriptStartIndex(cmd, args);
  let cleaned: string[] | null = null;
  for (let idx = 0; idx < args.length; idx++) {
    const arg = args[idx] ?? '';
    let nextArg = arg;
    if (!exemptArgJson.has(idx) && idx !== inlineScriptIdx && (pwshInlineStart === -1 || idx < pwshInlineStart) && arg.length >= 2) {
      const q = arg[0];
      if ((q === '"' || q === "'") && arg.indexOf(q, 1) === arg.length - 1) {
        nextArg = arg.slice(1, -1);
        if (cleaned === null) cleaned = args.slice(0, idx);
      }
    }
    if (cleaned !== null) cleaned.push(nextArg);
  }
  if (cleaned !== null) {
    recordAgentIssue('UNNECESSARY_QUOTES', 'Arguments wrapped in quotes were detected', payload ?? { args });
    console.error(`\n   💡 AGENT HINT: Arguments wrapped in quotes were detected.`);
    console.error(`   Because 'shell: false' is used, quotes are NOT needed for spaces. Auto-healing by stripping wrapping quotes...`);
    return cleaned;
  }
  return args;
}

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

interface FinalizedCommandParams {
  cmd: string; args: string[]; tempScriptPath: string | null; payload: ExecPayload; cwd: string;
  envOverrides: Record<string, string>; callerBypassedInterceptors: boolean; initialInterceptedBase: string; evalInterpreterDefaulted: boolean; cmdBaseLower?: string;
}

function applyPlatformAndBatchWraps(
  cmdIn: string, argsIn: string[], payload: ExecPayload, cwd: string, envOverrides: Record<string, string>,
  tempScriptPath: string | null, callerBypassedInterceptors: boolean, preCmdBase?: string,
): { cmd: string; args: string[] } {
  let cmd = cmdIn, args = argsIn;
  if (payload.type === 'command' && !payload.templateOverride) ({ cmd, args } = wrapBuiltinOrShellCommand(cmd, args, payload.target));
  const cmdBase = cmd === cmdIn && preCmdBase !== undefined ? preCmdBase : path.basename(cmd).toLowerCase();
  if (!callerBypassedInterceptors && !payload.templateOverride) args = stripRedundantArgQuotes(cmdBase, args, payload);
  if (payload.target !== 'wsl2' && isCmd(cmdBase) && args[0]?.toLowerCase() === '/c') args = formatForCmdExe(args);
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
      } else {
        emitInterceptBanner(`\n   💡 AGENT HINT: Intercepted Windows batch file execution. Routing through pwsh to prevent spawn failures and quote vulnerabilities.`);
        ({ cmd, args } = buildPwshWrapper(cmd, args));
      }
    }
  }
  if (payload.target === 'wsl2') ({ cmd, args } = wrapFinalWslCommand(cmd, args, payload, cwd, envOverrides, tempScriptPath));
  return { cmd, args };
}

const NESTED_RUNNER_VALUE_FLAGS = new Set(['--cwd', '--dir', '-C', '--prefix', '--filter', '-F', '--tsconfig', '--tsconfig-override', '--preload', '-r', '--require', '--import', '--env-file', '--conditions', '-p', '--package', '--config']);
const NESTED_JS_PRINT_RUNNERS = new Set(['bun', 'bun.exe', 'node', 'node.exe', 'tsx', 'tsx.cmd', 'ts-node', 'ts-node.cmd']);
const NESTED_CONFIG_C_RUNNERS = new Set(['bun', 'bun.exe', 'pnpm', 'pnpm.cmd', 'pnpm.exe']);

function isNestedAgentExecArgs(cmdBasename: string, args: readonly string[]): boolean {
  let sawSubcmd = false, sawInnerRunner = false;
  const isJsRuntime = NESTED_JS_PRINT_RUNNERS.has(cmdBasename);
  const hasShortConfigC = NESTED_CONFIG_C_RUNNERS.has(cmdBasename);
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') return false;
    const low = a.toLowerCase();
    if (low === '-e' || low === '--eval' || low === '--print' || low.startsWith('--eval=') || low.startsWith('--print=') || ((isJsRuntime || sawInnerRunner) && low === '-p')) return false;
    if (NESTED_RUNNER_VALUE_FLAGS.has(a) || (hasShortConfigC && a === '-c')) { i++; continue; }
    if (a.startsWith('-')) continue;
    if (!sawSubcmd && (low === 'run' || low === 'exec' || low === 'dlx' || low === 'x')) { sawSubcmd = true; continue; }
    const base = path.basename(a).toLowerCase();
    if (!sawInnerRunner && NESTED_JS_PRINT_RUNNERS.has(base)) { sawInnerRunner = true; continue; }
    return base === 'agent-exec.ts' || base === 'agent-exec.js';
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
  const { tempScriptPath, payload, cwd, envOverrides, callerBypassedInterceptors, initialInterceptedBase, evalInterpreterDefaulted } = params;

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
  const isNestedAgentExec = payload.type === 'command' &&
    CMD_RUNNERS.has(cmdBasename) &&
    isNestedAgentExecArgs(cmdBasename, args);
  runCommandInterceptors(ctx, callerBypassedInterceptors, isNestedAgentExec, initialInterceptedBase);

  if (ctx.cmdBasename && ctx.cmdBasename !== cmdBasename) cmd = ctx.cmdBasename;
  let finalCmdBaseLower = cmd === preInterceptorCmd ? cmdBasename : undefined;
  if (cmd !== preInterceptorCmd || payload.target !== preInterceptorTarget) {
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
  // [INVARIANT]: Preserve caller's explicit bypass flag separately from runtime stall-bypass mutations (`payload.bypassInterceptors = true`) set inside interceptors.
  const callerBypassedInterceptors = Boolean(payload.bypassInterceptors);
  const needsTemplates = ('integrationContext' in payload && payload.integrationContext !== undefined)
    || ('templateOverride' in payload && Boolean(payload.templateOverride));
  const replaceTemplates = needsTemplates ? (str: string): string => replaceIntegrationContext(str, payload) : IDENTITY_TEMPLATE;

  expandIntegrationTemplates(payload, replaceTemplates, exitWithError);
  splitEmbeddedCommandTokens(payload, cwd);
  let cmdBaseLower = payload.type === 'command' ? path.basename(payload.command).toLowerCase() : '';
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
  const finalCmdBaseLower = payload.type === 'command' && built.cmd === payload.command ? cmdBaseLower : undefined;
  return finalizeBuiltCommand({
    cmd: built.cmd, args: built.args, tempScriptPath: built.tempScriptPath,
    payload, cwd, envOverrides, callerBypassedInterceptors, initialInterceptedBase, evalInterpreterDefaulted,
    ...(finalCmdBaseLower !== undefined ? { cmdBaseLower: finalCmdBaseLower } : {}),
  });
}
