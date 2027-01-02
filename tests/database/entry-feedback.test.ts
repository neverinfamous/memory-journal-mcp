import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { computeFeedbackMultiplier } from '../../src/database/sqlite-adapter/entries/feedback.js'
import { buildCandidateQueries } from '../../src/database/sqlite-adapter/lifecycle-query-builders.js'
import { ResourceNotFoundError, ValidationError } from '../../src/types/errors.js'

describe('Migration 039 & SQLite entry_feedback Engine', () => {
    let tempDir: string
    let dbPath: string
    let adapter: DatabaseAdapter
    let rawDb: Database.Database

    beforeEach(async () => {
        tempDir = path.join(os.tmpdir(), `mj-entry-fb-${randomUUID()}`)
        fs.mkdirSync(tempDir, { recursive: true })
        dbPath = path.join(tempDir, 'journal.db')
        adapter = new DatabaseAdapter(dbPath, {
            projectRegistry: {
                'My-Repo': { path: tempDir, project_number: 5 },
                'Other-Repo': { path: path.join(tempDir, 'other'), project_number: 9 },
            },
        }, { backupsDir: path.join(tempDir, 'backups') })
        await adapter.initialize()
        rawDb = new Database(dbPath)
    })

    afterEach(() => {
        try {
            rawDb.close()
        } catch {
            // Best-effort close in test teardown.
        }
        try {
            adapter.close()
        } catch {
            // Best-effort close in test teardown.
        }
        fs.rmSync(tempDir, { recursive: true, force: true })
    })

    it('enforces STRICT types, CHECK constraints, ON DELETE CASCADE, and backup-restore DDL validation', async () => {
        const entry = adapter.createEntry({
            content: 'Recall feedback STRICT test entry',
            workspaceId: 'My-Repo',
            projectNumber: 5,
        })

        expect(() => {
            rawDb
                .prepare(
                    `INSERT INTO entry_feedback (entry_id, workspace_id, useful_count, not_useful_count, last_feedback_at)
                     VALUES (?, 'My-Repo', 'not-an-int', 0, '2026-12-17T00:00:00.000Z')`
                )
                .run(entry.id)
        }).toThrow()

        expect(() => {
            rawDb
                .prepare(
                    `INSERT INTO entry_feedback (entry_id, workspace_id, useful_count, not_useful_count, last_feedback_at)
                     VALUES (?, 'My-Repo', -1, 0, '2026-12-17T00:00:00.000Z')`
                )
                .run(entry.id)
        }).toThrow()

        adapter.recordEntryFeedback({
            entryIds: [entry.id],
            useful: true,
            workspaceId: 'my-repo',
            projectNumber: 5,
            queryId: '0123456789abcdef',
        })
        expect(adapter.getEntryFeedback(entry.id, 'My-Repo')?.usefulCount).toBe(1)

        // Verify backup export + pre-integrity DDL validator accepts Migration 039 STRICT DDL
        const exported = await adapter.exportToFile('backup-039')
        await expect(adapter.validateRestoreTarget(exported.filename)).resolves.toBeUndefined()

        // Permanent deletion cascades to entry_feedback
        adapter.deleteEntry(entry.id, true, 'My-Repo')
        const orphanRow = rawDb
            .prepare('SELECT entry_id FROM entry_feedback WHERE entry_id = ?')
            .get(entry.id)
        expect(orphanRow).toBeUndefined()
    })

    it('enforces atomic .immediate() workspace/project ownership, deduplicates IDs, clamps counters, and resets', () => {
        const e1 = adapter.createEntry({
            content: 'Alpha feedback target',
            workspaceId: 'My-Repo',
            projectNumber: 5,
        })
        const e2 = adapter.createEntry({
            content: 'Beta feedback target',
            workspaceId: 'My-Repo',
            projectNumber: 5,
        })
        const foreign = adapter.createEntry({
            content: 'Foreign workspace entry',
            workspaceId: 'Other-Repo',
            projectNumber: 9,
        })

        // Wildcard workspace rejected
        expect(() =>
            adapter.recordEntryFeedback({
                entryIds: [e1.id],
                useful: true,
                workspaceId: '*',
            })
        ).toThrow(ValidationError)

        // Mixed valid + foreign ID rolls back entire batch (0 rows written)
        expect(() =>
            adapter.recordEntryFeedback({
                entryIds: [e1.id, foreign.id],
                useful: true,
                workspaceId: 'My-Repo',
                projectNumber: 5,
            })
        ).toThrow(ResourceNotFoundError)
        expect(adapter.getEntryFeedback(e1.id, 'My-Repo')).toBeNull()

        // Duplicate IDs in a single call cast at most 1 vote per unique entry, preserving order
        const recorded = adapter.recordEntryFeedback({
            entryIds: [e2.id, e1.id, e2.id],
            useful: true,
            workspaceId: 'MY-REPO',
            projectNumber: 5,
            queryId: 'abcdef0123456789',
        })
        expect(recorded.action).toBe('recorded')
        expect(recorded.recordedCount).toBe(2)
        expect(recorded.entries.map((r) => r.entryId)).toEqual([e2.id, e1.id])
        expect(recorded.entries[0]?.usefulCount).toBe(1)

        // Counter clamp at 1,000,000 prevents unbounded growth
        rawDb
            .prepare('UPDATE entry_feedback SET useful_count = 1000000 WHERE entry_id = ?')
            .run(e1.id)
        const clamped = adapter.recordEntryFeedback({
            entryIds: [e1.id],
            useful: true,
            workspaceId: 'My-Repo',
            projectNumber: 5,
        })
        expect(clamped.entries[0]?.usefulCount).toBe(1_000_000)

        // Explicit reset clears feedback rows
        const resetOutcome = adapter.recordEntryFeedback({
            entryIds: [e1.id, e2.id],
            reset: true,
            workspaceId: 'My-Repo',
            projectNumber: 5,
        })
        expect(resetOutcome.action).toBe('reset')
        expect(resetOutcome.resetCount).toBe(2)
        expect(adapter.getEntryFeedback(e1.id, 'My-Repo')).toBeNull()
    })

    it('auto-clears feedback on content edits while preserving feedback on tag edits and syncing cross-workspace moves', () => {
        const entry = adapter.createEntry({
            content: 'Original body',
            tags: ['v1'],
            workspaceId: 'My-Repo',
            projectNumber: 5,
        })
        adapter.recordEntryFeedback({
            entryIds: [entry.id],
            useful: false,
            workspaceId: 'My-Repo',
            projectNumber: 5,
        })
        expect(adapter.getEntryFeedback(entry.id, 'My-Repo')?.notUsefulCount).toBe(1)

        // Tag-only edit preserves feedback
        adapter.updateEntry(entry.id, {
            tags: ['v1', 'reviewed'],
            workspaceId: 'My-Repo',
            projectNumber: 5,
        })
        expect(adapter.getEntryFeedback(entry.id, 'My-Repo')?.notUsefulCount).toBe(1)

        // Cross-workspace move without content edit updates entry_feedback.workspace_id
        adapter.updateEntry(entry.id, {
            workspaceId: '*',
            targetWorkspaceId: 'Other-Repo',
        })
        expect(adapter.getEntryFeedback(entry.id, 'My-Repo')).toBeNull()
        expect(adapter.getEntryFeedback(entry.id, 'Other-Repo')?.notUsefulCount).toBe(1)

        const statsOther = adapter.getStatistics('week', undefined, undefined, false, 'Other-Repo')
        expect(
            (statsOther['feedbackSummary'] as { ratedEntries: number }).ratedEntries
        ).toBe(1)

        // Content edit invalidates stale feedback
        adapter.updateEntry(entry.id, {
            content: 'Completely rewritten accurate body',
            workspaceId: 'Other-Repo',
            projectNumber: 9,
        })
        expect(adapter.getEntryFeedback(entry.id, 'Other-Repo')).toBeNull()
    })

    it('maintains exact 2-decimal SQL<->JS importance parity across all 5 SQL callers and uses indexed query plans', () => {
        const votePairs: readonly [number, number][] = [
            [0, 0],
            [1, 0],
            [0, 1],
            [5, 0],
            [0, 5],
            [3, 2],
            [100, 0],
        ]
        const createdIds: number[] = []
        const backdatedIso = new Date(Date.now() - 120_000).toISOString()

        for (const [idx, [u, n]] of votePairs.entries()) {
            const entry = adapter.createEntry({
                content: `Parity benchmark entry tokenalpha ${String(idx)}`,
                significanceType: idx === 0 || idx === 4 ? 'decision' : undefined,
                impactScore: 0.1 + idx * 0.05,
                trustScore: 0.25 + idx * 0.1,
                validationStatus: idx === 2 ? 'failed' : 'passed',
                workspaceId: 'My-Repo',
                projectNumber: 5,
            })
            createdIds.push(entry.id)
            rawDb
                .prepare('UPDATE memory_journal SET timestamp = ? WHERE id = ?')
                .run(backdatedIso, entry.id)
            if (u > 0 || n > 0) {
                rawDb
                    .prepare(
                        `INSERT INTO entry_feedback (entry_id, workspace_id, useful_count, not_useful_count, last_feedback_at)
                         VALUES (?, 'My-Repo', ?, ?, '2026-12-17T12:00:00.000Z')`
                    )
                    .run(entry.id, u, n)
            }
        }

        const expectedMult = Math.round(computeFeedbackMultiplier(5, 0) * 100) / 100
        const fourthId = createdIds[3] ?? 0
        const standalone = adapter.calculateImportance(fourthId, 'My-Repo')
        expect(standalone?.breakdown.feedbackModifier).toBe(expectedMult)

        const batched = adapter.getImportanceScoresByIds(createdIds, 'My-Repo')
        const ftsRanked = adapter.searchEntries('tokenalpha', {
            workspaceId: 'My-Repo',
            projectNumber: 5,
            sortBy: 'importance',
            limit: 20,
        })
        const recentRanked = adapter.getRecentEntries(
            20,
            undefined,
            'importance',
            undefined,
            undefined,
            'My-Repo',
            5
        )
        const dateRanked = adapter.searchByDateRange('2020-01-01', '2099-12-31', {
            workspaceId: 'My-Repo',
            projectNumber: 5,
            sortBy: 'importance',
            limit: 20,
        })
        const digest = adapter.computeDigest('My-Repo')
        const lifecycle = buildCandidateQueries({
            pruneOlderThanDays: 0,
            archiveOlderThanDays: 0,
            hardDeleteOlderThanDays: 30,
            importanceThreshold: 2.0,
            excludeTags: [],
            workspaceId: 'My-Repo',
            projectNumber: 5,
        })
        const pruneScores = new Map<number, number>(
            rawDb
                .prepare<unknown[], { id: number; importance_score: number }>(
                    `WITH ${lifecycle.cte} ${lifecycle.prune.sql}`
                )
                .all(...lifecycle.cteParams, ...lifecycle.prune.params)
                .map((r) => [r.id, r.importance_score])
        )
        const archiveScores = new Map<number, number>(
            rawDb
                .prepare<unknown[], { id: number; importance_score: number }>(
                    `WITH ${lifecycle.cte} ${lifecycle.archive.sql}`
                )
                .all(...lifecycle.cteParams, ...lifecycle.archive.params)
                .map((r) => [r.id, r.importance_score])
        )

        for (const [idx, id] of createdIds.entries()) {
            const jsScore = adapter.calculateImportance(id, 'My-Repo')?.score
            expect(jsScore).toBeDefined()
            expect(batched.get(id)?.score).toBe(jsScore)
            expect(ftsRanked.entries.find((e) => e.id === id)?.importanceScore).toBe(jsScore)
            expect(recentRanked.entries.find((e) => e.id === id)?.importanceScore).toBe(jsScore)
            expect(dateRanked.entries.find((e) => e.id === id)?.importanceScore).toBe(jsScore)
            if (idx === 0 || idx === 4) {
                expect(pruneScores.has(id)).toBe(false)
            } else {
                expect(pruneScores.get(id)).toBe(jsScore)
            }
            expect(archiveScores.get(id)).toBe(jsScore)
        }
        for (const topItem of digest.topImportanceEntries) {
            expect(topItem.score).toBe(adapter.calculateImportance(topItem.id, 'My-Repo')?.score)
        }

        // Verify EXPLAIN QUERY PLAN pre- and post-ANALYZE uses idx_entry_feedback_ws & INTEGER PRIMARY KEY
        const checkPlans = (): void => {
            const summaryPlan = rawDb
                .prepare<unknown[], { detail: string }>(
                    `EXPLAIN QUERY PLAN
                     SELECT COUNT(*) FROM entry_feedback ef
                     CROSS JOIN memory_journal m ON m.id = ef.entry_id
                     WHERE ef.workspace_id = ? AND m.deleted_at IS NULL AND m.workspace_id = ?`
                )
                .all('My-Repo', 'My-Repo')
                .map((r) => r.detail)
                .join(' | ')
            expect(summaryPlan).toContain('idx_entry_feedback_ws')
            expect(summaryPlan).toContain('INTEGER PRIMARY KEY')
            expect(summaryPlan).not.toContain('SCAN ef')

            const joinPlan = rawDb
                .prepare<unknown[], { detail: string }>(
                    `EXPLAIN QUERY PLAN
                     SELECT e.id, COALESCE(ef.useful_count, 0)
                     FROM memory_journal e
                     LEFT JOIN entry_feedback ef ON e.id = ef.entry_id
                     WHERE e.workspace_id = ? AND e.deleted_at IS NULL`
                )
                .all('My-Repo')
                .map((r) => r.detail)
                .join(' | ')
            expect(joinPlan).toContain('SEARCH ef USING INTEGER PRIMARY KEY (rowid=?)')
        }

        checkPlans()
        rawDb.exec('ANALYZE')
        checkPlans()
    })
})
