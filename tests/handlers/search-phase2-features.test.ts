import { describe, it, expect, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as crypto from 'node:crypto'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/database-adapter.js'
import { getSearchEntriesTool } from '../../src/handlers/tools/search/search-entries.js'
import { getTeamSearchTools } from '../../src/handlers/tools/team/search-tools.js'
import { normalizeDispatchParams } from '../../src/handlers/tools/codemode/dispatch-scope.js'
import { normalizeSearchAnchorPath } from '../../src/database/sqlite-adapter/entries/search/filter-clauses.js'
import {
    sanitizeHighlightSnippet,
    truncateSurrogateSafe,
} from '../../src/handlers/tools/search/result-enrichment.js'
import { EntriesListOutputSchema } from '../../src/handlers/tools/schemas/output-schemas.js'
import type { ToolContext } from '../../src/types/index.js'

const tempDirs: string[] = []

function makeTempDb(filename = 'test.db'): string {
    const dir = path.join(os.tmpdir(), `mj-phase2-${crypto.randomUUID()}`)
    fs.mkdirSync(dir, { recursive: true })
    tempDirs.push(dir)
    return path.join(dir, filename)
}

afterEach(() => {
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop()
        if (dir !== undefined) fs.rmSync(dir, { recursive: true, force: true })
    }
})

describe('Phase 2: Structural filters, compact, universal highlights, 1-hop neighbors & Code Mode session guard', () => {
    it('validates normalizeSearchAnchorPath fail-closed against traversal, drives, control chars, and reserved names', () => {
        expect(normalizeSearchAnchorPath('./src\\search/fts.ts/')).toBe('src/search/fts.ts')
        expect(normalizeSearchAnchorPath('src/search/fts.ts#buildQuery')).toBe('src/search/fts.ts#buildQuery')
        expect(() => normalizeSearchAnchorPath('../secret.ts')).toThrow()
        expect(() => normalizeSearchAnchorPath('/etc/passwd')).toThrow()
        expect(() => normalizeSearchAnchorPath('C:\\Users\\file.ts')).toThrow()
        expect(() => normalizeSearchAnchorPath('src/%2e%2e/file.ts')).toThrow()
        expect(() => normalizeSearchAnchorPath('src/CON/file.ts')).toThrow()
        expect(() => normalizeSearchAnchorPath('src/a.ts#b#c')).toThrow()
        expect(() => normalizeSearchAnchorPath('src/a\u0000b.ts')).toThrow()
    })

    it('supports all 5 structural filters across search_entries (FTS + filter-only + facets) and team_search', async () => {
        const db = new DatabaseAdapter(makeTempDb())
        await db.initialize()
        try {
            const e1 = db.createEntry({
                content: 'AlphaSearchTarget in fts module with passed validation and high trust.',
                entryType: 'technical_note',
                tags: ['search'],
                trustScore: 0.9,
                validationStatus: 'passed',
                sessionId: 'sess-alpha',
                anchors: [
                    { anchorPath: 'src/search/fts.ts#runFts', anchorType: 'symbol', status: 'valid' },
                ],
            })
            const e2 = db.createEntry({
                content: 'AlphaSearchTarget in db module with invalidated anchor and low trust.',
                entryType: 'bug_fix',
                tags: ['search'],
                trustScore: 0.3,
                validationStatus: 'failed',
                sessionId: 'sess-beta',
                anchors: [
                    { anchorPath: 'src/db/adapter.ts', anchorType: 'file', status: 'invalidated' },
                ],
            })
            expect(e1.id).toBeGreaterThan(0)
            expect(e2.id).toBeGreaterThan(0)

            const tool = getSearchEntriesTool({ db } as ToolContext)[0]
            expect(tool).toBeDefined()

            // Filter-only anchor_path directory prefix
            const byDir = (await tool!.handler({ anchor_path: 'src/search' })) as {
                success: boolean
                entries: { id: number }[]
            }
            expect(byDir.success).toBe(true)
            expect(byDir.entries.map((e) => e.id)).toEqual([e1.id])

            // Exact file#symbol
            const bySym = (await tool!.handler({ anchor_path: 'src/search/fts.ts#runFts' })) as {
                entries: { id: number }[]
            }
            expect(bySym.entries.map((e) => e.id)).toEqual([e1.id])

            // exclude_invalidated_anchors
            const noInvalid = (await tool!.handler({
                query: 'AlphaSearchTarget',
                exclude_invalidated_anchors: true,
                include_facets: true,
            })) as { entries: { id: number }[]; facets?: { entryTypes: { name: string; count: number }[] } }
            expect(noInvalid.entries.map((e) => e.id)).toEqual([e1.id])
            expect(noInvalid.facets?.entryTypes).toEqual([{ name: 'technical_note', count: 1 }])

            // min_trust_score + validation_status healer alias ('ok' -> 'passed') + session_id
            const byStruct = (await tool!.handler({
                min_trust_score: 0.8,
                validation_status: 'ok',
                session_id: 'sess-alpha',
            })) as { entries: { id: number }[] }
            expect(byStruct.entries.map((e) => e.id)).toEqual([e1.id])

            // Validate output schema compliance
            const parsed = EntriesListOutputSchema.safeParse(noInvalid)
            expect(parsed.success).toBe(true)
        } finally {
            db.close()
        }
    })

    it('never auto-injects top-level Code Mode session_id into search_entries or team_search', async () => {
        const db = new DatabaseAdapter(makeTempDb())
        await db.initialize()
        try {
            const searchTool = getSearchEntriesTool({ db } as ToolContext)[0]!
            const teamSearchTool = getTeamSearchTools({ db, teamDb: db } as ToolContext)[0]!

            const resSearch = await normalizeDispatchParams(
                searchTool,
                { query: 'historical note' },
                {
                    sessionContext: { db } as ToolContext,
                    projectId: undefined,
                    workspaceId: 'default',
                    sessionId: 'active-session-999',
                }
            )
            expect('params' in resSearch).toBe(true)
            if ('params' in resSearch) {
                expect((resSearch.params as Record<string, unknown>)['session_id']).toBeUndefined()
            }

            // Explicit inner session_id IS preserved
            const resExplicit = await normalizeDispatchParams(
                searchTool,
                { query: 'historical note', session_id: 'explicit-session-123' },
                {
                    sessionContext: { db } as ToolContext,
                    projectId: undefined,
                    workspaceId: 'default',
                    sessionId: 'active-session-999',
                }
            )
            expect('params' in resExplicit).toBe(true)
            if ('params' in resExplicit) {
                expect((resExplicit.params as Record<string, unknown>)['session_id']).toBe('explicit-session-123')
            }

            const resTeam = await normalizeDispatchParams(
                teamSearchTool,
                { query: 'team note', project_number: 5 },
                {
                    sessionContext: { db, teamDb: db } as ToolContext,
                    projectId: 5,
                    workspaceId: 'default',
                    sessionId: 'active-session-999',
                }
            )
            expect('params' in resTeam).toBe(true)
            if ('params' in resTeam) {
                expect((resTeam.params as Record<string, unknown>)['session_id']).toBeUndefined()
            }
        } finally {
            db.close()
        }
    })

    it('supports compact, surrogate-safe max_content_chars, universal highlights, and isolated 1-hop neighbors', async () => {
        const db = new DatabaseAdapter(makeTempDb())
        await db.initialize()
        try {
            const longBody = 'Prefix ' + '😀'.repeat(200) + ' UniquePhaseTwoToken suffix'
            const root = db.createEntry({
                content: longBody,
                entryType: 'project_decision',
                tags: ['arch'],
                projectNumber: 5,
            })
            const peerSameProj = db.createEntry({
                content: 'Resolved blocker peer\nSecond line details',
                entryType: 'bug_fix',
                projectNumber: 5,
            })
            const peerArchived = db.createEntry({
                content: 'Archived peer should be hidden by default',
                entryType: 'technical_note',
                projectNumber: 5,
            })
            db.updateEntry(peerArchived.id, { isArchived: true })
            const peerOtherProj = db.createEntry({
                content: 'Other project peer must stay isolated',
                entryType: 'technical_note',
                projectNumber: 99,
            })
            db.linkEntries(root.id, peerSameProj.id, 'blocked_by')
            db.linkEntries(root.id, peerArchived.id, 'references')
            db.linkEntries(root.id, peerOtherProj.id, 'caused')

            const tool = getSearchEntriesTool({ db } as ToolContext)[0]!
            const res = (await tool.handler({
                query: 'PhaseTwoToken',
                project_number: 5,
                compact: true,
                max_content_chars: 120,
                include_highlights: true,
                include_neighbors: true,
            })) as {
                success: boolean
                matchStrategy?: string
                entries: {
                    id: number
                    content: string
                    contentLength?: number
                    truncated?: boolean
                    autoContext?: unknown
                    neighbors?: { id: number; relationshipType: string; preview: string }[]
                }[]
                highlights?: { id: number; snippet: string; source?: string }[]
            }

            expect(res.success).toBe(true)
            expect(res.matchStrategy).toBe('trigram')
            expect(res.entries).toHaveLength(1)
            const entry = res.entries[0]!
            expect(entry.truncated).toBe(true)
            expect(entry.contentLength).toBe(longBody.length)
            expect('autoContext' in entry).toBe(false)
            // Only same-project, non-archived peer returned
            expect(entry.neighbors?.map((n) => n.id)).toEqual([peerSameProj.id])
            expect(entry.neighbors?.[0]?.relationshipType).toBe('blocked_by')
            expect(entry.neighbors?.[0]?.preview).toContain('Resolved blocker peer')
            expect(entry.neighbors?.[0]?.preview).not.toContain('Second line')

            // Universal highlights populated on trigram hit
            expect(res.highlights).toHaveLength(1)
            expect(res.highlights?.[0]?.id).toBe(root.id)
            expect(res.highlights?.[0]?.source).toBe('personal')
            expect(res.highlights?.[0]?.snippet).toContain('PhaseTwoToken')

            // Output schema validates cleanly
            expect(EntriesListOutputSchema.safeParse(res).success).toBe(true)

            // Helper invariants
            expect(sanitizeHighlightSnippet('ok\u0000\u2028\t\nend')).toBe('ok\t\nend')
            const trunc = truncateSurrogateSafe('a😀b', 2)
            expect(trunc).toBe('a')
        } finally {
            db.close()
        }
    })
})
