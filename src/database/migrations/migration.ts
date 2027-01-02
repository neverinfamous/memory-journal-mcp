import type { Database } from 'better-sqlite3'

/**
 * Interface representing a versioned database schema migration.
 */
export interface Migration {
    /**
     * Unique, strictly incrementing version number starting at 1.
     */
    readonly version: number

    /**
     * Descriptive name of the migration in kebab-case.
     */
    readonly name: string

    /**
     * Applies the migration steps to the database.
     */
    up(db: Database): void
}

/**
 * Helper to add a column idempotently.
 * [BOUNDARY] `table` and `columnDef` are interpolated into SQL and must only receive static migration literals.
 */
export function addColumnIfNotExists(db: Database, table: string, columnDef: string, columnName: string): void {
    const tableInfo = db.prepare<unknown[], { name: string }>(`PRAGMA table_info(${table})`).all()
    if (!tableInfo.some((c) => c.name.toLowerCase() === columnName.toLowerCase())) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN ${columnDef}`)
    }
}
