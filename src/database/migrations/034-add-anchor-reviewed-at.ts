import type { Database } from 'better-sqlite3'
import { addColumnIfNotExists, type Migration } from './migration.js'

/**
 * [INTENT] Add a nullable `entry_anchors.reviewed_at` review baseline so `check_entry_staleness`
 * counts semantic commits since `max(entry timestamp, reviewed_at)` instead of only since entry
 * creation. A `NULL` value means "never reviewed" and preserves the legacy entry-timestamp baseline,
 * so no backfill is required and existing rows keep their exact semantics.
 * [INVARIANT] Safe when `entry_anchors` is absent on partial retrofit schemas.
 */
export const Migration034AddAnchorReviewedAt: Migration = {
    version: 34,
    name: '034-add-anchor-reviewed-at',
    up(db: Database): void {
        const anchorExists = db
            .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'entry_anchors'`)
            .get()
        if (anchorExists === undefined) return
        addColumnIfNotExists(db, 'entry_anchors', 'reviewed_at TEXT', 'reviewed_at')
    },
}
