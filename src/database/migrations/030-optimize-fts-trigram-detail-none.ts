import type { Database } from 'better-sqlite3'
import type { Migration } from './migration.js'

const TRIGRAM_DETAIL_NONE_SQL = `
    DROP TRIGGER IF EXISTS fts_trigram_ai;
    DROP TRIGGER IF EXISTS fts_trigram_au;
    DROP TRIGGER IF EXISTS fts_trigram_ad;
    DROP TRIGGER IF EXISTS fts_trigram_soft_delete;
    DROP TRIGGER IF EXISTS fts_trigram_restore;

    DROP TABLE IF EXISTS fts_trigram;

    CREATE VIRTUAL TABLE fts_trigram USING fts5(
        content,
        content=memory_journal,
        content_rowid=id,
        tokenize='trigram',
        detail=none
    );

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

    -- [SIDE-EFFECT] Atomic live-row repopulation inside Migration 030's .immediate() tx.
    INSERT INTO fts_trigram(rowid, content)
        SELECT id, content FROM memory_journal WHERE deleted_at IS NULL;
`

/**
 * [INTENT] Rebuild `fts_trigram` with `detail=none` to shrink the trigram index ~8.6x while
 * preserving native BM25 ranking (`INDEX 32:L0` via unescaped `fts.content LIKE ?`) and all
 * 5 pure canonical soft-delete-safe triggers.
 * [INVARIANT] Runs inside MigrationManager's `.immediate()` transaction; never mutates
 * Migration 029 retroactively.
 */
export const Migration030OptimizeFtsTrigramDetailNone: Migration = {
    version: 30,
    name: '030-optimize-fts-trigram-detail-none',
    up(db: Database): void {
        const journalExists = db
            .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memory_journal'`)
            .get()
        if (journalExists === undefined) return

        db.exec(TRIGRAM_DETAIL_NONE_SQL)
        db.pragma('optimize')
    },
}
