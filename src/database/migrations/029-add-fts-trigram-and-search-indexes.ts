import type { Database } from 'better-sqlite3'
import type { Migration } from './migration.js'

const TRIGRAM_AND_TRIGGERS_SQL = `
    CREATE VIRTUAL TABLE IF NOT EXISTS fts_trigram USING fts5(
        content,
        content=memory_journal,
        content_rowid=id,
        tokenize='trigram'
    );

    DROP TRIGGER IF EXISTS fts_trigram_ai;
    DROP TRIGGER IF EXISTS fts_trigram_au;
    DROP TRIGGER IF EXISTS fts_trigram_ad;
    DROP TRIGGER IF EXISTS fts_trigram_soft_delete;
    DROP TRIGGER IF EXISTS fts_trigram_restore;

    CREATE TRIGGER fts_trigram_ai AFTER INSERT ON memory_journal
    WHEN new.deleted_at IS NULL
    BEGIN
        INSERT INTO fts_trigram(rowid, content) VALUES (new.id, new.content);
    END;

    CREATE TRIGGER fts_trigram_au AFTER UPDATE OF content ON memory_journal
    WHEN old.deleted_at IS NULL AND new.deleted_at IS NULL
    BEGIN
        INSERT INTO fts_trigram(fts_trigram, rowid, content) VALUES ('delete', old.id, old.content);
        INSERT INTO fts_trigram(rowid, content) VALUES (new.id, new.content);
    END;

    CREATE TRIGGER fts_trigram_ad AFTER DELETE ON memory_journal
    WHEN old.deleted_at IS NULL
    BEGIN
        INSERT INTO fts_trigram(fts_trigram, rowid, content) VALUES ('delete', old.id, old.content);
    END;

    CREATE TRIGGER fts_trigram_soft_delete AFTER UPDATE OF deleted_at ON memory_journal
    WHEN new.deleted_at IS NOT NULL AND old.deleted_at IS NULL
    BEGIN
        INSERT INTO fts_trigram(fts_trigram, rowid, content) VALUES ('delete', old.id, old.content);
    END;

    CREATE TRIGGER fts_trigram_restore AFTER UPDATE OF deleted_at ON memory_journal
    WHEN new.deleted_at IS NULL AND old.deleted_at IS NOT NULL
    BEGIN
        INSERT INTO fts_trigram(rowid, content) VALUES (new.id, new.content);
    END;

    -- [SIDE-EFFECT] One-time atomic live-row population inside Migration 029's .immediate() tx.
    INSERT INTO fts_trigram(fts_trigram) VALUES ('delete-all');
    INSERT INTO fts_trigram(rowid, content)
        SELECT id, content FROM memory_journal WHERE deleted_at IS NULL;
`

function getColumnNames(db: Database, table: 'memory_journal' | 'entry_anchors'): Set<string> {
    return new Set(
        db
            .prepare<unknown[], { name: string }>(`PRAGMA table_info(${table})`)
            .all()
            .map((r) => r.name.toLowerCase())
    )
}

function applyJournalTrigramAndValidationIndex(db: Database): void {
    const journalExists = db
        .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memory_journal'`)
        .get()
    if (journalExists === undefined) return

    db.exec(TRIGRAM_AND_TRIGGERS_SQL)

    const journalCols = getColumnNames(db, 'memory_journal')
    if (
        journalCols.has('workspace_id') &&
        journalCols.has('validation_status') &&
        journalCols.has('timestamp') &&
        journalCols.has('id') &&
        journalCols.has('deleted_at')
    ) {
        db.exec(`
            CREATE INDEX IF NOT EXISTS idx_memory_journal_ws_validation
                ON memory_journal(workspace_id, validation_status, timestamp DESC, id DESC)
                WHERE deleted_at IS NULL AND validation_status != 'none';
        `)
    }
}

function applyCoveringAnchorIndexes(db: Database): void {
    const anchorExists = db
        .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'entry_anchors'`)
        .get()
    if (anchorExists === undefined) return

    const anchorCols = getColumnNames(db, 'entry_anchors')
    if (anchorCols.has('anchor_path') && anchorCols.has('entry_id') && anchorCols.has('status')) {
        db.exec(`
            DROP INDEX IF EXISTS idx_entry_anchors_anchor_path;
            CREATE INDEX IF NOT EXISTS idx_entry_anchors_path_entry
                ON entry_anchors(anchor_path, entry_id);

            DROP INDEX IF EXISTS idx_entry_anchors_entry_id;
            CREATE INDEX IF NOT EXISTS idx_entry_anchors_entry_status_path
                ON entry_anchors(entry_id, status, anchor_path);
        `)
    }
}

/**
 * [INTENT] Add external-content FTS5 trigram virtual table (`fts_trigram`) with 5 canonical
 * soft-delete-safe triggers, covering anchor indexes, and a partial validation-status index.
 * [INVARIANT] `fts_trigram` holds live rows (`deleted_at IS NULL`) populated atomically inside
 * Migration 029's `.immediate()` transaction; all partial-index `WHERE` clauses are function-free.
 */
export const Migration029AddFtsTrigramAndSearchIndexes: Migration = {
    version: 29,
    name: '029-add-fts-trigram-and-search-indexes',
    up(db: Database): void {
        applyJournalTrigramAndValidationIndex(db)
        applyCoveringAnchorIndexes(db)
        db.pragma('optimize')
    },
}
