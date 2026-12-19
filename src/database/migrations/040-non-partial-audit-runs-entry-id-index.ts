import type { Database } from 'better-sqlite3'
import type { Migration } from './migration.js'

/**
 * [INTENT] Replace the partial `idx_audit_runs_entry_id` index (`WHERE entry_id IS NOT NULL`)
 * from Migration 037 with a full index on `audit_runs(entry_id)` so SQLite's foreign-key
 * `ON DELETE SET NULL` enforcement uses an index seek instead of a table `Rewind` scan during
 * `memory_journal` hard deletes and retention purges.
 * [INVARIANT] Shipped Migration 037 remains immutable; index replacement lands in 040.
 */
export const Migration040NonPartialAuditRunsEntryIdIndex: Migration = {
    version: 40,
    name: '040-non-partial-audit-runs-entry-id-index',
    up(db: Database): void {
        db.exec(`
            DROP INDEX IF EXISTS idx_audit_runs_entry_id;
            CREATE INDEX IF NOT EXISTS idx_audit_runs_entry_id
                ON audit_runs(entry_id);
        `)
    },
}
