/**
 * Session Briefing Audit — Round 13 Regression Suite
 *
 * Covers:
 * - P1-1: `clipPreview` places `…` inside closed inline code spans (backing up to `/`/`-`/`.`/`_`
 *   when >= 50% of `inner` remains) so clipped spans never read as complete identifiers.
 * - P1-2: `fetchIssuesAndPrs` + `formatUserMessage` suffix `+` (`N+ open`) when page length hits
 *   `issueCount` / `prLimit`, while exact counts below cap omit `+`.
 * - P1-3: `createFanOutGate` lets cold-cache `getRepoInfo()` start REST/`git` fan-out before sync
 *   SQLite queries run, and caps stalled resolution without leaking timers.
 * - P1-4: Conflicting `briefing_pr_count` vs `briefingPrCount` in one layer fails closed.
 * - P1-5: `resolveProjectRootAsync` never falls back to the server's own install directory.
 * - P2-1: `selectActiveThreads` collapses digit-variant series (`Pass 138` / `Pass 137`).
 * - P2-2: `Summary:` appends ` · Nd ago` when >= 2 days old and omits it when < 2 days old.
 * - P2-3: `buildBriefingSystemSummary` logs non-ENOENT file read errors (e.g. EISDIR) via debug.
 * - P2-4: `buildUnresolvedRepoBriefing` backtick-wraps the sanitized repo in its H1 heading.
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as crypto from 'node:crypto'
import { describe, it, expect, vi } from 'vitest'
import { extractPreview } from '../../src/handlers/resources/core/briefing/preview-helpers.js'
import {
    buildGraphPivots,
    previewLabel,
} from '../../src/handlers/resources/core/briefing/graph-pivots-section.js'
import { fetchIssuesAndPrs } from '../../src/handlers/resources/core/briefing/github-repo-and-kanban.js'
import { formatUserMessage } from '../../src/handlers/resources/core/briefing/user-message.js'
import { createFanOutGate } from '../../src/handlers/resources/core/briefing/fan-out.js'
import { resolveProjectRootAsync } from '../../src/handlers/resources/core/briefing/system-section-helpers.js'
import { buildBriefingSystemSummary } from '../../src/handlers/resources/core/briefing/system-section.js'
import { dynamicBriefingResource } from '../../src/handlers/resources/core/briefing/index.js'
import { DEFAULT_BRIEFING_CONFIG } from '../../src/handlers/resources/briefing-config.js'
import { updateConfigurationSchema } from '../../src/handlers/tools/admin/update_configuration.js'
import { logger } from '../../src/utils/logger.js'
import type { ResourceContext } from '../../src/handlers/resources/shared.js'

describe('Session Briefing Audit — Round 13', () => {
    describe('P1-1: clipPreview places ellipsis inside closed code spans', () => {
        it('backs up to the last identifier separator and closes with `…` inside single backticks', () => {
            const input =
                'Completed the 4-dimension `/memory-journal-mcp-audit-session-briefing` pass cleanly'
            const out = extractPreview(input, 60, { firstLineOnly: true })
            expect(out).toBe('Completed the 4-dimension `/memory-journal-mcp-audit-…`')
            expect(out.length).toBeLessThanOrEqual(61)
            expect(previewLabel(input)).toContain('`/memory-journal-mcp-audit-…`')
        })

        it('keeps the full inner slice when no separator appears in the second half', () => {
            const input = 'Inspecting `supercalifragilisticexpialidociousidentifiername` now'
            const out = extractPreview(input, 40, { firstLineOnly: true })
            expect(out.endsWith('…`')).toBe(true)
            expect(out.length).toBeLessThanOrEqual(41)
            expect(out).not.toContain('`…')
        })
    })

    describe('P1-2: capped issue and PR counts render with + suffix', () => {
        it('flags issuesCapped and prsCapped only when returned page hits the fetch limit', async () => {
            const github = {
                getIssues: vi.fn().mockResolvedValue([
                    { number: 1, title: 'Issue 1' },
                    { number: 2, title: 'Issue 2' },
                ]),
                getPullRequests: vi.fn().mockResolvedValue([
                    { number: 10, title: 'PR 10', state: 'OPEN', url: 'https://github.com/o/r/pull/10' },
                ]),
            }
            const res = await fetchIssuesAndPrs(github as never, 'o', 'r', {
                ...DEFAULT_BRIEFING_CONFIG,
                issueCount: 2,
                prCount: 3,
                prStatusBreakdown: false,
            })
            expect(res.issuesCapped).toBe(true)
            expect(res.prsCapped).toBeUndefined()
        })

        it('renders N+ open when capped and exact N open when uncapped', () => {
            const cappedMsg = formatUserMessage({
                repoName: 'o/r',
                branchName: 'main',
                ciStatus: 'unknown',
                ciSuppressed: true,
                totalEntries: 1,
                latestPreviews: ['#1 (technical_note): note'],
                summaryPreviews: null,
                github: {
                    repo: 'o/r',
                    branch: 'main',
                    ci: 'unknown',
                    openIssues: 2,
                    openIssuesCapped: true,
                    openIssueList: [
                        { number: 1, title: 'First' },
                        { number: 2, title: 'Second' },
                    ],
                    openPRs: 3,
                    openPRsCapped: true,
                    openPrList: [{ number: 10, title: 'PR 10', state: 'OPEN' }],
                    milestones: [],
                },
            })
            expect(cappedMsg).toContain('Issues: 2+ open:')
            expect(cappedMsg).toContain('PRs: 3+ open:')

            const exactMsg = formatUserMessage({
                repoName: 'o/r',
                branchName: 'main',
                ciStatus: 'unknown',
                ciSuppressed: true,
                totalEntries: 1,
                latestPreviews: ['#1 (technical_note): note'],
                summaryPreviews: null,
                github: {
                    repo: 'o/r',
                    branch: 'main',
                    ci: 'unknown',
                    openIssues: 1,
                    openIssueList: [{ number: 1, title: 'Only' }],
                    openPRs: 1,
                    openPrList: [{ number: 10, title: 'Only PR', state: 'OPEN' }],
                    milestones: [],
                },
            })
            expect(exactMsg).toContain('Issues: 1 open:')
            expect(exactMsg).not.toContain('Issues: 1+ open:')
            expect(exactMsg).toContain('PRs: 1 open:')
            expect(exactMsg).not.toContain('PRs: 1+ open:')
        })
    })

    describe('P1-3: bounded cold-cache fan-out gate', () => {
        it('lets cold async startup signal before sync work begins and caps stalled tasks', async () => {
            const events: string[] = []
            const gate = createFanOutGate(200)
            queueMicrotask(() => {
                setImmediate(() => {
                    events.push('github-fanout-started')
                    gate.githubStarted()
                })
                gate.systemStarted()
            })
            await gate.wait()
            events.push('sync-sqlite')
            expect(events).toEqual(['github-fanout-started', 'sync-sqlite'])

            // Stalled branch resolves at cap without hanging.
            const stalledGate = createFanOutGate(5)
            await expect(stalledGate.wait()).resolves.toBeUndefined()
        })
    })

    describe('P1-4: conflicting legacy PR alias spellings fail closed', () => {
        it('rejects conflicting briefing_pr_count and briefingPrCount in the same layer', () => {
            expect(() =>
                updateConfigurationSchema.parse({
                    briefing_pr_count: 5,
                    briefingPrCount: 2,
                })
            ).toThrow()

            const same = updateConfigurationSchema.parse({
                briefing_pr_count: 4,
                briefingPrCount: '4',
            })
            expect(same.briefing_prs).toBe(4)
        })
    })

    describe('P1-5: resolveProjectRootAsync avoids install-dir scope bleed', () => {
        it('returns the target directory itself when no package.json exists in its ancestors', async () => {
            const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `mj-r13-${crypto.randomUUID()}-`))
            try {
                const resolved = await resolveProjectRootAsync(tmpDir)
                expect(path.resolve(resolved)).toBe(path.resolve(tmpDir))
                expect(resolved.toLowerCase()).not.toContain('memory-journal-mcp')
            } finally {
                fs.rmSync(tmpDir, { recursive: true, force: true })
            }
        })
    })

    describe('P2-1: digit-normalized near-duplicate active-thread collapse', () => {
        it('collapses Pass 138 and Pass 137 hubs to the highest-scored one and promotes the next distinct hub', () => {
            const getActiveThreads = vi.fn().mockReturnValue([
                {
                    entryId: 17949,
                    entryType: 'project_decision',
                    content: 'Pass 138 Full-Repository Adversarial Performance Audit summary',
                    recentLinks: 3,
                },
                {
                    entryId: 17945,
                    entryType: 'project_decision',
                    content: 'Pass 137 Full-Repository Adversarial Performance Audit summary',
                    recentLinks: 3,
                },
                {
                    entryId: 18049,
                    entryType: 'retrospective',
                    content: 'Session briefing audit round 12 convergence notes',
                    recentLinks: 4,
                },
                {
                    entryId: 18060,
                    entryType: 'bug_fix',
                    content: 'SQLite FTS5 query sanitizer hardening fix',
                    recentLinks: 2,
                },
            ])
            const mockDb = {
                getRelationshipDegrees: vi.fn().mockReturnValue(new Map()),
                getActiveThreads,
                getRecentLinkageStats: vi.fn().mockReturnValue({ recentEntries: 10, unlinkedEntries: 0 }),
            } as unknown as NonNullable<ResourceContext['db']>

            const pivots = buildGraphPivots({ db: mockDb }, 'ws-r13', [], [])
            expect(pivots?.activeThreads.map((t) => t.id)).toEqual([17949, 18049, 18060])
        })
    })

    describe('P2-2 & P2-4: stale Summary age suffix and backticked unresolved H1', () => {
        it('appends relative age to Summary when >= 2 days old and omits it when fresh', async () => {
            const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString()
            const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString()
            const makeCtx = (ts: string) =>
                ({
                    db: {
                        getActiveEntryCount: vi.fn().mockReturnValue(1),
                        searchEntries: vi.fn().mockImplementation((_q: string, opts: { tags?: string[] }) => {
                            if (opts.tags?.includes('session-summary')) {
                                return [
                                    {
                                        id: 501,
                                        timestamp: ts,
                                        entryType: 'retrospective',
                                        content: '## Accomplished\nFinished migration\n## Unfinished / Blocked\nNone\n## Context for Next Session\nNone\n## Commits\nNone',
                                        tags: ['session-summary'],
                                    },
                                ]
                            }
                            return []
                        }),
                        getGraphSummaryStats: vi.fn().mockReturnValue({
                            totalRelationships: 0,
                            activeEntries: 1,
                            causalMetrics: {},
                        }),
                    },
                    briefingConfig: {
                        ...DEFAULT_BRIEFING_CONFIG,
                        entryCount: 0,
                        summaryCount: 1,
                        commitCount: 0,
                        graphPivots: false,
                        insights: false,
                        projectRegistry: {
                            'ws-age': { project_number: 1 },
                        },
                    },
                }) as unknown as ResourceContext

            const staleRes = await dynamicBriefingResource.handler('memory://briefing/ws-age', makeCtx(eightDaysAgo))
            expect(String(staleRes.data)).toContain('#501 (retrospective) · 8d ago:')

            const freshRes = await dynamicBriefingResource.handler('memory://briefing/ws-age', makeCtx(twoHoursAgo))
            expect(String(freshRes.data)).toContain('#501 (retrospective):')
            expect(String(freshRes.data)).not.toContain('d ago:')
        })

        it('wraps sanitized repo identifier in backticks inside unresolved briefing H1', async () => {
            const res = await dynamicBriefingResource.handler('memory://briefing/foo*bar', {
                db: {} as never,
                briefingConfig: {
                    projectRegistry: {
                        'known-repo': { project_number: 1 },
                    },
                },
            } as unknown as ResourceContext)
            expect(String(res.data)).toContain('# Briefing · `foo_bar`')
        })
    })

    describe('P2-3: system-section logs non-ENOENT file read errors', () => {
        it('emits logger.debug when CHANGELOG.md is a directory (EISDIR) rather than silently swallowing', async () => {
            const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `mj-r13-eisdir-${crypto.randomUUID()}-`))
            const debugSpy = vi.spyOn(logger, 'debug')
            try {
                fs.mkdirSync(path.join(tmpDir, 'CHANGELOG.md'))
                const summary = await buildBriefingSystemSummary(
                    { ...DEFAULT_BRIEFING_CONFIG, commitCount: 0 },
                    null,
                    tmpDir,
                    0,
                    'ws-eisdir'
                )
                expect(summary.lastReleaseDaysAgo).toBeNull()
                expect(
                    debugSpy.mock.calls.some(
                        ([msg, meta]) =>
                            String(msg).includes('optional briefing file') &&
                            (meta as { operation?: string } | undefined)?.operation === 'changelog'
                    )
                ).toBe(true)
            } finally {
                debugSpy.mockRestore()
                fs.rmSync(tmpDir, { recursive: true, force: true })
            }
        })
    })

    describe('H1: network-transport allowedIoRoots realpath containment in system-section', () => {
        it('suppresses targetRepoPath outside allowedIoRoots or when allowedIoRoots is unset/empty, and allows contained realpaths', async () => {
            const allowedDir = fs.mkdtempSync(path.join(os.tmpdir(), `mj-r13-allow-${crypto.randomUUID()}-`))
            const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), `mj-r13-out-${crypto.randomUUID()}-`))
            try {
                fs.mkdirSync(path.join(allowedDir, 'test-server'), { recursive: true })
                fs.writeFileSync(path.join(allowedDir, 'test-server', 'code-map.md'), '# Code Map\n', 'utf-8')
                fs.mkdirSync(path.join(outsideDir, 'test-server'), { recursive: true })
                fs.writeFileSync(path.join(outsideDir, 'test-server', 'code-map.md'), '# Outside\n', 'utf-8')

                const unsetSummary = await buildBriefingSystemSummary(
                    { ...DEFAULT_BRIEFING_CONFIG, commitCount: 0, allowedIoRoots: [] },
                    null,
                    outsideDir,
                    0,
                    'ws-net-unset',
                    { runtime: { networkTransport: true } }
                )
                expect(unsetSummary.hasLocalRepo).toBe(false)
                expect(unsetSummary.codeMapPath).toBeNull()
                expect(unsetSummary.gitHistory).toBeNull()

                const outsideSummary = await buildBriefingSystemSummary(
                    { ...DEFAULT_BRIEFING_CONFIG, commitCount: 0, allowedIoRoots: [allowedDir] },
                    null,
                    outsideDir,
                    0,
                    'ws-net-out',
                    { runtime: { networkTransport: true } }
                )
                expect(outsideSummary.hasLocalRepo).toBe(false)
                expect(outsideSummary.codeMapPath).toBeNull()
                expect(outsideSummary.gitHistory).toBeNull()

                const insideSummary = await buildBriefingSystemSummary(
                    { ...DEFAULT_BRIEFING_CONFIG, commitCount: 0, allowedIoRoots: [allowedDir] },
                    null,
                    allowedDir,
                    0,
                    'ws-net-in',
                    { runtime: { networkTransport: true } }
                )
                expect(insideSummary.hasLocalRepo).toBe(true)
                expect(insideSummary.codeMapPath).toBe('test-server/code-map.md')
            } finally {
                fs.rmSync(allowedDir, { recursive: true, force: true })
                fs.rmSync(outsideDir, { recursive: true, force: true })
            }
        })
    })
})
