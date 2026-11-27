import type { Database } from 'better-sqlite3'
import type { Migration } from './migration.js'

/**
 * [INTENT] Add partial covering indexes for conditional briefing pivot signals:
 * - `idx_relationships_blocked_by` eliminates full `relationships` scans when querying unresolved `blocked_by` edges.
 * - `idx_entry_anchors_stale` eliminates full `entry_anchors` scans when summarizing persisted `status = 'stale'` anchors.
 * [INVARIANT] Safe when target tables/columns are absent on partial retrofit schemas.
 */
export const Migration028AddBriefingSignalIndexes: Migration = {
    version: 28,
    name: '028-add-briefing-signal-indexes',
    up(db: Database): void {
        const relExists = db
            .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'relationships'`)
            .get()
        if (relExists !== undefined) {
            const relCols = new Set(
                db
                    .prepare<unknown[], { name: string }>(`PRAGMA table_info(relationships)`)
                    .all()
                    .map((r) => r.name.toLowerCase())
            )
            if (
                relCols.has('relationship_type') &&
                relCols.has('created_at') &&
                relCols.has('id') &&
                relCols.has('from_entry_id') &&
                relCols.has('to_entry_id')
            ) {
                db.exec(`
                    CREATE INDEX IF NOT EXISTS idx_relationships_blocked_by
                        ON relationships(created_at DESC, id DESC, from_entry_id, to_entry_id)
                        WHERE relationship_type = 'blocked_by';
                `)
            }
        }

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
                    CREATE INDEX IF NOT EXISTS idx_entry_anchors_stale
                        ON entry_anchors(entry_id DESC)
                        WHERE status = 'stale';
                `)
            }
        }

        db.pragma('optimize')
    },
}
