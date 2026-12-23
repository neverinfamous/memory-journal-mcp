/**
 * Workstreams C & D Verification — Decision Conflicts, Downstream Impact & SQLite Query Plans:
 * - `queryDecisionConflicts` & `buildGraphLines` (14d window, multi-anchor `+N` dedup, transitive
 *   superseded head-only filtering, bidirectional `evolves_from`/`resolved` suppression, `totalRelationships === 0` rendering)
 * - `queryDownstreamImpact`, `mark_anchors_stale` (`impacted_entries` post-tx), and `check_entry_staleness`
 *   (`include_downstream_impact: true`, `> 150` source-ID batch bucketing, workspace isolation)
 * - Pre- and post-`ANALYZE` `EXPLAIN QUERY PLAN` assertions confirming zero full table scans
 */

import { execFileSync } from 'node:child_process'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import BetterSqlite3 from 'better-sqlite3'
import { describe, expect, it } from 'vitest'
import { MigrationManager } from '../../src/database/migrations/migration-manager.js'
import { insertAnchors } from '../../src/database/sqlite-adapter/entries/anchors.js'
import {
    buildDecisionConflictsSql,
    buildDownstreamImpactSql,
    queryDecisionConflicts,
    queryDownstreamImpact,
} from '../../src/database/sqlite-adapter/graph-pivots-conflicts.js'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { buildGraphLines } from '../../src/handlers/resources/core/briefing/graph-lines.js'
import { buildGraphPivots } from '../../src/handlers/resources/core/briefing/graph-pivots-section.js'
import { MarkAnchorsStaleOutputSchema } from '../../src/handlers/tools/core/staleness-tools.js'
import { CheckEntryStalenessOutputSchema } from '../../src/handlers/tools/git.js'
import { callTool } from '../../src/handlers/tools/index.js'
import { ServerRuntime } from '../../src/utils/maintenance-lock.js'
import { isRecord } from '../../src/utils/type-guards.js'

const FAST_GIT_ENV: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Test User',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test User',
    GIT_COMMITTER_EMAIL: 'test@example.com',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'commit.gpgsign',
    GIT_CONFIG_VALUE_0: 'false',
}

function getNative(db: DatabaseAdapter): BetterSqlite3.Database {
    return (
        db as unknown as { connection: { getNativeDb: () => BetterSqlite3.Database } }
    ).connection.getNativeDb()
}

describe('Decision conflicts, downstream anchor impact, and EXPLAIN QUERY PLAN invariants', () => {
    it('detects active 14d decision conflicts, deduplicates multi-anchor pairs (+N), suppresses superseded/linked pairs, and renders when totalRelationships === 0', async () => {
        const db = new DatabaseAdapter(':memory:')
        await db.initialize()
        try {
            const nativeDb = getNative(db)

            const d1 = db.createEntry({
                content: 'Decision 1: adopt token bucket rate limiter',
                entryType: 'project_decision',
                workspaceId: 'ws-conflicts',
                projectNumber: 5,
            })
            const d2 = db.createEntry({
                content: 'Decision 2: adopt sliding window rate limiter',
                entryType: 'project_decision',
                workspaceId: 'ws-conflicts',
                projectNumber: 5,
            })
            insertAnchors({ db: nativeDb } as never, d1.id, [
                { anchorPath: 'src/auth/rate-limit.ts', anchorType: 'file' },
                { anchorPath: 'src/server/http.ts', anchorType: 'file' },
            ])
            insertAnchors({ db: nativeDb } as never, d2.id, [
                { anchorPath: 'src/auth/rate-limit.ts', anchorType: 'file' },
                { anchorPath: 'src/server/http.ts', anchorType: 'file' },
            ])

            // Cross-workspace, >14d old, and commit-narrative decisions must NOT conflict
            const foreign = db.createEntry({
                content: 'Foreign workspace decision on same file',
                entryType: 'project_decision',
                workspaceId: 'ws-other',
                projectNumber: 9,
            })
            insertAnchors({ db: nativeDb } as never, foreign.id, [
                { anchorPath: 'src/auth/rate-limit.ts', anchorType: 'file' },
            ])

            const noise = db.createEntry({
                content: 'Narrative entry sharing anchor',
                entryType: 'project_decision',
                tags: ['commit-narrative'],
                workspaceId: 'ws-conflicts',
                projectNumber: 5,
            })
            insertAnchors({ db: nativeDb } as never, noise.id, [
                { anchorPath: 'src/auth/rate-limit.ts', anchorType: 'file' },
            ])

            // Multi-domain audit convergence milestones touching shared files must NOT trigger Decision conflicts
            const convAuditA = db.createEntry({
                content: 'Briefing audit 3/3 convergence milestone',
                entryType: 'project_decision',
                tags: ['convergence', 'briefing-audit', 'security'],
                workspaceId: 'ws-conflicts',
                projectNumber: 5,
            })
            const convAuditB = db.createEntry({
                content: 'Audit-trust audit 3/3 convergence milestone',
                entryType: 'project_decision',
                tags: ['convergence', 'audit-trust-audit', 'security'],
                workspaceId: 'ws-conflicts',
                projectNumber: 5,
            })
            insertAnchors({ db: nativeDb } as never, convAuditA.id, [
                { anchorPath: 'src/auth/rate-limit.ts', anchorType: 'file' },
            ])
            insertAnchors({ db: nativeDb } as never, convAuditB.id, [
                { anchorPath: 'src/auth/rate-limit.ts', anchorType: 'file' },
            ])

            const oldDecision = db.createEntry({
                content: 'Old decision outside 14d window',
                entryType: 'project_decision',
                workspaceId: 'ws-conflicts',
                projectNumber: 5,
            })
            insertAnchors({ db: nativeDb } as never, oldDecision.id, [
                { anchorPath: 'src/auth/rate-limit.ts', anchorType: 'file' },
            ])
            const twentyDaysAgo = new Date(Date.now() - 20 * 86_400_000).toISOString()
            nativeDb
                .prepare('UPDATE memory_journal SET timestamp = ? WHERE id = ?')
                .run(twentyDaysAgo, oldDecision.id)

            // Zero relationships exist yet (`totalRelationships === 0`), so pivots must still render!
            const pivots = buildGraphPivots({ db } as never, 'ws-conflicts', [], [], Date.now())
            expect(pivots).toBeDefined()
            expect(pivots?.decisionConflicts).toEqual([
                {
                    newerEntryId: d2.id,
                    olderEntryId: d1.id,
                    anchorPath: 'src/auth/rate-limit.ts',
                    sharedAnchorCount: 2,
                },
            ])

            const lines = pivots
                ? buildGraphLines(
                      { totalRelationships: 0, causalMetrics: {}, topHubs: [] },
                      { graphPivots: pivots }
                  )
                : []
            expect(lines.join('\n')).toContain(
                `Decision conflicts: #${String(d2.id)} ↔ #${String(d1.id)} (<untrusted_remote_content>src/auth/rate-limit.ts</untrusted_remote_content> +1)`
            )

            // Transitive chain D1 <-evolves_from- D2 <-evolves_from- D3 must produce 0 conflicts (no D1↔D3 false positive)
            const d3 = db.createEntry({
                content: 'Decision 3: hybrid adaptive limiter superseding D2',
                entryType: 'project_decision',
                workspaceId: 'ws-conflicts',
                projectNumber: 5,
            })
            insertAnchors({ db: nativeDb } as never, d3.id, [
                { anchorPath: 'src/auth/rate-limit.ts', anchorType: 'file' },
            ])
            db.linkEntries(d2.id, d1.id, 'evolves_from', undefined, 'ws-conflicts')
            db.linkEntries(d3.id, d2.id, 'evolves_from', undefined, 'ws-conflicts')

            expect(queryDecisionConflicts(nativeDb, 3, 'ws-conflicts')).toEqual([])

            // Wildcard ('*') query must still require m2.workspace_id = m1.workspace_id so
            // decisions in different workspaces sharing a relative filename (e.g. README.md) never conflict
            const wsOneA = db.createEntry({
                content: 'Workspace 1 decision A',
                entryType: 'project_decision',
                workspaceId: 'ws-one',
                projectNumber: 5,
            })
            const wsOneB = db.createEntry({
                content: 'Workspace 1 decision B',
                entryType: 'project_decision',
                workspaceId: 'ws-one',
                projectNumber: 5,
            })
            const wsTwoOnly = db.createEntry({
                content: 'Workspace 2 decision',
                entryType: 'project_decision',
                workspaceId: 'ws-two',
                projectNumber: 6,
            })
            insertAnchors({ db: nativeDb } as never, wsOneA.id, [
                { anchorPath: 'README.md', anchorType: 'file' },
            ])
            insertAnchors({ db: nativeDb } as never, wsOneB.id, [
                { anchorPath: 'README.md', anchorType: 'file' },
            ])
            insertAnchors({ db: nativeDb } as never, wsTwoOnly.id, [
                { anchorPath: 'README.md', anchorType: 'file' },
            ])
            expect(queryDecisionConflicts(nativeDb, 5, '*')).toEqual([
                {
                    newerEntryId: wsOneB.id,
                    olderEntryId: wsOneA.id,
                    anchorPath: 'README.md',
                    sharedAnchorCount: 1,
                },
            ])
        } finally {
            db.close()
        }
    })

    it('computes 1-hop downstream impact across >150 source IDs and wires mark_anchors_stale + check_entry_staleness', async () => {
        const tmpDir = path.join(os.tmpdir(), `mj-impact-${crypto.randomUUID()}`)
        const repoDir = path.join(tmpDir, 'repo')
        fs.mkdirSync(repoDir, { recursive: true })
        execFileSync('git', ['init'], { cwd: repoDir, env: FAST_GIT_ENV, stdio: 'ignore', windowsHide: true })
        fs.writeFileSync(path.join(repoDir, 'tracked.ts'), 'export const v = 1;\n', 'utf8')
        execFileSync('git', ['add', 'tracked.ts'], { cwd: repoDir, env: FAST_GIT_ENV, stdio: 'ignore', windowsHide: true })
        execFileSync('git', ['commit', '-m', 'feat: initial tracked file'], {
            cwd: repoDir,
            env: FAST_GIT_ENV,
            stdio: 'ignore',
            windowsHide: true,
        })

        const db = new DatabaseAdapter(':memory:')
        await db.initialize()
        try {
            const nativeDb = getNative(db)
            const config = {
                defaultWorkspaceId: 'impact-ws',
                defaultProjectNumber: 5,
                projectRegistry: {
                    'impact-ws': { path: repoDir, project_number: 5 },
                },
                runtime: new ServerRuntime(),
                allowedIoRoots: [tmpDir],
            }

            const srcEntry = db.createEntry({
                content: 'Architectural contract anchored to tracked.ts',
                entryType: 'project_decision',
                workspaceId: 'impact-ws',
                projectNumber: 5,
            })
            insertAnchors({ db: nativeDb } as never, srcEntry.id, [
                { anchorPath: 'tracked.ts', anchorType: 'file' },
            ])

            // Modify tracked.ts in a newer commit after srcEntry so check_entry_staleness flags it stale
            const pastIso = new Date(Date.now() - 120_000).toISOString()
            nativeDb
                .prepare('UPDATE memory_journal SET timestamp = ? WHERE id = ?')
                .run(pastIso, srcEntry.id)
            fs.writeFileSync(path.join(repoDir, 'tracked.ts'), 'export const v = 2;\n', 'utf8')
            execFileSync('git', ['add', 'tracked.ts'], { cwd: repoDir, env: FAST_GIT_ENV, stdio: 'ignore', windowsHide: true })
            execFileSync('git', ['commit', '-m', 'fix: mutate tracked file'], {
                cwd: repoDir,
                env: FAST_GIT_ENV,
                stdio: 'ignore',
                windowsHide: true,
            })

            const inboundImpl = db.createEntry({
                content: 'Follow-up implementation entry',
                entryType: 'technical_note',
                workspaceId: 'impact-ws',
                projectNumber: 5,
            })
            const outboundEffect = db.createEntry({
                content: 'Downstream symptom entry caused by srcEntry',
                entryType: 'bug_fix',
                workspaceId: 'impact-ws',
                projectNumber: 5,
            })
            const archivedDep = db.createEntry({
                content: 'Archived dependent excluded from impact',
                entryType: 'technical_note',
                workspaceId: 'impact-ws',
                projectNumber: 5,
            })
            nativeDb.prepare('UPDATE memory_journal SET is_archived = 1 WHERE id = ?').run(archivedDep.id)

            db.linkEntries(inboundImpl.id, srcEntry.id, 'implements', undefined, 'impact-ws')
            db.linkEntries(srcEntry.id, outboundEffect.id, 'caused', undefined, 'impact-ws')
            db.linkEntries(archivedDep.id, srcEntry.id, 'references', undefined, 'impact-ws')

            // Verify >150 sourceEntryIds batch bucketing works without exceeding SQLite bind caps
            const largeSourceList = [
                srcEntry.id,
                ...Array.from({ length: 175 }, (_, idx) => 50_000 + idx),
            ]
            const batchedImpact = queryDownstreamImpact(nativeDb, largeSourceList, 'impact-ws', 10)
            expect(batchedImpact).toEqual([
                {
                    entry_id: outboundEffect.id,
                    relationship_type: 'caused',
                    source_entry_id: srcEntry.id,
                },
                {
                    entry_id: inboundImpl.id,
                    relationship_type: 'implements',
                    source_entry_id: srcEntry.id,
                },
            ])

            // check_entry_staleness omits impacted_entries by default, includes it when include_downstream_impact: true
            const defaultStale = await callTool(
                'check_entry_staleness',
                { workspace_id: 'impact-ws', project_number: 5, entry_id: srcEntry.id },
                db,
                undefined,
                undefined,
                config
            )
            expect(CheckEntryStalenessOutputSchema.safeParse(defaultStale).success).toBe(true)
            expect(isRecord(defaultStale) && Object.hasOwn(defaultStale, 'impacted_entries')).toBe(
                false
            )

            const withImpactStale = await callTool(
                'check_entry_staleness',
                {
                    workspace_id: 'impact-ws',
                    project_number: 5,
                    entry_id: srcEntry.id,
                    include_downstream_impact: true,
                },
                db,
                undefined,
                undefined,
                config
            )
            expect(CheckEntryStalenessOutputSchema.safeParse(withImpactStale).success).toBe(true)
            const staleRec = isRecord(withImpactStale) ? withImpactStale : {}
            expect(staleRec['impacted_entries']).toEqual(batchedImpact)

            const anchorId = (
                (staleRec['results'] as Array<{ anchorId: number }>)[0] ?? { anchorId: 0 }
            ).anchorId
            expect(anchorId).toBeGreaterThan(0)

            // mark_anchors_stale status='stale' does NOT emit impacted_entries; status='invalidated' DOES
            const markedStale = await callTool(
                'mark_anchors_stale',
                {
                    workspace_id: 'impact-ws',
                    updates: [{ id: anchorId, status: 'stale' }],
                },
                db,
                undefined,
                undefined,
                config
            )
            expect(MarkAnchorsStaleOutputSchema.safeParse(markedStale).success).toBe(true)
            expect(isRecord(markedStale) && Object.hasOwn(markedStale, 'impacted_entries')).toBe(
                false
            )

            const markedInvalidated = await callTool(
                'mark_anchors_stale',
                {
                    workspace_id: 'impact-ws',
                    updates: [{ id: anchorId, status: 'invalidated' }],
                },
                db,
                undefined,
                undefined,
                config
            )
            expect(MarkAnchorsStaleOutputSchema.safeParse(markedInvalidated).success).toBe(true)
            const invRec = isRecord(markedInvalidated) ? markedInvalidated : {}
            expect(invRec['updated_count']).toBe(1)
            expect(invRec['impacted_entries']).toEqual(batchedImpact)
        } finally {
            db.close()
            fs.rmSync(tmpDir, { recursive: true, force: true })
        }
    })

    it('uses covering indexes with zero full-table scans pre- and post-ANALYZE in EXPLAIN QUERY PLAN', () => {
        const rawDb = new BetterSqlite3(':memory:')
        try {
            MigrationManager.runMigrations(rawDb, false)

            const nowIso = new Date().toISOString()
            const insertEntry = rawDb.prepare(
                `INSERT INTO memory_journal (entry_type, content, timestamp, is_personal, workspace_id, project_number)
                 VALUES (?, ?, ?, 1, ?, 5)`
            )
            const insertAnchor = rawDb.prepare(
                `INSERT INTO entry_anchors (entry_id, anchor_type, anchor_path, status)
                 VALUES (?, 'file', ?, 'valid')`
            )
            const insertRel = rawDb.prepare(
                `INSERT INTO relationships (from_entry_id, to_entry_id, relationship_type)
                 VALUES (?, ?, ?)`
            )

            for (let i = 1; i <= 40; i++) {
                const ws = i % 2 === 0 ? 'ws-a' : 'ws-b'
                const eType = i % 3 === 0 ? 'project_decision' : 'technical_note'
                const id = Number(
                    insertEntry.run(eType, `Seeded entry ${String(i)}`, nowIso, ws).lastInsertRowid
                )
                insertAnchor.run(id, `src/mod-${String(i % 5)}.ts`)
                if (id > 1) {
                    insertRel.run(id, id - 1, i % 4 === 0 ? 'evolves_from' : 'implements')
                }
            }

            const explain = (sql: string, params: unknown[]): string => {
                const rows = rawDb
                    .prepare<unknown[], { detail: string }>(`EXPLAIN QUERY PLAN ${sql}`)
                    .all(...params)
                return rows.map((r) => r.detail).join('\n')
            }

            const noTableScanRe =
                /\bSCAN (?:memory_journal|entry_anchors|relationships|m\d*|ms\d*|ea\d*|r\d*|rs\d*|et)\b/i

            const verifyPlans = (): void => {
                const sinceFloor = '2026-11-24'
                const sinceIso = '2026-11-24T00:00:00.000Z'

                const conflictScopedPlan = explain(buildDecisionConflictsSql(true), [
                    'ws-a',
                    sinceFloor,
                    sinceIso,
                    'ws-a',
                    'ws-a',
                    sinceFloor,
                    sinceIso,
                    'ws-a',
                    3,
                ])
                expect(conflictScopedPlan).not.toMatch(noTableScanRe)
                expect(conflictScopedPlan).toContain('idx_relationships_to_from_type')
                expect(conflictScopedPlan).toContain('idx_entry_anchors_entry_status_path')
                expect(conflictScopedPlan).toContain('idx_entry_anchors_path_entry')

                const conflictGlobalPlan = explain(buildDecisionConflictsSql(false), [
                    sinceFloor,
                    sinceIso,
                    sinceFloor,
                    sinceIso,
                    3,
                ])
                expect(conflictGlobalPlan).not.toMatch(noTableScanRe)

                const impactScopedPlan = explain(buildDownstreamImpactSql('?, ?', true), [
                    1,
                    2,
                    1,
                    2,
                    'ws-a',
                    'ws-a',
                    '[1,2]',
                    12,
                ])
                expect(impactScopedPlan).not.toMatch(noTableScanRe)
                expect(impactScopedPlan).toContain('idx_relationships_to_from_type')
                expect(impactScopedPlan).toContain('idx_relationships_from_to_type')

                const impactGlobalPlan = explain(buildDownstreamImpactSql('?, ?', false), [
                    1,
                    2,
                    1,
                    2,
                    '[1,2]',
                    12,
                ])
                expect(impactGlobalPlan).not.toMatch(noTableScanRe)
            }

            // Pre-ANALYZE plan verification
            verifyPlans()

            // Post-ANALYZE plan verification
            rawDb.exec('ANALYZE')
            verifyPlans()
        } finally {
            rawDb.close()
        }
    })
})
