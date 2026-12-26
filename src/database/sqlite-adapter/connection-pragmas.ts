import type { Database } from 'better-sqlite3'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { logger } from '../../utils/logger.js'
import { hasSqlCipherKey } from './sqlcipher-key.js'

import { isMissingTableError } from './schema-errors.js'

const DDL_RE = /\b(?:DROP|ALTER|CREATE)\b/i

export interface FtsRebuildPlan {
    content: boolean
    trigram: boolean
    reason: string
}

function readFtsDocsizeCount(db: Database, table: 'fts_content_docsize' | 'fts_trigram_docsize'): number | null {
    try {
        return db.prepare<unknown[], { c: number }>(`SELECT COUNT(*) as c FROM ${table}`).get()?.c ?? 0
    } catch (err) {
        if (!isMissingTableError(err)) {
            logger.warning(`FTS docsize count failed for ${table}; skipping rebuild`, {
                module: 'NativeConnectionManager',
                error: err instanceof Error ? err.message : String(err),
            })
        }
        return null
    }
}

/** Detect whether `fts_content` or `fts_trigram` has drifted from live `memory_journal` rows. */
export function detectFtsRebuildReason(db: Database): FtsRebuildPlan | null {
    const contentCount = readFtsDocsizeCount(db, 'fts_content_docsize')
    const trigramCount = readFtsDocsizeCount(db, 'fts_trigram_docsize')
    if (contentCount === null && trigramCount === null) return null

    const entryCount =
        db.prepare<unknown[], { c: number }>('SELECT COUNT(*) as c FROM memory_journal WHERE deleted_at IS NULL').get()
            ?.c ?? 0

    const reasons: string[] = []
    const needContent = contentCount !== null && contentCount !== entryCount
    if (needContent) {
        reasons.push(contentCount === 0 && entryCount > 0 ? 'fts5:populated' : 'fts5:drift-rebuilt')
    }
    const needTrigram = trigramCount !== null && trigramCount !== entryCount
    if (needTrigram) {
        reasons.push(trigramCount === 0 && entryCount > 0 ? 'fts_trigram:populated' : 'fts_trigram:drift-rebuilt')
    }
    if (!needContent && !needTrigram) return null
    return { content: needContent, trigram: needTrigram, reason: reasons.join(',') }
}

/** Apply standard SQLite safety and performance PRAGMAs to a native connection. */
export function applyNativePragmas(db: Database): void {
    // [INVARIANT]: trusted_schema = OFF runs first; busy_timeout must precede journal_mode = WAL so WAL lock acquisition honors timeout.
    db.pragma('trusted_schema = OFF')
    db.pragma('busy_timeout = 5000')
    db.pragma('journal_mode = WAL')
    db.pragma('synchronous = NORMAL')
    db.pragma('foreign_keys = ON')
    db.pragma('temp_store = MEMORY')
    db.pragma('cache_size = -64000')
    // [INVARIANT] Skip mmap_size when SQLCipher is active: SQLite mmap bypasses page-level cipher hooks.
    if (!hasSqlCipherKey()) {
        db.pragma('mmap_size = 268435456')
    }
}

/** Populate SQLite planner statistics after schema migrations on connection open. */
export function runOptimizeAfterMigrations(db: Database): void {
    try {
        // [INTENT] 0x10002 (check-all-tables + analyze) forces immediate ANALYZE on unanalyzed tables where bare optimize is a no-op.
        db.pragma('optimize = 0x10002')
    } catch (err: unknown) {
        logger.debug('Post-migration PRAGMA optimize skipped', {
            module: 'NativeConnectionManager',
            error: err instanceof Error ? err.message : String(err),
        })
    }
}

/**
 * [SIDE-EFFECT] Wraps `db.prepare` and `db.exec` in place with a 256-entry LRU statement cache.
 * [INVARIANT] Any `DROP|ALTER|CREATE` statement clears the cache and bypasses insertion.
 */
export function installStatementCache(db: Database): void {
    if (typeof db.prepare !== 'function') return
    const rawPrepare = db.prepare.bind(db)
    const stmtCache = new Map<string, ReturnType<Database['prepare']>>()
    const MAX_CACHE_SIZE = 256

    db.prepare = new Proxy(rawPrepare, {
        apply(target, _thisArg: unknown, argArray: unknown[]): ReturnType<Database['prepare']> {
            const source = argArray[0]
            if (typeof source !== 'string') {
                throw new TypeError('Expected first argument to be a string')
            }
            const cached = stmtCache.get(source)
            if (cached !== undefined) {
                stmtCache.delete(source)
                stmtCache.set(source, cached)
                return cached
            }
            if (DDL_RE.test(source)) {
                stmtCache.clear()
                return target(source)
            }
            const stmt = target(source)
            if (stmtCache.size >= MAX_CACHE_SIZE) {
                const oldestKey = stmtCache.keys().next().value
                if (oldestKey !== undefined) {
                    stmtCache.delete(oldestKey)
                }
            }
            stmtCache.set(source, stmt)
            return stmt
        },
    })

    if (typeof db.exec === 'function') {
        const rawExec = db.exec.bind(db)
        db.exec = (source: string) => {
            if (DDL_RE.test(source)) {
                stmtCache.clear()
            }
            return rawExec(source)
        }
    }
}

function resolvePackageVecFallbackPath(): string {
    let dir = import.meta.dirname
    for (let depth = 0; depth < 5; depth++) {
        if (fs.existsSync(path.join(dir, 'package.json'))) {
            return path.resolve(dir, 'vec0')
        }
        const parent = path.dirname(dir)
        if (parent === dir) break
        dir = parent
    }
    return path.resolve(import.meta.dirname, '..', '..', '..', 'vec0')
}

/**
 * Load the sqlite-vec extension (npm package first, compiled fallback second).
 * Returns false when close() was called during the async load, so initialization must abort.
 */
export async function loadVecExtensionOnDb(
    db: Database,
    isStillOpen: () => boolean
): Promise<boolean> {
    try {
        const sqliteVec = await import('sqlite-vec')
        if (!isStillOpen()) {
            logger.info('Database closed during initialization, aborting', {
                module: 'NativeConnectionManager',
            })
            return false
        }
        sqliteVec.load(db)
        logger.info('sqlite-vec extension loaded via npm package', {
            module: 'NativeConnectionManager',
        })
    } catch (npmLoadError) {
        logger.warning('sqlite-vec npm package failed to load; trying compiled fallback', {
            module: 'NativeConnectionManager',
            error: String(npmLoadError),
        })
        // [BOUNDARY] Resolve compiled fallback relative to the package root, never process.cwd().
        if (!isStillOpen()) {
            return false
        }
        const fallbackPath = resolvePackageVecFallbackPath()
        try {
            db.loadExtension(fallbackPath)
        } catch (fallbackError) {
            throw new Error(
                `sqlite-vec failed to load via npm (${String(npmLoadError)}) and via fallback ${fallbackPath} (${String(fallbackError)})`,
                { cause: fallbackError }
            )
        }
        logger.info('sqlite-vec extension loaded via compiled fallback', {
            module: 'NativeConnectionManager',
            path: fallbackPath,
        })
    }
    return true
}

/** Best-effort passive WAL checkpoint for explicit flushes while readers may be active. */
export function runPassiveCheckpoint(db: Database): void {
    try {
        db.pragma('wal_checkpoint(PASSIVE)')
    } catch (err: unknown) {
        logger.debug('Passive WAL checkpoint deferred while readers hold WAL', {
            module: 'NativeConnectionManager',
            error: err instanceof Error ? err.message : String(err),
        })
    }
}

/** Run `PRAGMA optimize` and best-effort `wal_checkpoint(TRUNCATE)` before closing `db` (backups fail closed via `assertWalCheckpointComplete`). */
export function runOptimizeAndCheckpointBeforeClose(db: Database): void {
    try {
        db.pragma('optimize')
    } catch (err: unknown) {
        logger.debug('PRAGMA optimize skipped on close', {
            module: 'NativeConnectionManager',
            error: err instanceof Error ? err.message : String(err),
        })
    }
    try {
        const rows: unknown = db.pragma('wal_checkpoint(TRUNCATE)')
        const first: unknown = Array.isArray(rows) ? rows[0] : undefined
        const busy =
            typeof first === 'object' && first !== null && 'busy' in first && typeof first.busy === 'number'
                ? first.busy
                : 0
        if (busy !== 0) {
            logger.warning('WAL truncate checkpoint remained busy on close', {
                module: 'NativeConnectionManager',
                busy,
            })
        }
    } catch (err: unknown) {
        logger.debug('WAL truncate checkpoint skipped on close', {
            module: 'NativeConnectionManager',
            error: err instanceof Error ? err.message : String(err),
        })
    }
}
