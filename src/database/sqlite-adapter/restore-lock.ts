import * as fs from 'node:fs'
import * as path from 'node:path'
import { randomUUID } from 'node:crypto'
import { logger } from '../../utils/logger.js'
import { isRecord } from '../../utils/type-guards.js'

const activeInProcessLocks = new Map<string, string>()

function normalizeLockDirKey(lockDir: string): string {
    const resolved = path.resolve(lockDir)
    return process.platform === 'win32' || process.platform === 'darwin'
        ? resolved.toLowerCase()
        : resolved
}

const MAX_RESTORE_LOCK_BYTES = 4096

function readRegularLockFileNoFollow(lockFile: string): string {
    const preStat = fs.lstatSync(lockFile, { bigint: true })
    if (preStat.isSymbolicLink() || !preStat.isFile()) {
        const err = new Error('Restore lock file is not a regular file') as NodeJS.ErrnoException
        err.code = 'ELOOP'
        throw err
    }
    const fd = fs.openSync(
        lockFile,
        fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0)
    )
    try {
        const stat = fs.fstatSync(fd, { bigint: true })
        if (!stat.isFile() || stat.dev !== preStat.dev || stat.ino !== preStat.ino) {
            const err = new Error('Restore lock file is not a regular file') as NodeJS.ErrnoException
            err.code = 'ELOOP'
            throw err
        }
        if (stat.size > BigInt(MAX_RESTORE_LOCK_BYTES)) {
            throw new Error(`Restore lock file exceeds maximum allowed size (${String(MAX_RESTORE_LOCK_BYTES)} bytes)`)
        }
        const buf = Buffer.allocUnsafe(MAX_RESTORE_LOCK_BYTES + 1)
        const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0)
        if (bytesRead > MAX_RESTORE_LOCK_BYTES) {
            throw new Error(`Restore lock file exceeds maximum allowed size (${String(MAX_RESTORE_LOCK_BYTES)} bytes)`)
        }
        return buf.subarray(0, bytesRead).toString('utf-8').trim()
    } finally {
        fs.closeSync(fd)
    }
}

/** Read pid/nonce metadata from an OS restore lock file on disk, or null if absent/invalid. */
export function readDiskRestoreLockInfo(
    lockFile: string
): { pid?: number | undefined; nonce?: string | undefined } | null {
    try {
        const raw = readRegularLockFileNoFollow(lockFile)
        if (!raw) return null
        const parsed: unknown = JSON.parse(raw)
        if (isRecord(parsed)) {
            return {
                pid: typeof parsed['pid'] === 'number' ? parsed['pid'] : undefined,
                nonce: typeof parsed['nonce'] === 'string' ? parsed['nonce'] : undefined,
            }
        }
        return null
    } catch {
        return null
    }
}

export function getActiveInProcessRestoreToken(lockDir: string): string | undefined {
    return activeInProcessLocks.get(normalizeLockDirKey(lockDir))
}

export function clearActiveInProcessRestoreLock(lockDir: string, expectedToken?: string): void {
    const key = normalizeLockDirKey(lockDir)
    if (expectedToken === undefined || activeInProcessLocks.get(key) === expectedToken) {
        activeInProcessLocks.delete(key)
    }
}

function writeLockFile(lockFile: string, nonce: string): void {
    fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, timestamp: Date.now(), nonce }), {
        flag: 'wx',
        mode: 0o600,
    })
}

function hasErrorCode(err: unknown, code: string): boolean {
    return typeof err === 'object' && err !== null && 'code' in err && err.code === code
}

function toValidPid(val: unknown): number | undefined {
    return typeof val === 'number' && Number.isSafeInteger(val) && val > 0 ? val : undefined
}

/** Parse the lock file content into holding PID, timestamp, and optional nonce (supports legacy raw PID format). */
function parseLockContent(lockContent: string): {
    holdingPid: number | undefined
    lockTimestamp: number | undefined
    nonce?: string
} {
    try {
        const parsed: unknown = JSON.parse(lockContent)
        if (typeof parsed === 'number') {
            return { holdingPid: toValidPid(parsed), lockTimestamp: undefined }
        }
        if (isRecord(parsed)) {
            return {
                holdingPid: toValidPid(parsed['pid']),
                lockTimestamp: typeof parsed['timestamp'] === 'number' ? parsed['timestamp'] : undefined,
                ...(typeof parsed['nonce'] === 'string' ? { nonce: parsed['nonce'] } : {}),
            }
        }
        return { holdingPid: undefined, lockTimestamp: undefined }
    } catch {
        // Legacy raw PID string format fallback
        const trimmed = lockContent.trim()
        const pid = /^[1-9]\d*$/.test(trimmed) ? Number(trimmed) : Number.NaN
        return { holdingPid: toValidPid(pid), lockTimestamp: undefined }
    }
}

/** Decide staleness for a lock held by a known PID. */
function isHoldingPidStale(
    holdingPid: number,
    lockDir: string,
    _runtime: unknown,
    observedNonce?: string
): boolean {
    // [INVARIANT] A live holder keeps the lock even when the timestamp is old.
    // Same-PID contention with a tracked active nonce is NOT stale and blocks concurrent in-process restores.
    if (holdingPid === process.pid) {
        const activeToken = activeInProcessLocks.get(normalizeLockDirKey(lockDir))
        if (activeToken !== undefined && observedNonce !== undefined && activeToken === observedNonce) {
            return false
        }
        logger.warning('Found stale database restore lock (current process)', {
            path: lockDir,
            module: 'SqliteAdapter',
        })
        return true
    }
    try {
        process.kill(holdingPid, 0)
    } catch (e: unknown) {
        // ESRCH means the process does not exist; EPERM proves another user's/elevated PID is alive.
        if (hasErrorCode(e, 'ESRCH')) {
            return true
        }
        if (hasErrorCode(e, 'EPERM')) {
            logger.debug('Restore lock holder PID exists under another privilege context', {
                holdingPid,
                path: lockDir,
                module: 'SqliteAdapter',
            })
            return false
        }
        logger.error('Failed to probe restore lock holder', {
            error: e instanceof Error ? e.message : String(e),
            module: 'SqliteAdapter',
        })
        throw e
    }
    return false
}

function writeLockFileGuarded(lockDir: string, lockFile: string, nonce: string): void {
    try {
        writeLockFile(lockFile, nonce)
        activeInProcessLocks.set(normalizeLockDirKey(lockDir), nonce)
    } catch (writeErr: unknown) {
        // [INVARIANT] Never delete lockDir on EEXIST: a stalled creator that lost an orphan-reclaim
        // race would otherwise wipe the winning contender's live lockDir + lock.json.
        if (hasErrorCode(writeErr, 'EEXIST')) {
            throwContendedLockError(lockDir, writeErr)
        }
        try {
            fs.rmdirSync(lockDir)
        } catch {
            // Best-effort cleanup of empty lock directory
        }
        throw writeErr
    }
}

function isOrphanedLockDir(lockDir: string): boolean {
    try {
        const stat = fs.lstatSync(lockDir)
        if (!stat.isDirectory() || stat.isSymbolicLink()) return false
        return Date.now() - stat.mtimeMs > 2000
    } catch (err: unknown) {
        logger.debug('Failed to stat restore lock directory while checking staleness', {
            module: 'RestoreLock',
            lockDir,
            error: err instanceof Error ? err.message : String(err),
        })
        return false
    }
}

interface LockRecord {
    holdingPid: number | undefined
    nonce?: string
}

interface LockStaleCheck {
    stale: boolean
    observed: LockRecord | null
}

function parseLockRecordText(raw: string): LockRecord | null {
    if (!raw) return null
    const parsed = parseLockContent(raw)
    return {
        holdingPid: parsed.holdingPid,
        ...(parsed.nonce !== undefined ? { nonce: parsed.nonce } : {}),
    }
}

function parseLockRecord(
    lockFile: string
): { ok: true; record: LockRecord | null } | { ok: false } {
    try {
        const raw = readRegularLockFileNoFollow(lockFile)
        return { ok: true, record: parseLockRecordText(raw) }
    } catch (err: unknown) {
        if (hasErrorCode(err, 'ENOENT')) return { ok: true, record: null }
        logger.warning('Failed to read moved restore lock file', {
            module: 'SqliteAdapter',
            path: lockFile,
            error: err instanceof Error ? err.message : String(err),
        })
        return { ok: false }
    }
}

function isLockStale(lockDir: string, lockFile: string, runtime: unknown): LockStaleCheck {
    try {
        const dirStat = fs.lstatSync(lockDir)
        if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
            return { stale: false, observed: null }
        }
        const lockContent = readRegularLockFileNoFollow(lockFile)
        if (!lockContent) return { stale: isOrphanedLockDir(lockDir), observed: null }
        const observed = parseLockRecordText(lockContent)
        if (observed?.holdingPid === undefined || Number.isNaN(observed.holdingPid)) {
            return { stale: false, observed }
        }
        return { stale: isHoldingPidStale(observed.holdingPid, lockDir, runtime, observed.nonce), observed }
    } catch (readErr: unknown) {
        // Only treat a missing lock.json as orphaned after a creation grace window so a contender
        // between mkdirSync(lockDir) and writeLockFile(lockFile) is never falsely reclaimed.
        if (!hasErrorCode(readErr, 'ENOENT')) return { stale: false, observed: null }
        return { stale: isOrphanedLockDir(lockDir), observed: null }
    }
}

function lockRecordChanged(expected: LockRecord | null, observed: LockRecord | null): boolean {
    if (observed === null) return expected !== null
    if (expected === null) return true
    return expected.holdingPid !== observed.holdingPid || expected.nonce !== observed.nonce
}

function throwContendedLockError(lockDir: string, cause?: unknown): never {
    throw new Error(
        `Another process is currently holding the database lock at ${lockDir}. Backup restore cannot safely proceed.`,
        cause !== undefined ? { cause } : undefined
    )
}

function isMovedLockRecordStillLive(
    lockDir: string,
    staleDir: string,
    movedObserved: LockRecord | null,
    runtime: unknown
): boolean {
    if (movedObserved === null) return !isOrphanedLockDir(staleDir)
    if (movedObserved.holdingPid === undefined || Number.isNaN(movedObserved.holdingPid)) {
        return true
    }
    return !isHoldingPidStale(movedObserved.holdingPid, lockDir, runtime, movedObserved.nonce)
}

/** Remove a stale lock directory via atomic rename, re-checking staleness before any fallback cleanup. */
function clearStaleLock(
    lockDir: string,
    lockFile: string,
    runtime: unknown,
    expected: LockRecord | null
): void {
    logger.warning('Found stale database restore lock (dead PID), atomically renaming', {
        path: lockDir,
        module: 'SqliteAdapter',
    })
    const staleDir = `${lockDir}.${randomUUID()}.stale`
    try {
        fs.renameSync(lockDir, staleDir)
        const movedLockFile = path.join(staleDir, path.basename(lockFile))
        const movedRes = parseLockRecord(movedLockFile)
        let movedStillLive = !movedRes.ok
        if (movedRes.ok && lockRecordChanged(expected, movedRes.record)) {
            try {
                movedStillLive = isMovedLockRecordStillLive(
                    lockDir,
                    staleDir,
                    movedRes.record,
                    runtime
                )
            } catch {
                movedStillLive = true
            }
        }
        if (movedStillLive) {
            try {
                fs.renameSync(staleDir, lockDir)
            } catch {
                // Best-effort restore if contender recreated lockDir
            }
            throwContendedLockError(lockDir)
        }
        try {
            fs.rmSync(staleDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 })
        } catch (err: unknown) {
            logger.debug('Failed best-effort removal of stale restore lock directory', {
                module: 'RestoreLock',
                staleDir,
                error: err instanceof Error ? err.message : String(err),
            })
        }
    } catch (renameErr) {
        if (hasErrorCode(renameErr, 'ENOENT')) return
        if (
            renameErr instanceof Error &&
            renameErr.message.startsWith('Another process is currently holding the database lock')
        ) {
            throw renameErr
        }
        const recheck = isLockStale(lockDir, lockFile, runtime)
        if (!recheck.stale || lockRecordChanged(expected, recheck.observed)) {
            throwContendedLockError(lockDir, renameErr)
        }
        try {
            const dirStat = fs.lstatSync(lockDir)
            if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
                throwContendedLockError(lockDir, renameErr)
            }
            try {
                fs.unlinkSync(lockFile)
            } catch (unlinkErr: unknown) {
                if (!hasErrorCode(unlinkErr, 'ENOENT')) throw unlinkErr
            }
            fs.rmdirSync(lockDir)
        } catch {
            throwContendedLockError(lockDir, renameErr)
        }
    }
}

function reclaimAndRetryLockDir(
    lockDir: string,
    lockFile: string,
    nonce: string,
    runtime: unknown,
    lockError: unknown
): void {
    const staleCheck = isLockStale(lockDir, lockFile, runtime)
    if (!staleCheck.stale) {
        throwContendedLockError(lockDir, lockError)
    }
    clearStaleLock(lockDir, lockFile, runtime, staleCheck.observed)
    // [INVARIANT] Retry with a non-recursive mkdir so a concurrent reclaimer loses with EEXIST
    // instead of both processes believing they own the lock.
    try {
        fs.mkdirSync(lockDir, { mode: 0o700 })
    } catch (retryError: unknown) {
        if (hasErrorCode(retryError, 'EEXIST')) {
            throwContendedLockError(lockDir, retryError)
        }
        throw retryError
    }
    writeLockFileGuarded(lockDir, lockFile, nonce)
}

/** Acquire the OS lock directory for restore, reclaiming it if the existing lock is stale. */
export function acquireRestoreLock(lockDir: string, lockFile: string, runtime: unknown): string {
    const nonce = randomUUID()
    fs.mkdirSync(path.dirname(lockDir), { recursive: true, mode: 0o700 })
    try {
        fs.mkdirSync(lockDir, { mode: 0o700 })
        writeLockFileGuarded(lockDir, lockFile, nonce)
    } catch (lockError: unknown) {
        if (!hasErrorCode(lockError, 'EEXIST')) {
            throw lockError
        }
        reclaimAndRetryLockDir(lockDir, lockFile, nonce, runtime, lockError)
    }
    return nonce
}
