import fs from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'

const envMjDbPath = process.env['MEMORY_JOURNAL_DB_PATH']?.trim()
const envDbPath = process.env['DB_PATH']?.trim()
const dbPath =
    (envMjDbPath !== undefined && envMjDbPath !== '' ? envMjDbPath : undefined) ??
    (envDbPath !== undefined && envDbPath !== '' ? envDbPath : undefined) ??
    path.resolve(process.cwd(), 'data/memory_journal.db')
let db: Database.Database | undefined
try {
    const dbStat = fs.lstatSync(dbPath, { throwIfNoEntry: false })
    if (dbStat === undefined || dbStat.isSymbolicLink() || !dbStat.isFile()) {
        throw new Error('Database path must be an existing regular file (symlinks are not allowed).')
    }
    db = new Database(dbPath, { readonly: true, fileMustExist: true })
    const rawKey = process.env['MJ_DB_ENCRYPTION_KEY'] || process.env['DB_ENCRYPTION_KEY']
    if (rawKey !== undefined && rawKey !== '') {
        if (rawKey.includes('\0')) {
            throw new Error('Invalid encryption key: NUL bytes are not allowed')
        }
        if (rawKey.startsWith("x'") || rawKey.startsWith("X'")) {
            if (!/^x'(?:[0-9a-fA-F]{2})+'$/i.test(rawKey)) {
                throw new Error("Invalid hex encryption key: expected x'<even hex digits>'")
            }
            db.pragma(`key = ${rawKey}`)
        } else {
            db.pragma(`key = '${rawKey.replace(/'/g, "''")}'`)
        }
    }
    db.pragma('trusted_schema = OFF')
    const entries = db
        .prepare(
            "SELECT id, session_id, entry_type, content, project_number, workspace_id, is_archived FROM memory_journal WHERE deleted_at IS NULL AND (session_id IS NULL OR session_id = '')"
        )
        .all()
    console.log(JSON.stringify(entries, null, 2))
} catch (err: unknown) {
    const rawMsg = err instanceof Error ? err.message : String(err)
    const rawKey = process.env['MJ_DB_ENCRYPTION_KEY'] || process.env['DB_ENCRYPTION_KEY']
    let safeMsg = rawMsg
        .replace(/x'[0-9a-fA-F]*'/gi, "x'[REDACTED]'")
        .replace(/(pragma\s+(?:re)?key\s*=\s*)(?:"(?:[^"]|"")*"|'(?:[^']|'')*')/gi, "$1'[REDACTED]'")
    if (rawKey !== undefined && rawKey !== '') {
        safeMsg = safeMsg.split(rawKey).join('[REDACTED]')
        const escaped = rawKey.replace(/'/g, "''")
        if (escaped !== rawKey) {
            safeMsg = safeMsg.split(escaped).join('[REDACTED]')
        }
    }
    // eslint-disable-next-line no-control-regex -- strip ANSI/C0/C1 controls before console output
    safeMsg = safeMsg.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, '')
    console.error(`Query script failed: ${safeMsg}`)
    process.exitCode = 1
} finally {
    db?.close()
}
