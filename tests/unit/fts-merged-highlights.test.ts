import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { ftsSearch } from '../../src/handlers/tools/search/fts.js'

describe('Merged FTS highlights alignment across personal and team DBs', () => {
    let db: DatabaseAdapter
    let teamDb: DatabaseAdapter

    beforeEach(async () => {
        db = new DatabaseAdapter(':memory:')
        await db.initialize()
        teamDb = new DatabaseAdapter(':memory:')
        await teamDb.initialize()
        teamDb.applyTeamSchema()
    })

    afterEach(() => {
        vi.restoreAllMocks()
        db.close()
        teamDb.close()
    })

    it('drops collapsed team mirror highlights and respects merged limit', () => {
        const p1 = db.createEntry({
            entryType: 'project_decision',
            content: 'Architecture decision for webhook router',
            workspaceId: 'ws-hl',
            projectNumber: 1,
        })
        const p2 = db.createEntry({
            entryType: 'technical_note',
            content: 'Authentication architecture notes',
            workspaceId: 'ws-hl',
            projectNumber: 1,
        })
        const tMirror = teamDb.createEntry({
            entryType: 'project_decision',
            content: 'Architecture decision for webhook router',
            workspaceId: 'ws-hl',
            projectNumber: 1,
            originPersonalId: p1.id,
        })

        const full = ftsSearch('architecture', db, teamDb, {
            limit: 10,
            includeTeam: true,
            includeHighlights: true,
            workspaceId: 'ws-hl',
            projectNumber: 1,
        })

        expect(full.entries.map((e) => e.id)).toEqual([p2.id, p1.id])
        const mirroredEntry = full.entries.find((e) => e.id === p1.id)
        expect(mirroredEntry?.['alsoInTeam']).toBe(tMirror.id)
        expect(full.highlights).toHaveLength(2)
        expect(full.highlights?.map((h) => h.id)).toEqual(full.entries.map((e) => e.id))
        expect(full.highlights?.every((h) => h.snippet.includes('«'))).toBe(true)

        // With limit: 1, perDbLimit over-fetches 2 from each DB, but highlights must stay aligned to entries
        const capped = ftsSearch('architecture', db, teamDb, {
            limit: 1,
            includeTeam: true,
            includeHighlights: true,
            workspaceId: 'ws-hl',
            projectNumber: 1,
        })

        expect(capped.entries).toHaveLength(1)
        expect(capped.highlights).toHaveLength(1)
        expect(capped.highlights?.[0]?.id).toBe(capped.entries[0]?.id)
    })

    it('keeps personal and team highlights distinct when numeric IDs collide', () => {
        const p1 = db.createEntry({
            entryType: 'technical_note',
            content: 'Personal vector indexing benchmark',
            workspaceId: 'ws-collide',
            projectNumber: 1,
        })
        const t1 = teamDb.createEntry({
            entryType: 'standup',
            content: 'Team vector indexing deployment review',
            workspaceId: 'ws-collide',
            projectNumber: 1,
        })

        expect(p1.id).toBe(1)
        expect(t1.id).toBe(1)

        const res = ftsSearch('indexing', db, teamDb, {
            limit: 10,
            includeTeam: true,
            includeHighlights: true,
            workspaceId: 'ws-collide',
            projectNumber: 1,
        })

        expect(res.entries).toHaveLength(2)
        expect(res.highlights).toHaveLength(2)
        const expectedSnippets = res.entries.map((entry) =>
            entry.source === 'team' ? 'Team' : 'Personal'
        )
        expect(
            res.highlights?.map((h, idx) => h.snippet.includes(expectedSnippets[idx] ?? ''))
        ).toEqual([true, true])
    })

    it('returns empty array on zero FTS hits and undefined on non-FTS filter queries', () => {
        const zeroHits = ftsSearch('nonexistent_fts_token_xyz', db, teamDb, {
            limit: 10,
            includeTeam: true,
            includeHighlights: true,
            workspaceId: 'ws-empty',
            projectNumber: 1,
        })
        expect(zeroHits.entries).toEqual([])
        expect(zeroHits.highlights).toEqual([])

        db.createEntry({
            entryType: 'technical_note',
            content: 'Filter-only entry without text query',
            workspaceId: 'ws-empty',
            projectNumber: 1,
        })
        const filterOnly = ftsSearch(undefined, db, teamDb, {
            limit: 10,
            includeTeam: true,
            includeHighlights: true,
            workspaceId: 'ws-empty',
            projectNumber: 1,
        })
        expect(filterOnly.entries).toHaveLength(1)
        expect(filterOnly.highlights).toBeUndefined()
    })
})
