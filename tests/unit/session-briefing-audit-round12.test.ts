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
            // ACTIVE_THREAD_LIMIT (3) * 2 + shownIds.size (2) = 8
            expect(getActiveThreads).toHaveBeenCalledWith(expect.any(String), 8, 'ws-r12-threads')
            expect(pivots?.activeThreads.map((t) => t.id)).toEqual([101, 102, 104])
        })
    })
})
