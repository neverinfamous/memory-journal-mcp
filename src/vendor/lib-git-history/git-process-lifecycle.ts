// @ts-nocheck
/**
 * [INTENT]: Git child-process spawning, stderr collection, timeout/abort lifecycle, and stdin SHA streaming helpers.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  GIT_ABSOLUTE_TIMEOUT_MS,
  GIT_IDLE_TIMEOUT_MS,
  MAX_STDERR_LENGTH,
  SIGPIPE_EXIT_CODE,
} from './constants.js';
import {
  activeChildProcesses,
  cleanupActiveProcesses,
  scrubCredentialUrls,
} from './security-utils.js';

export interface ErrnoException extends Error {
  code?: string;
}

export function isErrnoException(err: unknown): err is ErrnoException {
  return err instanceof Error && 'code' in err;
}

export function isGitTimeoutError(err: Error): boolean {
  const code = 'code' in err ? err.code : undefined;
  const killed = 'killed' in err ? err.killed : undefined;
  const signal = 'signal' in err ? err.signal : undefined;
  return code === 'ETIMEDOUT' || (killed === true && (signal === 'SIGTERM' || signal === 'SIGKILL'));
}

export const activeProcesses = activeChildProcesses;
export function cleanupProcesses(): void {
  cleanupActiveProcesses();
}

function attachStderrCollector(proc: ReturnType<typeof spawn>): {
  getErrText: () => string;
  isStderrEnded: () => boolean;
  stderrSettled: Promise<void>;
} {
  const errChunks: string[] = [];
  let errLength = 0;
  let hasTruncatedErr = false;
  proc.stderr?.on('data', (d) => {
    if (hasTruncatedErr) return;
    const s = Buffer.isBuffer(d) ? d.toString('utf-8') : String(d);
    if (errLength < MAX_STDERR_LENGTH) { errChunks.push(s); errLength += s.length; }
    else { errChunks.push('\n...[stderr truncated]'); hasTruncatedErr = true; }
  });
  // [INTENT]: In Bun on Windows, ChildProcess `'close'` can fire before `proc.stderr` flushes its final events.
  const stderrStream = proc.stderr;
  const hasStderrOnce = stderrStream !== null && stderrStream !== undefined && typeof stderrStream.once === 'function';
  let stderrEnded = !hasStderrOnce;
  const stderrSettled = hasStderrOnce
    ? new Promise<void>((resolveStderr) => {
        const finish = (): void => {
          if (!stderrEnded) {
            stderrEnded = true;
            stderrStream.removeListener?.('end', finish);
            stderrStream.removeListener?.('close', finish);
            stderrStream.removeListener?.('error', finish);
            resolveStderr();
          }
        };
        stderrStream.once('end', finish);
        stderrStream.once('close', finish);
        stderrStream.once('error', finish);
      })
    : Promise.resolve();
  return { getErrText: () => errChunks.join(''), isStderrEnded: () => stderrEnded, stderrSettled };
}

type AbortReason = 'idle' | 'absolute' | null;

function formatAbortErrorMessage(reason: AbortReason, stderrText: string): string {
  const scrubbed = scrubCredentialUrls(stderrText);
  if (reason === 'absolute') {
    return `Git process timed out after ${Math.round(GIT_ABSOLUTE_TIMEOUT_MS / 1000)}s (absolute timeout) and was aborted: ${scrubbed}`;
  }
  if (reason === 'idle') {
    return `Git process timed out after ${Math.round(GIT_IDLE_TIMEOUT_MS / 1000)}s of inactivity and was aborted: ${scrubbed}`;
  }
  return `Git process timed out and was aborted: ${scrubbed}`;
}

function createProcessCompletionPromise(
  proc: ReturnType<typeof spawn>,
  ac: AbortController,
  stderr: ReturnType<typeof attachStderrCollector>,
  getAbortReason: () => AbortReason,
  onError: (err: Error) => void,
  cwd?: string,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let resolved = false;
    const rejectWith = (err: Error): void => { onError(err); reject(err); };
    const finalizeFailure = (code: number | null, signal: NodeJS.Signals | null): void => {
      const errText = scrubCredentialUrls(stderr.getErrText());
      // [BOUNDARY]: Resolve unborn-HEAD failures as empty output for repositories with no commits yet.
      if (errText.includes("ambiguous argument 'HEAD': unknown revision") || errText.includes("bad default revision 'HEAD'")) resolve();
      else rejectWith(new Error(`Git failed with code ${code} and signal ${signal}: ${errText}`));
    };
    proc.on('close', (code, signal) => {
      if (resolved) return;
      resolved = true;
      if (ac.signal.aborted) { rejectWith(new Error(formatAbortErrorMessage(getAbortReason(), stderr.getErrText()))); return; }
      if (signal === 'SIGKILL' || signal === 'SIGTERM') { rejectWith(new Error(`Git process was killed with signal ${signal}`)); return; }
      if ((code !== 0 && code !== null && code !== SIGPIPE_EXIT_CODE) || (signal && signal !== 'SIGPIPE')) {
        if (stderr.isStderrEnded()) { finalizeFailure(code, signal); return; }
        let drainTimer: ReturnType<typeof setTimeout> | undefined;
        const drainCap = new Promise<void>((r) => { drainTimer = setTimeout(r, 2000); drainTimer.unref(); });
        void Promise.race([stderr.stderrSettled, drainCap]).finally(() => { if (drainTimer !== undefined) clearTimeout(drainTimer); }).then(() => finalizeFailure(code, signal));
      } else { resolve(); }
    });
    proc.on('error', (err) => {
      if (resolved) return;
      resolved = true;
      if (ac.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
        rejectWith(new Error(formatAbortErrorMessage(getAbortReason(), stderr.getErrText())));
      } else if (isErrnoException(err) && err.code === 'ENOENT' && (cwd === undefined || existsSync(cwd))) {
        rejectWith(new Error(JSON.stringify({ error: 'GitExecutableNotFound', message: 'The git binary is missing from the environment PATH.' }), { cause: err }));
      } else { rejectWith(err); }
    });
  });
}

export function setupGitProcessLifecycle(proc: ReturnType<typeof spawn>, ac: AbortController, functionName: string, cwd?: string): {
  resetTimeout: () => void;
  processComplete: Promise<void>;
  getStreamError: () => Error | null;
  clearTimeouts: () => void;
  cleanup: () => void;
} {
  let abortReason: AbortReason = null;
  const triggerAbort = (reason: 'idle' | 'absolute'): void => {
    if (abortReason === null) abortReason = reason;
    if (reason === 'absolute') console.warn(`Warning: ${functionName} exceeded absolute timeout. Aborting.`);
    ac.abort();
  };
  let idleTimeout = setTimeout(() => triggerAbort('idle'), GIT_IDLE_TIMEOUT_MS);
  idleTimeout.unref();
  const absoluteTimeout = setTimeout(() => triggerAbort('absolute'), GIT_ABSOLUTE_TIMEOUT_MS);
  absoluteTimeout.unref();

  const clearTimeouts = (): void => {
    clearTimeout(idleTimeout);
    clearTimeout(absoluteTimeout);
  };

  let lastResetMs = Date.now();
  const resetTimeout = (): void => {
    const now = Date.now();
    if (now - lastResetMs < 1000) return;
    lastResetMs = now;
    clearTimeout(idleTimeout);
    idleTimeout = setTimeout(() => triggerAbort('idle'), GIT_IDLE_TIMEOUT_MS);
    idleTimeout.unref();
  };

  const stderr = attachStderrCollector(proc);
  let streamError: Error | null = null;
  const processComplete = createProcessCompletionPromise(proc, ac, stderr, () => abortReason, (err) => {
    streamError = err;
  }, cwd);
  // [INVARIANT]: Attach no-op handler so early generator exit or abort before awaiting processComplete cannot cause UnhandledPromiseRejection.
  processComplete.catch(() => {});

  const cleanup = (): void => {
    clearTimeouts();
    if (proc.exitCode === null && proc.signalCode === null && !proc.killed) {
      try { proc.kill('SIGKILL'); } catch { /* process may have already exited */ }
    }
    activeProcesses.delete(proc);
  };

  return { resetTimeout, processComplete, getStreamError: () => streamError, clearTimeouts, cleanup };
}

export function spawnGitWithEnoentGuard(args: string[], cwd: string, signal: AbortSignal, hasStdin = false, spawnFn: typeof spawn = spawn): ReturnType<typeof spawn> {
  try {
    const proc = spawnFn('git', args, {
      cwd,
      signal,
      stdio: [hasStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    activeProcesses.add(proc);
    return proc;
  } catch (err: unknown) {
    if (isErrnoException(err) && err.code === 'ENOENT' && existsSync(cwd)) {
      throw new Error(JSON.stringify({ error: 'GitExecutableNotFound', message: 'The git binary is missing from the environment PATH.' }), { cause: err });
    }
    throw err;
  }
}

export function writeStdinShas(stdin: NonNullable<ReturnType<typeof spawn>['stdin']>, stdinShas: string): void {
  stdin.on('error', (err: unknown) => {
    if (err instanceof Error && (!('code' in err) || (err.code !== 'EPIPE' && err.code !== 'EOF'))) {
      console.error('stdin error:', err.message);
    }
  });
  try {
    stdin.write(stdinShas);
    stdin.end();
  } catch (err: unknown) {
    if (!isErrnoException(err) || (err.code !== 'EPIPE' && err.code !== 'EOF')) {
      console.error('stdin error:', err instanceof Error ? err.message : String(err));
    }
  }
}
