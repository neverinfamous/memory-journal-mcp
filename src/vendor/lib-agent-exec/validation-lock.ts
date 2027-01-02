// @ts-nocheck
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isPidAlive } from './process-manager.js';
import { ensureSafeTempDir, getScopedTempDirPath, hasUnsafeWin32PathSyntax, readSmallNoFollowFile } from './path-safety.js';
import { runAsyncUntil } from './utils.js';
import { logWarn, sanitizeBannerToken } from './ansi.js';
export { classifyValidationCommand, type ValidationClassification, type ValidationLockKind } from './validation-lock-classifier.js';
import type { ValidationClassification, ValidationLockKind } from './validation-lock-classifier.js';

export interface ValidationLockHandle { lockPath: string; scopeKey: string; kind: ValidationLockKind; release: () => void; }
export interface AcquireValidationLockOptions {
  projectDir: string;
  classification: ValidationClassification;
  timeoutMs?: number;
  lockDir?: string;
  staleTtlMs?: number;
  isJson?: boolean;
  env?: Record<string, string | undefined>;
  isPidAliveFn?: (pid: number) => boolean;
}
interface ValidationLockRecord { pid: number; token: string; kind: string; label: string; cwd: string; acquiredAt: number; }

const DEFAULT_LOCK_DIR = getScopedTempDirPath('agent-exec-validation-locks');
const DEFAULT_STALE_TTL_MS = 1_800_000;
const CORRUPT_LOCK_GRACE_MS = 10_000;
const MNT_DRIVE_EXACT_RE = /^\/mnt\/([a-zA-Z])(?:\/(.*))?$/i;

/** [INTENT]: Derive a deterministic, platform-normalized (lowercased on win32) SHA-256 scope key for a project working directory. */
export function resolveValidationScopeKey(projectDir: string): { scopeKey: string; normalizedDir: string } {
  const mntMatch = process.platform === 'win32' ? MNT_DRIVE_EXACT_RE.exec(projectDir) : null;
  if (process.platform === 'win32' && ((projectDir.startsWith('/') && mntMatch === null) || projectDir.startsWith('~'))) {
    let normPosix = path.posix.normalize(projectDir);
    while (normPosix.length > 1 && normPosix.endsWith('/')) normPosix = normPosix.slice(0, -1);
    return { scopeKey: crypto.createHash('sha256').update(normPosix).digest('hex').slice(0, 16), normalizedDir: normPosix };
  }
  let hostTarget = projectDir;
  if (mntMatch?.[1] !== undefined) {
    hostTarget = `${mntMatch[1].toUpperCase()}:\\${(mntMatch[2] ?? '').replace(/\//g, '\\')}`;
  }
  if (hasUnsafeWin32PathSyntax(hostTarget)) {
    const trimmed = process.platform === 'win32' ? hostTarget.toLowerCase() : hostTarget;
    return { scopeKey: crypto.createHash('sha256').update(trimmed).digest('hex').slice(0, 16), normalizedDir: trimmed };
  }
  let resolved: string;
  try {
    resolved = fs.realpathSync.native(hostTarget);
  } catch (err: unknown) {
    const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
    if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'EACCES') {
      console.error(`⚠️ Validation scope realpath warning (${sanitizeBannerToken(hostTarget)}): ${sanitizeBannerToken(err instanceof Error ? err.message : String(err))}`);
    }
    resolved = path.resolve(hostTarget);
  }
  const root = path.parse(resolved).root;
  let trimmed = resolved;
  while (trimmed.length > root.length && (trimmed.endsWith('\\') || trimmed.endsWith('/'))) trimmed = trimmed.slice(0, -1);
  const normalizedDir = process.platform === 'win32' ? trimmed.toLowerCase() : trimmed;
  return { scopeKey: crypto.createHash('sha256').update(normalizedDir).digest('hex').slice(0, 16), normalizedDir };
}

/** [INTENT]: Allow explicit opt-out via `AGENT_EXEC_VALIDATION_LOCK=0` or `false`. */
export function isValidationLockDisabled(env?: Record<string, string | undefined>): boolean {
  const cleaned = (env?.['AGENT_EXEC_VALIDATION_LOCK'] ?? process.env['AGENT_EXEC_VALIDATION_LOCK'] ?? '').trim().toLowerCase();
  return cleaned === '0' || cleaned === 'false';
}

function parseLockRecord(rawText: string): ValidationLockRecord | null {
  try {
    const parsed: unknown = JSON.parse(rawText);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    if (!('pid' in parsed) || typeof parsed.pid !== 'number' || !Number.isSafeInteger(parsed.pid) || parsed.pid <= 0) return null;
    if (!('token' in parsed) || typeof parsed.token !== 'string' || parsed.token.length === 0) return null;
    if (!('kind' in parsed) || typeof parsed.kind !== 'string' || !('label' in parsed) || typeof parsed.label !== 'string' || !('cwd' in parsed) || typeof parsed.cwd !== 'string') return null;
    if (!('acquiredAt' in parsed) || typeof parsed.acquiredAt !== 'number' || !Number.isFinite(parsed.acquiredAt)) return null;
    return { pid: parsed.pid, token: parsed.token, kind: parsed.kind, label: parsed.label, cwd: parsed.cwd, acquiredAt: parsed.acquiredAt };
  } catch {
    return null;
  }
}

function isIgnorableLockFsError(err: unknown): boolean {
  const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
  return code === 'ENOENT' || code === 'ENOTEMPTY' || code === 'EBUSY';
}

function safeLstatSync(targetPath: string, isJson?: boolean): fs.Stats | undefined | 'error' {
  try {
    return fs.lstatSync(targetPath, { throwIfNoEntry: false });
  } catch (err: unknown) {
    if (!isIgnorableLockFsError(err) && isJson !== true) {
      console.error(`⚠️ Validation lock stat error: ${err instanceof Error ? err.message : String(err)}`);
    }
    return 'error';
  }
}

function probeLockState(lockPath: string, staleTtlMs: number, isPidAliveFn: (pid: number) => boolean): 'missing' | 'stale' | 'active' {
  const rawText = readSmallNoFollowFile(lockPath, 4096);
  if (rawText === null) {
    const lst = safeLstatSync(lockPath, true);
    if (lst === 'error') return 'active';
    if (lst === undefined) return 'missing';
    if (lst.isSymbolicLink()) return 'stale';
    if (lst.isDirectory() || lst.size > 4096) return Date.now() - lst.mtimeMs > CORRUPT_LOCK_GRACE_MS ? 'stale' : 'active';
    return 'active';
  }
  const record = parseLockRecord(rawText);
  const now = Date.now();
  if (record === null) {
    const stat = safeLstatSync(lockPath, true);
    if (stat === 'error') return 'active';
    if (stat === undefined) return 'missing';
    return now - stat.mtimeMs > CORRUPT_LOCK_GRACE_MS ? 'stale' : 'active';
  }
  return !isPidAliveFn(record.pid) || now - record.acquiredAt > staleTtlMs ? 'stale' : 'active';
}

function parsePositiveSafeInt(raw: string): number | null {
  if (!/^[1-9]\d*$/.test(raw)) return null;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function tryClearStalePruneFlag(pruneFlag: string, isPidAliveFn: (pid: number) => boolean, isJson?: boolean): void {
  const pStat = safeLstatSync(pruneFlag, isJson);
  if (pStat === undefined || pStat === 'error') return;
  const raw = readSmallNoFollowFile(pruneFlag, 64)?.trim() ?? '';
  const pid = parsePositiveSafeInt(raw);
  if ((pid !== null && !isPidAliveFn(pid)) || Date.now() - pStat.mtimeMs > 5000) {
    try { fs.unlinkSync(pruneFlag); } catch (err: unknown) { if (!isIgnorableLockFsError(err) && isJson !== true) console.error(`⚠️ Reclaim prune cleanup error: ${err instanceof Error ? err.message : String(err)}`); }
  }
}

function parseReclaimOwnerPid(raw: string): number | null {
  const colonIdx = raw.indexOf(':');
  const pidPart = colonIdx === -1 ? raw : raw.slice(0, colonIdx);
  return parsePositiveSafeInt(pidPart);
}

function isReclaimOwnerStale(reclaimDir: string, mtimeMs: number, isPidAliveFn: (pid: number) => boolean): boolean {
  if (Date.now() - mtimeMs > 5000) return true;
  const raw = readSmallNoFollowFile(`${reclaimDir}.owner`, 128)?.trim() ?? '';
  const pid = parseReclaimOwnerPid(raw);
  if (pid === null) return false;
  return !isPidAliveFn(pid);
}

function releaseOwnedReclaimMutex(reclaimDir: string, ownerToken?: string, isJson?: boolean): void {
  const ownerPath = `${reclaimDir}.owner`;
  let verifiedOwner = ownerToken === undefined;
  try {
    if (ownerToken !== undefined) {
      const rawOwner = readSmallNoFollowFile(ownerPath, 128);
      if (rawOwner !== null && rawOwner.trim() === `${process.pid}:${ownerToken}`) {
        fs.unlinkSync(ownerPath);
        verifiedOwner = true;
      }
    } else {
      fs.unlinkSync(ownerPath);
    }
  } catch (err: unknown) {
    if (!isIgnorableLockFsError(err) && isJson !== true) {
      console.error(`⚠️ Reclaim owner cleanup error: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (!verifiedOwner) return;
  try {
    fs.rmdirSync(reclaimDir);
  } catch (err: unknown) {
    if (!isIgnorableLockFsError(err) && isJson !== true) {
      console.error(`⚠️ Reclaim dir cleanup error: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

function pruneStaleReclaimDir(reclaimDir: string, isPidAliveFn: (pid: number) => boolean, isJson?: boolean): void {
  const rStat = safeLstatSync(reclaimDir, isJson);
  if (rStat === undefined || rStat === 'error' || !isReclaimOwnerStale(reclaimDir, rStat.mtimeMs, isPidAliveFn)) return;
  const pruneFlag = `${reclaimDir}.prune`;
  try {
    fs.writeFileSync(pruneFlag, String(process.pid), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  } catch (err: unknown) {
    const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
    if (code === 'EEXIST') tryClearStalePruneFlag(pruneFlag, isPidAliveFn, isJson);
    else if (!isIgnorableLockFsError(err) && isJson !== true) console.error(`⚠️ Reclaim prune lock error: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  try {
    const curStat = fs.lstatSync(reclaimDir, { throwIfNoEntry: false });
    if (curStat !== undefined && isReclaimOwnerStale(reclaimDir, curStat.mtimeMs, isPidAliveFn)) {
      releaseOwnedReclaimMutex(reclaimDir, undefined, isJson);
    }
  } catch (err: unknown) {
    if (!isIgnorableLockFsError(err) && isJson !== true) console.error(`⚠️ Reclaim mutex prune error: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    try { fs.unlinkSync(pruneFlag); } catch (err: unknown) { if (!isIgnorableLockFsError(err) && isJson !== true) console.error(`⚠️ Reclaim prune unlink error: ${err instanceof Error ? err.message : String(err)}`); }
  }
}

function rollbackReclaimDir(reclaimDir: string, isJson?: boolean): void {
  try { fs.rmdirSync(reclaimDir); } catch (rmdirErr: unknown) {
    if (!isIgnorableLockFsError(rmdirErr) && isJson !== true) console.error(`⚠️ Reclaim dir rollback error: ${rmdirErr instanceof Error ? rmdirErr.message : String(rmdirErr)}`);
  }
}

function writeReclaimOwnerOrRollback(reclaimDir: string, ownerToken: string, isJson?: boolean): boolean {
  try { fs.unlinkSync(`${reclaimDir}.owner`); } catch (err: unknown) {
    if (!isIgnorableLockFsError(err) && isJson !== true) console.error(`⚠️ Reclaim owner cleanup error: ${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    fs.writeFileSync(`${reclaimDir}.owner`, `${process.pid}:${ownerToken}`, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    return true;
  } catch (ownerErr: unknown) {
    if (!isIgnorableLockFsError(ownerErr) && isJson !== true) console.error(`⚠️ Reclaim owner write error: ${ownerErr instanceof Error ? ownerErr.message : String(ownerErr)}`);
    rollbackReclaimDir(reclaimDir, isJson);
    return false;
  }
}

function tryAcquireReclaimMutex(reclaimDir: string, isPidAliveFn: (pid: number) => boolean, isJson?: boolean): string | null {
  try {
    fs.mkdirSync(reclaimDir, { mode: 0o700 });
    const ownerToken = crypto.randomBytes(8).toString('hex');
    return writeReclaimOwnerOrRollback(reclaimDir, ownerToken, isJson) ? ownerToken : null;
  } catch (err: unknown) {
    const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
    if (code !== undefined && code !== 'EEXIST') {
      if (isJson !== true) console.error(`⚠️ Reclaim mutex error: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
    pruneStaleReclaimDir(reclaimDir, isPidAliveFn, isJson);
    return null;
  }
}

// [INVARIANT]: Stale-reclaim and ownership-release serialize on the atomic .reclaim dir mutex and re-probe lock state before unlinking lockPath.
function tryReclaimStaleLock(lockPath: string, staleTtlMs: number, isPidAliveFn: (pid: number) => boolean, isJson?: boolean): boolean {
  const initialState = probeLockState(lockPath, staleTtlMs, isPidAliveFn);
  if (initialState === 'missing') return true;
  if (initialState === 'active') return false;
  const reclaimDir = `${lockPath}.reclaim`;
  const ownerToken = tryAcquireReclaimMutex(reclaimDir, isPidAliveFn, isJson);
  if (ownerToken === null) return false;
  try {
    const lockedState = probeLockState(lockPath, staleTtlMs, isPidAliveFn);
    if (lockedState === 'missing') return true;
    if (lockedState === 'active') return false;
    const lst = fs.lstatSync(lockPath, { throwIfNoEntry: false });
    if (lst?.isDirectory()) fs.rmSync(lockPath, { recursive: true, force: true });
    else fs.unlinkSync(lockPath);
    return true;
  } catch (err: unknown) {
    if (!isIgnorableLockFsError(err) && isJson !== true) {
      console.error(`⚠️ Validation lock reclaim error: ${err instanceof Error ? err.message : String(err)}`);
    }
    return false;
  } finally {
    releaseOwnedReclaimMutex(reclaimDir, ownerToken, isJson);
  }
}

const RELEASE_SLEEP_VIEW = new Int32Array(new SharedArrayBuffer(4));

function sleepSyncBrief(ms: number): void {
  try {
    Atomics.wait(RELEASE_SLEEP_VIEW, 0, 0, ms);
  } catch { /* fallback no-op if Atomics unavailable */ }
}

function unlinkOwnedLockIfMatched(lockPath: string, token: string): void {
  const lockText = readSmallNoFollowFile(lockPath, 4096);
  const record = lockText !== null ? parseLockRecord(lockText) : null;
  if (record !== null && record.token === token && record.pid === process.pid) {
    fs.unlinkSync(lockPath);
  }
}

function createOwnershipRelease(lockPath: string, token: string, isPidAliveFn: (pid: number) => boolean = isPidAlive, isJson?: boolean): () => void {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const reclaimDir = `${lockPath}.reclaim`;
    let ownerToken: string | null = null;
    for (let attempt = 0; attempt < 10; attempt += 1) {
      ownerToken = tryAcquireReclaimMutex(reclaimDir, isPidAliveFn, isJson);
      if (ownerToken !== null) break;
      sleepSyncBrief(15);
    }
    if (ownerToken === null) {
      if (isJson !== true) {
        console.error(`⚠️ Validation lock release skipped: reclaim mutex busy for ${path.basename(lockPath)}.`);
      }
      return;
    }
    try {
      unlinkOwnedLockIfMatched(lockPath, token);
    } catch (err: unknown) {
      if (!isIgnorableLockFsError(err) && isJson !== true) {
        console.error(`⚠️ Lock ownership release error: ${err instanceof Error ? err.message : String(err)}`);
      }
    } finally {
      releaseOwnedReclaimMutex(reclaimDir, ownerToken, isJson);
    }
  };
}

function tryAcquireLockStep(
  lockPath: string,
  payload: string,
  staleTtlMs: number,
  isPidAliveFn: (pid: number) => boolean,
  isJson: boolean | undefined,
): 'acquired' | 'fatal' | 'retry' | 'reclaimed' {
  try {
    fs.writeFileSync(lockPath, payload, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    return 'acquired';
  } catch (err: unknown) {
    const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
    if (code !== 'EEXIST') {
      if (isJson !== true) console.error(`⚠️ Validation lock write failed: ${err instanceof Error ? err.message : String(err)}`);
      return 'fatal';
    }
    return tryReclaimStaleLock(lockPath, staleTtlMs, isPidAliveFn, isJson) ? 'reclaimed' : 'retry';
  }
}

/**
 * [INTENT]: Acquire an exclusive per-repo validation lock file, queuing cleanly behind active same-repo runs.
 * [BOUNDARY]: Fails open (returns `null`) when disabled, on lock-dir/write failure, or after timeout (`timeoutMs ?? 90_000`).
 */
export async function acquireValidationLock(options: AcquireValidationLockOptions): Promise<ValidationLockHandle | null> {
  if (isValidationLockDisabled(options.env)) return null;
  const lockDir = options.lockDir ?? DEFAULT_LOCK_DIR;
  try {
    ensureSafeTempDir(lockDir);
  } catch (err: unknown) {
    if (options.isJson !== true) console.error(`⚠️ Validation lock dir creation failed: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }

  const { scopeKey, normalizedDir } = resolveValidationScopeKey(options.projectDir);
  const lockPath = path.join(lockDir, `${scopeKey}.lock`);
  const staleTtlMs = options.staleTtlMs ?? DEFAULT_STALE_TTL_MS;
  const isPidAliveFn = options.isPidAliveFn ?? isPidAlive;
  const token = crypto.randomUUID();
  const baseRecord = {
    pid: process.pid,
    token,
    kind: options.classification.kind,
    label: options.classification.label,
    cwd: normalizedDir,
  };
  const deadlineMs = Date.now() + (options.timeoutMs ?? 90_000);
  let loggedWait = false;
  let reclaimAttempts = 0;

  return runAsyncUntil<ValidationLockHandle | null>(async () => {
    const payload = JSON.stringify({ ...baseRecord, acquiredAt: Date.now() });
    const step = tryAcquireLockStep(lockPath, payload, staleTtlMs, isPidAliveFn, options.isJson);
    if (step === 'acquired') {
      return {
        done: true,
        value: { lockPath, scopeKey, kind: options.classification.kind, release: createOwnershipRelease(lockPath, token, isPidAliveFn, options.isJson) },
      };
    }
    if (step === 'fatal') return { done: true, value: null };
    if (step === 'reclaimed') {
      if (reclaimAttempts < 2) {
        reclaimAttempts += 1;
        return { done: false };
      }
      reclaimAttempts = 0;
    }
    if (Date.now() >= deadlineMs) {
      if (options.isJson !== true) {
        console.error(`⚠️ Timed out waiting for validation lock (${options.classification.label}); proceeding fail-open.`);
      }
      return { done: true, value: null };
    }
    if (!loggedWait && options.isJson !== true) {
      loggedWait = true;
      logWarn(`⏳ Waiting for active ${options.classification.kind} validation lock in ${sanitizeBannerToken(normalizedDir)}...`);
    }
    await new Promise((r) => setTimeout(r, Math.min(150 + Math.random() * 150, Math.max(1, deadlineMs - Date.now()))));
    if (Date.now() < deadlineMs) return { done: false };
    if (options.isJson !== true) {
      console.error(`⚠️ Timed out waiting for validation lock (${options.classification.label}); proceeding fail-open.`);
    }
    return { done: true, value: null };
  });
}
