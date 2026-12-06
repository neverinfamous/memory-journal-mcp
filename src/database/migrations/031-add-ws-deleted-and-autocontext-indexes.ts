import type { Migration } from './migration.js'

const WS_DELETED_AND_AUTOCONTEXT_INDEXES_SQL = `
    CREATE INDEX IF NOT EXISTS idx_memory_journal_ws_deleted
        ON memory_journal(workspace_id, deleted_at DESC, id DESC)
        WHERE deleted_at IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_memory_journal_autocontext_id
        ON memory_journal(deleted_at, id)
        WHERE deleted_at IS NULL AND auto_context IS NOT NULL;
`

/**
 * [INTENT] Add partial workspace-scoped soft-delete index for `getDeletedEntries` (`6.8x` speedup
 * on multi-workspace DBs) and partial `auto_context` index for unscoped `workspace_id='*'`
 * commit-SHA lookups (`queryEntryIdsByCommitShas`).
 */
export const Migration031AddWsDeletedAndAutocontextIndexes: Migration = {
    version: 31,
    name: '031-add-ws-deleted-and-autocontext-indexes',
    up(db) {
        db.exec(WS_DELETED_AND_AUTOCONTEXT_INDEXES_SQL)
    },
}
