import type { Database } from 'better-sqlite3'
import { type Migration, addColumnIfNotExists } from './migration.js'

/**
 * [INTENT] Adds `memory_journal.author` for team attribution.
 * [INVARIANT] Team-only migration skipped on personal DBs via `TEAM_ONLY_MIGRATION_VERSIONS` in `migration-manager.ts`.
 */
export const Migration007AddTeamAuthor: Migration = {
    version: 7,
    name: '007-add-team-author',
    up(db: Database): void {
        addColumnIfNotExists(db, 'memory_journal', 'author TEXT', 'author')
    },
}
