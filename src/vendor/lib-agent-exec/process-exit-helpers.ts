// @ts-nocheck
import { type ExitCodeAnalysis, isGracefulExitAnalysis } from './exit-code-policy.js';
import { type ExecPayload } from './schema.js';
import { AUTONOMOUS_HEALING_MSG, BUILT_INS, setLastStderrTail } from './utils.js';
import { ANSI_OK, ANSI_RESET, ANSI_WARN, logWarn, sanitizeBannerToken } from './ansi.js';
import { shouldSuppressRedundantExit } from './process-finish-helpers.js';

const SUPPRESS_REDUNDANT_EXIT_CMDS: ReadonlySet<string> = new Set(['pnpm', 'npm', 'bun', 'yarn', 'node']);

export function isErrnoException(e: Error): e is NodeJS.ErrnoException {
  return 'code' in e || 'syscall' in e;
}

/**
 * [INTENT]: Clamp non-zero exit codes to POSIX uint8 range `1..255` so modulo-256 truncation cannot wrap to `0`.
 */
export function clampNonZeroExitCode(exitCode: unknown): number {
  return typeof exitCode === 'number' && Number.isInteger(exitCode) && exitCode >= 1 && exitCode <= 255
    ? exitCode
    : 1;
}

/**
 * [INTENT]: Resolve final exit code across abort/timeout guards and structured JSON envelopes.
 */
export function resolveFinalExitCode(
  abortedOrTimedOut: boolean,
  code: number | null,
  signal: NodeJS.Signals | null,
  envData: Record<string, unknown> | null,
): number | null {
  if (abortedOrTimedOut) {
    if (code === null && signal !== null) return null;
    return typeof code === 'number' && code !== 0 ? clampNonZeroExitCode(code) : 1;
  }
  if (envData === null) return code;
  const status = envData['status'];
  const exitCode = envData['exit_code'];
  if (status === 'error' || (typeof exitCode === 'number' && exitCode !== 0)) {
    return typeof exitCode === 'number' && exitCode !== 0 ? clampNonZeroExitCode(exitCode) : 1;
  }
  if (status === 'success' && signal === null) {
    return 0;
  }
  return code;
}

export function printProcessSpawnHints(
  cmd: string,
  cwd: string,
  errCode: string | undefined,
  errSyscall: string | undefined,
): void {
  if (errCode !== 'ENOENT' && errCode !== 'EUNKNOWN' && errSyscall !== 'uv_spawn') return;
  const safeCmd = sanitizeBannerToken(cmd);
  logWarn(`   Executable '${safeCmd}' was not found in PATH or working directory.`);
  if (process.platform === 'win32') {
    const lowerCmd = cmd.toLowerCase();
    if (BUILT_INS.includes(lowerCmd)) {
      console.error(`\n${ANSI_WARN}   💡 AGENT HINT: '${safeCmd}' is a shell built-in, not an executable file. It should be routed through a system shell.${ANSI_RESET}\n${AUTONOMOUS_HEALING_MSG}`);
    }
    if (lowerCmd === 'npm' || lowerCmd === 'npx' || lowerCmd === 'tsc') {
      console.error(`\n${ANSI_WARN}   💡 AGENT HINT: On Windows, '${safeCmd}' is usually a .cmd or .ps1 script, not an .exe.${ANSI_RESET}\n${AUTONOMOUS_HEALING_MSG}`);
      logWarn(`   You may need to specify the extension (e.g. '${safeCmd}.cmd') or run it via 'pwsh.exe'.`);
    }
    if (cwd && cwd.length >= 260) {
      console.error(`\n${ANSI_WARN}   💡 AGENT HINT: Your working directory path exceeds the Windows MAX_PATH limit (260 characters).${ANSI_RESET}\n${AUTONOMOUS_HEALING_MSG}`);
      logWarn(`   This causes libuv to fail to spawn the process with an ENOENT error.`);
    }
  }
  if (cmd.includes('-') && /^[A-Z][a-z]+-[A-Z][a-zA-Z]+$/.test(cmd)) {
    console.error(`\n${ANSI_WARN}   💡 AGENT HINT: '${safeCmd}' appears to be a PowerShell cmdlet (e.g. Get-Item, Write-Host).${ANSI_RESET}\n${AUTONOMOUS_HEALING_MSG}`);
    logWarn(`   You cannot execute cmdlets directly as files. Please wrap them using: {"command": "pwsh", "args": ["-c", "${safeCmd}"]}`);
  } else if (/\.(?:sh|ps1|bat|cmd)$/i.test(cmd)) {
    console.error(`\n${ANSI_WARN}   💡 AGENT HINT: You attempted to run a script file ('${safeCmd}') as a direct command.${ANSI_RESET}\n${AUTONOMOUS_HEALING_MSG}`);
    logWarn(`   Please use the {"type": "script", "scriptPath": "${safeCmd}"} payload type instead.`);
  } else if (cmd.includes(' ')) {
    const parts = cmd.split(' ');
    const safeHead = sanitizeBannerToken(parts[0] ?? '');
    const errArgs = parts.slice(1).map((s: string) => `"${sanitizeBannerToken(s)}"`).join(', ');
    console.error(`\n${ANSI_WARN}   💡 AGENT HINT: Your command contains spaces. Because shell: false is used,${ANSI_RESET}\n${AUTONOMOUS_HEALING_MSG}`);
    logWarn(`   you MUST pass arguments in the 'args' array, not in the 'command' string.`);
    console.error(`   ❌ BAD: {"command": "${safeCmd}"}`);
    logWarn(`   ✅ GOOD: {"command": "${safeHead}", "args": [${errArgs}]}`);
  }
}

export function logGracefulExitReason(code: number, analysis: ExitCodeAnalysis): void {
  if (analysis.isGrepNoMatch) console.error(`\nℹ️  No matches found (exit code ${code}).`);
  else if (analysis.isDiffFound) console.error(`\nℹ️  Differences found (exit code ${code}).`);
  else if (analysis.isOutdatedInfo) console.error(`\nℹ️  Outdated packages found (exit code ${code}).`);
}

export function exitProcessJsonMode(params: {
  computedCode: number | null;
  signal: NodeJS.Signals | null;
  envData: Record<string, unknown> | null;
  analysis: ExitCodeAnalysis | null;
  stdoutTail: string;
  stderrTail: string;
  spawnErrorMessage: string | null;
}): never {
  const { computedCode, signal, envData, analysis, stdoutTail, stderrTail, spawnErrorMessage } = params;
  const finalCode = analysis !== null && isGracefulExitAnalysis(analysis) ? 0 : computedCode;
  const jsonOut: Record<string, unknown> = { status: finalCode === 0 ? 'success' : 'error', code: finalCode, signal, stdout: stdoutTail, stderr: stderrTail, envData };
  if (spawnErrorMessage !== null) jsonOut['message'] = spawnErrorMessage;
  console.log(JSON.stringify(jsonOut));
  process.exit(finalCode === 0 ? 0 : (finalCode ?? 1));
}

export function exitProcessTextMode(params: {
  code: number | null;
  signal: NodeJS.Signals | null;
  isDaemon: boolean;
  isJson: boolean;
  timedOut: boolean;
  spawnFailed: boolean;
  payload: ExecPayload;
  stderrTail: string;
  analysis: ExitCodeAnalysis | null;
}): never {
  const { code, signal, isDaemon, isJson, timedOut, spawnFailed, payload, stderrTail, analysis } = params;
  if (code === 0) {
    if (!isJson) console.error(`\n${ANSI_OK}✅ Command succeeded${isDaemon ? ' (background process detached)' : ''}.${ANSI_RESET}`);
    return process.exit(0);
  }
  if (code === null) {
    if (signal && !isJson) console.error(`\n${timedOut ? 'ℹ️' : '❌'} Command was terminated by signal ${signal}`);
    return process.exit(1);
  }
  if (analysis !== null && isGracefulExitAnalysis(analysis)) {
    if (!isJson) logGracefulExitReason(code, analysis);
    return process.exit(0);
  }
  const suppressRedundantExit = shouldSuppressRedundantExit(payload, SUPPRESS_REDUNDANT_EXIT_CMDS);
  setLastStderrTail(stderrTail);
  if (!isJson && !suppressRedundantExit && !spawnFailed && !timedOut) console.error(`\n❌ Command exited with code ${code}`);
  process.exit(code);
}
