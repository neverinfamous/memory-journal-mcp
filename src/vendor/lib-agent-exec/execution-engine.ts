// @ts-nocheck
import { ProcessController } from './process-controller.js';
import { findWslEnvUuidArg, isPidAlive, isWslManagementCommand } from './process-manager.js';
import { convertToWindowsPath } from './command-utils.js';
import { resolvePackageProjectDir } from './interceptors/package-manager-js-rewrites.js';
import { acquireValidationLock, classifyValidationCommand } from './validation-lock.js';
import { ensureSafeTempDir, getScopedTempDirPath, readSmallNoFollowFile } from './path-safety.js';
import { type ExecPayload } from './schema.js';
import { runAsyncUntil } from './utils.js';

import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';

const WSL_LOCK_DIR = getScopedTempDirPath('agent-exec-wsl-lock');
const WSL_MNT_PREFIX_RE = /^\/mnt\/[a-zA-Z](?:\/|$)/i;

function parsePositiveSafeInt(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^[1-9]\d*$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function errorCodeOf(err: unknown): string | undefined {
  return err !== null && typeof err === 'object' && 'code' in err && typeof err.code === 'string'
    ? err.code
    : undefined;
}

function tryClearWslPruneFlag(pruneFlag: string): void {
  const pStat = fs.lstatSync(pruneFlag, { throwIfNoEntry: false });
  if (pStat === undefined) return;
  const rawPid = readSmallNoFollowFile(pruneFlag, 64)?.trim() ?? '';
  const pid = parsePositiveSafeInt(rawPid);
  if ((pid !== null && !isPidAlive(pid)) || Date.now() - pStat.mtimeMs > 5000) {
    try { fs.unlinkSync(pruneFlag); } catch (err: unknown) {
      const code = errorCodeOf(err);
      if (code !== 'ENOENT') console.error(`⚠️ WSL mutex prune flag cleanup error: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

function pruneExpiredMutexDir(mutexPath: string): void {
  const st = fs.lstatSync(mutexPath, { throwIfNoEntry: false });
  if (st === undefined) return;
  const ownerPath = `${mutexPath}.owner`;
  const preOwner = readSmallNoFollowFile(ownerPath, 128);
  const prePid = preOwner !== null ? parsePositiveSafeInt(preOwner.split(':')[0] ?? '') : null;
  if (prePid !== null && isPidAlive(prePid)) return;
  if (prePid === null && Date.now() - st.mtimeMs <= 15000) return;

  const pruneFlag = `${mutexPath}.prune`;
  try {
    fs.writeFileSync(pruneFlag, String(process.pid), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  } catch (err: unknown) {
    const code = errorCodeOf(err);
    if (code === 'EEXIST') tryClearWslPruneFlag(pruneFlag);
    else console.error(`⚠️ WSL mutex prune lock error: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  try {
    const curStat = fs.lstatSync(mutexPath, { throwIfNoEntry: false });
    if (curStat === undefined) return;
    const rawOwner = readSmallNoFollowFile(ownerPath, 128);
    const ownerPid = rawOwner !== null ? parsePositiveSafeInt(rawOwner.split(':')[0] ?? '') : null;
    if (ownerPid !== null && isPidAlive(ownerPid)) return;
    if (ownerPid === null && Date.now() - curStat.mtimeMs <= 15000) return;
    try { fs.unlinkSync(ownerPath); } catch (err: unknown) {
      if (errorCodeOf(err) !== 'ENOENT') console.error(`⚠️ WSL mutex owner prune error: ${err instanceof Error ? err.message : String(err)}`);
    }
    fs.rmdirSync(mutexPath);
  } catch (err: unknown) {
    const code = errorCodeOf(err);
    if (code !== 'ENOENT' && code !== 'ENOTEMPTY' && code !== 'EBUSY') {
      console.error(`⚠️ WSL mutex prune error: ${err instanceof Error ? err.message : String(err)}`);
    }
  } finally {
    try { fs.unlinkSync(pruneFlag); } catch (err: unknown) {
      if (errorCodeOf(err) !== 'ENOENT') console.error(`⚠️ WSL mutex prune flag unlink error: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

function writeMutexOwnerFile(mutexPath: string, ownerToken: string): void {
  try {
    const ownerPath = `${mutexPath}.owner`;
    try { fs.unlinkSync(ownerPath); } catch (unlinkErr: unknown) {
      if (errorCodeOf(unlinkErr) !== 'ENOENT') throw unlinkErr;
    }
    fs.writeFileSync(ownerPath, `${process.pid}:${ownerToken}`, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  } catch (ownerErr: unknown) {
    console.error(`⚠️ WSL mutex owner write error: ${ownerErr instanceof Error ? ownerErr.message : String(ownerErr)}`);
  }
}

async function tryAcquireMutex(mutexPath: string, deadlineMs: number, ownerToken = '', isJson = false): Promise<boolean> {
  return runAsyncUntil<boolean>(async () => {
    try {
      fs.mkdirSync(mutexPath, { mode: 0o700 });
      writeMutexOwnerFile(mutexPath, ownerToken);
      return { done: true, value: true };
    } catch (err: unknown) {
      const code = errorCodeOf(err);
      if (code !== 'EEXIST') {
        if (!isJson) console.error(`⚠️ WSL mutex acquire error (${mutexPath}): ${err instanceof Error ? err.message : String(err)}`);
        return { done: true, value: false };
      }
      pruneExpiredMutexDir(mutexPath);
      if (Date.now() >= deadlineMs) return { done: true, value: false };
      await new Promise(r => setTimeout(r, 20 + Math.random() * 50));
      return Date.now() < deadlineMs ? { done: false } : { done: true, value: false };
    }
  });
}

// [INVARIANT]: Verifying pid:ownerToken in mutex.dir.owner prevents a slow caller from deleting a mutex re-acquired by another process after stale pruning.
export function releaseMutexDir(mutexPath: string, ownerToken = ''): void {
  const ownerPath = `${mutexPath}.owner`;
  let isOwnedByOther = false;
  try {
    const rawOwner = readSmallNoFollowFile(ownerPath, 128);
    if (rawOwner !== null) {
      if (rawOwner.trim() === `${process.pid}:${ownerToken}`) {
        fs.unlinkSync(ownerPath);
      } else {
        isOwnedByOther = true;
      }
    }
  } catch (err: unknown) {
    const code = errorCodeOf(err);
    if (code !== 'ENOENT') {
      console.error(`⚠️ WSL mutex owner release error: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (isOwnedByOther) return;
  try {
    fs.rmdirSync(mutexPath);
  } catch (err: unknown) {
    const code = errorCodeOf(err);
    if (code !== 'ENOENT' && code !== 'ENOTEMPTY') {
      console.error(`⚠️ WSL mutex release error: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

function parseLockFileTimestampMs(fileName: string): number | null {
  const dashIdx = fileName.indexOf('-');
  if (dashIdx <= 0) return null;
  const prefix = fileName.slice(0, dashIdx);
  if (!/^[1-9]\d*$/.test(prefix)) return null;
  const parsed = Number(prefix);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function isLockFileStale(lPath: string, fileName: string, nowMs: number): boolean {
  const rawContent = readSmallNoFollowFile(lPath, 4096);
  if (rawContent === null) {
    const lst = fs.lstatSync(lPath, { throwIfNoEntry: false });
    return lst === undefined || lst.isSymbolicLink();
  }
  const content = rawContent.trim();
  const lockPid = parsePositiveSafeInt(content);
  if (lockPid !== null && !isPidAlive(lockPid)) {
    return true;
  }
  const nameTs = parseLockFileTimestampMs(fileName);
  const createdMs = nameTs ?? fs.lstatSync(lPath, { throwIfNoEntry: false })?.mtimeMs;
  if (createdMs === undefined) return true;
  const ageMs = nowMs - createdMs;
  if (lockPid !== null) {
    return ageMs > 7_200_000;
  }
  return ageMs > 10_000;
}

function countActiveAndPruneStaleLocks(): number {
  const allLocks = fs.readdirSync(WSL_LOCK_DIR).filter(f => f.endsWith('.lock'));
  const nowMs = Date.now();
  let activeLockCount = 0;
  for (const fileName of allLocks) {
    const lPath = path.join(WSL_LOCK_DIR, fileName);
    try {
      if (isLockFileStale(lPath, fileName, nowMs)) {
        fs.unlinkSync(lPath);
      } else {
        activeLockCount++;
      }
    } catch (err: unknown) {
      const code = errorCodeOf(err);
      if (code === 'ENOENT') continue;
      activeLockCount++;
      console.error(`⚠️ WSL lock probe warning (${fileName}): ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return activeLockCount;
}

export async function acquireWslLock(maxConcurrent = 4, timeoutMs = 30000, isJson = false): Promise<string> {
  try {
    ensureSafeTempDir(WSL_LOCK_DIR);
  } catch (err: unknown) {
    if (!isJson) console.error(`⚠️ WSL lock dir creation failed: ${err instanceof Error ? err.message : String(err)}`);
    return '';
  }

  const mutexPath = path.join(WSL_LOCK_DIR, 'mutex.dir');
  const mutexOwnerToken = crypto.randomUUID();
  const lockFile = path.join(WSL_LOCK_DIR, `${Date.now()}-${crypto.randomUUID()}.lock`);
  const deadlineMs = Date.now() + timeoutMs;

  return runAsyncUntil<string>(async () => {
    const acquiredMutex = await tryAcquireMutex(mutexPath, deadlineMs, mutexOwnerToken, isJson);
    if (!acquiredMutex) return { done: true, value: '' };
    let writeFailed = false;
    try {
      const activeLockCount = countActiveAndPruneStaleLocks();
      if (activeLockCount < maxConcurrent) {
        fs.writeFileSync(lockFile, process.pid.toString(), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
        return { done: true, value: lockFile };
      }
    } catch (err: unknown) {
      writeFailed = true;
      if (!isJson) console.error(`⚠️ WSL lock file write failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      releaseMutexDir(mutexPath, mutexOwnerToken);
    }
    if (writeFailed || Date.now() >= deadlineMs) return { done: true, value: '' };
    await new Promise(resolve => setTimeout(resolve, 100 + Math.random() * 100));
    return Date.now() < deadlineMs ? { done: false } : { done: true, value: '' };
  });
}

function registerProcessCleanup(cleanupFn: () => void): void {
  let done = false;
  const releaseAll = (): void => {
    if (done) return;
    done = true;
    try {
      cleanupFn();
    } catch (err: unknown) {
      if (errorCodeOf(err) !== 'ENOENT') {
        console.error(`⚠️ Cleanup release error: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    process.off('exit', releaseAll);
    process.off('SIGINT', onSigint);
    process.off('SIGTERM', onSigterm);
    process.off('uncaughtException', onUncaught);
  };
  const onSignal = (sig: NodeJS.Signals): void => {
    // [AGENT-HINT]: Reachable inside process.once because Node removes the once listener before invoking it, so 0 means sole listener and safely re-raises sig.
    if (process.listenerCount(sig) === 0) {
      releaseAll();
      process.kill(process.pid, sig);
    }
  };
  const onSigint = (): void => onSignal('SIGINT');
  const onSigterm = (): void => onSignal('SIGTERM');
  const onUncaught = (err: unknown): void => {
    releaseAll();
    if (process.listenerCount('uncaughtException') === 0) {
      console.error(err);
      process.exit(1);
    }
  };
  process.once('exit', releaseAll);
  process.once('SIGINT', onSigint);
  process.once('SIGTERM', onSigterm);
  process.once('uncaughtException', onUncaught);
}

function deductTimeout(baseTimeoutMs: number | undefined, elapsedMs: number): number | undefined {
  if (baseTimeoutMs === undefined || baseTimeoutMs <= 0) return undefined;
  const floor = Math.min(5000, baseTimeoutMs);
  return Math.max(floor, baseTimeoutMs - elapsedMs);
}

function runCleanupHandlers(cleanups: readonly (() => void)[]): void {
  for (let i = cleanups.length - 1; i >= 0; i--) {
    try {
      cleanups[i]?.();
    } catch (err: unknown) {
      if (errorCodeOf(err) !== 'ENOENT') {
        console.error(`⚠️ Lock cleanup error: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
}

async function acquireExecutionLocks(
  payload: ExecPayload,
  cwd: string,
  cmd: string,
  args: string[],
  env: Record<string, string | undefined>,
  isJson: boolean,
  isWslExec: boolean,
): Promise<number | undefined> {
  let effectiveTimeoutMs: number | undefined;
  const cleanups: Array<() => void> = [];
  let cleanupRegistered = false;
  const addCleanup = (fn: () => void): void => {
    cleanups.push(fn);
    if (!cleanupRegistered) {
      cleanupRegistered = true;
      registerProcessCleanup(() => runCleanupHandlers(cleanups));
    }
  };

  // [INVARIANT]: Acquire the per-project validation lock before the WSL concurrency lock (released LIFO) so validation waits never hold a scarce WSL slot.
  const logicalCmd = payload.type === 'command' ? payload.command : cmd;
  const logicalArgs = payload.type === 'command' ? (payload.args ?? []) : args;
  const classification = classifyValidationCommand(logicalCmd, logicalArgs);
  if (classification !== null) {
    const rawPayloadCwd = typeof payload.cwd === 'string' ? payload.cwd.trim() : '';
    const isWslPosixCwd = payload.target === 'wsl2' && rawPayloadCwd.length > 0
      && ((rawPayloadCwd.startsWith('/') && !WSL_MNT_PREFIX_RE.test(rawPayloadCwd)) || rawPayloadCwd.startsWith('~'));
    const projectBaseCwd = isWslPosixCwd ? rawPayloadCwd : cwd;
    const rawProjectDir = resolvePackageProjectDir(logicalArgs, projectBaseCwd, logicalCmd);
    const projectDir = process.platform === 'win32' && WSL_MNT_PREFIX_RE.test(rawProjectDir)
      ? convertToWindowsPath(rawProjectDir)
      : rawProjectDir;
    const baseTimeout = effectiveTimeoutMs ?? payload.timeoutMs;
    const customWaitMs = parsePositiveSafeInt(env['AGENT_EXEC_VALIDATION_LOCK_TIMEOUT_MS'] ?? process.env['AGENT_EXEC_VALIDATION_LOCK_TIMEOUT_MS'] ?? '');
    const defaultWaitMs = baseTimeout !== undefined && baseTimeout > 0
      ? Math.min(Math.max(15_000, Math.floor(baseTimeout * 0.5)), 120_000)
      : 90_000;
    const lockStartMs = Date.now();
    const handle = await acquireValidationLock({
      projectDir,
      classification,
      timeoutMs: customWaitMs ?? defaultWaitMs,
      isJson,
      env,
    });
    effectiveTimeoutMs = deductTimeout(baseTimeout, Date.now() - lockStartMs) ?? effectiveTimeoutMs;
    if (handle !== null) addCleanup(handle.release);
  }

  if (isWslExec) {
    const parsedConcurrency = parsePositiveSafeInt(env['AGENT_WSL_CONCURRENCY'] ?? process.env['AGENT_WSL_CONCURRENCY'] ?? '');
    const maxConcurrency = parsedConcurrency ?? 4;
    const baseWaitTimeout = effectiveTimeoutMs ?? payload.timeoutMs;
    const lockWaitMs = baseWaitTimeout !== undefined && baseWaitTimeout > 0
      ? Math.min(Math.max(1000, Math.floor(baseWaitTimeout * 0.5)), 45000)
      : 30000;
    const lockStartMs = Date.now();
    const lockFile = await acquireWslLock(maxConcurrency, lockWaitMs, isJson);
    effectiveTimeoutMs = deductTimeout(baseWaitTimeout, Date.now() - lockStartMs) ?? effectiveTimeoutMs;
    if (lockFile.length > 0) {
      addCleanup(() => { fs.unlinkSync(lockFile); });
    }
  }
  return effectiveTimeoutMs;
}

export async function executeCommand(
  payload: ExecPayload,
  cwd: string,
  cmd: string,
  args: string[],
  env: Record<string, string | undefined>,
  tempScriptPath?: string | null,
  isJson: boolean = false
): Promise<void> {
  const isWslExec = payload.target === 'wsl2' || (path.basename(cmd).toLowerCase().replace(/\.exe$/, '') === 'wsl' && !isWslManagementCommand(args));
  if (isWslExec) {
    const hasUuid = findWslEnvUuidArg(args) !== undefined;
    if (!hasUuid) {
      if (isJson) {
        console.log(JSON.stringify({ status: "error", message: `Execution Error: Target is 'wsl2', but AGENT_EXEC_WSL_UUID was not found in the execution arguments. You MUST route WSL2 execution through 'buildCommand' to prevent zombie processes.` }));
      } else {
        console.error(`❌ Execution Error: Target is 'wsl2', but AGENT_EXEC_WSL_UUID was not found in the execution arguments. You MUST route WSL2 execution through 'buildCommand' to prevent zombie processes.`);
      }
      process.exit(1);
    }
  }

  const effectiveTimeoutMs = await acquireExecutionLocks(payload, cwd, cmd, args, env, isJson, isWslExec);

  const controller = new ProcessController(
    payload,
    cwd,
    cmd,
    args,
    env,
    tempScriptPath || null,
    isJson,
    effectiveTimeoutMs,
  );

  controller.start();
}
