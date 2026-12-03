import type { Database } from 'better-sqlite3'
import type { Migration } from './migration.js'

/**
 * [INTENT] Drop legacy non-partial `idx_memory_journal_workspace` so workspace-scoped queries
 * consistently use partial covering indexes (`idx_memory_journal_ws_recent` and
 * `idx_memory_journal_ws_proj_recent` with `WHERE deleted_at IS NULL`) without extra
 * table lookups or write amplification across redundant single-column indexes.
 * [INVARIANT] Soft-deleted queries continue using `idx_memory_journal_deleted` and
 * `idx_memory_journal_recent`.
 */
export const Migration025PruneWorkspaceSingleIndex: Migration = {
    version: 25,
    name: '025-prune-workspace-single-index',
    up(db: Database): void {
        db.exec(`DROP INDEX IF EXISTS idx_memory_journal_workspace;`)
        db.pragma('optimize')
    },
}
