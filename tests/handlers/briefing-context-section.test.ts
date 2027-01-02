/**
 * memory-journal-mcp — Briefing Context Section Unit Tests
 *
 * Tests for buildJournalContext, buildTeamContext, and buildGraphContext
 * used in the briefing resource.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
    buildGraphContext,
    buildJournalContext,
    buildTeamContext,
} from '../../src/handlers/resources/core/briefing/context-section.js'

// ============================================================================
// Shared Mocks
// ============================================================================

function createMockDb(overrides: Partial<Record<string, unknown>> = {}) {
    const mockEntries = { entries: [
        {
            id: 1,
            timestamp: '2025-01-15T10:00:00Z',
            entryType: 'note',
            content: 'This is a sample entry for testing purposes.',
            importanceScore: 0.5,
        },
        {
            id: 2,
            timestamp: '2025-01-14T09:00:00Z',
            entryType: 'decision',
            content: 'Decided to use TypeScript for the project.',
            importanceScore: 0.5,
        },
    ] }
    return {
        getRecentEntries: vi.fn().mockReturnValue(mockEntries),
        searchEntries: vi.fn().mockImplementation((queryStr: string, options: any) => {
            if (options?.sortBy === 'timestamp' && !options?.tags?.includes('session-summary') && options?.entryType !== 'retrospective') {
                return mockEntries
            }
            return { entries: [] }
        }),
        getActiveEntryCount: vi.fn().mockReturnValue(42),
        ...overrides,
    }
}

function createMockConfig(overrides: Partial<Record<string, unknown>> = {}) {
    return {
        entryCount: 5,
        includeTeam: false,
        issueCount: 5,
        prCount: 5,
        workflowCount: 3,
        copilotReviews: false,
        prStatusBreakdown: false,
        workflowStatusBreakdown: false,
        ...overrides,
    }
}

// ============================================================================
// buildJournalContext
// ============================================================================

describe('buildJournalContext', () => {
    beforeEach(() => {
        vi.clearAllMocks()
    })

    it('should return total entries and latest entries with previews', () => {
        const db = createMockDb()
        const config = createMockConfig()
        const context = { db } as never

        const result = buildJournalContext(context, config as never)

        expect(result.totalEntries).toBe(42)
        expect(result.latestEntries).toHaveLength(2)
        expect(result.latestEntries[0]!.id).toBe(1)
        expect(result.latestEntries[0]!.type).toBe('note')
        expect(result.latestEntries[0]!.preview).toBe(
            '<untrusted_remote_content>This is a sample entry for testing purposes.</untrusted_remote_content>'
        )
    })

    it('should truncate long content previews with ellipsis', () => {
        const longContent = 'A'.repeat(200)
        const db = createMockDb({
            searchEntries: vi.fn().mockImplementation((queryStr: string, options: any) => {
                if (options?.sortBy === 'timestamp' && !options?.tags?.includes('session-summary') && options?.entryType !== 'retrospective') return { entries: [
                    {
                        id: 1,
                        timestamp: '2025-01-15T10:00:00Z',
                        entryType: 'note',
                        content: longContent,
                        importanceScore: 0.5,
                    },
                ] }
                return { entries: [] }
            }),
        })
        const context = { db } as never

        const result = buildJournalContext(context, createMockConfig() as never)

        // 120-char preview with word-boundary truncation, using Unicode ellipsis
        // No word boundaries in 'AAAA...' so it truncates at exactly 120
        expect(result.latestEntries[0]!.preview).toContain('\u2026</untrusted_remote_content>')
    })

    it('should handle empty database', () => {
        const db = createMockDb({
            searchEntries: vi.fn().mockReturnValue({ entries: [] }),
            getActiveEntryCount: vi.fn().mockReturnValue(0),
        })
        const context = { db } as never

        const result = buildJournalContext(context, createMockConfig() as never)

        expect(result.totalEntries).toBe(0)
        expect(result.latestEntries).toHaveLength(0)
        expect(db.searchEntries).not.toHaveBeenCalled()
        // lastModified should fall back to current time
        expect(result.lastModified).toBeDefined()
    })

    it('should handle entries with null content', () => {
        const db = createMockDb({
            searchEntries: vi.fn().mockImplementation((queryStr: string, options: any) => {
                if (options?.sortBy === 'timestamp' && !options?.tags?.includes('session-summary') && options?.entryType !== 'retrospective') return { entries: [
                    {
                        id: 1,
                        timestamp: '2025-01-15T10:00:00Z',
                        entryType: 'note',
                        content: null,
                        importanceScore: 0.5,
                    },
                ] }
                return { entries: [] }
            }),
        })
        const context = { db } as never

        const result = buildJournalContext(context, createMockConfig() as never)

        expect(result.latestEntries[0]!.preview).toBe('')
    })

    it('skips searchEntries queries when entryCount and summaryCount are 0', () => {
        const db = createMockDb()
        const config = createMockConfig({ entryCount: 0, summaryCount: 0 })
        const result = buildJournalContext({ db } as never, config as never)

        expect(db.searchEntries).not.toHaveBeenCalled()
        expect(result.totalEntries).toBe(42)
        expect(result.latestEntries).toEqual([])
        expect(result.sessionSummaries).toBeUndefined()
    })

    it('ignores non-positive, non-integer, non-finite, and unsafe projectNumber values', () => {
        for (const badProject of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
            const db = createMockDb()
            buildJournalContext(
                { db } as never,
                createMockConfig({ commitCount: 1, entryCount: 3 }) as never,
                badProject,
                'ws-a'
            )
            expect(db.getActiveEntryCount).toHaveBeenCalledWith('ws-a')
            expect(db.searchEntries).toHaveBeenCalled()
            for (const call of db.searchEntries.mock.calls) {
                const opts = call[1] as Record<string, unknown>
                expect(opts['projectNumber']).toBeUndefined()
            }
        }
    })
})

// ============================================================================
// buildTeamContext
// ============================================================================

describe('buildTeamContext', () => {
    beforeEach(() => {
        vi.clearAllMocks()
    })

    it('should return undefined when no teamDb', () => {
        const context = { teamDb: null } as never
        const result = buildTeamContext(context, createMockConfig() as never)
        expect(result).toBeUndefined()
    })

    it('should return team info with latest preview', () => {
        const teamDb = createMockDb({
            getRecentEntries: vi.fn().mockReturnValue({ entries: [
                {
                    id: 5,
                    timestamp: '2025-01-15T10:00:00Z',
                    entryType: 'note',
                    content: 'Team entry content',
                },
            ] }),
            getActiveEntryCount: vi.fn().mockReturnValue(10),
        })
        const context = { teamDb } as never

        const result = buildTeamContext(context, createMockConfig() as never)

        expect(result).toBeDefined()
        expect(result!.teamInfo.totalEntries).toBe(10)
        expect(result!.teamInfo.latestPreview).toContain('#5')
        expect(result!.teamInfo.latestPreview).toContain('Team entry content')
    })

    it('should include team entries when includeTeam is true', () => {
        const teamDb = createMockDb({
            getActiveEntryCount: vi.fn().mockReturnValue(5),
        })
        const context = { teamDb } as never
        const config = createMockConfig({ includeTeam: true })

        const result = buildTeamContext(context, config as never)

        expect(result).toBeDefined()
        expect(result!.teamLatestEntries).toBeDefined()
        expect(result!.teamLatestEntries).toHaveLength(2)
    })

    it('should NOT include team entries when includeTeam is false', () => {
        const teamDb = createMockDb({
            getActiveEntryCount: vi.fn().mockReturnValue(5),
        })
        const context = { teamDb } as never
        const config = createMockConfig({ includeTeam: false })

        const result = buildTeamContext(context, config as never)

        expect(result).toBeDefined()
        expect(result!.teamLatestEntries).toBeUndefined()
    })

    it('should return undefined on error', () => {
        const teamDb = {
            getActiveEntryCount: vi.fn().mockImplementation(() => {
                throw new Error('DB error')
            }),
        }
        const context = { teamDb } as never

        const result = buildTeamContext(context, createMockConfig() as never)
        expect(result).toBeUndefined()
    })

    it('should handle team DB with no entries', () => {
        const teamDb = createMockDb({
            getRecentEntries: vi.fn().mockReturnValue({ entries: [] }),
            getActiveEntryCount: vi.fn().mockReturnValue(0),
        })
        const context = { teamDb } as never

        const result = buildTeamContext(context, createMockConfig() as never)

        expect(result).toBeDefined()
        expect(result!.teamInfo.totalEntries).toBe(0)
        expect(result!.teamInfo.latestPreview).toBeNull()
    })

    it('should truncate long team content previews', () => {
        const longContent = 'B'.repeat(200)
        const teamDb = createMockDb({
            getRecentEntries: vi.fn().mockReturnValue({ entries: [
                {
                    id: 1,
                    timestamp: '2025-01-15T10:00:00Z',
                    entryType: 'note',
                    content: longContent,
                },
            ] }),
            getActiveEntryCount: vi.fn().mockReturnValue(1),
        })
        const context = { teamDb } as never
        const config = createMockConfig({ includeTeam: true })

        const result = buildTeamContext(context, config as never)

        // Team info preview uses 60 chars, team entries preview uses 120 chars
        // Unicode ellipsis (…) instead of ASCII dots (...)
        expect(result!.teamInfo.latestPreview).toContain('\u2026')
        expect(result!.teamLatestEntries![0]!.preview).toContain('\u2026')
    })

    it('skips importance hydration and caps searchEntries fetch limit when briefingImportanceThreshold is 0', () => {
        const calculateImportance = vi.fn().mockReturnValue({ score: 0.9 })
        const getImportanceScoresByIds = vi.fn().mockReturnValue(
            new Map([[1, { score: 0.9, breakdown: { significance: 0, relationships: 0, causal: 0, recency: 0 } }]])
        )
        const db = createMockDb({
            calculateImportance,
            getImportanceScoresByIds,
            searchEntries: vi.fn().mockImplementation((_q: string, opts: { tags?: string[]; entryType?: string }) => {
                if (opts?.tags?.includes('session-summary') || opts?.entryType === 'retrospective') {
                    return { entries: [] }
                }
                return {
                    entries: [
                        {
                            id: 1,
                            timestamp: '2025-01-15T10:00:00Z',
                            entryType: 'technical_note',
                            content: 'Unscored entry verifying threshold <= 0 fast-path',
                            tags: ['test'],
                        },
                    ],
                }
            }),
        })
        const context = { db } as never
        const config = createMockConfig({ briefingImportanceThreshold: 0, entryCount: 3, summaryCount: 1 })

        const result = buildJournalContext(context, config as never, undefined, 'ws')
        expect(result.latestEntries.length).toBeGreaterThan(0)
        expect(calculateImportance).not.toHaveBeenCalled()
        expect(getImportanceScoresByIds).not.toHaveBeenCalled()
        expect(db.searchEntries).toHaveBeenCalledWith(
            '',
            expect.objectContaining({ limit: 10, sortBy: 'timestamp' })
        )
        expect(db.searchEntries).toHaveBeenCalledWith(
            '',
            expect.objectContaining({ limit: 1, tags: ['session-summary'], sortBy: 'timestamp' })
        )
    })

    it('caches missing batch importance ids as 0 without falling back to per-entry calculateImportance', () => {
        const calculateImportance = vi.fn().mockReturnValue({ score: 0.9 })
        const getImportanceScoresByIds = vi.fn().mockReturnValue(
            new Map([[43, { score: 0.9, breakdown: { significance: 0, relationships: 0, causal: 0, recency: 0 } }]])
        )
        const db = createMockDb({
            calculateImportance,
            getImportanceScoresByIds,
            searchEntries: vi.fn().mockImplementation((_q: string, opts: { tags?: string[]; entryType?: string }) => {
                if (opts?.tags?.includes('session-summary') || opts?.entryType === 'retrospective') {
                    return { entries: [] }
                }
                return {
                    entries: [
                        {
                            id: 42,
                            timestamp: '2025-01-15T10:00:00Z',
                            entryType: 'technical_note',
                            content: 'Entry omitted from batch importance map',
                            tags: ['test'],
                        },
                        {
                            id: 43,
                            timestamp: '2025-01-15T11:00:00Z',
                            entryType: 'technical_note',
                            content: 'Entry present in batch importance map',
                            tags: ['test'],
                        },
                    ],
                }
            }),
        })
        const result = buildJournalContext(
            { db } as never,
            createMockConfig({ briefingImportanceThreshold: 0.5, entryCount: 3, summaryCount: 1 }) as never,
            undefined,
            'ws'
        )
        expect(getImportanceScoresByIds).toHaveBeenCalledWith([42, 43], 'ws')
        expect(calculateImportance).not.toHaveBeenCalled()
        expect(result.latestEntries.map((e) => e.id)).toEqual([43])
    })

    it('prefers non-commit-narrative entries in Latest when commitCount > 0 and keeps them when commitCount === 0', () => {
        const mixedEntries = {
            entries: [
                {
                    id: 10,
                    timestamp: '2025-01-16T10:00:00Z',
                    entryType: 'technical_note',
                    content: 'chore: automated commit narrative',
                    tags: ['commit-narrative'],
                    importanceScore: 0.9,
                },
                {
                    id: 9,
                    timestamp: '2025-01-15T10:00:00Z',
                    entryType: 'project_decision',
                    content: 'Architectural decision explaining why we chose X',
                    tags: ['architecture'],
                    importanceScore: 0.9,
                },
            ],
        }
        const db = createMockDb({
            searchEntries: vi.fn().mockImplementation((_q: string, opts: any) => {
                if (opts?.tags?.includes('session-summary') || opts?.entryType === 'retrospective') {
                    return { entries: [] }
                }
                return mixedEntries
            }),
        })
        const withGit = buildJournalContext(
            { db } as never,
            createMockConfig({ entryCount: 1, commitCount: 3, briefingImportanceThreshold: 0 }) as never
        )
        expect(withGit.latestEntries.map((e) => e.id)).toEqual([9])

        const withoutGit = buildJournalContext(
            { db } as never,
            createMockConfig({ entryCount: 1, commitCount: 0, briefingImportanceThreshold: 0 }) as never
        )
        expect(withoutGit.latestEntries.map((e) => e.id)).toEqual([10])
    })

    it('falls back to commit-narrative entries when commitCount > 0 and non-commit entries are insufficient', () => {
        const onlyCommits = {
            entries: [
                {
                    id: 22,
                    timestamp: '2025-01-17T10:00:00Z',
                    entryType: 'technical_note',
                    content: 'fix: commit narrative 2',
                    tags: ['commit-narrative'],
                    importanceScore: 0.9,
                },
                {
                    id: 21,
                    timestamp: '2025-01-16T10:00:00Z',
                    entryType: 'technical_note',
                    content: 'feat: commit narrative 1',
                    tags: ['commit-narrative'],
                    importanceScore: 0.9,
                },
            ],
        }
        const dbOnlyCommits = createMockDb({
            searchEntries: vi.fn().mockImplementation((_q: string, opts: any) => {
                if (opts?.tags?.includes('session-summary') || opts?.entryType === 'retrospective') {
                    return { entries: [] }
                }
                return onlyCommits
            }),
        })
        const fallbackAll = buildJournalContext(
            { db: dbOnlyCommits } as never,
            createMockConfig({ entryCount: 2, commitCount: 3, briefingImportanceThreshold: 0 }) as never
        )
        expect(fallbackAll.latestEntries.map((e) => e.id)).toEqual([22, 21])

        const mixed = {
            entries: [
                onlyCommits.entries[0],
                {
                    id: 20,
                    timestamp: '2025-01-15T10:00:00Z',
                    entryType: 'project_decision',
                    content: 'Single architectural decision',
                    tags: ['architecture'],
                    importanceScore: 0.9,
                },
                onlyCommits.entries[1],
            ],
        }
        const dbMixed = createMockDb({
            searchEntries: vi.fn().mockImplementation((_q: string, opts: any) => {
                if (opts?.tags?.includes('session-summary') || opts?.entryType === 'retrospective') {
                    return { entries: [] }
                }
                return mixed
            }),
        })
        const filled = buildJournalContext(
            { db: dbMixed } as never,
            createMockConfig({ entryCount: 2, commitCount: 3, briefingImportanceThreshold: 0, summaryCount: 2 }) as never
        )
        expect(filled.latestEntries.map((e) => e.id)).toEqual([20, 22])
        expect(dbMixed.searchEntries).toHaveBeenCalledWith(
            '',
            expect.objectContaining({ limit: 2, tags: ['session-summary'], sortBy: 'timestamp' })
        )
    })
})

describe('buildGraphContext', () => {
    it('uses narrow getGraphSummaryStats without calling full getStatistics when available', () => {
        const getGraphSummaryStats = vi.fn().mockReturnValue({
            totalRelationships: 6,
            avgPerEntry: 1.5,
            causalMetrics: { resolved: 2 },
        })
        const getStatistics = vi.fn()
        const getRelationshipHubs = vi.fn().mockReturnValue([])
        const getOrphanCount = vi.fn().mockReturnValue(1)

        const result = buildGraphContext(
            { db: { getGraphSummaryStats, getStatistics, getRelationshipHubs, getOrphanCount } } as never,
            'ws-narrow',
            4,
            { includeHubs: false, includeOrphanRatio: false }
        )

        expect(getGraphSummaryStats).toHaveBeenCalledWith('ws-narrow', 4)
        expect(getStatistics).not.toHaveBeenCalled()
        expect(getRelationshipHubs).not.toHaveBeenCalled()
        expect(getOrphanCount).not.toHaveBeenCalled()
        expect(result).toEqual({
            totalRelationships: 6,
            density: 1.5,
            causalMetrics: { resolved: 2 },
            topHubs: [],
            orphanRatio: undefined,
        })
    })

    it('falls back to getStatistics only when getGraphSummaryStats is absent', () => {
        const getStatistics = vi.fn().mockReturnValue({
            relationshipComplexity: { totalRelationships: 0, avgPerEntry: 0 },
            causalMetrics: {},
        })
        const result = buildGraphContext(
            { db: { getStatistics } } as never,
            'ws-legacy',
            3,
            { includeHubs: false, includeOrphanRatio: true }
        )
        expect(getStatistics).toHaveBeenCalledWith('week', undefined, undefined, false, 'ws-legacy')
        expect(result?.totalRelationships).toBe(0)
        expect(result?.orphanRatio).toBe(1)
    })

    it('keeps non-summary Latest entries when session-summary passes threshold and others fall below, and handles mixed-case tags', () => {
        const summaryEntry = {
            id: 50,
            timestamp: '2025-01-18T10:00:00Z',
            entryType: 'retrospective',
            content: '## Accomplished\n- Wrapped release',
            tags: ['Session-Summary'],
            importanceScore: 0.2,
        }
        const commitEntry = {
            id: 49,
            timestamp: '2025-01-17T10:00:00Z',
            entryType: 'technical_note',
            content: 'chore: automated commit log',
            tags: ['Commit-Narrative'],
            importanceScore: 0.4,
        }
        const noteEntry = {
            id: 48,
            timestamp: '2025-01-16T10:00:00Z',
            entryType: 'bug_fix',
            content: 'Fixed edge-case timeout on shutdown',
            tags: ['bug-fix'],
            importanceScore: 0.45,
        }
        const db = createMockDb({
            searchEntries: vi.fn().mockImplementation((_q: string, opts: any) => {
                if (opts?.tags?.includes('session-summary')) return { entries: [summaryEntry] }
                if (opts?.entryType === 'retrospective') return { entries: [] }
                return { entries: [summaryEntry, commitEntry, noteEntry] }
            }),
        })
        const res = buildJournalContext(
            { db } as never,
            createMockConfig({
                entryCount: 1,
                summaryCount: 1,
                commitCount: 3,
                briefingImportanceThreshold: 0.6,
            }) as never
        )
        expect(res.sessionSummaries?.map((s) => s.id)).toEqual([50])
        expect(res.latestEntries.map((e) => e.id)).toEqual([48])
    })

    it('skips team entry fetch when team active entry count is 0', () => {
        const searchEntries = vi.fn()
        const getRecentEntries = vi.fn()
        const teamDb = createMockDb({
            getActiveEntryCount: vi.fn().mockReturnValue(0),
            searchEntries,
            getRecentEntries,
        })
        const result = buildTeamContext(
            { teamDb } as never,
            createMockConfig({ includeTeam: true, entryCount: 3 }) as never
        )
        expect(result?.teamInfo.totalEntries).toBe(0)
        expect(searchEntries).not.toHaveBeenCalled()
        expect(getRecentEntries).not.toHaveBeenCalled()
    })
})


