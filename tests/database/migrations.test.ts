import { describe, it, expect } from 'vitest'
import DatabaseAdapter from 'better-sqlite3'
import { MigrationManager } from '../../src/database/migrations/migration-manager.js'
import { Migration009AddEntryVersion } from '../../src/database/migrations/009-add-entry-version.js'
import { Migration010AddAuthorAliases } from '../../src/database/migrations/010-add-author-aliases.js'
import { Migration011AddWorkspaceId } from '../../src/database/migrations/011-add-workspace-id.js'
import { buildStaleAnchorSummarySql } from '../../src/database/sqlite-adapter/graph-pivots-signals.js'

describe('Database Migration Framework', () => {
    it('should initialize a fresh database with all migrations applied', () => {
        const db = new DatabaseAdapter(':memory:')

        // Run migrations
        MigrationManager.runMigrations(db, false)

        // Verify schema_migrations exists and is populated
        const applied = db.prepare('SELECT version, name FROM schema_migrations ORDER BY version ASC').all() as {
            version: number
            name: string
        }[]

        expect(applied.length).toBe(39) // 1 to 6, plus 8 through 19, 21 through 41 (7 and 20 are team-only)
        expect(applied[0].version).toBe(1)
        expect(applied[0].name).toBe('001-init')
        expect(applied[12].version).toBe(14)
        expect(applied[12].name).toBe('014-add-alias-workspace')
        expect(applied[13].version).toBe(15)
        expect(applied[13].name).toBe('015-alias-workspace-unique')
        expect(applied[14].name).toBe('016-fts-soft-delete-triggers')
        expect(applied[15].name).toBe('017-add-performance-indexes')
        expect(applied[16].name).toBe('018-add-project-and-prune-duplicate-indexes')
        expect(applied[17].name).toBe('019-normalize-legacy-commit-entries')
        expect(applied[18].name).toBe('021-add-entity-lookup-and-prune-alias-index')
        expect(applied[19].name).toBe('022-add-autocontext-index')
        expect(applied[20].name).toBe('023-add-project-recent-index')
        expect(applied[21].name).toBe('024-prune-legacy-journal-indexes')
        expect(applied[22].name).toBe('025-prune-workspace-single-index')
        expect(applied[23].name).toBe('026-optimize-relationships-created-at-index')
        expect(applied[24].name).toBe('027-optimize-timestamp-indexes')
        expect(applied[25].name).toBe('028-add-briefing-signal-indexes')
        expect(applied[26].name).toBe('029-add-fts-trigram-and-search-indexes')
        expect(applied[27].name).toBe('030-optimize-fts-trigram-detail-none')
        expect(applied[28].name).toBe('031-add-ws-deleted-and-autocontext-indexes')
        expect(applied[29].version).toBe(32)
        expect(applied[29].name).toBe('032-add-validation-recent-index')
        expect(applied[31].version).toBe(34)
        expect(applied[32].version).toBe(35)
        expect(applied[32].name).toBe('035-canonicalize-relationships-and-covering-indexes')
        expect(applied[33].version).toBe(36)
        expect(applied[33].name).toBe('036-add-audit-runs')
        expect(applied[34].version).toBe(37)
        expect(applied[34].name).toBe('037-add-audit-runs-entry-id-index')
        expect(applied[35].version).toBe(38)
        expect(applied[35].name).toBe('038-add-audit-runs-model')
        expect(applied[38].version).toBe(41)
        expect(applied[38].name).toBe('041-add-entry-anchors-pending-index')
        expect(applied[30].name).toBe('033-add-unscoped-workflow-and-significant-indexes')

        const indexes = db
            .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name IN ('idx_relationships_blocked_by', 'idx_entry_anchors_stale', 'idx_entry_anchors_pending', 'idx_memory_journal_ws_deleted', 'idx_memory_journal_autocontext_id', 'idx_memory_journal_validation_recent', 'idx_memory_journal_workflow_recent', 'idx_memory_journal_significant_recent')")
            .all() as { name: string }[]
        expect(indexes.map((i) => i.name).sort()).toEqual([
            'idx_entry_anchors_pending',
            'idx_entry_anchors_stale',
            'idx_memory_journal_autocontext_id',
            'idx_memory_journal_significant_recent',
            'idx_memory_journal_validation_recent',
            'idx_memory_journal_workflow_recent',
            'idx_memory_journal_ws_deleted',
            'idx_relationships_blocked_by',
        ])

        // Verify tables exist
        const tables = db
            .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('memory_journal', 'tags', 'entry_tags', 'relationships', 'entry_revisions', 'analytics_snapshots', 'author_aliases')")
            .all() as { name: string }[]
        const tableNames = tables.map((t) => t.name)
        expect(tableNames).toContain('memory_journal')
        expect(tableNames).toContain('tags')
        expect(tableNames).toContain('entry_tags')
        expect(tableNames).toContain('relationships')
        expect(tableNames).toContain('entry_revisions')
        expect(tableNames).toContain('analytics_snapshots')
        expect(tableNames).toContain('author_aliases')

        // Verify columns in memory_journal
        const tableInfo = db.prepare('PRAGMA table_info(memory_journal)').all() as { name: string }[]
        const cols = tableInfo.map((row) => row.name)
        expect(cols).toContain('id')
        expect(cols).toContain('content')
        expect(cols).toContain('significance_type')
        expect(cols).toContain('deleted_at')
        expect(cols).toContain('is_archived')
        expect(cols).toContain('project_number')
        expect(cols).toContain('version')
        expect(cols).toContain('workspace_id')
        expect(cols).not.toContain('author') // personal db should not have author
        expect(cols).not.toContain('origin_personal_id') // team-only mirror back-reference

        db.close()
    })

    it('should apply team migrations (version 7) when requested', () => {
        const db = new DatabaseAdapter(':memory:')

        // Run team migrations
        MigrationManager.applyTeamMigrations(db)

        // Verify schema_migrations contains version 7
        const applied = db.prepare('SELECT version, name FROM schema_migrations ORDER BY version ASC').all() as {
            version: number
            name: string
        }[]

        expect(applied.length).toBe(41)
        expect(applied[6].version).toBe(7)
        expect(applied[6].name).toBe('007-add-team-author')
        expect(applied[19].name).toBe('020-add-team-origin-personal-id')
        expect(applied[20].name).toBe('021-add-entity-lookup-and-prune-alias-index')
        expect(applied[21].name).toBe('022-add-autocontext-index')
        expect(applied[22].name).toBe('023-add-project-recent-index')
        expect(applied[23].name).toBe('024-prune-legacy-journal-indexes')
        expect(applied[24].name).toBe('025-prune-workspace-single-index')
        expect(applied[25].name).toBe('026-optimize-relationships-created-at-index')
        expect(applied[26].name).toBe('027-optimize-timestamp-indexes')
        expect(applied[27].name).toBe('028-add-briefing-signal-indexes')
        expect(applied[28].name).toBe('029-add-fts-trigram-and-search-indexes')
        expect(applied[29].name).toBe('030-optimize-fts-trigram-detail-none')
        expect(applied[30].name).toBe('031-add-ws-deleted-and-autocontext-indexes')
        expect(applied[31].name).toBe('032-add-validation-recent-index')

        // Verify memory_journal has author column
        const tableInfo = db.prepare('PRAGMA table_info(memory_journal)').all() as { name: string }[]
        const cols = tableInfo.map((row) => row.name)
        expect(cols).toContain('author')
        expect(cols).toContain('origin_personal_id')

        db.close()
    })

    it('Migration 009 creates version column idempotently', () => {
        const db = new DatabaseAdapter(':memory:')
        db.exec('CREATE TABLE memory_journal (id INTEGER PRIMARY KEY)')

        // Run migration on empty DB
        Migration009AddEntryVersion.up(db)
        const columns = db.pragma('table_info(memory_journal)') as { name: string }[]
        expect(columns.some(c => c.name === 'version')).toBe(true)

        // Run again
        expect(() => Migration009AddEntryVersion.up(db)).not.toThrow()
        db.close()
    })

    it('Migration 010 creates author_aliases table idempotently', () => {
        const db = new DatabaseAdapter(':memory:')

        // Run migration on empty DB
        Migration010AddAuthorAliases.up(db)
        const tables = db.pragma('table_list') as { name: string }[]
        expect(tables.some(t => t.name === 'author_aliases')).toBe(true)

        // Run again
        expect(() => Migration010AddAuthorAliases.up(db)).not.toThrow()
        db.close()
    })

    it('Migration 011 creates workspace_id column idempotently', () => {
        const db = new DatabaseAdapter(':memory:')
        db.exec('CREATE TABLE memory_journal (id INTEGER PRIMARY KEY, timestamp TEXT DEFAULT CURRENT_TIMESTAMP, deleted_at TEXT, is_archived INTEGER DEFAULT 0)')

        // Run migration on empty DB
        Migration011AddWorkspaceId.up(db)
        const columns = db.pragma('table_info(memory_journal)') as { name: string }[]
        expect(columns.some(c => c.name === 'workspace_id')).toBe(true)

        // Add some existing data
        db.exec("INSERT INTO memory_journal (id, workspace_id) VALUES (1, 'custom')")

        // Run again
        expect(() => Migration011AddWorkspaceId.up(db)).not.toThrow()
        const rows = db.prepare('SELECT workspace_id FROM memory_journal').all() as { workspace_id: string }[]
        expect(rows[0].workspace_id).toBe('custom')

        db.close()
    })

    it('should self-heal and retrofit a pre-migration-framework database', () => {
        const db = new DatabaseAdapter(':memory:')

        // 1. Manually create pre-existing database schema matching an older version
        // Let's simulate a database that had the base tables plus significance_type and auto_context (up to Version 2)
        db.exec(`
            CREATE TABLE memory_journal (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                entry_type TEXT NOT NULL,
                content TEXT NOT NULL,
                timestamp TEXT DEFAULT CURRENT_TIMESTAMP,
                is_personal INTEGER DEFAULT 1,
                significance_type TEXT,
                auto_context TEXT
            );

            CREATE TABLE tags (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT UNIQUE NOT NULL,
                usage_count INTEGER DEFAULT 0
            );
        `)

        // 2. Run MigrationManager
        // This should auto-detect memory_journal, verify columns, retrofit versions 1 and 2,
        // and then run migrations 3, 4, 5, 6 automatically!
        MigrationManager.runMigrations(db, false)

        // 3. Verify schema_migrations was retrofitted and advanced
        const applied = db.prepare('SELECT version, name FROM schema_migrations ORDER BY version ASC').all() as {
            version: number
            name: string
        }[]

        expect(applied.length).toBe(39)
        expect(applied[0].version).toBe(1)
        expect(applied[1].version).toBe(2)
        expect(applied[2].version).toBe(3) // applied in run
        expect(applied[6].version).toBe(8) // applied in run
        expect(applied[11].version).toBe(13) // applied in run
        expect(applied[12].version).toBe(14)
        expect(applied[13].version).toBe(15)

        // Verify newer tables like entry_revisions exist now
        const tables = db
            .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('entry_revisions', 'analytics_snapshots')")
            .all() as { name: string }[]
        const tableNames = tables.map((t) => t.name)
        expect(tableNames).toContain('entry_revisions')
        expect(tableNames).toContain('analytics_snapshots')

        // Verify newer columns like project_number and deleted_at exist
        const tableInfo = db.prepare('PRAGMA table_info(memory_journal)').all() as { name: string }[]
        const cols = tableInfo.map((row) => row.name)
        expect(cols).toContain('deleted_at')
        expect(cols).toContain('project_number')

        db.close()
    })

    it('should be idempotent (running migrations twice is a no-op)', () => {
        const db = new DatabaseAdapter(':memory:')

        // First run
        MigrationManager.runMigrations(db, false)
        const count1 = (db.prepare('SELECT COUNT(*) as c FROM schema_migrations').get() as { c: number }).c

        // Second run
        MigrationManager.runMigrations(db, false)
        const count2 = (db.prepare('SELECT COUNT(*) as c FROM schema_migrations').get() as {
            c: number
        }).c

        expect(count1).toBe(39)
        expect(count2).toBe(39)

        // Verify Migration 028 partial covering indexes are selected by SQLite query planner
        const blockerPlan = db
            .prepare(
                `EXPLAIN QUERY PLAN
                 SELECT r.from_entry_id, r.to_entry_id
                 FROM relationships r
                 WHERE r.relationship_type = 'blocked_by'
                 ORDER BY r.created_at DESC, r.id DESC
                 LIMIT 8`
            )
            .all() as { detail: string }[]
        expect(blockerPlan.some((p) => p.detail.includes('idx_relationships_blocked_by'))).toBe(true)

        // The production stale-anchor statement (high-signal + commit-narrative exclusion + decisions first)
        // must drive from idx_entry_anchors_stale and reach memory_journal by primary key, never by scan.
        for (const scoped of [true, false]) {
            const stalePlan = db
                .prepare(`EXPLAIN QUERY PLAN ${buildStaleAnchorSummarySql(scoped)}`)
                .all(...(scoped ? ['ws', '2026-01-01', '2026-01-01T00:00:00.000Z', 3] : ['2026-01-01', '2026-01-01T00:00:00.000Z', 3])) as { detail: string }[]
            const details = stalePlan.map((p) => p.detail)
            expect(details.some((d) => d.includes('idx_entry_anchors_stale'))).toBe(true)
            expect(details.some((d) => /SCAN (ea|entry_anchors)(?!.*idx_entry_anchors_stale)/.test(d))).toBe(false)
            expect(details.some((d) => /SCAN (m|memory_journal)\b/.test(d))).toBe(false)
        }

        db.close()
    })

    it('Migration 016 keeps FTS in sync across soft-delete, restore, and hard-delete', () => {
        const db = new DatabaseAdapter(':memory:')
        MigrationManager.runMigrations(db, false)
        const insert = db.prepare(
            "INSERT INTO memory_journal (entry_type, content) VALUES ('technical_note', ?)"
        )
        const id = Number(insert.run('zebra quokka').lastInsertRowid)
        const matches = (): number =>
            (db.prepare("SELECT COUNT(*) as c FROM fts_content WHERE fts_content MATCH 'quokka'").get() as {
                c: number
            }).c

        expect(matches()).toBe(1)
        db.prepare('UPDATE memory_journal SET deleted_at = ? WHERE id = ?').run('2026-01-01', id)
        expect(matches()).toBe(0)
        // Updating content of a soft-deleted row must not corrupt the index
        db.prepare('UPDATE memory_journal SET content = ? WHERE id = ?').run('zebra quokka wombat', id)
        db.prepare('UPDATE memory_journal SET deleted_at = NULL WHERE id = ?').run(id)
        expect(matches()).toBe(1)
        db.prepare('UPDATE memory_journal SET deleted_at = ? WHERE id = ?').run('2026-01-02', id)
        expect(() => db.prepare('DELETE FROM memory_journal WHERE id = ?').run(id)).not.toThrow()
        expect(() => db.exec("INSERT INTO fts_content(fts_content) VALUES('integrity-check')")).not.toThrow()
        expect(matches()).toBe(0)

        db.close()
    })
})
