import type { Migration } from './migration.js'

const UNSCOPED_WORKFLOW_AND_SIGNIFICANT_INDEXES_SQL = `
    CREATE INDEX IF NOT EXISTS idx_memory_journal_workflow_recent
        ON memory_journal(deleted_at, timestamp DESC, id DESC)
        WHERE deleted_at IS NULL AND workflow_run_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_memory_journal_significant_recent
        ON memory_journal(deleted_at, timestamp DESC, id DESC)
        WHERE deleted_at IS NULL AND significance_type IS NOT NULL;
`

/**
 * [INTENT] Add partial unscoped (`workspace_id = '*'`) covering recency indexes for
 * `getWorkflowActionEntries` and `getSignificantEntries` so digest queries avoid sorting
 * all active rows via `idx_memory_journal_recent` when matching workflow/significant rows are sparse.
 */
export const Migration033AddUnscopedWorkflowAndSignificantIndexes: Migration = {
    version: 33,
    name: '033-add-unscoped-workflow-and-significant-indexes',
    up(db) {
        db.exec(UNSCOPED_WORKFLOW_AND_SIGNIFICANT_INDEXES_SQL)
    },
}
