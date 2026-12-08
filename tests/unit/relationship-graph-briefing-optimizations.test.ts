/**
 * Phase B (`P1`) & Phase C.1 (`P2`) Verification:
 * - Briefing `Active threads (14d)` unfenced cross-section dedup, 0.35x inbound damping & superseded ordering
 * - Briefing `Latest:` `test_entry` secondary-bucket demotion without tag-set collapse
 * - `memory://graph` multi-workspace starvation immunity & Tier 0/1/2 edge priority
 * - Shared-anchor non-narrative peer ranking & `include_neighbors: true` signal ordering
 * - Single-visit batched frontier BFS (`queryVisualizationGraph`)
 */

import { describe, it, expect } from 'vitest'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import {
    queryActiveThreads,
    queryEntriesSharingAnchors,
    queryEntriesSharingAnchorsBatch,
    queryRecentNeighborhood,
} from '../../src/database/sqlite-adapter/graph-pivots.js'
import { selectLatestBriefingEntries } from '../../src/handlers/resources/core/briefing/context-section.js'
import {
    buildGraphPivots,
    selectActiveThreads,
} from '../../src/handlers/resources/core/briefing/graph-pivots-section.js'
import { readResource } from '../../src/handlers/resources/index.js'
import type { JournalEntry } from '../../src/types/index.js'

describe('Phase B & C.1 Relationship Graph & Briefing Optimizations', () => {
    it('deduplicates Active threads against unfenced Latest/Summary text (>=12 chars) while keeping <12-char short prefixes', async () => {
        const db = new DatabaseAdapter(':memory:')
        await db.initialize()
        try {
            const shownHub = db.createEntry({
                content: 'Pass 18 Architecture Audit — canonicalize relationship graph pivots',
                entryType: 'project_decision',
                workspaceId: 'ws-dedup',
                projectNumber: 5,
            })
            const peer1 = db.createEntry({
                content: 'Distinct follow-up hub with unique architectural summary',
                entryType: 'technical_note',
                workspaceId: 'ws-dedup',
                projectNumber: 5,
            })
            const peer2 = db.createEntry({
                content: 'Supporting peer entry',
                entryType: 'technical_note',
                workspaceId: 'ws-dedup',
                projectNumber: 5,
            })
            db.linkEntries(peer1.id, shownHub.id, 'implements', undefined, 'ws-dedup')
            db.linkEntries(peer2.id, shownHub.id, 'implements', undefined, 'ws-dedup')
            db.linkEntries(peer2.id, peer1.id, 'references', undefined, 'ws-dedup')

            // Even if shownIds excludes shownHub (e.g., sibling pass entry shares the exact >=12-char heading),
            // unfenced text seeding suppresses the duplicate preview while short <12-char text does not over-filter.
            const pivots = buildGraphPivots(
                { db } as never,
                'ws-dedup',
                [],
                [],
                Date.now(),
                [],
                [
                    'Pass 18 Architecture Audit — canonicalize relationship graph pivots (part 2)',
                    'Fix bug',
                ]
            )
            expect(pivots?.activeThreads.map((t) => t.id)).toContain(peer1.id)
            expect(pivots?.activeThreads.map((t) => t.id)).not.toContain(shownHub.id)
        } finally {
            db.close()
        }
    })

    it('damps inbound evolves_from/resolved edges (0.35x) and orders superseded targets below active hubs', async () => {
        const db = new DatabaseAdapter(':memory:')
        await db.initialize()
        try {
            const nativeDb = (
                db as unknown as { connection: { getNativeDb: () => Parameters<typeof queryActiveThreads>[0] } }
            ).connection.getNativeDb()

            const supersededHub = db.createEntry({
                content: 'Legacy baseline entry targeted by many evolves_from chains',
                entryType: 'project_decision',
                workspaceId: 'ws-damp',
                projectNumber: 5,
            })
            const activeHub = db.createEntry({
                content: 'Active implementation hub with outbound causal edges',
                entryType: 'project_decision',
                workspaceId: 'ws-damp',
                projectNumber: 5,
            })
            const latestShown = db.createEntry({
                content: 'Newest session entry evolving from legacy baseline',
                entryType: 'technical_note',
                workspaceId: 'ws-damp',
                projectNumber: 5,
            })
            for (let i = 0; i < 4; i++) {
                const p = db.createEntry({
                    content: `Chain node ${String(i)}`,
                    entryType: 'technical_note',
                    workspaceId: 'ws-damp',
                    projectNumber: 5,
                })
                // Inbound evolves_from onto supersededHub (0.35x damped)
                db.linkEntries(p.id, supersededHub.id, 'evolves_from', undefined, 'ws-damp')
                // Inbound implements onto activeHub (1.0x full weight)
                db.linkEntries(p.id, activeHub.id, 'implements', undefined, 'ws-damp')
            }
            db.linkEntries(latestShown.id, supersededHub.id, 'evolves_from', undefined, 'ws-damp')

            const sinceIso = new Date(Date.now() - 14 * 86_400_000).toISOString()
            const rows = queryActiveThreads(nativeDb, sinceIso, 10, 'ws-damp')
            const activeIdx = rows.findIndex((r) => r.entryId === activeHub.id)
            const supersededIdx = rows.findIndex((r) => r.entryId === supersededHub.id)
            expect(activeIdx).toBeGreaterThanOrEqual(0)
            expect(supersededIdx).toBeGreaterThan(activeIdx)

            // selectActiveThreads also places tier0 (activeHub) ahead of tier1Superseded (supersededHub)
            const supersededSet = db.getSupersededTargets([latestShown.id], 'ws-damp')
            expect(supersededSet.has(supersededHub.id)).toBe(true)
            const selected = selectActiveThreads(
                rows,
                new Set([latestShown.id]),
                'ws-damp',
                [latestShown.content],
                supersededSet
            )
            expect(selected[0]?.entryId).toBe(activeHub.id)
        } finally {
            db.close()
        }
    })

    it('demotes test_entry rows after primary and maintenance in Latest: without collapsing shared tag sets', () => {
        const makeEntry = (
            id: number,
            entryType: JournalEntry['entryType'],
            tags: string[],
            autoContext: string | null = null
        ): JournalEntry => ({
            id,
            content: `Entry #${String(id)} content`,
            entryType,
            timestamp: '2026-12-07T10:00:00.000Z',
            isPersonal: true,
            tags,
            autoContext,
        })

        const entries: JournalEntry[] = [
            makeEntry(10, 'test_entry', ['smoke', 'e2e']),
            makeEntry(9, 'test_entry', ['smoke', 'e2e']),
            makeEntry(8, 'maintenance', ['cms-04']),
            makeEntry(7, 'project_decision', ['architecture']),
            makeEntry(6, 'technical_note', ['commit-narrative'], '{"commits":["abc1234"]}'),
        ]

        const selected = selectLatestBriefingEntries(
            entries,
            new Set<number>(),
            (items) => items,
            5,
            true,
            true
        )
        expect(selected.map((e) => e.id)).toEqual([7, 8, 10, 9, 6])
    })

    it('prevents sibling-workspace edge starvation in memory://graph and orders Tier 0 > Tier 1 > Tier 2', async () => {
        const db = new DatabaseAdapter(':memory:')
        await db.initialize()
        try {
            const nativeDb = (
                db as unknown as { connection: { getNativeDb: () => Parameters<typeof queryRecentNeighborhood>[0] } }
            ).connection.getNativeDb()

            // Target workspace edges created FIRST (older IDs than noisy sibling workspace)
            const cn1 = db.createEntry({
                content: 'Target commit 1',
                tags: ['commit-narrative'],
                workspaceId: 'ws-target',
                projectNumber: 5,
            })
            const cn2 = db.createEntry({
                content: 'Target commit 2',
                tags: ['commit-narrative'],
                workspaceId: 'ws-target',
                projectNumber: 5,
            })
            const decision = db.createEntry({
                content: 'Target architecture decision',
                entryType: 'project_decision',
                workspaceId: 'ws-target',
                projectNumber: 5,
            })
            const bug = db.createEntry({
                content: 'Target blocker bug',
                entryType: 'bug_fix',
                workspaceId: 'ws-target',
                projectNumber: 5,
            })
            db.linkEntries(cn2.id, cn1.id, 'evolves_from', undefined, 'ws-target') // Tier 2 (both commit-narrative)
            db.linkEntries(decision.id, cn2.id, 'implements', undefined, 'ws-target') // Tier 1 (non-narrative endpoint)
            db.linkEntries(decision.id, bug.id, 'blocked_by', undefined, 'ws-target') // Tier 0 (causal)

            // Flood sibling workspace with 450 newer edges (> old global 400 cap)
            const noisyHub = db.createEntry({
                content: 'Noisy hub',
                workspaceId: 'ws-noisy',
                projectNumber: 99,
            })
            for (let i = 0; i < 450; i++) {
                const n = db.createEntry({
                    content: `Noisy ${String(i)}`,
                    workspaceId: 'ws-noisy',
                    projectNumber: 99,
                })
                db.linkEntries(n.id, noisyHub.id, 'references', undefined, 'ws-noisy')
            }

            const sinceIso = new Date(Date.now() - 14 * 86_400_000).toISOString()
            const hood = queryRecentNeighborhood(nativeDb, sinceIso, 20, 'ws-target')
            expect(hood.edges.map((e) => e.type)).toEqual(['blocked_by', 'implements', 'evolves_from'])

            const graphRes = await readResource('memory://graph/ws-target', db)
            expect(String(graphRes.data)).toContain('edges (prioritized, newest first)')
            expect(String(graphRes.data)).toContain(`#${String(decision.id)} -blocked_by-> #${String(bug.id)}`)
        } finally {
            db.close()
        }
    })

    it('ranks non-narrative peers ahead of commit-narrative in shared-anchor and neighbor summary queries', async () => {
        const db = new DatabaseAdapter(':memory:')
        await db.initialize()
        try {
            const nativeDb = (
                db as unknown as {
                    connection: { getNativeDb: () => Parameters<typeof queryEntriesSharingAnchors>[0] }
                }
            ).connection.getNativeDb()

            const archPeer = db.createEntry({
                content: 'Architectural rationale for graph pivots',
                entryType: 'project_decision',
                tags: ['architecture'],
                workspaceId: 'ws-anchor',
                projectNumber: 5,
                anchors: [{ anchorPath: 'src/a.ts', anchorType: 'file' }],
            })
            const commitPeer = db.createEntry({
                content: 'chore: touch multiple anchor files',
                entryType: 'technical_note',
                tags: ['commit-narrative'],
                workspaceId: 'ws-anchor',
                projectNumber: 5,
                anchors: [
                    { anchorPath: 'src/a.ts', anchorType: 'file' },
                    { anchorPath: 'src/b.ts', anchorType: 'file' },
                ],
            })
            const probe = db.createEntry({
                content: 'New implementation entry',
                entryType: 'technical_note',
                workspaceId: 'ws-anchor',
                projectNumber: 5,
                anchors: [
                    { anchorPath: 'src/a.ts', anchorType: 'file' },
                    { anchorPath: 'src/b.ts', anchorType: 'file' },
                ],
            })

            const sinceIso = new Date(Date.now() - 14 * 86_400_000).toISOString()
            const single = queryEntriesSharingAnchors(nativeDb, probe.id, sinceIso, 2, 'ws-anchor', 5)
            expect(single.map((p) => p.entryId)).toEqual([archPeer.id, commitPeer.id])

            const batch = queryEntriesSharingAnchorsBatch(
                nativeDb,
                [probe.id],
                sinceIso,
                1,
                'ws-anchor',
                5
            )
            expect(batch.get(probe.id)?.map((p) => p.entryId)).toEqual([archPeer.id])

            // Neighbor summary priority: implements (3) > evolves_from (4), and within evolves_from non-narrative > commit-narrative
            const implTarget = db.createEntry({
                content: 'Spec implemented by probe',
                entryType: 'project_decision',
                workspaceId: 'ws-anchor',
                projectNumber: 5,
            })
            db.linkEntries(probe.id, commitPeer.id, 'evolves_from', undefined, 'ws-anchor')
            db.linkEntries(probe.id, archPeer.id, 'evolves_from', undefined, 'ws-anchor')
            db.linkEntries(probe.id, implTarget.id, 'implements', undefined, 'ws-anchor')

            const summaries = db.getNeighborSummariesForEntries([probe.id], {
                workspaceId: 'ws-anchor',
                maxPerEntry: 2,
            })
            expect(summaries.get(probe.id)?.map((n) => n.id)).toEqual([implTarget.id, archPeer.id])
        } finally {
            db.close()
        }
    })

    it('traverses diamond graphs once and reaches 2-hop tagged peers across untagged 1-hop bridges in queryVisualizationGraph', async () => {
        const db = new DatabaseAdapter(':memory:')
        await db.initialize()
        try {
            const root = db.createEntry({
                content: 'Root node',
                tags: ['target-tag'],
                workspaceId: 'ws-bfs',
                projectNumber: 5,
            })
            const bridgeA = db.createEntry({
                content: 'Untagged bridge A',
                workspaceId: 'ws-bfs',
                projectNumber: 5,
            })
            const bridgeB = db.createEntry({
                content: 'Untagged bridge B',
                workspaceId: 'ws-bfs',
                projectNumber: 5,
            })
            const leaf = db.createEntry({
                content: 'Tagged leaf at hop 2',
                tags: ['target-tag'],
                workspaceId: 'ws-bfs',
                projectNumber: 5,
            })
            // Diamond: root -> bridgeA -> leaf AND root -> bridgeB -> leaf
            db.linkEntries(root.id, bridgeA.id, 'implements', undefined, 'ws-bfs')
            db.linkEntries(root.id, bridgeB.id, 'references', undefined, 'ws-bfs')
            db.linkEntries(bridgeA.id, leaf.id, 'implements', undefined, 'ws-bfs')
            db.linkEntries(bridgeB.id, leaf.id, 'references', undefined, 'ws-bfs')

            const fullDiamond = db.visualizeRelationships({
                entryId: root.id,
                depth: 2,
                limit: 10,
                workspaceId: 'ws-bfs',
                projectNumber: 5,
            })
            expect(fullDiamond.nodes.map((n) => Number(n.id)).sort((a, b) => a - b)).toEqual([
                root.id,
                bridgeA.id,
                bridgeB.id,
                leaf.id,
            ])

            // Tag filter applied AFTER BFS traversal so untagged 1-hop bridges do not sever 2-hop leaf
            const taggedAcrossBridge = db.visualizeRelationships({
                entryId: root.id,
                depth: 2,
                limit: 10,
                tags: ['target-tag'],
                workspaceId: 'ws-bfs',
                projectNumber: 5,
            })
            expect(taggedAcrossBridge.nodes.map((n) => Number(n.id))).toEqual([root.id, leaf.id])

            // Pre-hop relationshipType filter restricts traversal exclusively to 'implements' path
            const relFiltered = db.visualizeRelationships({
                entryId: root.id,
                depth: 2,
                limit: 10,
                relationshipType: 'implements',
                workspaceId: 'ws-bfs',
                projectNumber: 5,
            })
            expect(relFiltered.nodes.map((n) => Number(n.id))).toEqual([root.id, bridgeA.id, leaf.id])
            expect(relFiltered.edges.every((e) => e.type === 'implements')).toBe(true)
        } finally {
            db.close()
        }
    })
})
