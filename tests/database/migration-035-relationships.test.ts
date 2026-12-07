/**
 * Phase A (`P0`) Verification: Migration 035, 9-Alias Ingress Parity,
 * Atomic Idempotent `linkEntries`, and CLI `--team --auto-link` Parity.
 */

import { describe, it, expect, vi, afterEach } from 'vitest'
import SqliteDatabase from 'better-sqlite3'
import { MigrationManager } from '../../src/database/migrations/migration-manager.js'
import { Migration035CanonicalizeRelationshipsAndCoveringIndexes } from '../../src/database/migrations/035-canonicalize-relationships-and-covering-indexes.js'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { queryOpenBlockers } from '../../src/database/sqlite-adapter/graph-pivots.js'
import {
    LinkEntriesSchema,
    LinkEntriesSchemaMcp,
    UnlinkEntriesSchema,
    UnlinkEntriesSchemaMcp,
} from '../../src/handlers/tools/relationship-schemas.js'
import { CreateEntrySchema } from '../../src/handlers/tools/core/schemas.js'
import { TeamCreateEntrySchema } from '../../src/handlers/tools/team/schemas/core-search-schemas.js'
import {
    TeamLinkEntriesSchema,
    TeamUnlinkEntriesSchema,
} from '../../src/handlers/tools/team/schemas/relationship-schemas.js'
import { healRelationshipFields } from '../../src/handlers/tools/schemas/hallucination-healer-fields.js'
import { linkRequestedRelationships } from '../../src/handlers/tools/relationship-linking.js'
import { parseRelationshipArray } from '../../src/cli/commands/entry-payload-parsers.js'
import { autoPopulateCliSuggestedLinks } from '../../src/cli/commands/entry-link-helpers.js'
import type { RelationshipType } from '../../src/types/index.js'

const NINE_ALIAS_CASES: readonly [string, RelationshipType][] = [
    ['relates_to', 'references'],
    ['related_to', 'references'],
    ['duplicates', 'references'],
    ['depends_on', 'blocked_by'],
    ['builds_on', 'evolves_from'],
    ['continues', 'evolves_from'],
    ['evolves', 'evolves_from'],
    ['supersedes', 'evolves_from'],
    ['resolves', 'resolved'],
]

describe('Migration 035 & Phase A Relationship Invariants', () => {
    afterEach(() => {
        vi.restoreAllMocks()
    })

    it('canonicalizes 9 legacy aliases, deletes self-loops, deduplicates preferring description, and surfaces blockers', () => {
        const db = new SqliteDatabase(':memory:')
        try {
            MigrationManager.runMigrations(db, false)
            // Roll back 035 indexes to simulate pre-035 dirty table state
            db.exec(`
                DROP INDEX IF EXISTS idx_relationships_from_to_type;
                DROP INDEX IF EXISTS idx_relationships_to_from_type;
                CREATE INDEX idx_relationships_from ON relationships(from_entry_id);
                CREATE INDEX idx_relationships_to ON relationships(to_entry_id);
            `)
            for (let i = 1; i <= 14; i++) {
                db.prepare(
                    `INSERT INTO memory_journal (id, entry_type, content, workspace_id, project_number)
                     VALUES (?, 'technical_note', ?, 'ws-m035', 5)`
                ).run(i, `Entry ${String(i)}`)
            }
            const ins = db.prepare(
                `INSERT INTO relationships (from_entry_id, to_entry_id, relationship_type, description, created_at)
                 VALUES (?, ?, ?, ?, '2026-12-01T00:00:00.000Z')`
            )
            // Self-loop -> deleted
            ins.run(1, 1, 'references', 'self loop')
            // Collision group: null description first, then non-null description, then higher-id non-null
            ins.run(1, 2, 'references', null)
            const keepId = Number(ins.run(1, 2, 'relates_to', 'kept description').lastInsertRowid)
            ins.run(1, 2, 'duplicates', 'later duplicate')
            // Remaining 9 aliases on distinct pairs
            NINE_ALIAS_CASES.forEach(([alias], idx) => {
                ins.run(3, 4 + idx, alias, `alias-${alias}`)
            })
            // Blocker resolved by legacy 'resolves' edge: 13 depends_on 14, 12 resolves 14 -> suppressed
            // Open blocker via legacy 'depends_on': 11 depends_on 10 -> surfaced!
            ins.run(13, 14, 'depends_on', null)
            ins.run(12, 14, 'resolves', null)
            ins.run(11, 10, 'depends_on', null)

            Migration035CanonicalizeRelationshipsAndCoveringIndexes.up(db)

            const selfLoops = db
                .prepare('SELECT COUNT(*) AS c FROM relationships WHERE from_entry_id = to_entry_id')
                .get() as { c: number }
            expect(selfLoops.c).toBe(0)

            const deduped = db
                .prepare(
                    'SELECT id, relationship_type, description FROM relationships WHERE from_entry_id = 1 AND to_entry_id = 2'
                )
                .all() as { id: number; relationship_type: string; description: string | null }[]
            expect(deduped).toEqual([
                { id: keepId, relationship_type: 'references', description: 'kept description' },
            ])

            NINE_ALIAS_CASES.forEach(([, expectedCanonical], idx) => {
                const row = db
                    .prepare(
                        'SELECT relationship_type FROM relationships WHERE from_entry_id = 3 AND to_entry_id = ?'
                    )
                    .get(4 + idx) as { relationship_type: string } | undefined
                expect(row?.relationship_type).toBe(expectedCanonical)
            })

            const blockers = queryOpenBlockers(db, 10, 'ws-m035')
            expect(blockers.some((b) => b.blockedId === 11 && b.blockerId === 10)).toBe(true)
            expect(blockers.some((b) => b.blockedId === 13 && b.blockerId === 14)).toBe(false)

            // UNIQUE index rejects raw duplicate insert
            expect(() => ins.run(1, 2, 'references', 'dup')).toThrow(/UNIQUE constraint failed/)
            expect(db.pragma('integrity_check')).toEqual([{ integrity_check: 'ok' }])
            expect(db.pragma('foreign_key_check')).toEqual([])
        } finally {
            db.close()
        }
    })

    it('uses covering indexes for outbound, inbound, and recent relationship queries pre- and post-ANALYZE', () => {
        const db = new SqliteDatabase(':memory:')
        try {
            MigrationManager.runMigrations(db, false)
            const idxRows = db.prepare("PRAGMA index_list('relationships')").all() as { name: string }[]
            const idxNames = idxRows.map((r) => r.name)
            expect(idxNames).toContain('idx_relationships_from_to_type')
            expect(idxNames).toContain('idx_relationships_to_from_type')
            expect(idxNames).toContain('idx_relationships_created_at')
            expect(idxNames).not.toContain('idx_relationships_from')
            expect(idxNames).not.toContain('idx_relationships_to')

            for (let i = 1; i <= 30; i++) {
                db.prepare(
                    `INSERT INTO memory_journal (id, entry_type, content, workspace_id)
                     VALUES (?, 'technical_note', ?, 'ws-plan')`
                ).run(i, `Entry ${String(i)}`)
            }
            for (let i = 1; i < 30; i++) {
                db.prepare(
                    `INSERT INTO relationships (from_entry_id, to_entry_id, relationship_type, created_at)
                     VALUES (?, ?, 'references', '2026-12-05T00:00:00.000Z')`
                ).run(i, i + 1)
            }

            const assertCoveringPlans = (): void => {
                const outPlan = db
                    .prepare(
                        `EXPLAIN QUERY PLAN
                         SELECT to_entry_id, relationship_type FROM relationships WHERE from_entry_id = ?`
                    )
                    .all(1) as { detail: string }[]
                expect(
                    outPlan.some((p) => p.detail.includes('COVERING INDEX idx_relationships_from_to_type'))
                ).toBe(true)

                const inPlan = db
                    .prepare(
                        `EXPLAIN QUERY PLAN
                         SELECT from_entry_id, relationship_type FROM relationships WHERE to_entry_id = ?`
                    )
                    .all(2) as { detail: string }[]
                expect(
                    inPlan.some((p) => p.detail.includes('COVERING INDEX idx_relationships_to_from_type'))
                ).toBe(true)

                const recentPlan = db
                    .prepare(
                        `EXPLAIN QUERY PLAN
                         SELECT from_entry_id, to_entry_id, relationship_type
                         FROM relationships
                         WHERE created_at >= ?
                         ORDER BY created_at DESC, id DESC
                         LIMIT 50`
                    )
                    .all('2026-12-01T00:00:00.000Z') as { detail: string }[]
                expect(
                    recentPlan.some((p) => p.detail.includes('COVERING INDEX idx_relationships_created_at'))
                ).toBe(true)
            }

            assertCoveringPlans()
            db.exec('ANALYZE')
            assertCoveringPlans()
        } finally {
            db.close()
        }
    })

    it('normalizes all 9 aliases identically across personal, team, healer, and CLI surfaces', () => {
        for (const [alias, canonical] of NINE_ALIAS_CASES) {
            const pLink = LinkEntriesSchema.parse(
                LinkEntriesSchemaMcp.parse({ from_entry_id: 1, to_entry_id: 2, relationship_type: alias })
            )
            expect(pLink.relationship_type).toBe(canonical)

            const pUnlink = UnlinkEntriesSchema.parse(
                UnlinkEntriesSchemaMcp.parse({ from_entry_id: 1, to_entry_id: 2, relationship_type: alias })
            )
            expect(pUnlink.relationship_type).toBe(canonical)

            const pCreate = CreateEntrySchema.parse({
                workspace_id: 'ws-a',
                content: 'note',
                relationships: [{ target_id: 2, relation_type: alias }],
            })
            expect(pCreate.relationships?.[0]?.relationType).toBe(canonical)

            const tLink = TeamLinkEntriesSchema.parse({
                from_entry_id: 1,
                to_entry_id: 2,
                relationship_type: alias,
            })
            expect(tLink.relationship_type).toBe(canonical)

            const tUnlink = TeamUnlinkEntriesSchema.parse({
                from_entry_id: 1,
                to_entry_id: 2,
                relationship_type: alias,
            })
            expect(tUnlink.relationship_type).toBe(canonical)

            const tCreate = TeamCreateEntrySchema.parse({
                workspace_id: 'ws-a',
                content: 'team note',
                relationships: [{ target_id: 2, relation_type: alias }],
            })
            expect(tCreate.relationships?.[0]?.relationType).toBe(canonical)

            const healedPayload: Record<string, unknown> = {
                [alias]: 2,
            }
            healRelationshipFields(healedPayload)
            expect(
                (healedPayload['relationships'] as { relationType: string }[])[0]?.relationType
            ).toBe(canonical)

            const cliParsed = parseRelationshipArray([{ target_id: 2, relation_type: alias }], 'test')
            expect(cliParsed[0]?.relation_type).toBe(canonical)
        }
    })

    it('performs atomic idempotent linkEntries without redundant scheduleSave and deduplicates linkRequestedRelationships', async () => {
        const db = new DatabaseAdapter(':memory:')
        await db.initialize()
        try {
            const e1 = db.createEntry({ content: 'Source', workspaceId: 'ws-dup', projectNumber: 5 })
            const e2 = db.createEntry({ content: 'Target', workspaceId: 'ws-dup', projectNumber: 5 })
            const conn = (db as unknown as { connection: { scheduleSave: () => void } }).connection
            const saveSpy = vi.spyOn(conn, 'scheduleSave')

            const first = db.linkEntries(e1.id, e2.id, 'references', 'first desc', 'ws-dup')
            expect(first.duplicate).toBeUndefined()
            expect(saveSpy).toHaveBeenCalledTimes(1)

            const second = db.linkEntries(e1.id, e2.id, 'references', 'ignored dup desc', 'ws-dup')
            expect(second.duplicate).toBe(true)
            expect(second.id).toBe(first.id)
            expect(second.description).toBe('first desc')
            expect(saveSpy).toHaveBeenCalledTimes(1)

            const e3 = db.createEntry({ content: 'Batch source', workspaceId: 'ws-dup', projectNumber: 5 })
            const linkSpy = vi.spyOn(db, 'linkEntries')
            linkRequestedRelationships(
                db,
                e3.id,
                [
                    { targetId: e1.id, relationType: 'relates_to' },
                    { targetId: e1.id, relationType: 'duplicates' },
                    { targetId: e1.id, relationType: 'references' },
                ],
                'ws-dup',
                5
            )
            expect(linkSpy).toHaveBeenCalledTimes(1)
            expect(linkSpy).toHaveBeenCalledWith(e3.id, e1.id, 'references', undefined, 'ws-dup')
        } finally {
            db.close()
        }
    })

    it('populates CLI auto-link suggestions for --team --auto-link (isTeam: true)', async () => {
        const teamDb = new DatabaseAdapter(':memory:')
        await teamDb.initialize()
        teamDb.applyTeamSchema()
        try {
            const prior = teamDb.createEntry({
                content: 'Earlier team session entry',
                workspaceId: 'ws-cli-team',
                projectNumber: 5,
                sessionId: 'sess-team-auto',
            })
            const current = teamDb.createEntry({
                content: 'Follow-up team entry',
                workspaceId: 'ws-cli-team',
                projectNumber: 5,
                sessionId: 'sess-team-auto',
            })
            const relationships: { target_id: number; relation_type: RelationshipType }[] = []
            await autoPopulateCliSuggestedLinks({
                db: teamDb,
                entry: current,
                workspaceId: 'ws-cli-team',
                projectNumber: 5,
                sessionId: 'sess-team-auto',
                relationships,
                relatedIds: [],
                autoLink: true,
                isTeam: true,
            })
            expect(relationships.length).toBeGreaterThanOrEqual(1)
            expect(relationships[0]).toEqual({
                target_id: prior.id,
                relation_type: 'evolves_from',
            })
        } finally {
            teamDb.close()
        }
    })
})
