import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import {
    INBOUND_DIRECTIONAL_WEIGHTS,
    OUTBOUND_DIRECTIONAL_WEIGHTS,
    buildImportanceCte,
    buildImportanceSqlExpression,
    buildPeerTrustSql,
    buildScopedFtsImportanceCte,
    buildStatsCteBody,
    computeImportanceBreakdownAndScore,
} from '../../src/database/sqlite-adapter/entries/importance.js'
import {
    DEFAULT_IMPORTANCE_STATS,
    computeBreakdownScore,
    loadImportanceStats,
} from '../../src/database/sqlite-adapter/entries/importance-stats-helpers.js'
import { buildCandidateQueries } from '../../src/database/sqlite-adapter/lifecycle-query-builders.js'
import { significantResource } from '../../src/handlers/resources/core/utilities.js'
import { getCoreTools } from '../../src/handlers/tools/core/index.js'
import { getTeamTools } from '../../src/handlers/tools/team/index.js'
import type { RelationshipType } from '../../src/types/index.js'

describe('Directional & Peer-Trust-Weighted 1-Hop Graph Authority Engine', () => {
    let tempDir: string
    let dbPath: string
    let teamDbPath: string
    let adapter: DatabaseAdapter
    let rawDb: Database.Database

    beforeEach(async () => {
        tempDir = path.join(os.tmpdir(), `mj-dir-auth-${randomUUID()}`)
        fs.mkdirSync(tempDir, { recursive: true })
        dbPath = path.join(tempDir, 'personal.db')
        teamDbPath = path.join(tempDir, 'team.db')
        adapter = new DatabaseAdapter(
            dbPath,
            {
                projectRegistry: {
                    'ws-alpha': { path: tempDir, project_number: 5 },
                    'ws-beta': { path: path.join(tempDir, 'beta'), project_number: 9 },
                },
            },
            { backupsDir: path.join(tempDir, 'backups') }
        )
        await adapter.initialize()
        rawDb = new Database(dbPath)
    })

    afterEach(() => {
        try {
            rawDb.close()
        } catch {
            // Best-effort close in teardown.
        }
        try {
            adapter.close()
        } catch {
            // Best-effort close in teardown.
        }
        fs.rmSync(tempDir, { recursive: true, force: true })
    })

    it('rejects disallowed SQL aliases, seed CTE identifiers, and FTS table names fail-closed (F5)', () => {
        expect(() => buildPeerTrustSql('evil_alias' as never)).toThrow(/Disallowed SQL peer alias/)
        expect(() =>
            buildStatsCteBody({ name: 'evil_cte', col: 'id' } as never)
        ).toThrow(/Disallowed SQL seed CTE identifier/)
        expect(() =>
            buildStatsCteBody({ name: 'ws_entries', col: 'evil_col' } as never)
        ).toThrow(/Disallowed SQL seed CTE identifier/)
        expect(() =>
            buildScopedFtsImportanceCte(true, { ftsTable: 'fts_evil' as never })
        ).toThrow(/Disallowed SQL FTS table/)
    })

    it('weights inbound authority citations higher than outbound links and zeroes inbound evolves_from/resolved boost across all 8 canonical types', () => {
        const allTypes: readonly RelationshipType[] = [
            'implements',
            'blocked_by',
            'references',
            'clarifies',
            'response_to',
            'caused',
            'evolves_from',
            'resolved',
        ]
        const fixedIso = new Date(Date.now() - 60_000).toISOString()

        for (const relType of allTypes) {
            const peer = adapter.createEntry({
                content: `Audited peer for ${relType}`,
                trustScore: 1.0,
                validationStatus: 'passed',
                workspaceId: 'ws-alpha',
                projectNumber: 5,
            })
            const outTarget = adapter.createEntry({
                content: `Outbound source ${relType}`,
                impactScore: 0.4,
                trustScore: 0.8,
                validationStatus: 'passed',
                workspaceId: 'ws-alpha',
                projectNumber: 5,
            })
            const inTarget = adapter.createEntry({
                content: `Inbound target ${relType}`,
                impactScore: 0.4,
                trustScore: 0.8,
                validationStatus: 'passed',
                workspaceId: 'ws-alpha',
                projectNumber: 5,
            })
            // Ensure peer has higher ID than inTarget so inbound evolves_from/resolved also trigger supersession
            const highPeer = adapter.createEntry({
                content: `Newer audited peer for ${relType}`,
                trustScore: 1.0,
                validationStatus: 'passed',
                workspaceId: 'ws-alpha',
                projectNumber: 5,
            })
            rawDb
                .prepare('UPDATE memory_journal SET timestamp = ? WHERE id IN (?, ?, ?, ?)')
                .run(fixedIso, peer.id, outTarget.id, inTarget.id, highPeer.id)

            adapter.linkEntries(outTarget.id, peer.id, relType, undefined, 'ws-alpha')
            adapter.linkEntries(highPeer.id, inTarget.id, relType, undefined, 'ws-alpha')

            const outImp = adapter.calculateImportance(outTarget.id, 'ws-alpha')!
            const inImp = adapter.calculateImportance(inTarget.id, 'ws-alpha')!

            const expectedOutRel =
                Math.round(
                    Math.min(((OUTBOUND_DIRECTIONAL_WEIGHTS.get(relType) ?? 0.75) * 1.0) / 2.5, 1.0) *
                        0.35 *
                        100
                ) / 100
            const expectedInRel =
                Math.round(
                    Math.min(((INBOUND_DIRECTIONAL_WEIGHTS.get(relType) ?? 0.75) * 1.0) / 2.5, 1.0) *
                        0.35 *
                        100
                ) / 100

            expect(outImp.breakdown.relationships).toBe(expectedOutRel)
            expect(inImp.breakdown.relationships).toBe(expectedInRel)

            if (relType === 'evolves_from' || relType === 'resolved') {
                expect(inImp.breakdown.relationships).toBe(0)
                expect(inImp.breakdown.causal).toBe(0)
                expect(inImp.breakdown.supersessionModifier).toBe(0.5)
                expect(outImp.breakdown.supersessionModifier).toBe(1)
                expect(outImp.score).toBeGreaterThan(inImp.score)
            } else if (relType === 'caused') {
                // Root cause (outbound caused: 1.15) slightly outranks caused outcome (inbound caused: 1.00)
                expect(outImp.score).toBeGreaterThan(inImp.score)
            } else {
                // Inbound citations (implements, blocked_by, references, clarifies, response_to) outrank outbound
                expect(inImp.score).toBeGreaterThan(outImp.score)
            }
        }
    })

    it('enforces NULL (0.25), 0.00 (0.0), failed (0.0), corrupt non-STRICT TEXT (0.25), and archived-peer 0.5x damping (F4)', () => {
        const baseTarget = (): number =>
            adapter.createEntry({
                content: 'Authority citation target',
                entryType: 'project_decision',
                significanceType: 'decision',
                impactScore: 0.5,
                trustScore: 0.8,
                validationStatus: 'passed',
                workspaceId: 'ws-alpha',
                projectNumber: 5,
            }).id

        const tNull = baseTarget()
        const tZero = baseTarget()
        const tFailed = baseTarget()
        const tCorruptText = baseTarget()
        const tAudited = baseTarget()
        const tArchivedPeer = baseTarget()

        const pNull = adapter.createEntry({ content: 'null trust peer', workspaceId: 'ws-alpha', projectNumber: 5 })
        rawDb.prepare('UPDATE memory_journal SET trust_score = NULL WHERE id = ?').run(pNull.id)

        const pZero = adapter.createEntry({
            content: 'zero trust peer (open Critical)',
            trustScore: 0.0,
            validationStatus: 'passed',
            workspaceId: 'ws-alpha',
            projectNumber: 5,
        })
        const pFailed = adapter.createEntry({
            content: 'failed validation peer with high nominal trust',
            trustScore: 0.95,
            validationStatus: 'failed',
            workspaceId: 'ws-alpha',
            projectNumber: 5,
        })
        const pCorrupt = adapter.createEntry({ content: 'corrupt text trust peer', workspaceId: 'ws-alpha', projectNumber: 5 })
        rawDb
            .prepare("UPDATE memory_journal SET trust_score = 'corrupt-non-strict-text', is_archived = NULL WHERE id = ?")
            .run(pCorrupt.id)

        const pAudited = adapter.createEntry({
            content: 'audited 1.00 peer',
            trustScore: 1.0,
            validationStatus: 'passed',
            workspaceId: 'ws-alpha',
            projectNumber: 5,
        })
        const pArchived = adapter.createEntry({
            content: 'archived 1.00 peer',
            trustScore: 1.0,
            validationStatus: 'passed',
            isArchived: true,
            workspaceId: 'ws-alpha',
            projectNumber: 5,
        })

        adapter.linkEntries(pNull.id, tNull, 'implements', undefined, 'ws-alpha')
        adapter.linkEntries(pZero.id, tZero, 'implements', undefined, 'ws-alpha')
        adapter.linkEntries(pFailed.id, tFailed, 'implements', undefined, 'ws-alpha')
        adapter.linkEntries(pCorrupt.id, tCorruptText, 'implements', undefined, 'ws-alpha')
        adapter.linkEntries(pAudited.id, tAudited, 'implements', undefined, 'ws-alpha')
        adapter.linkEntries(pArchived.id, tArchivedPeer, 'implements', undefined, 'ws-alpha')

        const impNull = adapter.calculateImportance(tNull, 'ws-alpha')!
        const impZero = adapter.calculateImportance(tZero, 'ws-alpha')!
        const impFailed = adapter.calculateImportance(tFailed, 'ws-alpha')!
        const impCorrupt = adapter.calculateImportance(tCorruptText, 'ws-alpha')!
        const impAudited = adapter.calculateImportance(tAudited, 'ws-alpha')!
        const impArchived = adapter.calculateImportance(tArchivedPeer, 'ws-alpha')!

        // 0.00 and failed peers contribute 0.0 (never falling back to 0.25)
        expect(impZero.breakdown.relationships).toBe(0)
        expect(impFailed.breakdown.relationships).toBe(0)

        // NULL and corrupt TEXT fail closed to 0.25 baseline (1.50 * 0.25 / 2.5 * 0.35 = 0.0525 -> 0.05)
        expect(impNull.breakdown.relationships).toBe(0.05)
        expect(impCorrupt.breakdown.relationships).toBe(0.05)

        // Audited 1.00 peer gives 1.50 * 1.0 / 2.5 * 0.35 = 0.21; archived 1.00 peer damped 0.5x gives 0.105 -> 0.11
        expect(impAudited.breakdown.relationships).toBe(0.21)
        expect(impArchived.breakdown.relationships).toBe(0.11)

        // Archived peer NEVER triggers supersession discount
        const tNotSupersededByArchived = baseTarget()
        const pLaterArchived = adapter.createEntry({
            content: 'later archived superseder',
            trustScore: 1.0,
            isArchived: true,
            workspaceId: 'ws-alpha',
            projectNumber: 5,
        })
        adapter.linkEntries(pLaterArchived.id, tNotSupersededByArchived, 'evolves_from', undefined, 'ws-alpha')
        expect(
            adapter.calculateImportance(tNotSupersededByArchived, 'ws-alpha')?.breakdown
                .supersessionModifier
        ).toBe(1)
    })

    it('prevents reciprocal/3-node cycles and maintenance/commit-narrative/session-summary noise from collapsing active decisions (F1)', () => {
        // 1. 2-node reciprocal cycle (a <-> b) and 3-node cycle (c1 -> c2 -> c3 -> c1)
        const a = adapter.createEntry({
            content: 'Cycle node A dirauthcycle',
            entryType: 'project_decision',
            trustScore: 0.9,
            workspaceId: 'ws-alpha',
            projectNumber: 5,
        })
        const b = adapter.createEntry({
            content: 'Cycle node B dirauthcycle',
            entryType: 'project_decision',
            trustScore: 0.9,
            workspaceId: 'ws-alpha',
            projectNumber: 5,
        })
        adapter.linkEntries(b.id, a.id, 'evolves_from', undefined, 'ws-alpha')
        adapter.linkEntries(a.id, b.id, 'evolves_from', undefined, 'ws-alpha')

        expect(adapter.calculateImportance(a.id, 'ws-alpha')?.breakdown.supersessionModifier).toBe(
            0.55
        )
        expect(adapter.calculateImportance(b.id, 'ws-alpha')?.breakdown.supersessionModifier).toBe(1)

        const c1 = adapter.createEntry({ content: '3-cycle 1', trustScore: 0.8, workspaceId: 'ws-alpha', projectNumber: 5 })
        const c2 = adapter.createEntry({ content: '3-cycle 2', trustScore: 0.8, workspaceId: 'ws-alpha', projectNumber: 5 })
        const c3 = adapter.createEntry({ content: '3-cycle 3', trustScore: 0.8, workspaceId: 'ws-alpha', projectNumber: 5 })
        adapter.linkEntries(c2.id, c1.id, 'resolved', undefined, 'ws-alpha')
        adapter.linkEntries(c3.id, c2.id, 'resolved', undefined, 'ws-alpha')
        adapter.linkEntries(c1.id, c3.id, 'resolved', undefined, 'ws-alpha')
        expect(adapter.calculateImportance(c1.id, 'ws-alpha')?.breakdown.supersessionModifier).toBe(0.6)
        expect(adapter.calculateImportance(c2.id, 'ws-alpha')?.breakdown.supersessionModifier).toBe(0.6)
        expect(adapter.calculateImportance(c3.id, 'ws-alpha')?.breakdown.supersessionModifier).toBe(1)

        // 2. Maintenance, commit-narrative (tagged + legacy session-commits), and session-summary immunity
        const decision = adapter.createEntry({
            content: 'Active architectural decision noiseguardtok',
            entryType: 'project_decision',
            significanceType: 'architecture',
            impactScore: 0.9,
            trustScore: 0.95,
            workspaceId: 'ws-alpha',
            projectNumber: 5,
        })
        const oldMaint = adapter.createEntry({
            content: 'Older maintenance run noiseguardtok',
            entryType: 'maintenance',
            trustScore: 0.7,
            workspaceId: 'ws-alpha',
            projectNumber: 5,
        })
        const newMaint = adapter.createEntry({
            content: 'Newer maintenance run noiseguardtok',
            entryType: 'maintenance',
            trustScore: 0.9,
            workspaceId: 'ws-alpha',
            projectNumber: 5,
        })
        const commitNarrative = adapter.createEntry({
            content: 'feat: implement decision\n\nCommit: abc1234',
            entryType: 'development_note',
            tags: ['commit-narrative'],
            autoContext: JSON.stringify({ commits: ['abc1234'] }),
            trustScore: 0.9,
            workspaceId: 'ws-alpha',
            projectNumber: 5,
        })
        const legacyCommit = adapter.createEntry({
            content: 'legacy commit note\n\nCommit: def5678',
            entryType: 'technical_note',
            autoContext: JSON.stringify({ type: 'session-commits', commits: ['def5678'] }),
            trustScore: 0.9,
            workspaceId: 'ws-alpha',
            projectNumber: 5,
        })
        const sessionSummary = adapter.createEntry({
            content: '## Accomplished\nDone\n## Unfinished / Blocked\nNone\n## Context for Next Session\nReady\n## Commits\nabc1234',
            entryType: 'retrospective',
            tags: ['session-summary'],
            autoContext: JSON.stringify({ commits: ['abc1234'] }),
            trustScore: 0.9,
            workspaceId: 'ws-alpha',
            projectNumber: 5,
        })

        adapter.linkEntries(newMaint.id, decision.id, 'evolves_from', undefined, 'ws-alpha')
        adapter.linkEntries(newMaint.id, oldMaint.id, 'evolves_from', undefined, 'ws-alpha')
        adapter.linkEntries(commitNarrative.id, decision.id, 'evolves_from', undefined, 'ws-alpha')
        adapter.linkEntries(legacyCommit.id, decision.id, 'resolved', undefined, 'ws-alpha')
        adapter.linkEntries(sessionSummary.id, decision.id, 'evolves_from', undefined, 'ws-alpha')

        const decImp = adapter.calculateImportance(decision.id, 'ws-alpha')!
        const oldMaintImp = adapter.calculateImportance(oldMaint.id, 'ws-alpha')!
        expect(decImp.breakdown.supersessionModifier).toBe(1)
        expect(oldMaintImp.breakdown.supersessionModifier).toBe(0.55)

        // Verify FTS importance & blended (`fts_hits` -> `e.entry_type`) agree identically with JS
        const ftsImp = adapter.searchEntries('noiseguardtok', {
            workspaceId: 'ws-alpha',
            projectNumber: 5,
            sortBy: 'importance',
            limit: 10,
        })
        const ftsBlended = adapter.searchEntries('noiseguardtok', {
            workspaceId: 'ws-alpha',
            projectNumber: 5,
            sortBy: 'blended',
            limit: 10,
        })
        expect(ftsImp.entries.find((e) => e.id === decision.id)?.importanceScore).toBe(decImp.score)
        expect(ftsImp.entries.find((e) => e.id === oldMaint.id)?.importanceScore).toBe(oldMaintImp.score)
        expect(ftsBlended.entries.find((e) => e.id === decision.id)?.importanceScore).toBe(decImp.score)
    })

    it('maintains 100% 2-decimal SQL<->JS parity across all 6 SQL callers, all 3 loadRelStatsChunk branches, auto-prune safety, Team DB, memory://significant Tiers 1-3, and covering-index EQPs', async () => {
        const backdated = new Date(Date.now() - 10 * 86_400_000).toISOString()
        const idsAlpha: number[] = []
        for (let i = 0; i < 8; i++) {
            const e = adapter.createEntry({
                content: `Full matrix parity sharedtok item ${String(i)}`,
                entryType: i === 6 ? 'maintenance' : i % 2 === 0 ? 'project_decision' : 'technical_note',
                significanceType: i === 0 || i === 3 ? 'decision' : undefined,
                impactScore: 0.15 + i * 0.04,
                trustScore: i === 2 ? 0.0 : 0.25 + i * 0.1,
                validationStatus: i === 5 ? 'failed' : 'passed',
                workspaceId: 'ws-alpha',
                projectNumber: 5,
            })
            rawDb.prepare('UPDATE memory_journal SET timestamp = ? WHERE id = ?').run(backdated, e.id)
            idsAlpha.push(e.id)
        }
        const betaPeer = adapter.createEntry({
            content: 'Cross-workspace beta peer sharedtok',
            entryType: 'project_decision',
            significanceType: 'architecture',
            impactScore: 0.85,
            trustScore: 0.95,
            workspaceId: 'ws-beta',
            projectNumber: 9,
        })
        rawDb.prepare('UPDATE memory_journal SET timestamp = ? WHERE id = ?').run(backdated, betaPeer.id)

        // Create rich directed graph within ws-alpha + 1 cross-workspace edge to ws-beta
        adapter.linkEntries(idsAlpha[1]!, idsAlpha[0]!, 'implements', undefined, 'ws-alpha')
        adapter.linkEntries(idsAlpha[4]!, idsAlpha[1]!, 'evolves_from', undefined, 'ws-alpha') // supersedes idsAlpha[1] (non-significant, impact < 0.5, aged 10d!)
        adapter.linkEntries(idsAlpha[7]!, idsAlpha[3]!, 'blocked_by', undefined, 'ws-alpha')
        adapter.linkEntries(idsAlpha[7]!, idsAlpha[6]!, 'resolved', undefined, 'ws-alpha')
        adapter.linkEntries(betaPeer.id, idsAlpha[0]!, 'references', undefined, '*')

        // 1. All 3 loadRelStatsChunk branches: concreteWs, mixed-workspace undefined (self_e), and wildcard '*'
        const batchConcrete = adapter.getImportanceScoresByIds(idsAlpha, 'ws-alpha')
        const batchWithEntriesConcrete = adapter.getEntriesByIdsWithImportance(idsAlpha, 'ws-alpha')
        const mixedStatsMap = loadImportanceStats(rawDb, [...idsAlpha, betaPeer.id], true, undefined)
        const alpha0Entry = adapter.getEntryById(idsAlpha[0]!, 'ws-alpha')!
        const mixedSelfJoinAlpha0 = computeBreakdownScore(
            alpha0Entry,
            mixedStatsMap.get(idsAlpha[0]!) ?? DEFAULT_IMPORTANCE_STATS,
            Date.now(),
            computeImportanceBreakdownAndScore
        )
        const batchWildcard = adapter.getImportanceScoresByIds([...idsAlpha, betaPeer.id], '*')

        expect(batchWithEntriesConcrete.get(idsAlpha[0]!)?.importance.score).toBe(
            batchConcrete.get(idsAlpha[0]!)?.score
        )
        expect(mixedSelfJoinAlpha0.score).toBe(batchConcrete.get(idsAlpha[0]!)?.score)
        expect(batchWildcard.get(idsAlpha[0]!)?.score).toBeGreaterThan(
            batchConcrete.get(idsAlpha[0]!)?.score ?? 0
        )

        // 2. All 6 SQL query templates vs JS single & batch
        const ftsRanked = adapter.searchEntries('sharedtok', {
            workspaceId: 'ws-alpha',
            projectNumber: 5,
            sortBy: 'importance',
            limit: 20,
        })
        const recentRanked = adapter.getRecentEntries(
            20,
            undefined,
            'importance',
            undefined,
            true,
            'ws-alpha',
            5
        )
        const dateRanked = adapter.searchByDateRange('2020-01-01', '2099-12-31', {
            workspaceId: 'ws-alpha',
            projectNumber: 5,
            sortBy: 'importance',
            includeArchived: true,
            limit: 20,
        })
        const digest = adapter.computeDigest('ws-alpha')
        const lifecycle = buildCandidateQueries({
            pruneOlderThanDays: 4,
            archiveOlderThanDays: 4,
            hardDeleteOlderThanDays: 30,
            importanceThreshold: 2.0,
            excludeTags: [],
            workspaceId: 'ws-alpha',
            projectNumber: 5,
        })
        const pruneMap = new Map<number, number>(
            rawDb
                .prepare<unknown[], { id: number; importance_score: number }>(
                    `WITH ${lifecycle.cte} ${lifecycle.prune.sql}`
                )
                .all(...lifecycle.cteParams, ...lifecycle.prune.params)
                .map((r) => [r.id, r.importance_score])
        )
        const archiveMap = new Map<number, number>(
            rawDb
                .prepare<unknown[], { id: number; importance_score: number }>(
                    `WITH ${lifecycle.cte} ${lifecycle.archive.sql}`
                )
                .all(...lifecycle.cteParams, ...lifecycle.archive.params)
                .map((r) => [r.id, r.importance_score])
        )

        // Superseded entry idsAlpha[1] has rel_count > 0 so it MUST NOT be soft-deleted by prune, yet archives cleanly!
        expect(pruneMap.has(idsAlpha[1]!)).toBe(false)
        expect(archiveMap.has(idsAlpha[1]!)).toBe(true)
        // Unlinked entry idsAlpha[2] (significance_type NULL, impact < 0.5, rel_count = 0) IS in pruneMap
        expect(pruneMap.has(idsAlpha[2]!)).toBe(true)

        for (const id of idsAlpha) {
            const single = adapter.calculateImportance(id, 'ws-alpha')!
            expect(batchConcrete.get(id)?.score).toBe(single.score)
            expect(ftsRanked.entries.find((e) => e.id === id)?.importanceScore).toBe(single.score)
            expect(recentRanked.entries.find((e) => e.id === id)?.importanceScore).toBe(single.score)
            expect(dateRanked.entries.find((e) => e.id === id)?.importanceScore).toBe(single.score)
            expect(archiveMap.get(id)).toBe(single.score)
        }
        for (const item of digest.topImportanceEntries) {
            expect(item.score).toBe(adapter.calculateImportance(item.id, 'ws-alpha')?.score)
        }

        // 3. memory://significant Tiers 1, 2, and 3 (including prototype key 'constructor' safety)
        const tier1Res = significantResource.handler('memory://significant', {
            db: adapter,
            briefingConfig: { defaultWorkspaceId: 'ws-alpha', defaultProjectNumber: 5 },
        } as never) as { data: { entries: { id: number; importance: number }[] } }
        expect(tier1Res.data.entries.length).toBeGreaterThan(0)
        for (const sigEntry of tier1Res.data.entries) {
            expect(sigEntry.importance).toBe(adapter.calculateImportance(sigEntry.id, 'ws-alpha')?.score)
        }

        const tier2Res = significantResource.handler('memory://significant', {
            db: {
                getSignificantEntries: () => [adapter.getEntryById(idsAlpha[0]!, 'ws-alpha')!],
                getEntriesByIdsWithImportance: (ids: number[], ws?: string) =>
                    adapter.getEntriesByIdsWithImportance(ids, ws),
            },
            briefingConfig: { defaultWorkspaceId: 'ws-alpha' },
        } as never) as { data: { entries: { id: number; importance: number }[] } }
        expect(tier2Res.data.entries[0]?.importance).toBe(
            adapter.calculateImportance(idsAlpha[0]!, 'ws-alpha')?.score
        )

        const tier3Res = significantResource.handler('memory://significant', {
            db: {
                getSignificantEntries: () => [
                    {
                        id: 1,
                        content: 'mock sig',
                        entryType: 'project_decision',
                        significanceType: 'decision',
                        timestamp: backdated,
                        isPersonal: true,
                        deletedAt: null,
                    },
                ],
                getRelationshipsForEntries: () =>
                    new Map([
                        [
                            1,
                            [
                                { id: 10, fromEntryId: 1, toEntryId: 1, relationshipType: 'references' },
                                { id: 11, fromEntryId: 2, toEntryId: 1, relationshipType: 'constructor' },
                            ],
                        ],
                    ]),
            },
        } as never) as { data: { entries: { importance: number }[] } }
        expect(Number.isFinite(tier3Res.data.entries[0]?.importance)).toBe(true)

        // 4. Team DB parity (`team_get_entry_by_id`, `get_entry_by_id({ source: 'team' })`, `team_search`)
        const teamAdapter = new DatabaseAdapter(teamDbPath, {
            projectRegistry: { 'ws-alpha': { path: tempDir, project_number: 5 } },
        })
        await teamAdapter.initialize()
        teamAdapter.applyTeamSchema()
        try {
            const tOld = teamAdapter.createEntry({
                content: 'Team decision v1 teamtok',
                entryType: 'project_decision',
                significanceType: 'decision',
                impactScore: 0.8,
                trustScore: 0.85,
                isPersonal: false,
                author: 'alice',
                workspaceId: 'ws-alpha',
                projectNumber: 5,
            })
            const tNew = teamAdapter.createEntry({
                content: 'Team decision v2 teamtok',
                entryType: 'project_decision',
                significanceType: 'decision',
                impactScore: 0.85,
                trustScore: 0.9,
                isPersonal: false,
                author: 'bob',
                workspaceId: 'ws-alpha',
                projectNumber: 5,
            })
            teamAdapter.linkEntries(tNew.id, tOld.id, 'evolves_from', undefined, 'ws-alpha')

            const teamTools = getTeamTools({ db: adapter, teamDb: teamAdapter, config: {} } as never)
            const teamGetById = teamTools.find((t) => t.name === 'team_get_entry_by_id')!
            const teamSearch = teamTools.find((t) => t.name === 'team_search')!
            const coreGetById = getCoreTools({ db: adapter, teamDb: teamAdapter, config: {} } as never).find(
                (t) => t.name === 'get_entry_by_id'
            )!

            const tOldDetail = (await teamGetById.handler({
                entry_id: tOld.id,
                workspace_id: 'ws-alpha',
                project_number: 5,
            })) as { importance?: { score: number; breakdown?: { supersessionModifier?: number } } }
            expect(tOldDetail.importance?.breakdown?.supersessionModifier).toBe(0.55)

            const tOldViaCore = (await coreGetById.handler({
                entry_id: tOld.id,
                source: 'team',
                workspace_id: 'ws-alpha',
                project_number: 5,
            })) as { importance?: number; importanceBreakdown?: { supersessionModifier?: number } }
            expect(tOldViaCore.importanceBreakdown?.supersessionModifier).toBe(0.55)
            expect(tOldViaCore.importance).toBe(tOldDetail.importance?.score)

            const tSearchRes = (await teamSearch.handler({
                query: 'teamtok',
                workspace_id: 'ws-alpha',
                project_number: 5,
                sort_by: 'importance',
            })) as { entries?: { id: number; importanceScore?: number }[] }
            expect(tSearchRes.entries?.[0]?.id).toBe(tNew.id)
            expect(tSearchRes.entries?.find((e) => e.id === tOld.id)?.importanceScore).toBe(
                tOldDetail.importance?.score
            )
        } finally {
            teamAdapter.close()
        }

        // 5. Pre- and post-ANALYZE EXPLAIN QUERY PLAN covering-index verification
        const verifyCoveringPlans = (): void => {
            const wsPlan = rawDb
                .prepare<unknown[], { detail: string }>(
                    `EXPLAIN QUERY PLAN
                     WITH ${buildImportanceCte(true)}
                     SELECT e.id, ${buildImportanceSqlExpression()} AS s
                     FROM ws_entries w
                     CROSS JOIN memory_journal e ON e.id = w.id
                     LEFT JOIN rel_stats rs ON rs.entry_id = e.id
                     LEFT JOIN anchor_stats ans ON ans.entry_id = e.id
                     LEFT JOIN entry_feedback ef ON ef.entry_id = e.id`
                )
                .all('ws-alpha')
                .map((r) => r.detail)
                .join(' | ')
            expect(wsPlan).toContain('COVERING INDEX idx_relationships_from_to_type')
            expect(wsPlan).toContain('COVERING INDEX idx_relationships_to_from_type')
            expect(wsPlan).toMatch(
                /COVERING INDEX (?:sqlite_autoindex_entry_tags_1|idx_entry_tags_tag_entry)/
            )
            expect(wsPlan).not.toContain('SCAN r ')

            const unscopedWsPlan = rawDb
                .prepare<unknown[], { detail: string }>(
                    `EXPLAIN QUERY PLAN
                     WITH ${buildImportanceCte(false, { extraConds: ["timestamp >= '2020-01-01'"] })}
                     SELECT e.id, ${buildImportanceSqlExpression()} AS s
                     FROM ws_entries w
                     CROSS JOIN memory_journal e ON e.id = w.id
                     LEFT JOIN rel_stats rs ON rs.entry_id = e.id
                     LEFT JOIN anchor_stats ans ON ans.entry_id = e.id
                     LEFT JOIN entry_feedback ef ON ef.entry_id = e.id`
                )
                .all()
                .map((r) => r.detail)
                .join(' | ')
            expect(unscopedWsPlan).toContain('COVERING INDEX idx_memory_journal_recent')

            const ftsPlan = rawDb
                .prepare<unknown[], { detail: string }>(
                    `EXPLAIN QUERY PLAN
                     WITH ${buildScopedFtsImportanceCte(true)}
                     SELECT e.entry_id, ${buildImportanceSqlExpression()} AS s
                     FROM fts_hits e
                     LEFT JOIN rel_stats rs ON rs.entry_id = e.entry_id
                     LEFT JOIN anchor_stats ans ON ans.entry_id = e.entry_id
                     LEFT JOIN entry_feedback ef ON ef.entry_id = e.entry_id`
                )
                .all('sharedtok', 'ws-alpha')
                .map((r) => r.detail)
                .join(' | ')
            expect(ftsPlan).toContain('COVERING INDEX idx_relationships_from_to_type')
            expect(ftsPlan).toContain('COVERING INDEX idx_relationships_to_from_type')

            const unscopedLifecycle = buildCandidateQueries({
                pruneOlderThanDays: 4,
                archiveOlderThanDays: 4,
                hardDeleteOlderThanDays: 30,
                importanceThreshold: 0.5,
                excludeTags: [],
            })
            const unscopedArchivePlan = rawDb
                .prepare<unknown[], { detail: string }>(
                    `EXPLAIN QUERY PLAN WITH ${unscopedLifecycle.cte} ${unscopedLifecycle.archive.sql}`
                )
                .all(...unscopedLifecycle.cteParams, ...unscopedLifecycle.archive.params)
                .map((r) => r.detail)
                .join(' | ')
            expect(unscopedArchivePlan).toContain('COVERING INDEX idx_memory_journal_recent')
            expect(unscopedArchivePlan).toContain('COVERING INDEX idx_relationships_from_to_type')
            expect(unscopedArchivePlan).toContain('COVERING INDEX idx_relationships_to_from_type')
        }

        verifyCoveringPlans()
        rawDb.exec('ANALYZE')
        verifyCoveringPlans()

        // 6. Nullable/non-STRICT timestamp & empty significance_type parity, TAG_ALIASES noise exclusion, and safe-ID guards
        expect(adapter.calculateImportance(0, 'ws-alpha')).toBeNull()
        expect(adapter.calculateImportance(-5, 'ws-alpha')).toBeNull()
        expect(adapter.getImportanceScoresByIds([0, -1, Number.NaN], 'ws-alpha').size).toBe(0)

        const nullTsEntry = adapter.createEntry({
            content: 'Nullable timestamp & blank significance parity row',
            impactScore: 0.4,
            trustScore: 1.0,
            workspaceId: 'ws-alpha',
            projectNumber: 5,
        })
        rawDb
            .prepare(
                `UPDATE memory_journal SET timestamp = NULL, significance_type = '' WHERE id = ?`
            )
            .run(nullTsEntry.id)
        const aliasNoisePeer = adapter.createEntry({
            content: 'Legacy alias session_summary peer',
            entryType: 'retrospective',
            trustScore: 1.0,
            workspaceId: 'ws-alpha',
            projectNumber: 5,
        })
        rawDb.prepare(`INSERT OR IGNORE INTO tags (name, usage_count) VALUES ('session_summary', 1)`).run()
        const aliasTagRow = rawDb
            .prepare<unknown[], { id: number }>(`SELECT id FROM tags WHERE name = 'session_summary'`)
            .get()!
        rawDb
            .prepare(`INSERT OR IGNORE INTO entry_tags (entry_id, tag_id) VALUES (?, ?)`)
            .run(aliasNoisePeer.id, aliasTagRow.id)
        adapter.linkEntries(aliasNoisePeer.id, nullTsEntry.id, 'evolves_from', undefined, 'ws-alpha')

        const singleNullTs = adapter.calculateImportance(nullTsEntry.id, 'ws-alpha')!
        const batchNullTs = adapter.getImportanceScoresByIds([nullTsEntry.id], 'ws-alpha').get(nullTsEntry.id)!
        const sqlNullTs = rawDb
            .prepare<unknown[], { s: number | null }>(
                `WITH ${buildImportanceCte(true)}
                 SELECT ${buildImportanceSqlExpression()} AS s
                 FROM ws_entries w
                 CROSS JOIN memory_journal e ON e.id = w.id
                 LEFT JOIN rel_stats rs ON rs.entry_id = e.id
                 LEFT JOIN anchor_stats ans ON ans.entry_id = e.id
                 LEFT JOIN entry_feedback ef ON ef.entry_id = e.id
                 WHERE e.id = ?`
            )
            .get('ws-alpha', nullTsEntry.id)!
        expect(singleNullTs.breakdown.supersessionModifier).toBe(1)
        expect(singleNullTs.breakdown.recency).toBe(0)
        expect(singleNullTs.breakdown.significance).toBe(0.12) // 0.4 * 0.30 (empty '' significance_type ignored)
        expect(batchNullTs.score).toBe(singleNullTs.score)
        expect(sqlNullTs.s).toBe(singleNullTs.score)
    })
})
