import type { Database } from 'better-sqlite3'
import type { Migration } from './migration.js'

/**
 * [INTENT] Add partial covering index `idx_entry_anchors_pending` mirroring Migration 028's
 * `idx_entry_anchors_stale` so `get_consolidation_plan`'s `anchorBacklog` probes pending anchors
 * without scanning `entry_anchors`.
 * [INVARIANT] Safe when `entry_anchors` or target columns are absent on partial retrofit schemas.
 */
export const Migration041AddEntryAnchorsPendingIndex: Migration = {
    version: 41,
    name: '041-add-entry-anchors-pending-index',
    up(db: Database): void {
        const anchorExists = db
            .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'entry_anchors'`)
            .get()
        if (anchorExists !== undefined) {
            const anchorCols = new Set(
                db
                    .prepare<unknown[], { name: string }>(`PRAGMA table_info(entry_anchors)`)
                    .all()
                    .map((r) => r.name.toLowerCase())
            )
            if (anchorCols.has('status') && anchorCols.has('entry_id')) {
                db.exec(`
                    CREATE INDEX IF NOT EXISTS idx_entry_anchors_pending
                        ON entry_anchors(entry_id DESC)
                        WHERE status = 'pending';
                `)
            }
        }

        db.pragma('optimize')
    },
}
