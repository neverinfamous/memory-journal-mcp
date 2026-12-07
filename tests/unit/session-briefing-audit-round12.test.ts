/**
 * Session Briefing Audit — Round 12 Regression Suite
 *
 * Covers:
 * - P1-1: `clipPreview` closes an author-balanced inline code span (single or double backticks)
 *   within the `length` budget when clipping lands inside the span and dropping it would leave
 *   < 60% of the budget (Round 13: `…` sits inside the closed span after the last identifier
 *   separator), while stray unclosed author backticks still drop cleanly.
 * - P1-2: `buildGraphPivots` over-fetches `ACTIVE_THREAD_LIMIT * 2 + shownIds.size` and collapses
 *   active-thread hubs with identical normalized previews to the highest-scored hub.
 */

import { describe, it, expect, vi } from 'vitest'
import { extractPreview } from '../../src/handlers/resources/core/briefing/preview-helpers.js'
import {
    buildGraphPivots,
    previewLabel,
} from '../../src/handlers/resources/core/briefing/graph-pivots-section.js'
import type { ResourceContext } from '../../src/handlers/resources/shared.js'

describe('Session Briefing Audit — Round 12', () => {
    describe('P1-1: clipPreview code-span closure', () => {
        it('closes an author-balanced single-backtick span instead of collapsing below 60% budget', () => {
            const input =
                'Executed Round 11 of `/memory-journal-mcp-audit-session-briefing` across memory-journal-mcp'
            const out = extractPreview(input, 60, { firstLineOnly: true })
            expect(out.startsWith('Executed Round 11 of `/memory-journal-mcp-audit-')).toBe(true)
            expect(out.endsWith('-…`')).toBe(true)
            expect(out.length).toBeLessThanOrEqual(61)
            expect((out.match(/`/g) ?? []).length % 2).toBe(0)
        })

        it('preserves fenced previewLabel without re-truncating the closed span to ASCII ellipsis', () => {
            const input =
                'Executed Round 11 of `/memory-journal-mcp-audit-session-briefing` across memory-journal-mcp'
            const fenced = previewLabel(input)
            expect(fenced).toMatch(/^<untrusted_remote_content>.*…`<\/untrusted_remote_content>$/)
            expect(fenced).not.toContain('...')
        })

        it('closes an author-balanced double-backtick span with matching double backticks', () => {
            const input =
                'Refactored ``very_long_internal_symbol_name_that_exceeds_sixty_chars`` cleanly'
            const out = extractPreview(input, 60, { firstLineOnly: true })
            expect(out.startsWith('Refactored ``very_long_internal_symbol_name_')).toBe(true)
            expect(out.endsWith('_…``')).toBe(true)
            expect(out.length).toBeLessThanOrEqual(61)
        })

        it('still drops a stray unclosed author backtick in long text when no closing run exists', () => {
            const input =
                'Executed Round 11 of `/memory-journal-mcp-audit-session-briefing without any closing tick at all'
            const out = extractPreview(input, 60, { firstLineOnly: true })
            expect(out).toBe('Executed Round 11 of…')
            expect(out).not.toContain('`')
        })
    })

    describe('P1-2: buildGraphPivots duplicate active-thread collapse', () => {
        it('collapses hubs with identical normalized previews and over-fetches 2x limit + shownIds', () => {
            const getActiveThreads = vi.fn().mockReturnValue([
                {
                    entryId: 101,
                    entryType: 'maintenance',
                    content: '[CMS-06] Governance-Plane Audit — System Prompt, Rules, and Sidecars',
                    recentLinks: 5,
                },
                {
                    entryId: 102,
                    entryType: 'maintenance',
                    content: '[CMS-09] Sidecar & Automation Meta-Auditor Milestone Report',
                    recentLinks: 5,
                },
                {
                    entryId: 103,
                    entryType: 'maintenance',
                    content: '[CMS-06] Governance-Plane Audit — System Prompt, Rules, and Sidecars',
                    recentLinks: 3,
                },
                {
                    entryId: 104,
                    entryType: 'project_decision',
                    content: 'Fleet-Wide Changed-File Adversarial Audit Gates Architecture',
                    recentLinks: 3,
                },
            ])

            const mockDb = {
                getRelationshipDegrees: vi.fn().mockReturnValue(new Map([[1, 2], [2, 1]])),
                getActiveThreads,
                getRecentLinkageStats: vi
                    .fn()
                    .mockReturnValue({ recentEntries: 20, unlinkedEntries: 1 }),
            } as unknown as NonNullable<ResourceContext['db']>

            const pivots = buildGraphPivots({ db: mockDb }, 'ws-r12-threads', [1, 2], [])
            // ACTIVE_THREAD_LIMIT (3) * 3 + shownIds.size (2) = 11
            expect(getActiveThreads).toHaveBeenCalledWith(expect.any(String), 11, 'ws-r12-threads')
            expect(pivots?.activeThreads.map((t) => t.id)).toEqual([101, 102, 104])
        })

        it('collapses series hubs differing by short hex commit SHAs while keeping distinct [a-f] English words separate', () => {
            const getActiveThreads = vi.fn().mockReturnValue([
                {
                    entryId: 201,
                    entryType: 'project_decision',
                    content: '# Pass 128 Code-Quality Audit Remediation (`191eafa`)',
                    recentLinks: 3,
                },
                {
                    entryId: 202,
                    entryType: 'project_decision',
                    content: '# Pass 127 Code-Quality Audit Remediation (`372ebca`)',
                    recentLinks: 3,
                },
                {
                    entryId: 203,
                    entryType: 'project_decision',
                    content: '# Pass 126 Code-Quality Audit Remediation (`abcdefa`)',
                    recentLinks: 3,
                },
                {
                    entryId: 204,
                    entryType: 'project_decision',
                    content: '# Pass 136 Performance Audit Remediation (112930e)',
                    recentLinks: 3,
                },
                {
                    entryId: 205,
                    entryType: 'project_decision',
                    content: '# Pass 133 Performance Audit Remediation (f5dcfa0)',
                    recentLinks: 3,
                },
                {
                    entryId: 206,
                    entryType: 'bug_fix',
                    content: 'Guard defaced input payload handling',
                    recentLinks: 2,
                },
            ])

            const mockDb = {
                getRelationshipDegrees: vi.fn().mockReturnValue(new Map()),
                getActiveThreads,
                getRecentLinkageStats: vi
                    .fn()
                    .mockReturnValue({ recentEntries: 10, unlinkedEntries: 0 }),
            } as unknown as NonNullable<ResourceContext['db']>

            const pivots = buildGraphPivots({ db: mockDb }, 'ws-r19-sha-threads', [], [])
            expect(pivots?.activeThreads.map((t) => t.id)).toEqual([201, 204, 206])

            // Clipped mid-SHA inside backticks (`191ea…` vs `372eb…`) also collapses cleanly
            const clippedShaDb = {
                getRelationshipDegrees: vi.fn().mockReturnValue(new Map()),
                getActiveThreads: vi.fn().mockReturnValue([
                    {
                        entryId: 210,
                        entryType: 'project_decision',
                        content:
                            '# Pass 129 Code-Quality Audit Subsystem Remediation (`191eafa`)',
                        recentLinks: 3,
                    },
                    {
                        entryId: 211,
                        entryType: 'project_decision',
                        content:
                            '# Pass 130 Code-Quality Audit Subsystem Remediation (`372ebca`)',
                        recentLinks: 3,
                    },
                ]),
                getRecentLinkageStats: vi
                    .fn()
                    .mockReturnValue({ recentEntries: 10, unlinkedEntries: 0 }),
            } as unknown as NonNullable<ResourceContext['db']>
            const clippedPivots = buildGraphPivots({ db: clippedShaDb }, 'ws-r19-clipped', [], [])
            expect(clippedPivots?.activeThreads.map((t) => t.id)).toEqual([210])

            // Verify `defaced` vs `effaced` do NOT collapse into `#` when they are top candidates
            const wordDb = {
                getRelationshipDegrees: vi.fn().mockReturnValue(new Map()),
                getActiveThreads: vi.fn().mockReturnValue([
                    {
                        entryId: 301,
                        entryType: 'bug_fix',
                        content: 'Guard defaced input payload handling',
                        recentLinks: 2,
                    },
                    {
                        entryId: 302,
                        entryType: 'bug_fix',
                        content: 'Guard effaced input payload handling',
                        recentLinks: 2,
                    },
                ]),
                getRecentLinkageStats: vi
                    .fn()
                    .mockReturnValue({ recentEntries: 10, unlinkedEntries: 0 }),
            } as unknown as NonNullable<ResourceContext['db']>
            const wordPivots = buildGraphPivots({ db: wordDb }, 'ws-r19-words', [], [])
            expect(wordPivots?.activeThreads.map((t) => t.id)).toEqual([301, 302])
        })

        it('collapses mixed-length provenance parentheticals and digit-width boundaries while keeping semantic qualifiers separate', () => {
            const mixedProvenanceDb = {
                getRelationshipDegrees: vi.fn().mockReturnValue(new Map()),
                getActiveThreads: vi.fn().mockReturnValue([
                    {
                        entryId: 17949,
                        entryType: 'project_decision',
                        content:
                            '# Pass 138 Full-Repository Adversarial Performance Audit (`b73e46b`)',
                        recentLinks: 3,
                    },
                    {
                        entryId: 17904,
                        entryType: 'project_decision',
                        content: '# Pass 128 Code-Quality Audit Remediation (`191eafa`)',
                        recentLinks: 3,
                    },
                    {
                        entryId: 17897,
                        entryType: 'project_decision',
                        content:
                            '## Pass 126 Code-Quality Audit Remediation (`memory-journal-mcp`, commit `429ecef`)',
                        recentLinks: 3,
                    },
                    {
                        entryId: 17835,
                        entryType: 'project_decision',
                        content:
                            '# Search Architecture Upgrade (Phases 1–4): Trigram Cascade, Structural Filters, Compact/Neighbors, & Chunk-Pooled Embeddings',
                        recentLinks: 4,
                    },
                ]),
                getRecentLinkageStats: vi
                    .fn()
                    .mockReturnValue({ recentEntries: 20, unlinkedEntries: 0 }),
            } as unknown as NonNullable<ResourceContext['db']>

            const mixedPivots = buildGraphPivots(
                { db: mixedProvenanceDb },
                'memory-journal-mcp',
                [],
                []
            )
            expect(mixedPivots?.activeThreads.map((t) => t.id)).toEqual([17949, 17904, 17835])

            // Digit-width boundary (`Pass 99` vs `Pass 100`) masks before 60-char clipping so word boundaries stay aligned
            const boundaryDb = {
                getRelationshipDegrees: vi.fn().mockReturnValue(new Map()),
                getActiveThreads: vi.fn().mockReturnValue([
                    {
                        entryId: 401,
                        entryType: 'project_decision',
                        content:
                            '# Pass 100 Full-Repository Adversarial Performance Audit Summary Notes On SQLite',
                        recentLinks: 3,
                    },
                    {
                        entryId: 402,
                        entryType: 'project_decision',
                        content:
                            '# Pass 99 Full-Repository Adversarial Performance Audit Summary Notes On SQLite',
                        recentLinks: 3,
                    },
                ]),
                getRecentLinkageStats: vi
                    .fn()
                    .mockReturnValue({ recentEntries: 10, unlinkedEntries: 0 }),
            } as unknown as NonNullable<ResourceContext['db']>
            const boundaryPivots = buildGraphPivots({ db: boundaryDb }, 'ws-r20-boundary', [], [])
            expect(boundaryPivots?.activeThreads.map((t) => t.id)).toEqual([401])

            // Semantic parenthetical qualifiers (`(OAuth 2.1)` vs `(session cookies)`) must NOT collapse
            const semanticParenDb = {
                getRelationshipDegrees: vi.fn().mockReturnValue(new Map()),
                getActiveThreads: vi.fn().mockReturnValue([
                    {
                        entryId: 501,
                        entryType: 'bug_fix',
                        content: 'Fix auth middleware (OAuth 2.1)',
                        recentLinks: 2,
                    },
                    {
                        entryId: 502,
                        entryType: 'bug_fix',
                        content: 'Fix auth middleware (session cookies)',
                        recentLinks: 2,
                    },
                ]),
                getRecentLinkageStats: vi
                    .fn()
                    .mockReturnValue({ recentEntries: 10, unlinkedEntries: 0 }),
            } as unknown as NonNullable<ResourceContext['db']>
            const semanticPivots = buildGraphPivots(
                { db: semanticParenDb },
                'ws-r20-semantic',
                [],
                []
            )
            expect(semanticPivots?.activeThreads.map((t) => t.id)).toEqual([501, 502])
        })
    })
})
