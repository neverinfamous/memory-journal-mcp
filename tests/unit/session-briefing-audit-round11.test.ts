/**
 * Session Briefing Audit — Round 11 Regression Suite
 *
 * Covers:
 * - P1-1: `fetchRawRecentBriefingEntries` excludes `commit-narrative` when `commitCount > 0`
 *   (backfilling with `tags: ['commit-narrative']` only when non-commit results < `entryCount`)
 *   so high-volume commit logs never starve older `project_decision` entries out of the recency window
 * - P2-1: `selectLatestBriefingEntries` collapses repeated `maintenance` entries sharing an
 *   identical normalized tag set (keeping only the newest) while keeping distinct-tag and tagless rows
 * - P1-2: `buildGraphPivots` passes `Latest:`/`Summary:` AND `Active threads` IDs to
 *   `safeLoadStaleAnchors` so `Stale anchors:` sample IDs skip already-shown thread hubs
 */

import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, it, expect, vi, afterEach } from 'vitest'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { DEFAULT_BRIEFING_CONFIG, type BriefingConfig, type ResourceContext } from '../../src/handlers/resources/shared.js'
import { buildJournalContext } from '../../src/handlers/resources/core/briefing/context-section.js'
import { buildGraphPivots } from '../../src/handlers/resources/core/briefing/graph-pivots-section.js'
import type { JournalEntry } from '../../src/types/index.js'

const createdTmpDirs: string[] = []

async function createTempDb(): Promise<DatabaseAdapter> {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `mj-round11-${crypto.randomUUID()}-`))
    createdTmpDirs.push(tmpDir)
    const adapter = new DatabaseAdapter(path.join(tmpDir, 'test.db'))
    await adapter.initialize()
    return adapter
}

function makeEntry(overrides: Partial<JournalEntry> & { id: number }): JournalEntry {
    return {
        timestamp: '2026-12-05T12:00:00.000Z',
        entryType: 'technical_note',
        content: `Entry ${String(overrides.id)}`,
        isPersonal: true,
        tags: [],
        ...overrides,
    }
}

function makeConfig(overrides: Partial<BriefingConfig> = {}): BriefingConfig {
    return {
        ...DEFAULT_BRIEFING_CONFIG,
        summaryCount: 0,
        includeTeam: false,
        briefingImportanceThreshold: 0,
        ...overrides,
    }
}

afterEach(() => {
    while (createdTmpDirs.length > 0) {
        const dir = createdTmpDirs.pop()
        if (dir !== undefined) {
            fs.rmSync(dir, { recursive: true, force: true })
        }
    }
})

describe('Session Briefing Audit — Round 11', () => {
    it('P1-1: excludes commit-narrative on primary fetch when commitCount > 0 and backfills only if short', () => {
        const nonCommitRows = [
            makeEntry({ id: 10, entryType: 'project_decision', content: 'Decision A' }),
            makeEntry({ id: 9, entryType: 'technical_note', content: 'Note B' }),
        ]
        const commitRows = [
            makeEntry({ id: 10, entryType: 'technical_note', tags: ['commit-narrative'] }),
            makeEntry({ id: 8, entryType: 'technical_note', tags: ['commit-narrative'], content: 'Commit C' }),
        ]

        // Case 1: sufficient non-commit entries -> single excludeTags query, no backfill
        const searchSufficient = vi.fn().mockReturnValue({ entries: nonCommitRows })
        const resSufficient = buildJournalContext(
            {
                db: {
                    getActiveEntryCount: vi.fn().mockReturnValue(20),
                    searchEntries: searchSufficient,
                },
            } as unknown as ResourceContext,
            makeConfig({ entryCount: 2, commitCount: 5 })
        )
        expect(searchSufficient).toHaveBeenCalledTimes(1)
        expect(searchSufficient.mock.calls[0]?.[1]).toMatchObject({
            excludeTags: ['commit-narrative'],
            sortBy: 'timestamp',
        })
        expect(resSufficient.latestEntries.map((e) => e.id)).toEqual([10, 9])

        // Case 2: fewer non-commit entries than entryCount -> second tags:['commit-narrative'] backfill, deduped & ordered last
        const searchShort = vi
            .fn()
            .mockReturnValueOnce({ entries: [nonCommitRows[0]!] })
            .mockReturnValueOnce({ entries: commitRows })
        const resShort = buildJournalContext(
            {
                db: {
                    getActiveEntryCount: vi.fn().mockReturnValue(20),
                    searchEntries: searchShort,
                },
            } as unknown as ResourceContext,
            makeConfig({ entryCount: 3, commitCount: 5 })
        )
        expect(searchShort).toHaveBeenCalledTimes(2)
        expect(searchShort.mock.calls[0]?.[1]).toMatchObject({
            excludeTags: ['commit-narrative'],
        })
        expect(searchShort.mock.calls[1]?.[1]).toMatchObject({
            tags: ['commit-narrative'],
            limit: 3,
        })
        expect(resShort.latestEntries.map((e) => e.id)).toEqual([10, 8])

        // Case 3: commitCount === 0 -> single unfiltered recency query
        const searchCommitsOff = vi.fn().mockReturnValue({ entries: nonCommitRows })
        buildJournalContext(
            {
                db: {
                    getActiveEntryCount: vi.fn().mockReturnValue(20),
                    searchEntries: searchCommitsOff,
                },
            } as unknown as ResourceContext,
            makeConfig({ entryCount: 2, commitCount: 0 })
        )
        expect(searchCommitsOff).toHaveBeenCalledTimes(1)
        const offOpts = searchCommitsOff.mock.calls[0]?.[1] as Record<string, unknown> | undefined
        expect(offOpts?.['excludeTags']).toBeUndefined()
    })

    it('P1-1 (SQLite): 120 newer commit-narrative entries do not starve older project_decision entries', async () => {
        const db = await createTempDb()
        try {
            const d1 = db.createEntry({
                content: 'Older architectural decision 1',
                entryType: 'project_decision',
                workspaceId: 'ws-r11-starve',
                timestamp: '2026-12-01T10:00:00.000Z',
            })
            const d2 = db.createEntry({
                content: 'Older architectural decision 2',
                entryType: 'project_decision',
                workspaceId: 'ws-r11-starve',
                timestamp: '2026-12-01T11:00:00.000Z',
            })
            const d3 = db.createEntry({
                content: 'Older architectural decision 3',
                entryType: 'project_decision',
                workspaceId: 'ws-r11-starve',
                timestamp: '2026-12-01T12:00:00.000Z',
            })
            for (let i = 0; i < 120; i++) {
                db.createEntry({
                    content: `Automated commit narrative ${String(i)}`,
                    entryType: 'technical_note',
                    tags: ['commit-narrative'],
                    workspaceId: 'ws-r11-starve',
                    timestamp: new Date(Date.parse('2026-12-02T00:00:00.000Z') + i * 60_000).toISOString(),
                })
            }

            const result = buildJournalContext(
                { db } as unknown as ResourceContext,
                makeConfig({ entryCount: 5, commitCount: 5, briefingImportanceThreshold: 0 }),
                undefined,
                'ws-r11-starve'
            )

            const ids = result.latestEntries.map((e) => e.id)
            expect(ids).toHaveLength(5)
            expect(ids.slice(0, 3)).toEqual([d3.id, d2.id, d1.id])
        } finally {
            db.close()
        }
    })

    it('P2-1: collapses maintenance rows with identical normalized tag sets when commitCount > 0 while keeping distinct and tagless rows', () => {
        const rows = [
            makeEntry({
                id: 50,
                entryType: 'maintenance',
                tags: ['CMS', 'repo-maps'],
                content: 'Newest CMS-08',
            }),
            makeEntry({
                id: 49,
                entryType: 'maintenance',
                tags: ['repo-maps', 'cms'],
                content: 'Duplicate CMS-08 reordered',
            }),
            makeEntry({
                id: 48,
                entryType: 'maintenance',
                tags: [' cms ', 'REPO-MAPS', 'cms'],
                content: 'Duplicate CMS-08 spaced/cased',
            }),
            makeEntry({
                id: 47,
                entryType: 'maintenance',
                tags: ['cms', 'security'],
                content: 'Distinct security maintenance',
            }),
            makeEntry({
                id: 46,
                entryType: 'maintenance',
                tags: [],
                content: 'Tagless maintenance 1',
            }),
            makeEntry({
                id: 45,
                entryType: 'maintenance',
                content: 'Tagless maintenance 2',
            }),
        ]

        const searchMock = vi.fn().mockReturnValue({ entries: rows })
        const ctx = {
            db: {
                getActiveEntryCount: vi.fn().mockReturnValue(6),
                searchEntries: searchMock,
            },
        } as unknown as ResourceContext

        const withCommits = buildJournalContext(ctx, makeConfig({ entryCount: 10, commitCount: 5 }))
        expect(withCommits.latestEntries.map((e) => e.id)).toEqual([50, 47, 46, 45])

        const withoutCommits = buildJournalContext(ctx, makeConfig({ entryCount: 10, commitCount: 0 }))
        expect(withoutCommits.latestEntries.map((e) => e.id)).toEqual([50, 49, 48, 47, 46, 45])
    })

    it('P1-2: buildGraphPivots excludes Active threads IDs from Stale anchors sample selection', () => {
        const getStaleAnchorSummary = vi
            .fn()
            .mockReturnValueOnce({
                totalStaleEntries: 5,
                entryIds: [10, 11, 12, 13, 14],
            })
            .mockReturnValueOnce({
                totalStaleEntries: 3,
                entryIds: [10, 12, 11],
            })

        const mockDb = {
            getRelationshipDegrees: vi.fn().mockReturnValue(new Map([[1, 2], [2, 0]])),
            getActiveThreads: vi.fn().mockReturnValue([
                { entryId: 10, entryType: 'project_decision', content: 'Auth token rotation decision', recentLinks: 4 },
                { entryId: 11, entryType: 'project_decision', content: 'SQLite WAL checkpoint policy', recentLinks: 3 },
            ]),
            getRecentLinkageStats: vi.fn().mockReturnValue({ recentEntries: 10, unlinkedEntries: 1 }),
            getStaleAnchorSummary,
        } as unknown as NonNullable<ResourceContext['db']>

        const pivots = buildGraphPivots({ db: mockDb }, 'ws-r11-dedup', [1, 2], [])
        // Exclude set has 2 shownIds ([1, 2]) + 2 activeThreads ([10, 11]) = 4 -> limit 3 + 4 = 7
        expect(getStaleAnchorSummary).toHaveBeenNthCalledWith(1, 7, 'ws-r11-dedup')
        expect(pivots?.staleAnchors).toEqual({
            totalStaleEntries: 5,
            entryIds: [12, 13, 14],
        })

        // Fallback preserves totalStaleEntries and pads from excluded IDs when < 3 distinct exist
        const fallback = buildGraphPivots({ db: mockDb }, 'ws-r11-dedup', [1, 2], [])
        expect(fallback?.staleAnchors).toEqual({
            totalStaleEntries: 3,
            entryIds: [12, 10, 11],
        })
    })
})
