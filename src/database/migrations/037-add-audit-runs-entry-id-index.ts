import type { Database } from 'better-sqlite3'
import type { Migration } from './migration.js'

/**
 * [INTENT] Add a partial covering index on `audit_runs(entry_id)` so `ON DELETE SET NULL`
 * foreign-key enforcement avoids full table scans during `memory_journal` hard deletes
 * and retention purges.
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
