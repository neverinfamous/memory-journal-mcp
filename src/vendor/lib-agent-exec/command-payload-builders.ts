// @ts-nocheck
// [INTENT]: Rejects unsafe Win32 POSIX pipes and builds script/eval payloads (including temp script lifecycle cleanup).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { normalizeToolBasename } from './argv/tool-specs.js';
import {
  applyTemplateOverride, convertToWindowsPath, isCmd, isPwsh, resolveWindowsCommand,
} from './command-utils.js';
import {
  hasTopLevelReturn,
  healStrippedSqlTemplateLiterals,
  resolveEvalExecutionTarget,
  wrapCodeInAsyncIife,
} from './eval-healer.js';
import {
  configureCwdModuleResolution,
  healStrippedStringRawLiterals,
} from './inline-script-healer.js';
import { healEvalCodePathHallucinations } from './path-eval-healer.js';
import { ensureSafeTempDir, getScopedTempDirPath, hasUnsafeWin32PathSyntax } from './path-safety.js';
import type { ExecPayload } from './schema.js';
import { resolveAgentScriptFallback } from './utils.js';
import { ANSI_RESET, ANSI_WARN, sanitizeBannerToken } from './ansi.js';
import { rewriteWslEvalPathsAndComments } from './wsl-eval-rewriter.js';

const PIPE_EXEMPT_TOOLS = new Set([
  'rg', 'rg.exe', 'grep', 'grep.exe', 'egrep', 'egrep.exe', 'fgrep', 'fgrep.exe',
  'cat', 'cat.exe', 'ls', 'ls.exe', 'dir', 'dir.exe', 'rm', 'rm.exe', 'cp', 'cp.exe',
  'mv', 'mv.exe', 'head', 'head.exe', 'tail', 'tail.exe', 'awk', 'awk.exe', 'sed', 'sed.exe', 'jq', 'jq.exe', 'yq', 'yq.exe',
]);
const PIPE_DATA_PREV_FLAGS = new Set([
  '-m', '--message', '--msg', '-e', '--eval', '--regexp', '-c', '-command', '/c', '-p', '--print',
  '--history', '--summary', '--reason', '--pattern', '-f', '-F', '--file', '-b', '--body', '-t', '--title', '-n', '--notes', '--query', '-q', '--filter',
]);

const PIPE_OPERATOR_ARGS: ReadonlySet<string> = new Set(['&&', '||', '|', '>']);

// [BOUNDARY]: Blocks unquoted POSIX pipe/chain args on Win32 non-WSL2 `shell: false` invocations (exempting `cmd`, `PIPE_EXEMPT_TOOLS`, `PIPE_DATA_PREV_FLAGS`, and authorized bypasses) and exits via `exitWithError`/`onSilentExit`/`process.exit(1)`.
export function rejectUnsafePosixPipes(payload: ExecPayload, isJson: boolean, exitWithError: (message: string) => never, precomputedCmdBase?: string, onSilentExit?: () => never): void {
  const bypassAllowed = payload.bypassInterceptors === true && process.env['AGENT_EXEC_ALLOW_BYPASS'] === '1';
  if (process.platform !== 'win32' || payload.target === 'wsl2' || bypassAllowed) return;
  const cmdBase = payload.type === 'command' ? (precomputedCmdBase ?? path.basename(payload.command).toLowerCase()) : '';
  if (isCmd(cmdBase)) return;
  const hasPipeCommand = payload.type === 'command' && payload.command.includes(' ') && (
    payload.command.includes(' && ') || payload.command.includes(' || ') ||
    payload.command.includes(' | ') || payload.command.includes(' > ')
  );
  const args = payload.args ?? [];
  let hasPipeArg = false;
  if (!PIPE_EXEMPT_TOOLS.has(cmdBase)) {
    for (let idx = 0; idx < args.length; idx++) {
      const a = args[idx];
      if (a === undefined || a.length === 0) continue;
      const first = a.charCodeAt(0);
      const last = a.charCodeAt(a.length - 1);
      if (a.length > 2 && first > 32 && last > 32) continue;
      const trimmed = first <= 32 || last <= 32 ? a.trim() : a;
      if (!PIPE_OPERATOR_ARGS.has(trimmed)) continue;
      const prev = idx > 0 ? args[idx - 1]?.toLowerCase() : undefined;
      if (prev === undefined || !PIPE_DATA_PREV_FLAGS.has(prev)) { hasPipeArg = true; break; }
    }
  }
  if (!hasPipeCommand && !hasPipeArg) return;
  if (isJson) {
    exitWithError(`Native PowerShell does NOT support '&&', '||', or POSIX pipelines. You MUST use "target": "wsl2" in your JSON payload to execute POSIX shell pipelines.`);
  }
  console.error(`\n   ${ANSI_WARN}🛠️ AUTONOMOUS HEALING: Native PowerShell does NOT support '&&', '||', or POSIX pipelines. You MUST use "target": "wsl2" in your JSON payload to execute POSIX shell pipelines.${ANSI_RESET}`);
  if (onSilentExit !== undefined) onSilentExit(); process.exit(1);
}

export interface BuiltPayloadCommand {
  cmd: string;
  args: string[];
  tempScriptPath: string | null;
}

const SCRIPT_INTERPRETER_ALIASES: Readonly<Record<string, string>> = {
  ts: 'bun',
  typescript: 'bun',
  js: 'node',
  javascript: 'node',
  nodejs: 'node',
  py: 'python',
  ps1: 'pwsh',
  bat: 'cmd.exe',
  sh: 'bash',
};

const tempPayloadScripts = new Set<string>();
let tempCleanupRegistered = false;

export function untrackTempPayloadScript(filePath: string): void {
  tempPayloadScripts.delete(filePath);
}

// [SIDE-EFFECT]: Registers a one-time `process.once('exit')` handler to unlink tracked temp payload scripts.
function trackTempPayloadScript(filePath: string): void {
  tempPayloadScripts.add(filePath);
  if (tempCleanupRegistered) return;
  tempCleanupRegistered = true;
  process.once('exit', () => {
    for (const p of tempPayloadScripts) {
      try {
        fs.unlinkSync(p);
      } catch (err: unknown) {
        const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
        if (code !== 'ENOENT') {
          console.error(`⚠️ Temp payload script cleanup error (${sanitizeBannerToken(p)}): ${sanitizeBannerToken(err instanceof Error ? err.message : String(err))}`);
        }
      }
    }
    tempPayloadScripts.clear();
  });
}

function resolveInterpreterAlias(rawInterpreter: string): string {
  const key = rawInterpreter.toLowerCase();
  return Object.hasOwn(SCRIPT_INTERPRETER_ALIASES, key)
    ? (SCRIPT_INTERPRETER_ALIASES[key] ?? rawInterpreter)
    : rawInterpreter;
}

const SCRIPT_EXT_INTERPRETERS: Readonly<Record<string, string>> = {
  '.py': 'python',
  '.js': 'node',
  '.mjs': 'node',
  '.ts': 'bun',
  '.sh': 'bash',
  '.ps1': 'pwsh',
  '.bat': 'cmd.exe',
  '.cmd': 'cmd.exe',
};

function inferScriptInterpreter(scriptFile: string): string {
  const ext = path.extname(scriptFile).toLowerCase();
  return Object.hasOwn(SCRIPT_EXT_INTERPRETERS, ext)
    ? (SCRIPT_EXT_INTERPRETERS[ext] ?? 'bun')
    : 'bun';
}

function formatScriptArgs(localCmd: string, scriptPath: string, rawArgs: readonly string[] | undefined): string[] {
  const normalizedScript = scriptPath.replace(/\\/g, '/');
  const cmdBase = path.basename(localCmd);
  const tail = rawArgs ?? [];
  if (isPwsh(cmdBase)) {
    return ['-ExecutionPolicy', 'Bypass', '-NonInteractive', '-NoProfile', '-File', normalizedScript, ...tail];
  }
  if (isCmd(cmdBase)) {
    return ['/c', path.win32.normalize(scriptPath), ...tail];
  }
  return [normalizedScript, ...tail];
}

const WSL_LF_SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ash']);
const WSL_SHELL_ALIAS_SET = new Set(['pwsh', 'powershell', 'cmd']);
const WIN_JS_TS_INTERPRETERS = new Set(['node', 'nodejs', 'js', 'javascript', 'tsx', 'ts-node']);
const CWD_MOD_RUNTIMES_SET: ReadonlySet<string> = new Set(['node', 'bun', 'tsx', 'ts-node']);
const WSL_POSIX_SHELL_SET: ReadonlySet<string> = new Set(['bash', 'sh', 'zsh']);
const WSL_BASH_LAUNCHER_RE = /[\\/](?:system32|sysnative|windowsapps)[\\/]bash\.exe$/i;

function resolveScriptCwd(
  trimmedCwd: string | undefined,
  cwd: string,
  isPosixInternalCwd: boolean,
  exitWithError: (message: string) => never,
): string {
  if (isPosixInternalCwd || trimmedCwd === undefined || trimmedCwd.length === 0) return cwd;
  if (hasUnsafeWin32PathSyntax(trimmedCwd)) {
    exitWithError(`Invalid cwd '${trimmedCwd}': must not use UNC/device prefixes, alternate data streams, or reserved DOS device names.`);
  }
  const rawScriptCwd = process.platform === 'win32' && /^\/mnt\/[a-zA-Z](?:\/|$)/i.test(trimmedCwd)
    ? convertToWindowsPath(trimmedCwd)
    : trimmedCwd;
  const candidateScriptCwd = path.resolve(cwd, rawScriptCwd);
  if (hasUnsafeWin32PathSyntax(candidateScriptCwd)) {
    exitWithError(`Invalid cwd '${candidateScriptCwd}': must not use UNC/device prefixes, alternate data streams, or reserved DOS device names.`);
  }
  return candidateScriptCwd;
}

export function buildScriptPayload(
  p: Extract<ExecPayload, { type: 'script' }>,
  cwd: string,
  replaceTemplates: (str: string) => string,
  exitWithError: (message: string) => never,
): BuiltPayloadCommand {
  let tempScriptPath: string | null = null;
  const trimmedCwd = typeof p.cwd === 'string' ? p.cwd.trim().replace(/^['"]|['"]$/g, '').trim() : undefined;
  const isPosixInternalCwd = process.platform === 'win32' && p.target === 'wsl2' && trimmedCwd !== undefined
    && (trimmedCwd.startsWith('~') || (trimmedCwd.startsWith('/') && trimmedCwd[1] !== '/' && trimmedCwd[1] !== '\\' && !/^\/mnt\/[a-zA-Z](?:\/|$)/i.test(trimmedCwd)));
  const trimmedScriptPath = p.scriptPath.trim();
  const isUncScriptPath = (trimmedScriptPath[0] === '/' || trimmedScriptPath[0] === '\\') && (trimmedScriptPath[1] === '/' || trimmedScriptPath[1] === '\\');
  const normScriptPath = path.posix.normalize(trimmedScriptPath);
  const isPosixRelScript = isPosixInternalCwd && !isUncScriptPath && !trimmedScriptPath.startsWith('/')
    && !/^[a-zA-Z]:[/\\]/.test(trimmedScriptPath) && !/^\/mnt\/[a-zA-Z](?:\/|$)/i.test(normScriptPath);
  const isPosixInternalScript = (!isUncScriptPath && process.platform === 'win32' && p.target === 'wsl2'
    && (
      (trimmedScriptPath.startsWith('/') && !/^\/mnt\/[a-zA-Z](?:\/|$)/i.test(normScriptPath))
      || (trimmedScriptPath.startsWith('~/') && !normScriptPath.startsWith('..') && !/(?:^|\/)mnt\/[a-zA-Z](?:\/|$)/i.test(normScriptPath))
    ))
    || isPosixRelScript;
  const rawScriptPath = process.platform === 'win32' && /^\/mnt\/[a-zA-Z](?:\/|$)/i.test(p.scriptPath)
    ? convertToWindowsPath(p.scriptPath)
    : p.scriptPath;
  if (!isPosixInternalScript && hasUnsafeWin32PathSyntax(rawScriptPath)) {
    exitWithError(`Invalid scriptPath '${p.scriptPath}': must not use UNC/device prefixes, alternate data streams, or reserved DOS device names.`);
  }
  const effectiveScriptCwd = resolveScriptCwd(trimmedCwd, cwd, isPosixInternalCwd, exitWithError);
  let scriptFile = isPosixInternalScript ? p.scriptPath : path.resolve(effectiveScriptCwd, rawScriptPath);
  let scriptStat: fs.Stats | undefined;
  if (!isPosixInternalScript) {
    scriptStat = fs.statSync(scriptFile, { throwIfNoEntry: false });
    if (scriptStat === undefined) {
      const fallbackScript = resolveAgentScriptFallback(rawScriptPath, effectiveScriptCwd, p.env);
      if (fallbackScript !== null) {
        const origScriptPath = p.scriptPath;
        scriptFile = path.resolve(effectiveScriptCwd, fallbackScript);
        p.scriptPath = scriptFile;
        console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Resolved missing '${sanitizeBannerToken(origScriptPath)}' to '${sanitizeBannerToken(fallbackScript)}'... (Frictionless Recovery)${ANSI_RESET}`);
        scriptStat = fs.statSync(scriptFile, { throwIfNoEntry: false });
      }
    }
    if (scriptStat?.isFile() !== true) {
      exitWithError(`The script file '${scriptFile}' does not exist or is not a file.`);
    }
  }

  const rawInterp = p.interpreter?.trim();
  let localCmd = rawInterp !== undefined && rawInterp.length > 0 ? resolveInterpreterAlias(rawInterp) : inferScriptInterpreter(scriptFile);
  let localCmdBase = normalizeToolBasename(localCmd);
  if (p.target === 'wsl2' && WSL_SHELL_ALIAS_SET.has(localCmdBase)) {
    localCmd = 'bash';
    localCmdBase = 'bash';
  }
  if (!isPosixInternalScript && p.target === 'wsl2' && WSL_LF_SHELLS.has(localCmdBase)) {
    const MAX_WSL_LF_NORMALIZE_BYTES = 10 * 1024 * 1024;
    if (scriptStat !== undefined && scriptStat.size <= MAX_WSL_LF_NORMALIZE_BYTES) {
      const content = fs.readFileSync(scriptFile, 'utf-8');
      if (content.includes('\r\n')) {
        const scratchDir = getScopedTempDirPath('agent-exec-scratch');
        ensureSafeTempDir(scratchDir);
        tempScriptPath = path.join(scratchDir, `agent-exec-wsl-${crypto.randomUUID()}.sh`);
        fs.writeFileSync(tempScriptPath, content.replace(/\r\n/g, '\n'), { encoding: 'utf-8', flag: 'wx', mode: 0o600 });
        trackTempPayloadScript(tempScriptPath);
        scriptFile = tempScriptPath;
      }
    }
  }

  let localArgs = formatScriptArgs(localCmd, scriptFile, p.args);
  if (p.templateOverride) {
    const updated = applyTemplateOverride(p.templateOverride, localCmd, localArgs, replaceTemplates);
    localCmd = updated.cmd;
    localArgs = updated.args;
  }
  return { cmd: localCmd, args: localArgs, tempScriptPath };
}

function prepareEvalCodeContent(
  p: Extract<ExecPayload, { type: 'eval' }>, cwd: string, effectiveInterpreter: string, ext: string, callerBypassedInterceptors: boolean, hasTopLevelReturnHint?: boolean,
): string {
  let codeToExecute = p.templateOverride
    ? (p.templateOverride.includes('{{code}}') ? p.templateOverride.replace('{{code}}', () => p.code) : `${p.templateOverride}\n${p.code}`)
    : p.code;
  if (p.templateOverride) p.code = codeToExecute;
  const skipValidFileRewrite = p.target !== 'wsl2' && WIN_JS_TS_INTERPRETERS.has(normalizeToolBasename(effectiveInterpreter));
  // [INVARIANT]: systemInterceptor already healed raw p.code pre-dispatch; only re-run path-hallucination healing here when templateOverride injected new code.
  if (!callerBypassedInterceptors && Boolean(p.templateOverride)) codeToExecute = healEvalCodePathHallucinations(codeToExecute, cwd, p.target, { skipValidFileRewrite, interpreter: effectiveInterpreter });
  if (ext === '.ps1') return `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8;\n$OutputEncoding = [System.Text.Encoding]::UTF8;\n$ErrorActionPreference = 'Stop';\n$ProgressPreference = 'SilentlyContinue';\n$ConfirmPreference = 'None';\n${codeToExecute}`;
  if (p.target === 'wsl2') codeToExecute = rewriteWslEvalPathsAndComments(codeToExecute, ext, cwd);
  if (ext === '.js' || ext === '.ts') {
    const deferredLogs: string[] = [];
    const healedLiterals = healStrippedStringRawLiterals(healStrippedSqlTemplateLiterals(codeToExecute, deferredLogs), deferredLogs);
    const healedChanged = healedLiterals !== codeToExecute;
    if (healedChanged) { codeToExecute = healedLiterals; p.code = codeToExecute; for (const line of deferredLogs) console.error(line); }
    if (healedChanged || Boolean(p.templateOverride) ? hasTopLevelReturn(codeToExecute) : (hasTopLevelReturnHint ?? hasTopLevelReturn(codeToExecute))) {
      codeToExecute = wrapCodeInAsyncIife(codeToExecute);
      p.code = codeToExecute;
      console.error(`\n${ANSI_WARN}   💡 AGENT HINT: Code Mode style top-level 'return' detected in eval payload.\n   🛠️ AUTONOMOUS HEALING: Auto-wrapping code in async IIFE to capture returned output... (Frictionless Recovery)${ANSI_RESET}`);
    }
  }
  return codeToExecute;
}

let verifiedScratchDir: string | null = null;

function writeScratchEvalFile(scriptFilePath: string, scratchDir: string, preparedCode: string, exitWithError: (message: string) => never): void {
  try {
    if (verifiedScratchDir !== scratchDir) {
      ensureSafeTempDir(scratchDir);
      verifiedScratchDir = scratchDir;
    }
    try {
      fs.writeFileSync(scriptFilePath, preparedCode, { encoding: 'utf-8', flag: 'wx', mode: 0o600 });
    } catch (writeErr: unknown) {
      if (writeErr !== null && typeof writeErr === 'object' && 'code' in writeErr && writeErr.code === 'ENOENT') {
        ensureSafeTempDir(scratchDir);
        verifiedScratchDir = scratchDir;
        fs.writeFileSync(scriptFilePath, preparedCode, { encoding: 'utf-8', flag: 'wx', mode: 0o600 });
      } else {
        throw writeErr;
      }
    }
    trackTempPayloadScript(scriptFilePath);
  } catch (err) {
    exitWithError(`Failed to write eval code to temporary file ${scriptFilePath}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export function buildEvalPayload(
  p: Extract<ExecPayload, { type: 'eval' }>, cwd: string, envOverrides: Record<string, string>, callerBypassedInterceptors: boolean, exitWithError: (message: string) => never,
): BuiltPayloadCommand {
  const scratchDir = getScopedTempDirPath('agent-exec-scratch');
  const { effectiveInterpreter, ext, hasTopLevelReturnHint } = resolveEvalExecutionTarget(p);
  let effectiveEvalCwd = cwd;
  if (p.target !== 'wsl2' && typeof p.cwd === 'string' && !(p.cwd === cwd && path.isAbsolute(cwd)) && p.cwd.trim().length > 0) {
    const trimmedWinCwd = p.cwd.trim().replace(/^['"]|['"]$/g, '').trim();
    if (trimmedWinCwd.length > 0 && hasUnsafeWin32PathSyntax(trimmedWinCwd)) {
      exitWithError(`Invalid cwd '${trimmedWinCwd}': must not use UNC/device prefixes, alternate data streams, or reserved DOS device names.`);
    }
    const rawWinCwd = process.platform === 'win32' && /^\/mnt\/[a-zA-Z](?:\/|$)/i.test(trimmedWinCwd) ? convertToWindowsPath(trimmedWinCwd) : trimmedWinCwd;
    const candidateWinCwd = path.resolve(cwd, rawWinCwd);
    if (hasUnsafeWin32PathSyntax(candidateWinCwd)) {
      exitWithError(`Invalid cwd '${candidateWinCwd}': must not use UNC/device prefixes, alternate data streams, or reserved DOS device names.`);
    }
    if (candidateWinCwd !== cwd) {
      const st = fs.statSync(candidateWinCwd, { throwIfNoEntry: false });
      if (st === undefined || !st.isDirectory()) exitWithError(`Resolved Windows cwd '${candidateWinCwd}' for eval target does not exist or is not a directory.`);
      effectiveEvalCwd = candidateWinCwd;
    }
  }
  const scriptFilePath = path.join(scratchDir, `agent-eval-${crypto.randomUUID()}${ext}`);
  writeScratchEvalFile(scriptFilePath, scratchDir, prepareEvalCodeContent(p, effectiveEvalCwd, effectiveInterpreter, ext, callerBypassedInterceptors, hasTopLevelReturnHint), exitWithError);
  const localCmd = resolveInterpreterAlias(effectiveInterpreter);
  const normalizedLocal = normalizeToolBasename(localCmd);
  const runtimeKey = normalizedLocal === 'nodejs' ? 'node' : normalizedLocal;
  if (CWD_MOD_RUNTIMES_SET.has(runtimeKey)) configureCwdModuleResolution(envOverrides, effectiveEvalCwd, runtimeKey, p.target, p.env);
  const normalizedTemp = scriptFilePath.replace(/\\/g, '/');
  let localArgs: string[];
  if (isPwsh(normalizedLocal) || isCmd(normalizedLocal)) localArgs = formatScriptArgs(localCmd, scriptFilePath, p.args);
  else if (process.platform === 'win32' && WSL_POSIX_SHELL_SET.has(normalizedLocal)) {
    let useMntPrefix = p.target === 'wsl2';
    if (!useMntPrefix && normalizedLocal === 'bash') {
      if (hasUnsafeWin32PathSyntax(localCmd)) {
        exitWithError(`Invalid interpreter '${localCmd}': must not use UNC/device prefixes, alternate data streams, or reserved DOS device names.`);
      }
      try {
        useMntPrefix = WSL_BASH_LAUNCHER_RE.test(resolveWindowsCommand(localCmd, effectiveEvalCwd, p.env));
      } catch (err) {
        exitWithError(`Failed to resolve bash interpreter '${localCmd}': ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    localArgs = [normalizedTemp.replace(/^([a-zA-Z]):\//, (_m, drive: string) => `${useMntPrefix ? '/mnt/' : '/'}${drive.toLowerCase()}/`), ...(p.args ?? [])];
  }
  else localArgs = [normalizedTemp, ...(p.args ?? [])];
  return { cmd: localCmd, args: localArgs, tempScriptPath: scriptFilePath };
}
