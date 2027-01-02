import { afterEach, describe, expect, it } from 'vitest'
import { wrapResult } from '../../src/codemode/worker-result-proxy.js'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import {
    buildCrossSessionBridgesSql,
    buildCrossWorkspaceBridgesSql,
    buildSharedCrossProjectTagsSql,
    queryCrossSessionBridges,
    queryCrossWorkspaceBridges,
    querySharedCrossProjectTags,
} from '../../src/database/sqlite-adapter/insights/cross-project-bridges.js'
import { buildCandidateQueries } from '../../src/database/sqlite-adapter/lifecycle-query-builders.js'
import { callTool } from '../../src/handlers/tools/index.js'
import { ServerRuntime } from '../../src/utils/maintenance-lock.js'

const origEncryptionKey = process.env['DB_ENCRYPTION_KEY']

afterEach(() => {
    if (origEncryptionKey === undefined) delete process.env['DB_ENCRYPTION_KEY']
    else process.env['DB_ENCRYPTION_KEY'] = origEncryptionKey
})

async function createMemoryAdapter(): Promise<DatabaseAdapter> {
    process.env['DB_ENCRYPTION_KEY'] = ''
    const db = new DatabaseAdapter(':memory:')
    await db.initialize()
    return db
}

function getNativeDb(db: DatabaseAdapter): import('better-sqlite3').Database {
    return (
        db as unknown as {
            connection: { getNativeDb: () => import('better-sqlite3').Database }
        }
    ).connection.getNativeDb()
}

function explainDetails(
    nativeDb: import('better-sqlite3').Database,
    sql: string,
    params: unknown[]
): string[] {
    const rows = nativeDb
        .prepare<unknown[], { detail: string }>(`EXPLAIN QUERY PLAN ${sql}`)
        .all(...params)
    return rows.map((r) => r.detail)
}

describe('Cross-Project Multi-Signal Bridges, EXPLAIN QUERY PLAN, & Prune Protection', () => {
    it('maintains indexed EXPLAIN QUERY PLAN pre- and post-ANALYZE with PRAGMA trusted_schema = OFF', async () => {
        const db = await createMemoryAdapter()
        try {
            const nativeDb = getNativeDb(db)
            const trustedSchema = nativeDb.pragma('trusted_schema', { simple: true })
            expect(trustedSchema).toBe(0)

            // Seed realistic multi-project corpus across 4 workspaces
            const workspaces = [
                { ws: 'repo-alpha', proj: 1 },
                { ws: 'repo-beta', proj: 2 },
                { ws: 'repo-gamma', proj: 3 },
                { ws: 'repo-delta', proj: 4 },
            ] as const
            const createdIds: number[] = []
            for (let i = 0; i < 60; i++) {
                const target = workspaces[i % workspaces.length]!
                const entry = db.createEntry({
                    content: `Seeded architectural note #${String(i)}`,
                    entryType: 'technical_note',
                    workspaceId: target.ws,
                    projectNumber: target.proj,
                    sessionId: `sess-${String(i % 8)}`,
                    tags: ['architecture', `theme-${String(i % 6)}`, target.ws],
                })
                createdIds.push(entry.id)
            }
            for (let i = 0; i + 1 < createdIds.length; i += 2) {
                db.linkEntries(createdIds[i]!, createdIds[i + 1]!, 'implements', undefined, '*')
            }

            const verifyPlans = (analyzed: boolean): void => {
                const bridgeDetails = explainDetails(
                    nativeDb,
                    buildCrossWorkspaceBridgesSql(' AND r.created_at >= ? AND r.created_at <= ?'),
                    ['2099-01-01 00:00:00', '2099-12-31 23:59:59', 25]
                )
                expect(
                    bridgeDetails.some((d) => d.includes('idx_relationships_created_at'))
                ).toBe(true)
                expect(
                    bridgeDetails.some((d) => d.includes('SCAN memory_journal'))
                ).toBe(false)

                const sessionNoDateDetails = explainDetails(
                    nativeDb,
                    buildCrossSessionBridgesSql(''),
                    [25]
                )
                expect(
                    sessionNoDateDetails.some(
                        (d) =>
                            d.includes('idx_memory_journal_session') ||
                            d.includes('SEARCH memory_journal USING INDEX')
                    )
                ).toBe(true)
                expect(
                    sessionNoDateDetails.some((d) => d === 'SCAN memory_journal')
                ).toBe(false)
                if (analyzed) {
                    expect(
                        sessionNoDateDetails.some((d) => d.includes('idx_memory_journal_session'))
                    ).toBe(true)
                }

                const sessionBoundedDetails = explainDetails(
                    nativeDb,
                    buildCrossSessionBridgesSql(' AND timestamp >= ?'),
                    ['2020-01-01 00:00:00', 25]
                )
                expect(
                    sessionBoundedDetails.some(
                        (d) =>
                            d.includes('COVERING INDEX idx_memory_journal_session') ||
                            d.includes('SEARCH memory_journal USING INDEX')
                    )
                ).toBe(true)
                expect(
                    sessionBoundedDetails.some((d) => d === 'SCAN memory_journal')
                ).toBe(false)

                const sharedTagDetails = explainDetails(
                    nativeDb,
                    buildSharedCrossProjectTagsSql(''),
                    [25]
                )
                expect(sharedTagDetails.length).toBeGreaterThan(0)

                const candidateQueries = buildCandidateQueries({
                    archiveOlderThanDays: 0,
                    pruneOlderThanDays: 5,
                    hardDeleteOlderThanDays: 0,
                    importanceThreshold: 0.6,
                    workspaceId: 'repo-alpha',
                })
                const pruneDetails = explainDetails(
                    nativeDb,
                    `WITH ${candidateQueries.cte} ${candidateQueries.prune.sql}`,
                    [...candidateQueries.cteParams, ...candidateQueries.prune.params]
                )
                expect(
                    pruneDetails.some((d) => d.includes('idx_relationships_from_to_type'))
                ).toBe(true)
                expect(
                    pruneDetails.some((d) => d.includes('idx_relationships_to_from_type'))
                ).toBe(true)
                expect(pruneDetails.some((d) => d.includes('SCAN r_out'))).toBe(false)
                expect(pruneDetails.some((d) => d.includes('SCAN r_in'))).toBe(false)

                const unscopedPruneQueries = buildCandidateQueries({
                    archiveOlderThanDays: 0,
                    pruneOlderThanDays: 5,
                    hardDeleteOlderThanDays: 0,
                    importanceThreshold: 0.6,
                })
                const unscopedPruneDetails = explainDetails(
                    nativeDb,
                    `WITH ${unscopedPruneQueries.cte} ${unscopedPruneQueries.prune.sql}`,
                    [...unscopedPruneQueries.cteParams, ...unscopedPruneQueries.prune.params]
                )
                expect(
                    unscopedPruneDetails.some((d) => d === 'SCAN memory_journal')
                ).toBe(false)
            }

            verifyPlans(false)
            nativeDb.exec('ANALYZE')
            verifyPlans(true)
        } finally {
            db.close()
        }
    })

    it('canonicalizes cross_project_bridges pairs, excludes self-loops/deleted rows, and bounds sample_edges to 3', async () => {
        const db = await createMemoryAdapter()
        try {
            const nativeDb = getNativeDb(db)
            const a1 = db.createEntry({ content: 'A1', workspaceId: 'zeta-repo', projectNumber: 10 })
            const a2 = db.createEntry({ content: 'A2', workspaceId: 'zeta-repo', projectNumber: 10 })
            const b1 = db.createEntry({ content: 'B1', workspaceId: 'alpha-repo', projectNumber: 20 })
            const b2 = db.createEntry({ content: 'B2', workspaceId: 'alpha-repo', projectNumber: 20 })
            const bDeleted = db.createEntry({
                content: 'B-deleted',
                workspaceId: 'alpha-repo',
                projectNumber: 20,
            })

            db.linkEntries(a1.id, b1.id, 'resolved', undefined, 'zeta-repo', {
                targetWorkspaceId: 'alpha-repo',
            })
            db.linkEntries(b1.id, a1.id, 'implements', undefined, 'alpha-repo', {
                targetWorkspaceId: 'zeta-repo',
            })
            db.linkEntries(a2.id, b1.id, 'resolved', undefined, 'zeta-repo', {
                targetWorkspaceId: 'alpha-repo',
            })
            db.linkEntries(a2.id, b2.id, 'evolves_from', undefined, 'zeta-repo', {
                targetWorkspaceId: 'alpha-repo',
            })
            // Same-workspace edge (must be excluded)
            db.linkEntries(a1.id, a2.id, 'references', undefined, 'zeta-repo')
            // Cross-workspace edge to soft-deleted entry (must be excluded)
            db.linkEntries(a1.id, bDeleted.id, 'caused', undefined, 'zeta-repo', {
                targetWorkspaceId: 'alpha-repo',
            })
            db.deleteEntry(bDeleted.id, false, 'alpha-repo')
            // Raw self-loop & prototype key sanity check
            nativeDb
                .prepare(
                    'INSERT INTO relationships (from_entry_id, to_entry_id, relationship_type) VALUES (?, ?, ?)'
                )
                .run(a1.id, a1.id, 'references')

            const bridges = queryCrossWorkspaceBridges(nativeDb)
            expect(bridges).toHaveLength(1)
            expect(bridges[0]?.from_workspace).toBe('alpha-repo')
            expect(bridges[0]?.to_workspace).toBe('zeta-repo')
            expect(bridges[0]?.edge_count).toBe(4)
            expect(bridges[0]?.relationship_types).toEqual({
                evolves_from: 1,
                implements: 1,
                resolved: 2,
            })
            expect(bridges[0]?.sample_edges).toHaveLength(3)
        } finally {
            db.close()
        }
    })

    it('excludes session-default/default/empty sessions, avoids combinatorial count multiplication, and hides raw session UUIDs', async () => {
        const db = await createMemoryAdapter()
        try {
            const nativeDb = getNativeDb(db)
            // Sentinel/default session IDs that must NEVER bridge workspaces
            for (const sentinel of ['', 'default', 'session-default']) {
                db.createEntry({
                    content: `sentinel-a-${sentinel}`,
                    workspaceId: 'repo-a',
                    projectNumber: 1,
                    sessionId: sentinel,
                })
                db.createEntry({
                    content: `sentinel-b-${sentinel}`,
                    workspaceId: 'repo-b',
                    projectNumber: 2,
                    sessionId: sentinel,
                })
            }

            // Real multi-repo session: 3 entries in repo-a + 2 entries in repo-b => entry_count MUST be 5 (not 3*2=6)
            const secretUuid = 'secret-session-uuid-9999'
            for (let i = 0; i < 3; i++) {
                db.createEntry({
                    content: `real-a-${String(i)}`,
                    workspaceId: 'repo-a',
                    projectNumber: 1,
                    sessionId: secretUuid,
                })
            }
            for (let i = 0; i < 2; i++) {
                db.createEntry({
                    content: `real-b-${String(i)}`,
                    workspaceId: 'repo-b',
                    projectNumber: 2,
                    sessionId: secretUuid,
                })
            }

            const sessionBridges = queryCrossSessionBridges(nativeDb)
            expect(sessionBridges).toHaveLength(1)
            expect(sessionBridges[0]).toMatchObject({
                from_workspace: 'repo-a',
                to_workspace: 'repo-b',
                shared_session_count: 1,
                entry_count: 5,
            })
            expect(JSON.stringify(sessionBridges)).not.toContain(secretUuid)
        } finally {
            db.close()
        }
    })

    it('computes shared_tags across 2+ projects beyond top-5 rank while excluding commit-narrative and workspace self-tags', async () => {
        const db = await createMemoryAdapter()
        try {
            const nativeDb = getNativeDb(db)
            // Give project 1 six high-frequency local tags so shared-arch-tag ranks #7 (> top 5)
            const noiseTags = ['local-1', 'local-2', 'local-3', 'local-4', 'local-5', 'local-6']
            for (let i = 0; i < 4; i++) {
                db.createEntry({
                    content: `p1-noise-${String(i)}`,
                    workspaceId: 'repo-one',
                    projectNumber: 1,
                    tags: [...noiseTags, 'commit-narrative', 'repo-one', 'repo-two'],
                })
            }
            db.createEntry({
                content: 'p1-shared',
                workspaceId: 'repo-one',
                projectNumber: 1,
                tags: ['shared-arch-tag', 'commit-narrative', 'REPO-ONE'],
            })
            db.createEntry({
                content: 'p2-shared',
                workspaceId: 'repo-two',
                projectNumber: 2,
                tags: ['shared-arch-tag', 'Commit-Narrative', 'repo-two', 'repo-one'],
            })

            const shared = querySharedCrossProjectTags(nativeDb)
            const names = shared.map((t) => t.name)
            expect(names).toContain('shared-arch-tag')
            expect(names).not.toContain('commit-narrative')
            expect(names).not.toContain('Commit-Narrative')
            // 'repo-one' was a self-tag in project 1, so it only counts as non-self in project 2 (project_count = 1 < 2)
            expect(names).not.toContain('repo-one')
            expect(names).not.toContain('repo-two')

            const archTag = shared.find((t) => t.name === 'shared-arch-tag')
            expect(archTag).toEqual({
                name: 'shared-arch-tag',
                project_count: 2,
                total_entries: 2,
                projects: [1, 2],
            })
        } finally {
            db.close()
        }
    })

    it('gates cross-workspace signals strictly to Personal unscoped wildcard calls, preserves empty-projects arrays, and keeps projects primary in wrapResult', async () => {
        const db = await createMemoryAdapter()
        try {
            const e1 = db.createEntry({
                content: 'A',
                workspaceId: 'repo-a',
                projectNumber: 1,
                sessionId: 'sess-shared-1',
                tags: ['fleet-pattern'],
            })
            const e2 = db.createEntry({
                content: 'B',
                workspaceId: 'repo-b',
                projectNumber: 2,
                sessionId: 'sess-shared-1',
                tags: ['fleet-pattern'],
            })
            db.linkEntries(e1.id, e2.id, 'implements', undefined, 'repo-a', {
                targetWorkspaceId: 'repo-b',
            })

            // Omitted includeCrossWorkspaceSignals (e.g. Team DB path) -> undefined
            const defaultAdapterRes = db.getCrossProjectInsights({
                minEntries: 1,
                inactiveThresholdDays: 7,
                workspaceId: '*',
            })
            expect(defaultAdapterRes.crossProjectBridges).toBeUndefined()
            expect(defaultAdapterRes.crossSessionBridges).toBeUndefined()
            expect(defaultAdapterRes.sharedTags).toBeUndefined()

            const runtimeConfig = { runtime: new ServerRuntime() }
            // Scoped MCP call -> omits cross-workspace signals
            const scopedToolRes = (await callTool(
                'get_cross_project_insights',
                { workspace_id: 'repo-a', min_entries: 1 },
                db,
                undefined,
                undefined,
                runtimeConfig
            )) as Record<string, unknown>
            expect(scopedToolRes['success']).toBe(true)
            expect(scopedToolRes['cross_project_bridges']).toBeUndefined()
            expect(scopedToolRes['cross_session_bridges']).toBeUndefined()
            expect(scopedToolRes['shared_tags']).toBeUndefined()

            // Empty projects branch (min_entries: 50) on Personal wildcard -> STILL returns cross-workspace bridge signals (F12)
            const emptyProjectsWildcard = (await callTool(
                'get_cross_project_insights',
                { min_entries: 50 },
                db,
                undefined,
                undefined,
                runtimeConfig
            )) as Record<string, unknown>
            expect(emptyProjectsWildcard['project_count']).toBe(0)
            expect(Array.isArray(emptyProjectsWildcard['cross_project_bridges'])).toBe(true)
            expect(
                (emptyProjectsWildcard['cross_project_bridges'] as unknown[]).length
            ).toBe(1)
            expect(
                (emptyProjectsWildcard['cross_session_bridges'] as unknown[]).length
            ).toBe(1)
            expect((emptyProjectsWildcard['shared_tags'] as unknown[]).length).toBe(1)

            // Code Mode wrapResult must keep `projects` as primary forwarded array (NON_PRIMARY_ARRAY_KEYS)
            const wrapped = wrapResult(emptyProjectsWildcard) as unknown as {
                length: number
                cross_project_bridges: unknown[]
            }
            expect(wrapped.length).toBe(0)
            expect(wrapped.cross_project_bridges).toHaveLength(1)

            // Non-canonical markup in workspace/tag strings is nonce-fenced at MCP egress while canonical names stay raw
            const eHostile = db.createEntry({
                content: 'Hostile',
                workspaceId: 'ws<script>',
                projectNumber: 9,
                tags: ['fleet-pattern', 'bad<tag>'],
            })
            db.linkEntries(e1.id, eHostile.id, 'references', undefined, 'repo-a', {
                targetWorkspaceId: 'ws<script>',
            })
            const fencedWildcard = (await callTool(
                'get_cross_project_insights',
                { min_entries: 1 },
                db,
                undefined,
                undefined,
                runtimeConfig
            )) as Record<string, unknown>
            const serialized = JSON.stringify(fencedWildcard)
            expect(serialized).not.toContain('<script>')
            expect(serialized).not.toContain('bad<tag>')
            expect(serialized).toContain('untrusted_remote_content')
            expect(serialized).toContain('"fleet-pattern"')
        } finally {
            db.close()
        }
    })

    it('protects cross-workspace linked entries during workspace-scoped executeDataLifecycle prune until peer is deleted', async () => {
        const db = await createMemoryAdapter()
        try {
            const nativeDb = getNativeDb(db)
            const outboundProtected = db.createEntry({
                content: 'old outbound bridge source',
                workspaceId: 'repo-a',
                impactScore: 0.05,
                trustScore: 0.25,
            })
            const inboundProtected = db.createEntry({
                content: 'old inbound bridge target',
                workspaceId: 'repo-a',
                impactScore: 0.05,
                trustScore: 0.25,
            })
            const unlinkedOld = db.createEntry({
                content: 'old unlinked orphan',
                workspaceId: 'repo-a',
                impactScore: 0.05,
                trustScore: 0.25,
            })
            const foreignPeer = db.createEntry({
                content: 'foreign repo-b peer',
                workspaceId: 'repo-b',
                impactScore: 0.8,
            })

            db.linkEntries(outboundProtected.id, foreignPeer.id, 'references', undefined, 'repo-a', {
                targetWorkspaceId: 'repo-b',
            })
            db.linkEntries(foreignPeer.id, inboundProtected.id, 'resolved', undefined, 'repo-b', {
                targetWorkspaceId: 'repo-a',
            })

            // Backdate all three repo-a entries by 30 days
            nativeDb
                .prepare(
                    "UPDATE memory_journal SET timestamp = datetime('now', '-30 days') WHERE workspace_id = 'repo-a'"
                )
                .run()

            const firstPrune = db.executeDataLifecycle({
                archiveOlderThanDays: 0,
                pruneOlderThanDays: 5,
                hardDeleteOlderThanDays: 0,
                importanceThreshold: 0.9,
                workspaceId: 'repo-a',
            })
            expect(firstPrune.prunedCount).toBe(1)
            expect(db.getEntryById(unlinkedOld.id, 'repo-a')).toBeNull()
            expect(db.getEntryById(outboundProtected.id, 'repo-a')).not.toBeNull()
            expect(db.getEntryById(inboundProtected.id, 'repo-a')).not.toBeNull()

            // Once the foreign peer is soft-deleted, the dangling edges no longer block pruning
            db.deleteEntry(foreignPeer.id, false, 'repo-b')
            const secondPrune = db.executeDataLifecycle({
                archiveOlderThanDays: 0,
                pruneOlderThanDays: 5,
                hardDeleteOlderThanDays: 0,
                importanceThreshold: 0.9,
                workspaceId: 'repo-a',
            })
            expect(secondPrune.prunedCount).toBe(2)
            expect(db.getEntryById(outboundProtected.id, 'repo-a')).toBeNull()
            expect(db.getEntryById(inboundProtected.id, 'repo-a')).toBeNull()
        } finally {
            db.close()
        }
    })
})
