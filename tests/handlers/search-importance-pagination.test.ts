/**
 * Regression tests for search_entries importanceScore attachment, cursor validation,
 * and candidate-pool invariance across importance/blended pagination in hybrid & semantic modes.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { encodeCursor } from '../../src/database/sqlite-adapter/entries/search/cursor.js'
import { callTool } from '../../src/handlers/tools/index.js'
import { attachImportance, cursorOffset } from '../../src/handlers/tools/search/semantic-branch.js'
import { ServerRuntime } from '../../src/utils/maintenance-lock.js'
import type { IDatabaseAdapter } from '../../src/database/core/interfaces.js'
import type { ToolHandlerConfig } from '../../src/types/index.js'
import type { VectorSearchManager } from '../../src/vector/vector-search-manager/index.js'

interface SearchEntryItem {
    id: number
    source?: 'personal' | 'team'
    importanceScore?: number
}

interface SearchToolResponse {
    success: boolean
    entries?: SearchEntryItem[]
    count?: number
    next_cursor?: string
    code?: string
    category?: string
    error?: string
}

function createConfig(): ToolHandlerConfig {
    return {
        defaultWorkspaceId: 'ws-imp',
        runtime: new ServerRuntime(),
        projectRegistry: {},
        io: { allowedRoots: [process.cwd()] },
    } as unknown as ToolHandlerConfig
}

async function collectAllSearchPages(
    params: Record<string, unknown>,
    db: DatabaseAdapter,
    vectorManager: VectorSearchManager,
    config: ToolHandlerConfig
): Promise<SearchEntryItem[]> {
    const collected: SearchEntryItem[] = []
    let cursor: string | undefined
    for (let page = 0; page < 20; page++) {
        const res = (await callTool(
            'search_entries',
            { ...params, ...(cursor !== undefined ? { cursor } : {}) },
            db,
            vectorManager,
            undefined,
            config
        )) as SearchToolResponse
        expect(res.success).toBe(true)
        const batch = res.entries ?? []
        collected.push(...batch)
        if (res.next_cursor === undefined) break
        cursor = res.next_cursor
    }
    return collected
}

describe('Search Importance Score & Pagination Invariants', () => {
    let db: DatabaseAdapter
    let config: ToolHandlerConfig

    beforeEach(async () => {
        db = new DatabaseAdapter(':memory:')
        await db.initialize()
        config = createConfig()
    })

    afterEach(() => {
        db.close()
        vi.restoreAllMocks()
    })

    it('always attaches importanceScore in hybrid and semantic modes with default timestamp sort', async () => {
        const ftsHit = db.createEntry({
            workspaceId: 'ws-imp',
            projectNumber: 5,
            content: 'tokenmatch architecture note from fts',
            entryType: 'technical_note',
        })
        const vectorOnlyHit = db.createEntry({
            workspaceId: 'ws-imp',
            projectNumber: 5,
            content: 'conceptual vector match without literal keyword',
            entryType: 'project_decision',
            significanceType: 'decision',
        })

        const mockVector = {
            search: vi.fn().mockResolvedValue([
                { entryId: vectorOnlyHit.id, score: 0.91 },
                { entryId: ftsHit.id, score: 0.72 },
            ]),
        } as unknown as VectorSearchManager

        const hybridRes = (await callTool(
            'search_entries',
            { query: 'tokenmatch', mode: 'hybrid', workspace_id: 'ws-imp', limit: 10 },
            db,
            mockVector,
            undefined,
            config
        )) as SearchToolResponse
        expect(hybridRes.success).toBe(true)
        expect(hybridRes.entries?.length).toBe(2)
        for (const entry of hybridRes.entries ?? []) {
            expect(typeof entry.importanceScore).toBe('number')
            expect(entry.importanceScore).toBeGreaterThanOrEqual(0)
            expect(entry.importanceScore).toBeLessThanOrEqual(1)
        }

        const semanticRes = (await callTool(
            'search_entries',
            { query: 'conceptual vector', mode: 'semantic', workspace_id: 'ws-imp', limit: 10 },
            db,
            mockVector,
            undefined,
            config
        )) as SearchToolResponse
        expect(semanticRes.success).toBe(true)
        expect(semanticRes.entries?.length).toBe(2)
        for (const entry of semanticRes.entries ?? []) {
            expect(typeof entry.importanceScore).toBe('number')
            expect(entry.importanceScore).toBeGreaterThanOrEqual(0)
            expect(entry.importanceScore).toBeLessThanOrEqual(1)
        }
    })

    it('paginates hybrid and semantic sort_by=importance/blended without duplicates or skipped rows', async () => {
        const lowIds: number[] = []
        for (let i = 0; i < 6; i++) {
            const entry = db.createEntry({
                workspaceId: 'ws-imp',
                projectNumber: 5,
                content: `pagtest low importance entry ${String(i)}`,
                entryType: 'technical_note',
            })
            lowIds.push(entry.id)
        }
        const high1 = db.createEntry({
            workspaceId: 'ws-imp',
            projectNumber: 5,
            content: 'pagtest high milestone entry alpha',
            entryType: 'project_decision',
            significanceType: 'milestone',
        })
        const high2 = db.createEntry({
            workspaceId: 'ws-imp',
            projectNumber: 5,
            content: 'pagtest high decision entry beta',
            entryType: 'project_decision',
            significanceType: 'decision',
        })
        const firstLowId = lowIds[0]
        if (firstLowId !== undefined) {
            db.linkEntries(high1.id, firstLowId, 'caused', undefined, 'ws-imp')
            db.linkEntries(high2.id, firstLowId, 'resolved', undefined, 'ws-imp')
        }

        // Vector search ranks low-importance entries ahead of high1/high2 so low-offset
        // candidate truncation would otherwise shift items across page boundaries.
        const vectorOrder = [...lowIds, high1.id, high2.id]
        const mockVector = {
            search: vi.fn().mockImplementation((_q: string, limit: number) =>
                Promise.resolve(
                    vectorOrder.slice(0, limit).map((entryId, idx) => ({
                        entryId,
                        score: 0.95 - idx * 0.05,
                    }))
                )
            ),
        } as unknown as VectorSearchManager

        for (const mode of ['hybrid', 'semantic'] as const) {
            const impPages = await collectAllSearchPages(
                { query: 'pagtest', mode, sort_by: 'importance', workspace_id: 'ws-imp', limit: 2 },
                db,
                mockVector,
                config
            )
            expect(impPages.length).toBe(8)
            expect(new Set(impPages.map((e) => e.id)).size).toBe(8)
            for (let i = 1; i < impPages.length; i++) {
                const prev = impPages[i - 1]?.importanceScore ?? 0
                const curr = impPages[i]?.importanceScore ?? 0
                expect(prev).toBeGreaterThanOrEqual(curr)
            }

            const blendedPages = await collectAllSearchPages(
                { query: 'pagtest', mode, sort_by: 'blended', workspace_id: 'ws-imp', limit: 2 },
                db,
                mockVector,
                config
            )
            expect(blendedPages.length).toBe(8)
            expect(new Set(blendedPages.map((e) => e.id)).size).toBe(8)
        }
    })

    it('rejects malformed and timestamp keyset cursors in semantic and hybrid modes', async () => {
        const mockVector = {
            search: vi.fn().mockResolvedValue([]),
        } as unknown as VectorSearchManager
        const keysetCursor = encodeCursor({ t: '2026-01-01T00:00:00.000Z', id: 1 })

        for (const mode of ['semantic', 'hybrid'] as const) {
            const badRes = (await callTool(
                'search_entries',
                { query: 'test', mode, cursor: '!!!invalid!!!', workspace_id: 'ws-imp' },
                db,
                mockVector,
                undefined,
                config
            )) as SearchToolResponse
            expect(badRes.success).toBe(false)
            expect(badRes.code).toBe('VALIDATION_ERROR')

            const keysetRes = (await callTool(
                'search_entries',
                { query: 'test', mode, cursor: keysetCursor, workspace_id: 'ws-imp' },
                db,
                mockVector,
                undefined,
                config
            )) as SearchToolResponse
            expect(keysetRes.success).toBe(false)
            expect(keysetRes.code).toBe('VALIDATION_ERROR')
        }

        expect(() => cursorOffset('!!!invalid!!!')).toThrow('Invalid pagination cursor')
        expect(() => cursorOffset(keysetCursor)).toThrow('Timestamp keyset cursor')
    })

    it('attachImportance preserves entries safely when mock DB lacks score lookup helpers', () => {
        const minimalDb = { getEntriesByIds: () => new Map() } as unknown as IDatabaseAdapter
        const entries = [{ id: 1, content: 'x', entryType: 'technical_note', isPersonal: true, timestamp: '2026-01-01T00:00:00Z', source: 'personal' as const }]
        const result = attachImportance(minimalDb, entries, 'ws-imp')
        expect(result).toHaveLength(1)
        expect(result[0]?.importanceScore).toBeUndefined()
    })
})
