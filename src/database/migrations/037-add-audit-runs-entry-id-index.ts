import type { Database } from 'better-sqlite3'
import type { Migration } from './migration.js'

/**
 * [INTENT] Add a partial covering index on `audit_runs(entry_id)` (originally intended so deletes avoid
 * full table scans, but SQLite cannot use partial indexes for FK `ON DELETE SET NULL` enforcement; superseded by Migration 040).
 * [INVARIANT] Shipped Migration 036 remains immutable; new indexes land in 037+.
 */
export const Migration037AddAuditRunsEntryIdIndex: Migration = {
    version: 37,
    name: '037-add-audit-runs-entry-id-index',
    up(db: Database): void {
        db.exec(`
            CREATE INDEX IF NOT EXISTS idx_audit_runs_entry_id
                ON audit_runs(entry_id)
                WHERE entry_id IS NOT NULL;
        `)
    },
}
