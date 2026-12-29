import Database from 'better-sqlite3'
import * as path from 'node:path'
import * as fs from 'node:fs'
import * as os from 'node:os'
import { parseArgs } from 'node:util'

function isRecordObj(val: unknown): val is Record<string, unknown> {
    return typeof val === 'object' && val !== null && !Array.isArray(val)
}

function readBoundedRegularConfigFile(filePath: string, maxBytes = 5 * 1024 * 1024): string | null {
    let st: fs.Stats
    try {
        st = fs.lstatSync(filePath)
    } catch (err: unknown) {
        if (typeof err === 'object' && err !== null && 'code' in err && err.code === 'ENOENT') {
            return null
        }
        throw err
    }
    if (st.isSymbolicLink() || !st.isFile() || st.size > maxBytes) {
        return null
    }
    return fs.readFileSync(filePath, 'utf-8')
}

// [BOUNDARY] Resolution precedence: MEMORY_JOURNAL_DB_PATH > DB_PATH > config dbPath (relative to config dir) > ./data/mj-production.db > global default database path.
function getDatabasePath(): string {
    const rawPrimary = process.env['MEMORY_JOURNAL_DB_PATH']?.trim()
    const rawLegacy = process.env['DB_PATH']?.trim()
    const envDbPath = rawPrimary && rawPrimary !== '' ? rawPrimary : rawLegacy && rawLegacy !== '' ? rawLegacy : undefined
    if (envDbPath) {
        return path.resolve(envDbPath)
    }
    try {
        const cfgOverride = process.env['MEMORY_JOURNAL_CONFIG']?.trim()
        const cfgPath =
            cfgOverride && cfgOverride !== ''
                ? path.resolve(cfgOverride)
                : path.resolve(os.homedir(), '.gemini', 'config', 'memory-journal.config.json')
        const rawCfg = readBoundedRegularConfigFile(cfgPath)
        if (rawCfg !== null) {
            const parsed: unknown = JSON.parse(rawCfg)
            if (isRecordObj(parsed) && typeof parsed['dbPath'] === 'string' && parsed['dbPath'].trim() !== '') {
                const resolvedCfgDb = path.resolve(path.dirname(cfgPath), parsed['dbPath'].trim())
                if (fs.existsSync(resolvedCfgDb)) return resolvedCfgDb
            }
        }
    } catch (err) {
        console.warn(
            'Warning: Failed to read server config for database path:',
            stripScriptControlChars(err instanceof Error ? err.message : String(err))
        )
    }
    const defaultProdPath = path.resolve(process.cwd(), 'data', 'mj-production.db')
    if (fs.existsSync(defaultProdPath)) {
        return defaultProdPath
    }
    const globalPath = path.resolve(os.homedir(), '.gemini', 'antigravity', 'memory-journal.db')
    if (fs.existsSync(globalPath)) {
        return globalPath
    }
    return defaultProdPath
}

function resolveEncryptionKey(): string | undefined {
    const envKey = process.env['MJ_DB_ENCRYPTION_KEY'] || process.env['DB_ENCRYPTION_KEY']
    if (envKey) return envKey
    try {
        const configPath = path.resolve(os.homedir(), '.gemini', 'config', 'mcp_config.json')
        const rawMcpCfg = readBoundedRegularConfigFile(configPath)
        if (rawMcpCfg !== null) {
            const mcpConfig: unknown = JSON.parse(rawMcpCfg)
            const servers = isRecordObj(mcpConfig) ? mcpConfig['mcpServers'] : undefined
            const mj = isRecordObj(servers) ? servers['memory-journal-mcp'] : undefined
            const env = isRecordObj(mj) ? mj['env'] : undefined
            return isRecordObj(env) && typeof env['DB_ENCRYPTION_KEY'] === 'string'
                ? env['DB_ENCRYPTION_KEY']
                : undefined
        }
    } catch (err) {
        console.warn(
            'Warning: Failed to read mcp_config.json fallback:',
            sanitizeScriptError(err)
        )
    }
    return undefined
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

// [BOUNDARY] Rejects missing/symlink/non-regular DB files, validates hex keys, and sets trusted_schema = OFF.
// [SIDE-EFFECT] Closes the handle and calls process.exit(1) on failure with redacted key diagnostics.
function openReadonlyDatabase(dbPath: string, rawKey: string | undefined): Database.Database {
    let db: Database.Database | undefined
    try {
        const st = fs.lstatSync(dbPath, { throwIfNoEntry: false })
        if (st === undefined || st.isSymbolicLink() || !st.isFile()) {
            throw new Error(`Refusing to open missing, symlink, or non-regular database: ${dbPath}`)
        }
        db = new Database(dbPath, { readonly: true, fileMustExist: true })
        if (rawKey) {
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
        return db
    } catch (err) {
        if (db?.open) {
            db.close()
        }
        console.error(`❌ Could not open database at '${stripScriptControlChars(dbPath)}': ${sanitizeScriptError(err, rawKey)}`)
        process.exit(1)
    }
}

function parseCliStrictFlag(argv: string[]): boolean {
    try {
        const parsed = parseArgs({
            args: argv,
            options: { strict: { type: 'boolean', default: false } },
            strict: true,
            allowPositionals: false,
        })
        return parsed.values.strict === true
    } catch (err: unknown) {
        console.error(
            `❌ Invalid arguments: ${stripScriptControlChars(err instanceof Error ? err.message : String(err))}. Usage: check-unassigned-entries [--strict]`
        )
        process.exit(1)
    }
}

function checkUnassignedEntries(): void {
    const isStrict = parseCliStrictFlag(process.argv.slice(2)) || process.env['CI'] === 'true'
    const dbPath = getDatabasePath()
    if (fs.lstatSync(dbPath, { throwIfNoEntry: false }) === undefined) {
        const message = `Database file not found at '${stripScriptControlChars(dbPath)}', skipping workspace isolation check.`
        if (isStrict || Boolean(process.env['MJ_DB_ENCRYPTION_KEY']) || Boolean(process.env['DB_ENCRYPTION_KEY'])) {
            console.error(message)
            process.exit(1)
        }
        console.log(`ℹ️ ${message}`)
        return
    }
    const rawKey = resolveEncryptionKey()
    const db = openReadonlyDatabase(dbPath, rawKey)

    try {
        const tableCheck = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='memory_journal'").get()
        if (!tableCheck) {
            console.log("ℹ️ Table 'memory_journal' does not exist yet. Skipping check.")
            return
        }

        const rawRows: unknown = db.prepare(`
            SELECT id, entry_type, workspace_id, project_number, timestamp 
            FROM memory_journal 
            WHERE deleted_at IS NULL
              AND (
                   workspace_id = 'default' 
                   OR workspace_id IS NULL 
                   OR TRIM(workspace_id) = '' 
                   OR project_number <= 0 
                   OR project_number IS NULL
              )
        `).all()
        const rows = Array.isArray(rawRows) ? rawRows.filter(isRecordObj) : []

        if (rows.length > 0) {
            console.error(`\n❌ Workspace Isolation Validation Failed!`)
            console.error(`Found ${rows.length} unassigned or 'default' workspace entries in database '${stripScriptControlChars(dbPath)}':\n`)
            for (const row of rows) {
                const rowId = typeof row['id'] === 'number' || typeof row['id'] === 'string' ? String(row['id']) : '?'
                const rowType = typeof row['entry_type'] === 'string' ? row['entry_type'] : '?'
                const rowWs = typeof row['workspace_id'] === 'string' ? row['workspace_id'] : ''
                const rowProj = typeof row['project_number'] === 'number' ? String(row['project_number']) : 'null'
                const rowTs = typeof row['timestamp'] === 'string' ? row['timestamp'] : '?'
                console.error(
                    `- Entry #${rowId}: [Type: ${stripScriptControlChars(rowType)}, Workspace: '${stripScriptControlChars(rowWs)}', Project: #${rowProj}] (${stripScriptControlChars(rowTs)})`
                )
            }
            console.error(`\n💡 All journal entries must be explicitly bound to a valid workspace and project number. Read resource memory://agent-context/{repo} to retrieve your project number.`)
            process.exitCode = 1
            return
        }

        console.log(`✅ Workspace Isolation Check Passed: 0 unassigned or 'default' workspace entries found.`)
    } catch (err) {
        const msg = sanitizeScriptError(err, rawKey)
        const isLikelyEncrypted = /not a database|encrypted/i.test(msg)
        if (isStrict || Boolean(rawKey) || !isLikelyEncrypted) {
            console.error(`❌ Unassigned entry check failed on '${stripScriptControlChars(dbPath)}': ${msg}`)
            process.exitCode = 1
            return
        }
        console.log(`ℹ️ Unassigned entry check skipped (database encrypted without key): ${msg}`)
    } finally {
        if (db.open) {
            db.close()
        }
    }
}

checkUnassignedEntries()
