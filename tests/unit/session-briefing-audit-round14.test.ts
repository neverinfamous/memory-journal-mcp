/**
 * Session Briefing Audit — Round 14 Regression Suite
 *
 * Covers:
 * - P1-1: `queryActiveThreads` excludes `session-summary`-tagged hubs (already represented by the
 *   `Summary:` row) while still counting them as peers so their links boost connected decisions,
 *   verifies case-insensitive tag matching, end-to-end `memory://briefing/{+repo}` rendering, and
 *   indexed `EXPLAIN QUERY PLAN` lookup on `entry_tags`.
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as crypto from 'node:crypto'
import BetterSqlite3 from 'better-sqlite3'
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { MigrationManager } from '../../src/database/migrations/migration-manager.js'
import {
    buildAnchoredEntriesForPathsSql,
    notSessionSummarySql,
} from '../../src/database/sqlite-adapter/graph-pivots-signals.js'
import { readResource } from '../../src/handlers/resources/index.js'
import {
    DEFAULT_BRIEFING_CONFIG,
    type BriefingConfig,
} from '../../src/handlers/resources/briefing-config.js'
import { ServerRuntime } from '../../src/utils/maintenance-lock.js'
import { resolveReloadedCodemode } from '../../src/utils/config-manager-reload-codemode.js'

describe('Session Briefing Audit — Round 14', () => {
    let tmpDir: string
    let db: DatabaseAdapter
    let briefingConfig: BriefingConfig

    beforeEach(async () => {
        tmpDir = path.join(os.tmpdir(), `mj-briefing-r14-${crypto.randomUUID()}`)
        fs.mkdirSync(tmpDir, { recursive: true })
        db = new DatabaseAdapter(':memory:')
        await db.initialize()
        briefingConfig = {
            ...DEFAULT_BRIEFING_CONFIG,
            defaultWorkspaceId: 'test-ws',
            defaultProjectNumber: 5,
            entryCount: 1,
            summaryCount: 1,
            commitCount: 0,
            issueCount: 0,
            prCount: 0,
            milestoneCount: 0,
            workflowCount: 0,
            includeCopilotReviews: false,
            includeTeam: false,
            includeInsights: false,
            includeGraph: true,
            projectRegistry: {
                'test-ws': { path: tmpDir, project_number: 5 },
            },
        }
    })

    afterEach(() => {
        db.close()
        fs.rmSync(tmpDir, { recursive: true, force: true })
    })

    it('excludes session-summary hubs from getActiveThreads while keeping them as peers', () => {
        const oldSummary = db.createEntry({
            content: '## Accomplished\nOld session recap that collected many inbound links.',
            entryType: 'retrospective',
            tags: ['session-summary', 'audit'],
            workspaceId: 'test-ws',
            projectNumber: 5,
            impactScore: 0.85,
        })
        const upperSummary = db.createEntry({
            content: '## Accomplished\nUppercase tagged recap should also be excluded.',
            entryType: 'retrospective',
            tags: ['SESSION-SUMMARY'],
            workspaceId: 'test-ws',
            projectNumber: 5,
            impactScore: 0.85,
        })
        const decision = db.createEntry({
            content: 'Architecture decision: separate read and write worker pools.',
            entryType: 'project_decision',
            tags: ['architecture'],
            workspaceId: 'test-ws',
            projectNumber: 5,
            impactScore: 0.9,
        })
        const noteA = db.createEntry({
            content: 'Benchmark note A confirming worker pool latency improvement.',
            entryType: 'technical_note',
            tags: ['perf'],
            workspaceId: 'test-ws',
            projectNumber: 5,
            impactScore: 0.7,
        })
        const noteB = db.createEntry({
            content: 'Follow-up note B documenting pool shutdown invariants.',
            entryType: 'technical_note',
            tags: ['reliability'],
            workspaceId: 'test-ws',
            projectNumber: 5,
            impactScore: 0.7,
        })
        const noteC = db.createEntry({
            content: 'Verification note C covering error handling across pools.',
            entryType: 'technical_note',
            tags: ['testing'],
            workspaceId: 'test-ws',
            projectNumber: 5,
            impactScore: 0.7,
        })

        // Give both session-summary entries 3 recent inbound links so they would otherwise top-rank.
        db.linkEntries(noteA.id, oldSummary.id, 'references')
        db.linkEntries(noteB.id, oldSummary.id, 'references')
        db.linkEntries(noteC.id, oldSummary.id, 'references')
        db.linkEntries(noteA.id, upperSummary.id, 'references')
        db.linkEntries(noteB.id, upperSummary.id, 'references')
        db.linkEntries(noteC.id, upperSummary.id, 'references')

        // Decision has 2 recent inbound links: one from noteA and one from oldSummary (as a peer).
        db.linkEntries(noteA.id, decision.id, 'references')
        db.linkEntries(oldSummary.id, decision.id, 'references')

        const sinceIso = new Date(Date.now() - 14 * 86_400_000).toISOString()
        const threads = db.getActiveThreads(sinceIso, 10, 'test-ws')
        const threadIds = threads.map((t) => t.entryId)

        expect(threadIds).not.toContain(oldSummary.id)
        expect(threadIds).not.toContain(upperSummary.id)
        expect(threadIds).toContain(decision.id)

        const decisionRow = threads.find((t) => t.entryId === decision.id)
        expect(decisionRow?.recentLinks).toBe(2)
    })

    it('omits older session-summary IDs from rendered Active threads in memory://briefing', async () => {
        const oldSummary = db.createEntry({
            content: '## Accomplished\nOlder session recap from prior audit pass.',
            entryType: 'retrospective',
            tags: ['session-summary'],
            workspaceId: 'test-ws',
            projectNumber: 5,
            impactScore: 0.85,
        })
        const decision = db.createEntry({
            content: 'Decision: tighten SQLite active-thread hub filter.',
            entryType: 'project_decision',
            tags: ['architecture'],
            workspaceId: 'test-ws',
            projectNumber: 5,
            impactScore: 0.9,
        })
        const peerA = db.createEntry({
            content: 'Peer technical note A linked to both hubs.',
            entryType: 'technical_note',
            workspaceId: 'test-ws',
            projectNumber: 5,
            impactScore: 0.7,
        })
        const peerB = db.createEntry({
            content: 'Peer technical note B linked to both hubs.',
            entryType: 'technical_note',
            workspaceId: 'test-ws',
            projectNumber: 5,
            impactScore: 0.7,
        })
        const peerC = db.createEntry({
            content: 'Peer technical note C boosting the old recap.',
            entryType: 'technical_note',
            workspaceId: 'test-ws',
            projectNumber: 5,
            impactScore: 0.7,
        })
        const newestSummary = db.createEntry({
            content: '## Accomplished\nNewest session recap rendered in Summary row.',
            entryType: 'retrospective',
            tags: ['session-summary'],
            workspaceId: 'test-ws',
            projectNumber: 5,
            impactScore: 0.85,
        })

        db.linkEntries(peerA.id, oldSummary.id, 'references')
        db.linkEntries(peerB.id, oldSummary.id, 'references')
        db.linkEntries(peerC.id, oldSummary.id, 'references')
        db.linkEntries(peerA.id, decision.id, 'references')
        db.linkEntries(peerB.id, decision.id, 'references')

        const result = await readResource(
            'memory://briefing/test-ws',
            db,
            undefined,
            undefined,
            undefined,
            undefined,
            briefingConfig,
            new ServerRuntime()
        )
        const text = typeof result.data === 'string' ? result.data : JSON.stringify(result.data)
        const activeThreadsLine =
            text.split(/<br>|\n/).find((line) => line.includes('Active threads (14d):')) ?? ''

        expect(text).toContain(`#${String(newestSummary.id)}`)
        expect(activeThreadsLine).toContain(`#${String(decision.id)}`)
        expect(activeThreadsLine).not.toContain(`#${String(oldSummary.id)}`)
        expect(activeThreadsLine).not.toContain(`#${String(newestSummary.id)}`)
    })

    it('probes entry_tags via primary key index in EXPLAIN QUERY PLAN for notSessionSummarySql', () => {
        const rawDb = new BetterSqlite3(':memory:')
        try {
            MigrationManager.runMigrations(rawDb, false)
            const plan = rawDb
                .prepare<
                    unknown[],
                    { detail: string }
                >(`EXPLAIN QUERY PLAN SELECT mh.id FROM memory_journal mh WHERE mh.id = 1 AND ${notSessionSummarySql('mh')}`)
                .all()
                .map((r) => r.detail)
                .join('\n')

            expect(plan).toMatch(/SEARCH et USING .*INDEX.*\(entry_id=\?(?:\s+AND\s+tag_id=\?)?\)/i)
            expect(plan).not.toMatch(/SCAN et\b/i)
        } finally {
            rawDb.close()
        }
    })

    it('excludes session-summary, maintenance, and commit-narrative entries from getAnchoredEntriesForPaths (Dirty touches) with indexed EXPLAIN QUERY PLAN', () => {
        const sharedAnchors = [
            { anchorPath: 'src/database/sqlite-adapter/graph-pivots.ts', anchorType: 'file' },
        ]
        const decision = db.createEntry({
            content: 'Decision: harden graph pivot queries.',
            entryType: 'project_decision',
            workspaceId: 'test-ws',
            projectNumber: 5,
            impactScore: 0.85,
            anchors: sharedAnchors,
        })
        const highNote = db.createEntry({
            content: 'High-impact technical note on graph pivots.',
            entryType: 'technical_note',
            workspaceId: 'test-ws',
            projectNumber: 5,
            impactScore: 0.8,
            anchors: sharedAnchors,
        })
        db.createEntry({
            content: '## Accomplished\nAuto-anchored session summary recap.',
            entryType: 'retrospective',
            tags: ['session-summary'],
            workspaceId: 'test-ws',
            projectNumber: 5,
            impactScore: 0.9,
            significanceType: 'milestone',
            anchors: sharedAnchors,
        })
        db.createEntry({
            content: '## Accomplished\nCase-insensitive session summary recap.',
            entryType: 'retrospective',
            tags: ['Session-Summary'],
            workspaceId: 'test-ws',
            projectNumber: 5,
            impactScore: 0.9,
            anchors: sharedAnchors,
        })
        db.createEntry({
            content: '[CMS-08] Routine maintenance breadcrumb.',
            entryType: 'maintenance',
            workspaceId: 'test-ws',
            projectNumber: 5,
            impactScore: 0.8,
            anchors: sharedAnchors,
        })
        db.createEntry({
            content: 'fix(briefing): commit narrative.',
            entryType: 'technical_note',
            tags: ['commit-narrative'],
            workspaceId: 'test-ws',
            projectNumber: 5,
            impactScore: 0.85,
            anchors: sharedAnchors,
        })

        const touched = db.getAnchoredEntriesForPaths(
            ['src/database/sqlite-adapter/graph-pivots.ts'],
            5,
            'test-ws'
        )
        expect(touched).toEqual([decision.id, highNote.id])

        const rawDb = new BetterSqlite3(':memory:')
        try {
            MigrationManager.runMigrations(rawDb, false)
            const plan = rawDb
                .prepare<unknown[], { detail: string }>(
                    `EXPLAIN QUERY PLAN ${buildAnchoredEntriesForPathsSql(true)}`
                )
                .all(JSON.stringify(['src/a.ts']), 'test-ws', 3)
                .map((r) => r.detail)
                .join('\n')

            expect(plan).toMatch(/SEARCH ea USING .*INDEX idx_entry_anchors_path/i)
            expect(plan).toMatch(/SEARCH et USING .*INDEX.*\(entry_id=\?(?:\s+AND\s+tag_id=\?)?\)/i)
            expect(plan).not.toMatch(/SCAN memory_journal\b/i)
            expect(plan).not.toMatch(/SCAN entry_anchors\b/i)
            expect(plan).not.toMatch(/SCAN et\b/i)
        } finally {
            rawDb.close()
        }
    })

    it('preserves codemode file provenance across transient invalid edits so later deletion reverts to baseline', () => {
        const invalidStep = resolveReloadedCodemode(
            { codemodeInternalFullAccess: 'yes' },
            true,
            true,
            false,
            true,
            true
        )
        expect(invalidStep).toEqual({
            nextCodemodeFromFile: true,
            nextLastFileCodemode: true,
            hasUpdate: false,
        })

        const deleteStep = resolveReloadedCodemode(
            {},
            true,
            true,
            false,
            invalidStep.nextCodemodeFromFile,
            invalidStep.nextLastFileCodemode
        )
        expect(deleteStep).toEqual({
            nextCodemodeFromFile: false,
            nextLastFileCodemode: undefined,
            hasUpdate: true,
            nextCodemode: false,
        })
    })
})
