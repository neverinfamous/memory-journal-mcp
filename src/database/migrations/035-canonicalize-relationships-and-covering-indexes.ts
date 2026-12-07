import type { Database } from 'better-sqlite3'
import type { Migration } from './migration.js'

/**
 * [INTENT] Canonicalize legacy non-canonical `relationships.relationship_type` rows,
 * prune self-loops and `(from_entry_id, to_entry_id, relationship_type)` duplicates
 * (preserving rows with non-null `description`, then lowest `id`), and replace single-column
 * `idx_relationships_from` / `idx_relationships_to` with covering unique/reverse indexes plus
 * a 5-column covering `idx_relationships_created_at`.
 * [INVARIANT] Runs inside the migration manager's `.immediate()` transaction and guards
 * `sqlite_master` + `PRAGMA table_info(relationships)` for partial retrofit schemas.
 */
export const Migration035CanonicalizeRelationshipsAndCoveringIndexes: Migration = {
    version: 35,
    name: '035-canonicalize-relationships-and-covering-indexes',
    up(db: Database): void {
        const relsExists = db
            .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'relationships'`)
            .get()
        if (relsExists !== undefined) {
            const cols = new Set(
                db
                    .prepare<unknown[], { name: string }>(`PRAGMA table_info(relationships)`)
                    .all()
                    .map((r) => r.name.toLowerCase())
            )
            const hasCoreCols =
                cols.has('id') &&
                cols.has('from_entry_id') &&
                cols.has('to_entry_id') &&
                cols.has('relationship_type')

            if (hasCoreCols) {
                const descOrder = cols.has('description')
                    ? 'CASE WHEN description IS NOT NULL THEN 0 ELSE 1 END, id ASC'
                    : 'id ASC'

                db.exec(`
                    DELETE FROM relationships WHERE from_entry_id = to_entry_id;

                    UPDATE relationships
                    SET relationship_type = CASE relationship_type
                        WHEN 'relates_to' THEN 'references'
                        WHEN 'related_to' THEN 'references'
                        WHEN 'duplicates' THEN 'references'
                        WHEN 'depends_on' THEN 'blocked_by'
                        WHEN 'builds_on' THEN 'evolves_from'
                        WHEN 'continues' THEN 'evolves_from'
                        WHEN 'evolves' THEN 'evolves_from'
                        WHEN 'supersedes' THEN 'evolves_from'
                        WHEN 'resolves' THEN 'resolved'
                        ELSE relationship_type
                    END
                    WHERE relationship_type IN (
                        'relates_to',
                        'related_to',
                        'duplicates',
                        'depends_on',
                        'builds_on',
                        'continues',
                        'evolves',
                        'supersedes',
                        'resolves'
                    );

                    DELETE FROM relationships
                    WHERE id IN (
                        SELECT id FROM (
                            SELECT id,
                                   ROW_NUMBER() OVER (
                                       PARTITION BY from_entry_id, to_entry_id, relationship_type
                                       ORDER BY ${descOrder}
                                   ) AS rn
                            FROM relationships
                        )
                        WHERE rn > 1
                    );

                    DROP INDEX IF EXISTS idx_relationships_from;
                    DROP INDEX IF EXISTS idx_relationships_to;

                    CREATE UNIQUE INDEX IF NOT EXISTS idx_relationships_from_to_type
                        ON relationships(from_entry_id, to_entry_id, relationship_type);
                    CREATE INDEX IF NOT EXISTS idx_relationships_to_from_type
                        ON relationships(to_entry_id, from_entry_id, relationship_type);
                `)

                if (cols.has('created_at')) {
                    db.exec(`
                        DROP INDEX IF EXISTS idx_relationships_created_at;
                        CREATE INDEX IF NOT EXISTS idx_relationships_created_at
                            ON relationships(created_at DESC, id DESC, from_entry_id, to_entry_id, relationship_type);
                    `)
                }
            }
        }
        db.pragma('optimize')
    },
}
