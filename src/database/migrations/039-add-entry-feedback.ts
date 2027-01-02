import type { Database } from 'better-sqlite3'
import type { Migration } from './migration.js'

/**
 * [INTENT] Add a `STRICT` per-entry recall feedback table (`entry_feedback`) so agent search
 * evaluations (`record_search_feedback`) calibrate bounded `[0.85, 1.15]` importance modifiers
 * without bloating `memory_journal` or relying on in-memory session caches.
 * [INVARIANT] Zero SQL function calls inside `CHECK`/`DEFAULT` clauses so `backup-ddl-validators.ts`
 * accepts exported backups cleanly across Personal, Team, and Test SQLite databases.
 */
export const Migration039AddEntryFeedback: Migration = {
    version: 39,
    name: '039-add-entry-feedback',
    up(db: Database): void {
        db.exec(`
            CREATE TABLE IF NOT EXISTS entry_feedback (
                entry_id INTEGER PRIMARY KEY REFERENCES memory_journal(id) ON DELETE CASCADE,
                workspace_id TEXT NOT NULL DEFAULT 'default',
                useful_count INTEGER NOT NULL DEFAULT 0 CHECK (useful_count >= 0),
                not_useful_count INTEGER NOT NULL DEFAULT 0 CHECK (not_useful_count >= 0),
                last_query_id TEXT,
                last_feedback_at TEXT NOT NULL
            ) STRICT;

            CREATE INDEX IF NOT EXISTS idx_entry_feedback_ws
                ON entry_feedback(workspace_id);
        `)
    },
}
