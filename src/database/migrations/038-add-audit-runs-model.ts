import type { Database } from 'better-sqlite3'
import { addColumnIfNotExists, type Migration } from './migration.js'

/**
 * [INTENT] Add a nullable `audit_runs.model` provenance column (`"<model>"` or `"<model> (<effort>)"`)
 * for auditability metadata without altering deterministic `0.00-1.00` trust scoring.
 * [INVARIANT] Zero SQL function calls in DDL so `backup-ddl-validators.ts` validates exported backups cleanly.
 */
export const Migration038AddAuditRunsModel: Migration = {
    version: 38,
    name: '038-add-audit-runs-model',
    up(db: Database): void {
        const tableExists = db
            .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'audit_runs'`)
            .get()
        if (tableExists === undefined) return
        addColumnIfNotExists(db, 'audit_runs', 'model TEXT', 'model')
    },
}
