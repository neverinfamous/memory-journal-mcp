import type { Database } from 'better-sqlite3'
import type { Migration } from './migration.js'

/**
 * [INTENT] Add the event-sourced `STRICT` `audit_runs` ledger for Git-anchored
 * dynamic trust scoring (`record_audit_run`, `get_audit_trust`, `list_audit_runs`,
 * and session briefing `Assurance`).
 * [INVARIANT] Zero SQL function calls inside `CHECK (...)` or `DEFAULT (...)` so
 * `backup-ddl-validators.ts` (`UNSAFE_EXPR_FUNC_RE`) validates incoming backups cleanly.
 */
export const Migration036AddAuditRuns: Migration = {
    version: 36,
    name: '036-add-audit-runs',
    up(db: Database): void {
        db.exec(`
            CREATE TABLE IF NOT EXISTS audit_runs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                workspace_id TEXT NOT NULL,
                project_number INTEGER,
                audit_kind TEXT NOT NULL,
                tier TEXT NOT NULL CHECK (tier IN ('core', 'supplementary', 'domain')),
                scope_paths_json TEXT NOT NULL,
                head_sha TEXT NOT NULL,
                pass_count INTEGER NOT NULL CHECK (pass_count >= 1),
                outcome TEXT NOT NULL CHECK (outcome IN ('converged', 'passed', 'findings_open')),
                open_critical INTEGER NOT NULL DEFAULT 0 CHECK (open_critical >= 0),
                open_high INTEGER NOT NULL DEFAULT 0 CHECK (open_high >= 0),
                open_moderate INTEGER NOT NULL DEFAULT 0 CHECK (open_moderate >= 0),
                open_low INTEGER NOT NULL DEFAULT 0 CHECK (open_low >= 0),
                fixed_counts_json TEXT,
                entry_id INTEGER REFERENCES memory_journal(id) ON DELETE SET NULL,
                audited_at TEXT NOT NULL
            ) STRICT;

            CREATE INDEX IF NOT EXISTS idx_audit_runs_ws_kind_at
                ON audit_runs(workspace_id, audit_kind, audited_at DESC, id DESC);

            CREATE INDEX IF NOT EXISTS idx_audit_runs_ws_at
                ON audit_runs(workspace_id, audited_at DESC, id DESC);
        `)
    },
}
