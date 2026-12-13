/**
 * Session Briefing Audit — Round 10 Regression Suite
 *
 * Covers:
 * - P1-1: GitHub REST/git fan-out starts before synchronous SQLite journal queries
 * - P1-2: Stale-anchor summary excludes `maintenance` entries and `session-summary` retrospectives
 *   while preserving `idx_entry_anchors_stale` index usage
 * - P1-3: Active threads require >= 2 peers with `peer_weight >= 0.2`
 * - P1-5: `update_configuration` accepts string booleans ("true"/"false"/"1"/"0") with
 *   `parseBriefingConfigValue` parity and rejects invalid strings
 * - P2-1: `Stale anchors:` sample IDs prefer unshown IDs not already in `Latest:`
 * - P2-3: Conflicting camel/snake `briefing_*` aliases fail closed while equal pairs succeed
 * - P2-5: `memory://agent-context?session_id=` rejects >128 chars or C0/C1 control characters
 */

import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, it, expect, vi, afterEach } from 'vitest'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import {
    buildStaleAnchorSummarySql,
    queryStaleAnchorSummary,
} from '../../src/database/sqlite-adapter/graph-pivots-signals.js'
import { queryActiveThreads } from '../../src/database/sqlite-adapter/graph-pivots.js'
import { readResource } from '../../src/handlers/resources/index.js'
import {
    DEFAULT_BRIEFING_CONFIG,
} from '../../src/handlers/resources/shared.js'
import { buildGraphPivots } from '../../src/handlers/resources/core/briefing/graph-pivots-section.js'
import {
    updateConfigurationSchema,
    updateConfigurationSchemaMcp,
} from '../../src/handlers/tools/admin/update_configuration.js'
import { parseBriefingConfigValue } from '../../src/utils/config-manager-helpers.js'
import type { GitHubIntegration } from '../../src/github/github-integration/index.js'

const createdTmpDirs: string[] = []

async function createTempDb(): Promise<DatabaseAdapter> {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `mj-round10-${crypto.randomUUID()}-`))
    createdTmpDirs.push(tmpDir)
    const adapter = new DatabaseAdapter(path.join(tmpDir, 'test.db'))
    await adapter.initialize()
    return adapter
}

afterEach(() => {
    while (createdTmpDirs.length > 0) {
        const dir = createdTmpDirs.pop()
        if (dir !== undefined) {
            fs.rmSync(dir, { recursive: true, force: true })
        }
    }
})

describe('Session Briefing Audit — Round 10', () => {
    it('P1-1: starts GitHub REST/git fan-out before synchronous SQLite journal queries', async () => {
        const db = await createTempDb()
        try {
            const callOrder: string[] = []
            const origGetActiveEntryCount = db.getActiveEntryCount.bind(db)
            vi.spyOn(db, 'getActiveEntryCount').mockImplementation((...args) => {
                callOrder.push('journal:getActiveEntryCount')
                return origGetActiveEntryCount(...args)
            })

            const mockGithub = {
                getRepoInfo: vi.fn().mockResolvedValue({
                    owner: 'octocat',
                    repo: 'demo-repo',
                    branch: 'main',
                }),
                isApiAvailable: vi.fn().mockReturnValue(true),
                getLocalGitStatus: vi.fn().mockImplementation(() => {
                    callOrder.push('github:getLocalGitStatus')
                    return Promise.resolve({
                        modified: 0,
                        untracked: 0,
                        ahead: 0,
                        behind: 0,
                        resolvedIssues: [],
                    })
                }),
                getWorkflowRuns: vi.fn().mockImplementation(() => {
                    callOrder.push('github:getWorkflowRuns')
                    return Promise.resolve([])
                }),
                getIssues: vi.fn().mockResolvedValue([]),
                getPullRequests: vi.fn().mockResolvedValue([]),
                getMilestones: vi.fn().mockResolvedValue([]),
                getRepoStats: vi.fn().mockResolvedValue(null),
                getTrafficData: vi.fn().mockResolvedValue(null),
            } as unknown as GitHubIntegration

            const briefingConfig = {
                ...DEFAULT_BRIEFING_CONFIG,
                commitCount: 0,
                workflowCount: 1,
                milestoneCount: 0,
                insights: false,
            }

            await readResource(
                'memory://briefing?pin_session=false',
                db,
                undefined,
                undefined,
                mockGithub,
                undefined,
                briefingConfig
            )

            const ghIdx = callOrder.indexOf('github:getLocalGitStatus')
            const journalIdx = callOrder.indexOf('journal:getActiveEntryCount')
            expect(ghIdx).toBeGreaterThanOrEqual(0)
            expect(journalIdx).toBeGreaterThanOrEqual(0)
            expect(ghIdx).toBeLessThan(journalIdx)
        } finally {
            db.close()
        }
    })

    it('P1-2: stale-anchor summary excludes maintenance and session-summary entries and preserves index scan', async () => {
        const db = await createTempDb()
        try {
            const rawDb = (
                db as unknown as {
                    connection: { getNativeDb: () => Parameters<typeof queryStaleAnchorSummary>[0] }
                }
            ).connection.getNativeDb()

            const decision = db.createEntry({
                content: 'Architectural decision on stale anchor filtering',
                entryType: 'project_decision',
                workspaceId: 'ws-r10',
                impactScore: 0.9,
                anchors: [{ anchorPath: 'src/decision.ts', anchorType: 'file' }],
            })
            const maintenance = db.createEntry({
                content: '[CMS-08] Daily maintenance anchor sweep',
                entryType: 'maintenance',
                workspaceId: 'ws-r10',
                impactScore: 0.85,
                significanceType: 'milestone',
                anchors: [{ anchorPath: 'src/maint.ts', anchorType: 'file' }],
            })
            const summary = db.createEntry({
                content: '## Accomplished\nWrapped up session work.',
                entryType: 'retrospective',
                tags: ['session-summary'],
                workspaceId: 'ws-r10',
                impactScore: 0.9,
                significanceType: 'milestone',
                anchors: [{ anchorPath: 'src/summary.ts', anchorType: 'file' }],
            })

            rawDb
                .prepare("UPDATE entry_anchors SET status = 'stale' WHERE entry_id IN (?, ?, ?)")
                .run(decision.id, maintenance.id, summary.id)

            const stale = queryStaleAnchorSummary(rawDb, 10, 'ws-r10', Date.now())
            expect(stale.totalStaleEntries).toBe(1)
            expect(stale.entryIds).toEqual([decision.id])

            const planRows = rawDb
                .prepare(`EXPLAIN QUERY PLAN ${buildStaleAnchorSummarySql(true)}`)
                .all('ws-r10', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 3) as {
                detail: string
            }[]
            expect(planRows.some((r) => r.detail.includes('idx_entry_anchors_stale'))).toBe(true)
        } finally {
            db.close()
        }
    })

    it('P1-3: active threads require at least 2 peers with peer_weight >= 0.2', async () => {
        const db = await createTempDb()
        try {
            const rawDb = (
                db as unknown as {
                    connection: { getNativeDb: () => Parameters<typeof queryActiveThreads>[0] }
                }
            ).connection.getNativeDb()
            const nowMs = Date.parse('2026-12-05T12:00:00.000Z')
            const nowIso = new Date(nowMs).toISOString()
            const sinceIso = new Date(nowMs - 14 * 86_400_000).toISOString()
            const freshIso = new Date(nowMs - 1 * 86_400_000).toISOString()
            const staleEdgeIso = new Date(nowMs - 13 * 86_400_000).toISOString()

            const weakHub = db.createEntry({
                content: 'Old hub with one fresh and one 13-day inbound peer',
                entryType: 'retrospective',
                workspaceId: 'ws-threads',
            })
            const strongHub = db.createEntry({
                content: 'Active architectural hub with two fresh inbound peers',
                entryType: 'project_decision',
                workspaceId: 'ws-threads',
            })
            const p1 = db.createEntry({ content: 'Peer 1', workspaceId: 'ws-threads' })
            const p2 = db.createEntry({ content: 'Peer 2', workspaceId: 'ws-threads' })
            const p3 = db.createEntry({ content: 'Peer 3', workspaceId: 'ws-threads' })
            const p4 = db.createEntry({ content: 'Peer 4', workspaceId: 'ws-threads' })

            const insertRel = rawDb.prepare(
                'INSERT INTO relationships (from_entry_id, to_entry_id, relationship_type, created_at) VALUES (?, ?, ?, ?)'
            )
            // weakHub: 1 fresh (weight ~0.90) + 1 13-day old (weight ~0.05 < 0.2) -> excluded
            insertRel.run(p1.id, weakHub.id, 'references', freshIso)
            insertRel.run(p2.id, weakHub.id, 'references', staleEdgeIso)
            // strongHub: 2 fresh peers (each weight ~0.90 >= 0.2) -> included
            insertRel.run(p3.id, strongHub.id, 'references', freshIso)
            insertRel.run(p4.id, strongHub.id, 'references', freshIso)

            const threads = queryActiveThreads(rawDb, sinceIso, 5, 'ws-threads', nowIso)
            expect(threads.map((t) => t.entryId)).toEqual([strongHub.id])
        } finally {
            db.close()
        }
    })

    it('P1-5: update_configuration accepts string booleans with parseBriefingConfigValue parity and rejects invalid inputs', () => {
        const validCases: readonly (readonly [string, boolean])[] = [
            ['false', false],
            [' TRUE ', true],
            ['0', false],
            ['1', true],
        ]
        for (const [raw, expected] of validCases) {
            expect(parseBriefingConfigValue(raw, 'boolean')).toBe(expected)
            const parsedHandler = updateConfigurationSchema.parse({
                briefing_graph: raw,
                briefing_insights: raw,
                briefing_include_team: raw,
                briefing_pr_status: raw,
                briefing_workflow_status: raw,
                briefing_copilot: raw,
            })
            expect(parsedHandler.briefing_graph).toBe(expected)
            expect(parsedHandler.briefing_insights).toBe(expected)
            expect(parsedHandler.briefing_include_team).toBe(expected)
            expect(parsedHandler.briefing_pr_status).toBe(expected)
            expect(parsedHandler.briefing_workflow_status).toBe(expected)
            expect(parsedHandler.briefing_copilot).toBe(expected)

            const parsedMcp = updateConfigurationSchemaMcp.parse({
                briefing_graph: raw,
                briefing_copilot: raw,
            })
            expect(parsedMcp.briefing_graph).toBe(raw)
        }

        for (const invalid of ['yes', '', 2]) {
            expect(parseBriefingConfigValue(invalid, 'boolean')).toBeUndefined()
            expect(() => updateConfigurationSchema.parse({ briefing_graph: invalid })).toThrow()
        }
    })

    it('P2-1: buildGraphPivots prefers unshown stale-anchor IDs before falling back to shown IDs', async () => {
        const db = await createTempDb()
        try {
            const staleSpy = vi.spyOn(db, 'getStaleAnchorSummary').mockReturnValue({
                totalStaleEntries: 5,
                entryIds: [101, 102, 201, 202, 203],
            })
            const pivots = buildGraphPivots({ db }, 'ws-dedup', [101, 102], [])
            expect(staleSpy).toHaveBeenCalledWith(5, 'ws-dedup')
            expect(pivots?.staleAnchors).toEqual({
                totalStaleEntries: 5,
                entryIds: [201, 202, 203],
            })

            staleSpy.mockReturnValue({
                totalStaleEntries: 3,
                entryIds: [101, 201, 102],
            })
            const fallbackPivots = buildGraphPivots({ db }, 'ws-dedup', [101, 102], [])
            expect(fallbackPivots?.staleAnchors).toEqual({
                totalStaleEntries: 3,
                entryIds: [201, 101, 102],
            })
        } finally {
            db.close()
        }
    })

    it('P2-3: update_configuration fails closed on conflicting camel/snake briefing keys and allows equal pairs', () => {
        expect(() =>
            updateConfigurationSchema.parse({ briefing_entries: 0, briefingEntries: 5 })
        ).toThrow()
        expect(() =>
            updateConfigurationSchema.parse({ briefing_graph: true, briefingGraph: 'false' })
        ).toThrow()

        const equalInt = updateConfigurationSchema.parse({
            briefing_entries: 3,
            briefingEntries: '3',
        })
        expect(equalInt.briefing_entries).toBe(3)

        const equalBool = updateConfigurationSchema.parse({
            briefing_graph: true,
            briefingGraph: ' TRUE ',
        })
        expect(equalBool.briefing_graph).toBe(true)
    })

    it('P2-5: memory://agent-context rejects oversized or control-char session_id before querying SQLite', async () => {
        const db = await createTempDb()
        try {
            const getBySessionSpy = vi.spyOn(db, 'getEntriesBySession')

            const valid255 = 'a'.repeat(255)
            const resValid = await readResource(
                `memory://agent-context/default?session_id=${valid255}`,
                db
            )
            expect(String(resValid.data)).not.toContain('Session Entries: invalid session_id')
            expect(getBySessionSpy).toHaveBeenCalledTimes(1)
            getBySessionSpy.mockClear()

            const tooLong = 'a'.repeat(256)
            const resLong = await readResource(
                `memory://agent-context/default?session_id=${tooLong}`,
                db
            )
            expect(String(resLong.data)).toContain('Session Entries: invalid session_id')

            const resCtrl = await readResource(
                'memory://agent-context/default?session_id=abc%07def',
                db
            )
            expect(String(resCtrl.data)).toContain('Session Entries: invalid session_id')
            expect(getBySessionSpy).not.toHaveBeenCalled()
        } finally {
            db.close()
        }
    })
})
