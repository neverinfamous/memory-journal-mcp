import type { Database } from 'better-sqlite3'
import type { Migration } from './migration.js'

/**
 * [INTENT] Rebuild `idx_relationships_created_at` with explicit `id DESC` immediately after
 * `created_at DESC` so recency queries ordering by `ORDER BY r.created_at DESC, r.id DESC`
 * (such as `getRecentGraphRelationships` / `queryCrossWorkspaceBridgePairEntries`) read directly in index order without a temp B-tree
 * sort across same-second `CURRENT_TIMESTAMP` ties, while preserving covering access for
 * `queryActiveThreads`.
 * [INVARIANT] Safe when `relationships` or `created_at` is absent on partial retrofit schemas.
 */
export const Migration026OptimizeRelationshipsCreatedAtIndex: Migration = {
    version: 26,
    name: '026-optimize-relationships-created-at-index',
    up(db: Database): void {
        const relsExists = db
            .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'relationships'`)
            .get()
        if (relsExists !== undefined) {
            const cols = new Set(
                db
                    .prepare<unknown[], { name: string }>(`PRAGMA table_info(relationships)`)
                    .all()
                    .map((r) => r.name.toLowerCase())
            )
            if (
                cols.has('created_at') &&
                cols.has('id') &&
                cols.has('from_entry_id') &&
                cols.has('to_entry_id')
            ) {
                db.exec(`
                    DROP INDEX IF EXISTS idx_relationships_created_at;
                    CREATE INDEX IF NOT EXISTS idx_relationships_created_at
                        ON relationships(created_at DESC, id DESC, from_entry_id, to_entry_id);
                `)
            }
        }
        db.pragma('optimize')
    },
}
