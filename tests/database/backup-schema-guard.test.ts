import { describe, it, expect, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as crypto from 'node:crypto'
import BetterSqlite3 from 'better-sqlite3'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/database-adapter.js'
import { isAllowedBackupVirtualTable } from '../../src/database/sqlite-adapter/backup-ddl-validators.js'
import { assertSafeBackupSchemaPreIntegrity } from '../../src/database/sqlite-adapter/backup-schema-guard.js'

const tempDirs: string[] = []

function makeTempDir(): string {
    const dir = path.join(os.tmpdir(), `mj-backup-guard-${crypto.randomUUID()}`)
    fs.mkdirSync(dir, { recursive: true })
    tempDirs.push(dir)
    return dir
}

afterEach(() => {
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop()
        if (dir !== undefined) {
            fs.rmSync(dir, { recursive: true, force: true })
        }
    }
})

describe('Backup DDL & trigger schema guard (post-Migration 029)', () => {
    it('exports and restores a post-Migration 029 database cleanly', async () => {
        const dir = makeTempDir()
        const dbPath = path.join(dir, 'journal.db')
        const adapter = new DatabaseAdapter(dbPath)
        await adapter.initialize()
        try {
            const e1 = adapter.createEntry({
                content: 'BackupRoundTripCamelToken entry content',
                entryType: 'technical_note',
                tags: ['backup-test'],
            })
            const backup = await adapter.exportToFile('mig029-roundtrip')
            expect(backup.filename).toContain('mig029-roundtrip')

            // Mutate live DB, then restore from backup
            adapter.deleteEntry(e1.id, true)
            expect(adapter.getEntryById(e1.id)).toBeNull()

            const restored = await adapter.restoreFromFile(backup.filename)
            expect(restored.restoredFrom).toBe(backup.filename)
            expect(adapter.getEntryById(e1.id)).not.toBeNull()
            expect(adapter.searchEntries('RoundTripCamel', { limit: 5 }).entries.map((e) => e.id)).toContain(e1.id)
        } finally {
            adapter.close()
        }
    })

    it('validates fts_trigram virtual-table DDL options strictly (Migration 029 & 030 compatible)', () => {
        // Migration 029 (4-arg, pre-detail=none) and Migration 030 (5-arg, detail=none) both accepted
        expect(
            isAllowedBackupVirtualTable(
                'fts_trigram',
                `CREATE VIRTUAL TABLE fts_trigram USING fts5(content, content=memory_journal, content_rowid=id, tokenize='trigram')`
            )
        ).toBe(true)
        expect(
            isAllowedBackupVirtualTable(
                'fts_trigram',
                `CREATE VIRTUAL TABLE fts_trigram USING fts5(content, content=memory_journal, content_rowid=id, tokenize='trigram', detail=none)`
            )
        ).toBe(true)
        expect(
            isAllowedBackupVirtualTable(
                'fts_trigram',
                `CREATE VIRTUAL TABLE fts_trigram USING fts5(content, content=memory_journal, content_rowid=id, tokenize='trigram case_sensitive 0 remove_diacritics 1', detail=none)`
            )
        ).toBe(true)

        // Disallowed tokenizer or unsupported detail/extra options
        expect(
            isAllowedBackupVirtualTable(
                'fts_trigram',
                `CREATE VIRTUAL TABLE fts_trigram USING fts5(content, content=memory_journal, content_rowid=id, tokenize='porter')`
            )
        ).toBe(false)
        expect(
            isAllowedBackupVirtualTable(
                'fts_trigram',
                `CREATE VIRTUAL TABLE fts_trigram USING fts5(content, content=memory_journal, content_rowid=id, tokenize='trigram', detail=column)`
            )
        ).toBe(false)
        expect(
            isAllowedBackupVirtualTable(
                'fts_trigram',
                `CREATE VIRTUAL TABLE fts_trigram USING fts5(content, content=memory_journal, content_rowid=id, tokenize='trigram', detail=full)`
            )
        ).toBe(false)
        expect(
            isAllowedBackupVirtualTable(
                'fts_trigram',
                `CREATE VIRTUAL TABLE fts_trigram USING fts5(content, content=memory_journal, content_rowid=id, tokenize='trigram', prefix=2)`
            )
        ).toBe(false)
        expect(
            isAllowedBackupVirtualTable(
                'fts_trigram',
                `CREATE VIRTUAL TABLE fts_trigram USING fts5(content, content=memory_journal, content_rowid=id, tokenize='trigram', columnsize=0)`
            )
        ).toBe(false)
        expect(
            isAllowedBackupVirtualTable(
                'fts_trigram',
                `CREATE VIRTUAL TABLE fts_trigram USING fts5(content, content=memory_journal, content_rowid=id)`
            )
        ).toBe(false)

        // End-to-end assertSafeBackupSchemaPreIntegrity accepts both Migration 029 & 030 DDLs
        for (const ddl of [
            `CREATE VIRTUAL TABLE fts_trigram USING fts5(content, content=memory_journal, content_rowid=id, tokenize='trigram')`,
            `CREATE VIRTUAL TABLE fts_trigram USING fts5(content, content=memory_journal, content_rowid=id, tokenize='trigram', detail=none)`,
        ]) {
            const db = new BetterSqlite3(':memory:')
            try {
                db.exec(`CREATE TABLE memory_journal (id INTEGER PRIMARY KEY, content TEXT, deleted_at TEXT); ${ddl};`)
                expect(() => assertSafeBackupSchemaPreIntegrity(db)).not.toThrow()
            } finally {
                db.close()
            }
        }
    })

    it('rejects cross-bound fts_trigram triggers (fts_trigram_ai writing to fts_content)', () => {
        const db = new BetterSqlite3(':memory:')
        try {
            db.exec(`
                CREATE TABLE memory_journal (id INTEGER PRIMARY KEY, content TEXT, deleted_at TEXT);
                CREATE VIRTUAL TABLE fts_content USING fts5(content, content=memory_journal, content_rowid=id);
                CREATE VIRTUAL TABLE fts_trigram USING fts5(content, content=memory_journal, content_rowid=id, tokenize='trigram');
                CREATE TRIGGER fts_trigram_ai AFTER INSERT ON memory_journal
                WHEN new.deleted_at IS NULL
                BEGIN
                    INSERT INTO fts_content(rowid, content) VALUES (new.id, new.content);
                END;
            `)
            expect(() => assertSafeBackupSchemaPreIntegrity(db)).toThrow(/Disallowed SQLite trigger in backup: fts_trigram_ai/)
        } finally {
            db.close()
        }
    })

    it('rejects fts_trigram_ai missing WHEN new.deleted_at IS NULL guard', () => {
        const db = new BetterSqlite3(':memory:')
        try {
            db.exec(`
                CREATE TABLE memory_journal (id INTEGER PRIMARY KEY, content TEXT, deleted_at TEXT);
                CREATE VIRTUAL TABLE fts_trigram USING fts5(content, content=memory_journal, content_rowid=id, tokenize='trigram');
                CREATE TRIGGER fts_trigram_ai AFTER INSERT ON memory_journal
                BEGIN
                    INSERT INTO fts_trigram(rowid, content) VALUES (new.id, new.content);
                END;
            `)
            expect(() => assertSafeBackupSchemaPreIntegrity(db)).toThrow(/Disallowed SQLite trigger in backup: fts_trigram_ai/)
        } finally {
            db.close()
        }
    })

    it('rejects function-bearing partial-index WHERE clauses', () => {
        const db = new BetterSqlite3(':memory:')
        try {
            db.exec(`
                CREATE TABLE memory_journal (id INTEGER PRIMARY KEY, content TEXT, validation_status TEXT);
                CREATE INDEX idx_bad_partial ON memory_journal(validation_status) WHERE LOWER(validation_status) != 'none';
            `)
            expect(() => assertSafeBackupSchemaPreIntegrity(db)).toThrow(/Disallowed SQLite index predicate in backup: idx_bad_partial/)
        } finally {
            db.close()
        }
    })
})
