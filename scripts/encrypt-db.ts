import Database from 'better-sqlite3'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import { parseArgs } from 'node:util'

const { values } = parseArgs({
    options: {
        in: { type: 'string' },
        out: { type: 'string' },
    },
})

const inPath = values.in
const outPath = values.out
const key = process.env['MJ_DB_ENCRYPTION_KEY'] || process.env['DB_ENCRYPTION_KEY']

if (inPath === undefined || inPath.trim() === '' || outPath === undefined || outPath.trim() === '' || !key) {
    console.error('Usage: DB_ENCRYPTION_KEY=<secret> npm run encrypt-db -- --in <plaintext.db> --out <encrypted.db>')
    console.error('Set MJ_DB_ENCRYPTION_KEY or DB_ENCRYPTION_KEY in the environment (CLI --key flag disabled to prevent process-table exposure).')
    process.exit(1)
}
if (key.includes('\0')) {
    console.error('Invalid encryption key: NUL bytes are not allowed.')
    process.exit(1)
}

const inStat = fs.lstatSync(inPath, { throwIfNoEntry: false, bigint: true })
if (inStat === undefined) {
    console.error(`Input database not found: ${stripScriptControlChars(inPath)}`)
    process.exit(1)
}
if (inStat.isSymbolicLink() || !inStat.isFile()) {
    console.error(`Refusing symlink or non-regular input database: ${stripScriptControlChars(inPath)}`)
    process.exit(1)
}

const outStat = fs.lstatSync(outPath, { throwIfNoEntry: false })
if (outStat !== undefined) {
    console.error(`Output database already exists (or is a symlink): ${stripScriptControlChars(outPath)}`)
    process.exit(1)
}

console.log(`Encrypting ${stripScriptControlChars(inPath)} -> ${stripScriptControlChars(outPath)}...`)

const SQLITE_PLAIN_HEADER = 'SQLite format 3\u0000'

function applyKey(db: Database.Database, pragma: 'key' | 'rekey', secret: string): void {
    if (secret.startsWith("x'") || secret.startsWith("X'")) {
        if (!/^x'(?:[0-9a-fA-F]{2})+'$/i.test(secret)) {
            throw new Error("Invalid hex encryption key: expected x'<even hex digits>'")
        }
        db.pragma(`${pragma} = ${secret}`)
    } else {
        db.pragma(`${pragma} = '${secret.replace(/'/g, "''")}'`)
    }
}

function stripScriptControlChars(raw: string): string {
    // eslint-disable-next-line no-control-regex -- strip ANSI/C0/C1 controls before console output
    return raw.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, '')
}

function sanitizeScriptError(err: unknown, secret?: string): string {
    const raw = err instanceof Error ? err.message : String(err)
    let safe = raw
        .replace(/x'[0-9a-fA-F]*'/gi, "x'[REDACTED]'")
        .replace(/(pragma\s+(?:re)?key\s*=\s*)(?:"(?:[^"]|"")*"|'(?:[^']|'')*')/gi, "$1'[REDACTED]'")
    if (secret !== undefined && secret.length > 0) {
        safe = safe.replaceAll(secret, '[REDACTED]')
        const escaped = secret.replace(/'/g, "''")
        if (escaped !== secret) {
            safe = safe.replaceAll(escaped, '[REDACTED]')
        }
    }
    return stripScriptControlChars(safe)
}

const tmpPath = `${outPath}.tmp-${String(process.pid)}-${crypto.randomBytes(6).toString('hex')}`

// [BOUNDARY] Copies plaintext via O_NOFOLLOW|O_EXCL 0o600 temp file and verifies source (dev, ino) matches expectedStat to block TOCTOU swaps.
function copyPlaintextSecurely(srcPath: string, destPath: string, expectedStat: fs.BigIntStats): void {
    const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0)
    const dstFd = fs.openSync(destPath, flags, 0o600)
    let srcFd: number | undefined
    const buf = Buffer.allocUnsafe(64 * 1024)
    try {
        const srcFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0)
        srcFd = fs.openSync(srcPath, srcFlags)
        const openedStat = fs.fstatSync(srcFd, { bigint: true })
        if (!openedStat.isFile() || openedStat.dev !== expectedStat.dev || openedStat.ino !== expectedStat.ino) {
            throw new Error('Source database changed during open (TOCTOU symlink/file swap)')
        }
        for (;;) {
            const bytesRead = fs.readSync(srcFd, buf, 0, buf.length, null)
            if (bytesRead === 0) break
            let offset = 0
            while (offset < bytesRead) {
                offset += fs.writeSync(dstFd, buf, offset, bytesRead - offset)
            }
        }
    } finally {
        if (srcFd !== undefined) fs.closeSync(srcFd)
        fs.closeSync(dstFd)
    }
}

function removeIfExists(filePath: string): void {
    if (!fs.existsSync(filePath)) return
    try {
        fs.unlinkSync(filePath)
    } catch (e) {
        console.warn(`Warning: Failed to clean up temporary file ${stripScriptControlChars(filePath)}: ${sanitizeScriptError(e, key)}`)
    }
}

function isCkptBusyZero(raw: unknown): boolean {
    if (!Array.isArray(raw) || raw.length === 0) return false
    const first: unknown = raw[0]
    return typeof first === 'object' && first !== null && 'busy' in first && first.busy === 0
}

let renamedToOut = false
try {
    // [INVARIANT] Fold pending WAL frames into the main file first; copying only the .db would silently drop them.
    const source = new Database(inPath, { fileMustExist: true })
    try {
        source.pragma('trusted_schema = OFF')
        source.pragma('busy_timeout = 5000')
        const ckpt: unknown = source.pragma('wal_checkpoint(TRUNCATE)')
        if (!isCkptBusyZero(ckpt)) {
            throw new Error(
                'Source database has active WAL locks (wal_checkpoint failed or busy != 0); retry when idle.'
            )
        }
    } finally {
        source.close()
    }

    // SQLite3 Multiple Ciphers uses PRAGMA rekey for in-place encryption
    // Stage into an exclusively created temp file with 0600 mode and swap atomically only after verification.
    copyPlaintextSecurely(inPath, tmpPath, inStat)

    const db = new Database(tmpPath)
    try {
        db.pragma('trusted_schema = OFF')
        // [INVARIANT] rekey is unsupported in WAL mode; switch the copy to rollback journaling.
        db.pragma('journal_mode = DELETE')
        applyKey(db, 'rekey', key)
    } finally {
        db.close()
    }

    // Verify: the header must no longer be plaintext, and the key must open & pass integrity_check.
    const header = Buffer.alloc(16)
    const fd = fs.openSync(tmpPath, 'r')
    try {
        const bytesRead = fs.readSync(fd, header, 0, 16, 0)
        if (bytesRead !== 16) {
            throw new Error(`Encrypted output truncated: expected 16-byte header, read ${String(bytesRead)} bytes.`)
        }
    } finally {
        fs.closeSync(fd)
    }
    if (header.toString('latin1') === SQLITE_PLAIN_HEADER) {
        throw new Error('PRAGMA rekey had no effect: output still has a plaintext SQLite header (is SQLite3 Multiple Ciphers loaded?).')
    }
    const verify = new Database(tmpPath, { fileMustExist: true })
    try {
        applyKey(verify, 'key', key)
        verify.pragma('trusted_schema = OFF')
        const integrity = verify.pragma('integrity_check', { simple: true })
        if (integrity !== 'ok') {
            throw new Error(`Encrypted database integrity check failed: ${String(integrity)}`)
        }
        const fkViolations: unknown = verify.pragma('foreign_key_check')
        if (Array.isArray(fkViolations) && fkViolations.length > 0) {
            throw new Error(
                `Encrypted database foreign_key_check failed with ${String(fkViolations.length)} violation(s)`
            )
        }
    } finally {
        verify.close()
    }

    if (fs.lstatSync(outPath, { throwIfNoEntry: false }) !== undefined) {
        throw new Error(`Output file already exists at '${outPath}'. Refusing to overwrite.`)
    }
    let linked = false
    try {
        fs.linkSync(tmpPath, outPath)
        linked = true
        renamedToOut = true
    } catch (linkErr: unknown) {
        const code =
            typeof linkErr === 'object' && linkErr !== null && 'code' in linkErr && typeof linkErr.code === 'string'
                ? linkErr.code
                : undefined
        if (code === 'EEXIST') {
            throw new Error(`Output file already exists at '${outPath}'. Refusing to overwrite.`, {
                cause: linkErr,
            })
        }
        if (code !== 'EXDEV' && code !== 'EPERM' && code !== 'ENOTSUP') {
            throw linkErr
        }
        // Fallback only when hard-links are unsupported across devices/filesystems.
        if (fs.lstatSync(outPath, { throwIfNoEntry: false }) !== undefined) {
            throw new Error(`Output file already exists at '${outPath}'. Refusing to overwrite.`, {
                cause: linkErr,
            })
        }
        fs.renameSync(tmpPath, outPath)
        renamedToOut = true
    }
    if (linked) {
        try {
            fs.unlinkSync(tmpPath)
        } catch (unlinkErr) {
            console.warn(
                `⚠️ Warning: failed to remove temporary file '${stripScriptControlChars(tmpPath)}':`,
                sanitizeScriptError(unlinkErr, key)
            )
        }
    }
    try {
        fs.chmodSync(outPath, 0o600)
    } catch {
        // chmod 0600 is best-effort on Windows filesystems
    }

    console.log('✅ Database encrypted and verified successfully.')
    console.log('To use it, start the server with DB_ENCRYPTION_KEY=<your-key>')
    console.log(`and point the database configuration to ${stripScriptControlChars(outPath)}.`)
} catch (error) {
    console.error('❌ Failed to encrypt database:', sanitizeScriptError(error, key))
    removeIfExists(tmpPath)
    removeIfExists(`${tmpPath}-wal`)
    removeIfExists(`${tmpPath}-shm`)
    if (renamedToOut) {
        removeIfExists(outPath)
    }
    process.exit(1)
}
