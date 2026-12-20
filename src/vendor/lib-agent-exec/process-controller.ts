// @ts-nocheck
import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { untrackTempPayloadScript } from './command-payload-builders.js';
import { untrackTempScript } from './inline-script-healer.js';
import { IOController } from './io-controller.js';
import { killProcessTree } from './process-manager.js';
import { type ExecPayload } from './schema.js';
import { sendWebhook, BUILT_INS, AUTONOMOUS_HEALING_MSG, setLastStderrTail, recordAgentIssue } from './utils.js';
import { ANSI_OK, ANSI_RESET, ANSI_WARN } from './ansi.js';
import { flushPendingTelemetry } from './telemetry-datadog.js';
import { dispatchProcessTelemetry, flushTelemetryBounded, recordExecutionEventLog, reportWslRetryTelemetry, type ProcessTelemetryOptions } from './process-telemetry.js';
import { generateTraceId } from './telemetry-otlp.js';
import { analyzeExitCode1, isGracefulExitAnalysis, type ExitCodeAnalysis } from './exit-code-policy.js';
import { isErrnoException, logGracefulExitReason, printProcessSpawnHints, resolveFinalExitCode } from './process-exit-helpers.js';
export { analyzeExitCode1 };

const TIMEOUT_EXIT_FORCE_MS = 5000;
const STREAM_DAEMON_CHECK_MS = 100;
const DAEMON_DATA_STALL_MS = 500;
const DAEMON_EXIT_STALL_MS = 2000;
const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000;
const FORCE_KILL_DELAY_MS = 2000;
const SUPPRESS_REDUNDANT_EXIT_CMDS: ReadonlySet<string> = new Set(['pnpm', 'npm', 'bun', 'yarn', 'node']);

export class ProcessController {
  private child?: ChildProcess | undefined;
  private ioController?: IOController;

  private isFinished = false;
  private timedOut = false;
  private abortedInternally = false;
  private spawnFailed = false;
  private spawnErrorMessage: string | null = null;
  private hasRetriedWsl = false;
  private treeKillAttempted = false;
  private timeoutTimer: NodeJS.Timeout | null = null;
  private forceKillTimer: NodeJS.Timeout | null = null;
  private ultimateExitTimer: NodeJS.Timeout | null = null;
  private daemonCheckInterval: NodeJS.Timeout | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  private readonly startTimeMs = Date.now();
  private cleanupProcessHandlers: (() => void)[] = [];

  constructor(
    private payload: ExecPayload,
    private cwd: string,
    private cmd: string,
    private args: string[],
    private env: Record<string, string | undefined>,
    private tempScriptPath: string | null,
    private isJson: boolean = false,
    private timeoutOverrideMs?: number
  ) {}

  public start(): void {
    try {
      this.spawnChild();
      this.setupIOController();
      this.setupEventHandlers();
      this.setupTimeouts();
    } catch (err) {
      if (this.child && !this.isFinished) killProcessTree(this.child);
      this.clearActiveTimersAndHandlers();
      this.cleanupTempScript();
      if (err instanceof Error && isErrnoException(err) && (err.code || err.syscall === 'uv_spawn')) {
        this.onChildError(err);
        return;
      }
      void this.failFatal('Unexpected error during spawn setup', err).catch((fatalErr: unknown) => {
        if (!this.isJson) console.error(`⚠️ Fatal spawn-setup handler failed: ${fatalErr instanceof Error ? fatalErr.message : String(fatalErr)}`);
        process.exit(1);
      });
    }
  }

  private spawnChild(): void {
    const cmdBase = path.basename(this.cmd).toLowerCase();
    const isCmd = cmdBase === 'cmd.exe' || cmdBase === 'cmd';
    this.child = spawn(this.cmd, this.args, {
      cwd: this.cwd,
      env: this.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      detached: process.platform !== 'win32',
      windowsHide: true,
      windowsVerbatimArguments: isCmd
    });
  }

  private setupIOController(): void {
    const child = this.child;
    if (child === undefined) return;
    this.ioController = new IOController(
      child,
      this.payload,
      this.cwd,
      (reason) => this.handleStall(reason),
      (reason) => this.handleMaxBuffer(reason),
      this.isJson
    );
    this.ioController.setupStreams();
  }

  private cleanupTempScript(): void {
    if (!this.tempScriptPath) return;
    try {
      fs.unlinkSync(this.tempScriptPath);
      untrackTempScript(this.tempScriptPath);
      untrackTempPayloadScript(this.tempScriptPath);
    } catch (err: unknown) {
      const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
      if (code === 'ENOENT') {
        untrackTempScript(this.tempScriptPath);
        untrackTempPayloadScript(this.tempScriptPath);
      } else if (!this.isJson) {
        console.error(`⚠️ Temp script cleanup error: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  private clearActiveTimersAndHandlers(): void {
    for (const cleanup of this.cleanupProcessHandlers) {
      cleanup();
    }
    this.cleanupProcessHandlers = [];
    if (this.timeoutTimer) { clearTimeout(this.timeoutTimer); this.timeoutTimer = null; }
    if (this.forceKillTimer) { clearTimeout(this.forceKillTimer); this.forceKillTimer = null; }
    if (this.ultimateExitTimer) { clearTimeout(this.ultimateExitTimer); this.ultimateExitTimer = null; }
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null; }
    if (this.daemonCheckInterval) { clearTimeout(this.daemonCheckInterval); this.daemonCheckInterval = null; }
  }

  private handleStall(reason: string): void {
    if (this.isJson) recordAgentIssue('STALL_DETECTED', `❌ ${reason} Forcing termination...`, this.payload);
    else console.error(`\n❌ ${reason} Forcing termination...`);
    this.abortedInternally = true;
    this.ioController?.destroyStreams();
    if (this.child) killProcessTree(this.child);
    void this.handleFinish(1, null, false);
  }

  private handleMaxBuffer(reason: string): void {
    if (this.isJson) recordAgentIssue('MAX_BUFFER_EXCEEDED', `❌ ${reason}`, this.payload);
    else console.error(`\n❌ ${reason}`);
    this.abortedInternally = true;
    this.ioController?.destroyStreams();
    if (this.child) killProcessTree(this.child);
    void this.handleFinish(1, null, false);
  }

  private setupEventHandlers(): void {
    const child = this.child;
    if (child === undefined) return;

    const onExit = (): void => {
      this.cleanupTempScript();
      if (!this.isFinished && this.child) killProcessTree(this.child);
    };
    process.on('exit', onExit);
    this.cleanupProcessHandlers.push(() => process.off('exit', onExit));

    const crashShutdown = (label: string, err: unknown): void => {
      if (this.isFinished) return;
      this.isFinished = true;
      this.abortedInternally = true;
      this.clearActiveTimersAndHandlers();
      const errMsg = err instanceof Error ? err.message : String(err);
      if (this.isJson) recordAgentIssue('EXECUTION_ERROR', `❌ ${label}: ${errMsg}`, this.payload);
      else console.error(`❌ ${label}:`, err);
      if (typeof this.ioController?.flushAll === 'function') this.ioController.flushAll();
      if (typeof this.ioController?.destroyStreams === 'function') this.ioController.destroyStreams();
      if (this.child) killProcessTree(this.child);
      this.cleanupTempScript();
      const finish = (): void => { if (this.isJson) console.log(JSON.stringify({ status: 'error', code: 1, message: `${label}: ${errMsg}` })); process.exit(1); };
      const flushAndFinish = (): void => { void flushTelemetryBounded().then(finish, finish); };
      if (this.ioController) this.ioController.closeFileStreams().then(flushAndFinish, flushAndFinish);
      else flushAndFinish();
    };
    const onUncaught = (err: Error): void => crashShutdown('Uncaught Exception in agent-exec', err);
    const onUnhandled = (reason: unknown): void => crashShutdown('Unhandled Rejection in agent-exec', reason);
    process.on('uncaughtException', onUncaught);
    process.on('unhandledRejection', onUnhandled);
    this.cleanupProcessHandlers.push(
      () => process.off('uncaughtException', onUncaught),
      () => process.off('unhandledRejection', onUnhandled),
    );

    const handleSignal = (signal: NodeJS.Signals): void => {
      if (!this.isJson) console.error(`\n⚠️ Received ${signal}, terminating process tree...`);
      if (this.child) killProcessTree(this.child);
      this.ioController?.destroyStreams();
      void this.handleFinish(null, signal, false);
    };
    const onSigint = (): void => handleSignal('SIGINT');
    const onSigterm = (): void => handleSignal('SIGTERM');
    process.on('SIGINT', onSigint);
    process.on('SIGTERM', onSigterm);
    this.cleanupProcessHandlers.push(
      () => process.off('SIGINT', onSigint),
      () => process.off('SIGTERM', onSigterm),
    );

    child.on('exit', (code, signal) => { if (this.child === child) this.onChildExit(code, signal); });
    child.on('close', (code, signal) => { if (this.child === child) void this.handleFinish(code, signal, false); });
    child.on('error', (error) => { if (this.child === child) this.onChildError(error); });
  }

  // [INTENT]: Resolves zombie processes where the main shell exits but leaves a background daemon holding stdout/stderr open.
  // [SIDE-EFFECT]: Destroys IO streams once idle exceeds DAEMON_DATA_STALL_MS or elapsed exceeds DAEMON_EXIT_STALL_MS; kills process tree only when exit code !== 0.
  // [AGENT-HINT]: Do NOT decrease this timeout, or you will prematurely kill valid background compilation tasks.
  private onChildExit(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.daemonCheckInterval) {
      clearTimeout(this.daemonCheckInterval);
      this.daemonCheckInterval = null;
    }
    const exitTime = Date.now();
    const checkDaemon = (): void => {
      this.daemonCheckInterval = null;
      if (this.isFinished) return;
      const now = Date.now();
      const lastDataTime = this.ioController?.lastDataTime ?? exitTime;
      const timeSinceData = now - Math.max(lastDataTime, exitTime);
      const timeSinceExit = now - exitTime;

      if (timeSinceData <= DAEMON_DATA_STALL_MS && timeSinceExit <= DAEMON_EXIT_STALL_MS) {
        const nextDelay = Math.max(STREAM_DAEMON_CHECK_MS, Math.min(DAEMON_DATA_STALL_MS - timeSinceData, DAEMON_EXIT_STALL_MS - timeSinceExit) + 5);
        this.daemonCheckInterval = setTimeout(checkDaemon, nextDelay);
        this.daemonCheckInterval.unref();
        return;
      }

      if (!this.isJson) {
        const msg = timeSinceData <= DAEMON_DATA_STALL_MS
          ? '\n⚠️ Main process exited, but stdio streams are still actively receiving data from a daemon. Forcing severing of streams...'
          : '\n⚠️ Main process exited, but stdio streams remain open and idle (daemon detected). Severing streams to allow exit...';
        console.error(msg);
      }
      this.ioController?.destroyStreams();
      if (code !== 0) {
        if (!this.isJson) console.error(`\n❌ Process exited with error code ${code}, but left daemons running. Killing process tree...`);
        if (this.child) killProcessTree(this.child);
      }
      void this.handleFinish(code, signal, true);
    };
    this.daemonCheckInterval = setTimeout(checkDaemon, DAEMON_DATA_STALL_MS + 5);
    this.daemonCheckInterval.unref();
  }

  private printSpawnHints(errCode: string | undefined, errSyscall: string | undefined): void {
    if (this.isJson) return;
    printProcessSpawnHints(this.cmd, this.cwd, errCode, errSyscall);
  }

  private onChildError(error: unknown): void {
    if (this.isFinished) return;
    this.spawnFailed = true;
    this.abortedInternally = true;
    this.isFinished = true;
    this.clearActiveTimersAndHandlers();
    this.cleanupTempScript();
    this.ioController?.flushAll();

    const handleError = (): void => {
      const msg = error instanceof Error ? error.message : String(error);
      this.spawnErrorMessage = msg;
      const errCode = error instanceof Error && isErrnoException(error) && error.code ? String(error.code) : undefined;
      const errSyscall = error instanceof Error && isErrnoException(error) && error.syscall ? String(error.syscall) : undefined;
      if (this.isJson) recordAgentIssue('EXECUTION_ERROR', `❌ Execution Error: ${msg}`, this.payload);
      else console.error(`❌ Execution Error: ${msg}`);
      this.printSpawnHints(errCode, errSyscall);
      this.isFinished = false;
      void this.handleFinish(1, null, false);
    };

    if (this.ioController) {
      this.ioController.closeFileStreams().then(handleError, handleError);
    } else {
      handleError();
    }
  }

  private setupTimeouts(): void {
    const timeoutMs = this.timeoutOverrideMs ?? this.payload.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (timeoutMs <= 0) return;

    this.timeoutTimer = setTimeout(() => {
      this.timedOut = true;
      if (this.isJson) {
        recordAgentIssue('TIMEOUT', `❌ Execution timed out after ${timeoutMs}ms. Attempting graceful shutdown...`, this.payload);
      } else {
        console.error(`\n❌ Execution timed out after ${timeoutMs}ms. Attempting graceful shutdown...`);
        console.error(`${ANSI_WARN}   💡 AGENT HINT: If you intended to start a long-running process (like a dev server), you must send it to the background by configuring your tool payload (e.g., using 'WaitMsBeforeAsync') AND set 'timeoutMs' to a large value (e.g. 86400000) in the JSON payload.${ANSI_RESET}`);
      }
      try {
        if (this.child?.pid !== undefined) {
          if (process.platform === 'win32') {
            this.treeKillAttempted = true;
            killProcessTree(this.child);
          } else {
            process.kill(-this.child.pid, 'SIGTERM');
          }
        }
      } catch (err: unknown) {
        const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
        if (code !== 'ESRCH' && !this.isJson) {
          console.error(`⚠️ Timeout kill warning: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      this.forceKillTimer = setTimeout(() => {
        if (this.isFinished) return;
        if (!this.isJson) console.error(`${this.timedOut ? 'ℹ️' : '❌'} Process did not exit gracefully. Force killing process tree...`);
        if (this.child && !(process.platform === 'win32' && this.treeKillAttempted)) killProcessTree(this.child);
        this.ioController?.destroyStreams();
        void this.handleFinish(null, 'SIGKILL', false);
        this.ultimateExitTimer = setTimeout(() => {
          this.ultimateExitTimer = null;
          if (!this.isJson) console.error(`${this.timedOut ? 'ℹ️' : '❌'} Ultimate fallback: Process exit forced.`);
          process.exit(1);
        }, TIMEOUT_EXIT_FORCE_MS);
        this.ultimateExitTimer.unref();
      }, FORCE_KILL_DELAY_MS);
    }, timeoutMs);
  }

  private executeWslRetry(): void {
    try {
      this.spawnChild();
      this.setupIOController();
      this.setupEventHandlers();
      this.setupTimeouts();
    } catch (retryErr: unknown) {
      if (this.child) killProcessTree(this.child);
      const msg = retryErr instanceof Error ? retryErr.message : String(retryErr);
      this.spawnFailed = true;
      this.spawnErrorMessage = msg;
      if (this.isJson) recordAgentIssue('EXECUTION_ERROR', `❌ WSL retry spawn failed: ${msg}`, this.payload);
      else console.error('❌ WSL retry spawn failed:', retryErr);
      this.abortedInternally = true;
      void this.handleFinish(1, null, false);
    }
  }

  private retryWslLaunch(): void {
    this.hasRetriedWsl = true;
    this.child = undefined;
    const ioCtrl = this.ioController;
    if (ioCtrl) { ioCtrl.flushAll(); ioCtrl.destroyStreams(); }
    reportWslRetryTelemetry(this.payload, this.cwd, this.isJson);

    const scheduleRetry = (): void => {
      const onRetryExit = (): void => this.cleanupTempScript();
      process.on('exit', onRetryExit);
      const removeRetryExit = (): void => { process.off('exit', onRetryExit); };
      this.cleanupProcessHandlers.push(removeRetryExit);
      this.retryTimer = setTimeout(() => {
        this.retryTimer = null;
        this.isFinished = false;
        removeRetryExit();
        this.executeWslRetry();
      }, 500);
    };

    if (ioCtrl) ioCtrl.closeFileStreams().then(scheduleRetry, scheduleRetry);
    else scheduleRetry();
  }

  private computeFinalCode(code: number | null, signal: NodeJS.Signals | null, envData: Record<string, unknown> | null): number | null {
    return resolveFinalExitCode(this.timedOut || this.abortedInternally, code, signal, envData);
  }

  private async failFatal(label: string, err: unknown): Promise<never> {
    const msg = err instanceof Error ? err.message : String(err);
    if (this.isJson) {
      recordAgentIssue('EXECUTION_ERROR', `❌ ${label}: ${msg}`, this.payload);
      console.log(JSON.stringify({ status: 'error', code: 1, message: msg }));
    } else console.error(`❌ ${label}:`, err);
    await flushTelemetryBounded();
    process.exit(1);
  }

  private async dispatchWebhook(target: string | string[] | undefined, finalCode: number | null, signal: NodeJS.Signals | null, success: boolean, envData: Record<string, unknown> | null): Promise<void> {
    if (target === undefined || target.length === 0) return;
    await sendWebhook(
      this.payload,
      target,
      { stdout: this.ioController?.stdoutTail || '', stderr: this.ioController?.stderrTail || '', code: finalCode, signal, success, envData },
      this.isJson,
    );
  }

  private logGracefulReason(code: number, analysis: ExitCodeAnalysis): void {
    if (!this.isJson) logGracefulExitReason(code, analysis);
  }

  private finishJsonMode(computedCode: number | null, signal: NodeJS.Signals | null, envData: Record<string, unknown> | null, analysis: ExitCodeAnalysis | null): never {
    const finalCode = analysis !== null && isGracefulExitAnalysis(analysis) ? 0 : computedCode;
    const jsonOut: Record<string, unknown> = { status: finalCode === 0 ? 'success' : 'error', code: finalCode, signal, stdout: this.ioController?.stdoutTail || '', stderr: this.ioController?.stderrTail || '', envData };
    if (this.spawnErrorMessage !== null) jsonOut['message'] = this.spawnErrorMessage;
    console.log(JSON.stringify(jsonOut));
    process.exit(finalCode === 0 ? 0 : (finalCode ?? 1));
  }

  private finishTextMode(code: number | null, _signal: NodeJS.Signals | null, _envData: Record<string, unknown> | null, isDaemon: boolean, analysis: ExitCodeAnalysis | null): never {
    if (code === 0) {
      if (!this.isJson) console.error(`\n${ANSI_OK}✅ Command succeeded${isDaemon ? ' (background process detached)' : ''}.${ANSI_RESET}`);
      return process.exit(0);
    }
    if (code === null) {
      if (_signal && !this.isJson) console.error(`\n${this.timedOut ? 'ℹ️' : '❌'} Command was terminated by signal ${_signal}`);
      return process.exit(1);
    }
    if (analysis !== null && isGracefulExitAnalysis(analysis)) {
      this.logGracefulReason(code, analysis);
      return process.exit(0);
    }
    const rawCmdBase = this.payload.type === 'command' && typeof this.payload.command === 'string'
      ? path.basename(this.payload.command).replace(/\.(cmd|exe)$/i, '').toLowerCase() : '';
    const suppressRedundantExit = SUPPRESS_REDUNDANT_EXIT_CMDS.has(rawCmdBase);
    setLastStderrTail(this.ioController?.stderrTail || '');
    if (!this.isJson && !suppressRedundantExit && !this.spawnFailed && !this.timedOut) console.error(`\n❌ Command exited with code ${code}`);
    process.exit(code);
  }

  private handleFinish(code: number | null, signal: NodeJS.Signals | null, isDaemon: boolean): Promise<void> {
    if (this.isFinished) return Promise.resolve();
    this.isFinished = true;
    this.clearActiveTimersAndHandlers();
    if (this.timedOut && process.platform !== 'win32' && this.child?.pid !== undefined) {
      killProcessTree(this.child);
    }
    if (code === 255 && path.basename(this.cmd).toLowerCase().replace(/\.exe$/, '') === 'wsl' && !this.hasRetriedWsl && !signal && !this.timedOut && !this.abortedInternally) {
      this.retryWslLaunch();
      return Promise.resolve();
    }
    this.cleanupTempScript();
    this.ioController?.flushAll();
    const finalizeFinish = async (): Promise<never> => {
      const envData = this.ioController && typeof this.ioController.getParsedEnvelope === 'function' ? this.ioController.getParsedEnvelope() : null;
      const computedCode = this.computeFinalCode(code, signal, envData);
      const analysis = (!this.timedOut && !this.abortedInternally && signal === null && envData?.['status'] !== 'error' && computedCode === 1)
        ? analyzeExitCode1(this.payload, computedCode, this.ioController?.stdoutTail || '', this.ioController?.stderrTail || '')
        : null;
      const isGraceful = analysis !== null && isGracefulExitAnalysis(analysis);
      const telemetryCode = isGraceful ? 0 : computedCode;
      const webhookSuccess = isGraceful || computedCode === 0;
      const webhookTarget = webhookSuccess ? this.payload.onSuccess : this.payload.onFailure;
      const webhookCode = isGraceful ? 0 : computedCode;
      const hasWebhookTarget = webhookTarget !== undefined && webhookTarget.length > 0;
      const asyncTelemetry = process.env['AGENT_EXEC_TELEMETRY_ASYNC'] === '1';
      const telemetryOpts: ProcessTelemetryOptions = {
        payload: this.payload,
        cwd: this.cwd,
        cmd: this.cmd,
        status: telemetryCode === 0 ? 'success' : 'error',
        exitCode: telemetryCode,
        stdoutTail: this.ioController?.stdoutTail || '',
        stderrTail: this.ioController?.stderrTail || '',
        durationMs: Math.max(0, Date.now() - this.startTimeMs),
        timedOut: this.timedOut,
      };
      const traceId = generateTraceId();
      // [INTENT]: Persist local JSONL event logs synchronously even when async network telemetry is skipped.
      recordExecutionEventLog(telemetryOpts, traceId);
      const isWinBuiltInHint = !this.isJson && !isGraceful && computedCode !== null && process.platform === 'win32' && BUILT_INS.includes(this.cmd.toLowerCase());
      if (isWinBuiltInHint) {
        console.error(`\n${ANSI_WARN}   💡 AGENT HINT: '${this.cmd}' is a shell built-in, not an executable file. It should be routed through a system shell.${ANSI_RESET}\n${AUTONOMOUS_HEALING_MSG}`);
      }
      // [INTENT]: Synchronous process.exit() in finishJsonMode/finishTextMode aborts unawaited sockets,
      // so skip dispatching doomed telemetry when AGENT_EXEC_TELEMETRY_ASYNC=1 has no webhook to await.
      if (asyncTelemetry && !hasWebhookTarget) {
        if (isWinBuiltInHint) await flushTelemetryBounded();
        return this.isJson ? this.finishJsonMode(computedCode, signal, envData, analysis) : this.finishTextMode(computedCode, signal, envData, isDaemon, analysis);
      }
      const telemetryPromise = dispatchProcessTelemetry({ ...telemetryOpts, traceId, skipEventLog: true });
      if (asyncTelemetry) {
        await Promise.allSettled([
          telemetryPromise,
          flushPendingTelemetry(),
          this.dispatchWebhook(webhookTarget, webhookCode, signal, webhookSuccess, envData),
        ]);
      } else {
        const pending: Promise<void>[] = [telemetryPromise, flushPendingTelemetry()];
        if (hasWebhookTarget) {
          pending.push(this.dispatchWebhook(webhookTarget, webhookCode, signal, webhookSuccess, envData));
        }
        await Promise.allSettled(pending);
      }
      return this.isJson ? this.finishJsonMode(computedCode, signal, envData, analysis) : this.finishTextMode(computedCode, signal, envData, isDaemon, analysis);
    };
    const finishPromise = this.ioController ? this.ioController.closeFileStreams().then(finalizeFinish, finalizeFinish) : finalizeFinish();
    return finishPromise.catch((err: unknown) => this.failFatal('Finalization error', err));
  }
}
