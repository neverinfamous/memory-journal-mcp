import type { Database } from 'better-sqlite3'
import type { Migration } from './migration.js'

/**
 * [INTENT] Drop shadowed `idx_memory_journal_active_timestamp` (strictly covered by
 * `idx_memory_journal_recent(deleted_at, timestamp DESC, id DESC)`) and rebuild
 * `idx_memory_journal_type_timestamp` with trailing `id DESC` so unscoped `entryType`
 * searches read directly in index order without a `LAST TERM` temp B-tree sort.
 * [INVARIANT] Safe when `memory_journal` or target columns are absent on partial retrofit schemas.
 */
export const Migration027OptimizeTimestampIndexes: Migration = {
    version: 27,
    name: '027-optimize-timestamp-indexes',
    up(db: Database): void {
        db.exec(`DROP INDEX IF EXISTS idx_memory_journal_active_timestamp;`)

        const mjExists = db
            .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memory_journal'`)
            .get()
        if (mjExists !== undefined) {
            const cols = new Set(
                db
                    .prepare<unknown[], { name: string }>(`PRAGMA table_info(memory_journal)`)
                    .all()
                    .map((r) => r.name.toLowerCase())
            )
            if (
                cols.has('entry_type') &&
                cols.has('timestamp') &&
                cols.has('id') &&
                cols.has('deleted_at')
            ) {
                db.exec(`
                    DROP INDEX IF EXISTS idx_memory_journal_type_timestamp;
                    CREATE INDEX IF NOT EXISTS idx_memory_journal_type_timestamp
                        ON memory_journal(entry_type, timestamp DESC, id DESC)
                        WHERE deleted_at IS NULL;
                `)
            }
        }
        db.pragma('optimize')
    },
}
