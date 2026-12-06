import type { Migration } from './migration.js'

const VALIDATION_RECENT_INDEX_SQL = `
    CREATE INDEX IF NOT EXISTS idx_memory_journal_validation_recent
        ON memory_journal(validation_status, timestamp DESC, id DESC)
        WHERE deleted_at IS NULL AND validation_status != 'none';
`

/**
 * [INTENT] Add partial validation_status + recency index so unscoped (`workspace_id = '*'`)
 * `validation_status` ('passed' | 'failed') queries seek `validation_status` directly instead of
 * scanning `idx_memory_journal_recent` across all `'none'` entries.
 */
export const Migration032AddValidationRecentIndex: Migration = {
    version: 32,
    name: '032-add-validation-recent-index',
    up(db) {
        db.exec(VALIDATION_RECENT_INDEX_SQL)
    },
}
