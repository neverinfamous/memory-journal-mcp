import { describe, it, expect, afterEach, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as crypto from 'node:crypto'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { buildSearchQuery } from '../../src/database/sqlite-adapter/entries/search/fts-query-builder.js'
import { getSearchFacets } from '../../src/database/sqlite-adapter/entries/search/facets.js'
import { queryNeighborSummariesForEntries } from '../../src/database/sqlite-adapter/neighbor-summaries.js'
import { queryRepoMapAnchors } from '../../src/database/sqlite-adapter/repo-map-anchors.js'
import { ProjectsManager } from '../../src/github/github-integration/projects.js'
import type { GitHubClient } from '../../src/github/github-integration/client.js'
import { embedFormattedEntryWithChunkPooling } from '../../src/vector/vector-search-manager/chunk-pooling.js'
import { isEmbeddingFormatVersionStale } from '../../src/vector/vector-search-manager/lifecycle-helpers.js'
import { healAgentHallucinations } from '../../src/handlers/tools/schemas/hallucination-healer.js'
import { isUseTestDbKey } from '../../src/utils/use-test-db-key.js'
import {
    applyCompactAndTruncation,
    buildUniversalHighlights,
    sanitizeHighlightSnippet,
} from '../../src/handlers/tools/search/result-enrichment.js'
import { collectStaleVectorUpgradeNotice } from '../../src/handlers/resources/core/briefing/vector-notice.js'
import { DEFAULT_BRIEFING_CONFIG } from '../../src/handlers/resources/shared.js'
import { AUDIT_PROMPT_REVISION } from '../../src/handlers/prompts/adversarial-audit-factory.js'
import { getPerformanceAuditPromptDefinition } from '../../src/handlers/prompts/adversarial-performance.js'

function createSkewedTestAdapter(tmpDir: string): {
    adapter: DatabaseAdapter
    cleanup: () => void
} {
    const dbPath = path.join(tmpDir, 'audit130.db')
    const adapter = new DatabaseAdapter(dbPath, { projectRegistry: {} })
    return {
        adapter,
        cleanup: () => {
            try {
                adapter.close()
            } catch {
                // ignore
            }
            fs.rmSync(tmpDir, { recursive: true, force: true })
        },
    }
}

describe('Pass 130 Performance Audit Remediations', () => {
    afterEach(() => {
        vi.restoreAllMocks()
    })

    it('H1–H3, M1–M2: verifies post-ANALYZE query plans and results for validation_status, anchor_path UNION, repo-map anchors, neighbors, and facets', async () => {
        const tmpDir = path.join(os.tmpdir(), `mj-p130-${crypto.randomUUID()}`)
        fs.mkdirSync(tmpDir, { recursive: true })
        const { adapter, cleanup } = createSkewedTestAdapter(tmpDir)
        try {
            await adapter.initialize()
            const db = (
                adapter as unknown as {
                    connection: { getNativeDb: () => ReturnType<typeof adapter.createEntry> extends never ? never : import('better-sqlite3').Database }
                }
            ).connection.getNativeDb()

            db.transaction(() => {
                const ins = db.prepare(`
                    INSERT INTO memory_journal (
                        entry_type, content, timestamp, is_personal, workspace_id, project_number,
                        impact_score, trust_score, is_archived, deleted_at, validation_status, significance_type
                    ) VALUES (?, ?, ?, 1, ?, ?, ?, ?, 0, NULL, ?, ?)
                `)
                const insAnchor = db.prepare(
                    `INSERT OR IGNORE INTO entry_anchors (entry_id, anchor_path, anchor_type) VALUES (?, ?, 'file')`
                )
                const insTag = db.prepare(`INSERT OR IGNORE INTO tags (name) VALUES (?)`)
                const getTag = db.prepare(`SELECT id FROM tags WHERE name = ?`)
                const insET = db.prepare(`INSERT OR IGNORE INTO entry_tags (entry_id, tag_id) VALUES (?, ?)`)
                const insRel = db.prepare(
                    `INSERT OR IGNORE INTO relationships (from_entry_id, to_entry_id, relationship_type) VALUES (?, ?, 'references')`
                )
                insTag.run('sqlite')
                const tagId = (getTag.get('sqlite') as { id: number }).id
                const base = Date.parse('2026-01-01T00:00:00.000Z')
                let prevId: number | undefined
                for (let i = 1; i <= 400; i++) {
                    const ws = i <= 320 ? 'ws-dominant' : 'ws-small'
                    const proj = ws === 'ws-dominant' ? 1 : 2
                    const valStatus = i % 50 === 0 ? 'failed' : i % 20 === 0 ? 'passed' : 'none'
                    const r = ins.run(
                        'technical_note',
                        `Entry ${i} sqlite optimization`,
                        new Date(base + i * 60_000).toISOString(),
                        ws,
                        proj,
                        0.5,
                        0.8,
                        valStatus,
                        null
                    )
                    const id = Number(r.lastInsertRowid)
                    if (i % 5 === 0) insAnchor.run(id, i % 10 === 0 ? 'src/sub/file.ts' : 'src/other.ts')
                    if (i % 4 === 0) insET.run(id, tagId)
                    if (prevId !== undefined && i % 3 === 0) insRel.run(id, prevId)
                    prevId = id
                }
            })()
            db.exec('ANALYZE')

            // H1: validation_status = 'failed' uses idx_memory_journal_ws_validation partial index
            const h1Query = buildSearchQuery(
                '',
                { workspaceId: 'ws-dominant', validationStatus: 'failed', limit: 10 },
                false,
                0,
                false,
                '',
                0
            )
            const h1Plan = db
                .prepare<unknown[], { detail: string }>(`EXPLAIN QUERY PLAN ${h1Query.sql}`)
                .all(...h1Query.params)
                .map((r) => r.detail)
            expect(h1Plan.some((d) => d.includes('idx_memory_journal_ws_validation'))).toBe(true)

            // H2: filter-only anchor_path uses UNION covering index seeks and materializes top_ids
            const h2Query = buildSearchQuery(
                '',
                { workspaceId: 'ws-dominant', anchorPath: 'src/sub', limit: 10 },
                false,
                0,
                false,
                '',
                0
            )
            expect(h2Query.sql).toContain('UNION')
            expect(h2Query.sql).toContain('top_ids AS MATERIALIZED')
            const h2Plan = db
                .prepare<unknown[], { detail: string }>(`EXPLAIN QUERY PLAN ${h2Query.sql}`)
                .all(...h2Query.params)
                .map((r) => r.detail)
            expect(h2Plan.some((d) => d.includes('SCAN entry_anchors'))).toBe(false)

            // H3: repo-map-anchors drives from memory_journal with zero TEMP B-TREE
            const repoMapPlan = db
                .prepare<unknown[], { detail: string }>(
                    `EXPLAIN QUERY PLAN
                     SELECT ea.anchor_path, ea.entry_id, ea.status
                     FROM memory_journal m
                     CROSS JOIN entry_anchors ea ON ea.entry_id = m.id
                     WHERE m.deleted_at IS NULL AND m.workspace_id = ? AND m.project_number = ?
                     ORDER BY m.timestamp DESC, m.id DESC
                     LIMIT ?`
                )
                .all('ws-small', 2, 50)
                .map((r) => r.detail)
            expect(repoMapPlan.some((d) => d.includes('USE TEMP B-TREE'))).toBe(false)
            const repoAnchors = queryRepoMapAnchors(db, 'ws-small', 2, 50)
            expect(repoAnchors.totalActive).toBeGreaterThan(0)

            // M1: neighbor summaries hydrate preview post-cap via top_neighbors
            const neighbors = queryNeighborSummariesForEntries(db, [6, 9, 12], {
                workspaceId: 'ws-dominant',
                maxPerEntry: 2,
            })
            expect(neighbors.size).toBeGreaterThan(0)

            // M2: non-FTS facets with anchorPath seed via anchor_hits in one query
            const facets = getSearchFacets(
                { db } as never,
                '',
                { workspaceId: 'ws-dominant', anchorPath: 'src/sub' }
            )
            expect(facets.entryTypes.some((t) => t.name === 'technical_note')).toBe(true)
        } finally {
            cleanup()
        }
    })

    it('H4: createProject uses kanban cache for template ID lookup, avoids pre-mutation cache clear, and runs concurrent lookups/post-copy mutations', async () => {
        const graphqlWithAuth = vi
            .fn()
            .mockResolvedValueOnce({ repositoryOwner: { id: 'U_owner1' } })
            .mockResolvedValueOnce({ repository: { id: 'R_repo1' } })
            .mockResolvedValueOnce({
                copyProjectV2: {
                    projectV2: {
                        id: 'PVT_copy',
                        number: 22,
                        title: 'Cached Template Copy',
                        url: 'https://github.com/users/o/projects/22',
                        shortDescription: null,
                        public: false,
                        fields: { nodes: [] },
                    },
                },
            })
            .mockResolvedValueOnce({ linkProjectV2ToRepository: { repository: { id: 'R_repo1' } } })
            .mockResolvedValueOnce({
                updateProjectV2: { projectV2: { shortDescription: 'Desc', public: true } },
            })

        const getCached = vi.fn().mockImplementation((key: string) =>
            key === 'kanban:o:5:r'
                ? {
                      projectId: 'PVT_cached5',
                      projectNumber: 5,
                      projectTitle: 'Tpl',
                      statusFieldId: 'F1',
                      statusOptions: [],
                      columns: [],
                      totalItems: 0,
                      truncated: false,
                  }
                : undefined
        )
        const invalidateCache = vi.fn()
        const client = { graphqlWithAuth, getCached, invalidateCache } as unknown as GitHubClient
        const manager = new ProjectsManager(client)

        const res = await manager.createProject({
            owner: 'o',
            repo: 'r',
            title: 'Cached Template Copy',
            templateProjectNumber: 5,
            description: 'Desc',
            isPublic: true,
        })
        expect(res.success).toBe(true)
        // Template lookup hit kanban: cache instead of querying GraphQL
        expect(graphqlWithAuth).toHaveBeenCalledTimes(5)
        // Only invalidated once in finally (not twice)
        expect(invalidateCache).toHaveBeenCalledTimes(2) // 'kanban:' and 'context:repo'
    })

    it('M4–M9: chunk-pooling embedBatch, format staleness hasVectors, healer fast-path, isUseTestDbKey, highlights, and teamVectorManager guard', async () => {
        // M4: embedBatch called once for multi-chunk text
        const singleFn = vi.fn(async () => new Float32Array([1, 0]))
        const batchFn = vi.fn(async (chunks: readonly string[]) =>
            chunks.map(() => new Float32Array([1, 0]))
        )
        const longText = Array.from({ length: 24 }, (_, i) => `Sentence ${i} about SQLite WAL and vectors.`).join(' ')
        const pooled = await embedFormattedEntryWithChunkPooling(longText, singleFn, batchFn)
        expect(pooled.length).toBe(2)
        expect(batchFn).toHaveBeenCalledTimes(1)
        expect(singleFn).not.toHaveBeenCalled()

        // M5: isEmbeddingFormatVersionStale avoids getVectorCount when knownVectorCount or hasVectors is available
        const getVectorCount = vi.fn(() => 10)
        const hasVectors = vi.fn(() => false)
        expect(
            isEmbeddingFormatVersionStale({
                getVectorMetadata: () => null,
                getVectorCount,
                hasVectors,
            } as never)
        ).toBe(false)
        expect(hasVectors).toHaveBeenCalledTimes(1)
        expect(getVectorCount).not.toHaveBeenCalled()

        // M6: clean payload passes without mutating or crashing
        const cleanPayload = { content: 'hello', entry_type: 'technical_note' }
        expect(healAgentHallucinations(cleanPayload)).toBe(cleanPayload)

        // M7: isUseTestDbKey fast-path
        expect(isUseTestDbKey('use_test_db')).toBe(true)
        expect(isUseTestDbKey('useTestDb')).toBe(true)
        expect(isUseTestDbKey('USE_TEST_DB')).toBe(true)
        expect(isUseTestDbKey('workspace_id')).toBe(false)
        expect(isUseTestDbKey('limit')).toBe(false)

        // M8 & L9: sanitizeHighlightSnippet zero-alloc clean path, buildUniversalHighlights, delete-free compact
        const cleanSnippet = 'Normal snippet text\nwith newline'
        expect(sanitizeHighlightSnippet(cleanSnippet)).toBe(cleanSnippet)
        expect(sanitizeHighlightSnippet('bad\u0007text\u2028ok')).toBe('badtextok')
        const hl = buildUniversalHighlights(
            [
                { id: 1, content: 'First hit on sqlite trigram', timestamp: '2026-01-01', source: 'personal' },
                { id: 2, content: 'Second hit on sqlite query', timestamp: '2026-01-02', source: 'personal' },
            ],
            'sqlite'
        )
        expect(hl).toHaveLength(2)
        expect(hl[0]?.snippet).toContain('«sqlite»')
        const compacted = applyCompactAndTruncation(
            [{ id: 1, content: 'body', timestamp: '2026-01-01', source: 'personal', prUrl: null, issueNumber: null }],
            { compact: true }
        )
        expect('prUrl' in (compacted[0] ?? {})).toBe(false)

        // M9: teamVectorManager absence skips RBAC/teamDb queries
        const isTeamRbacActive = vi.fn(() => true)
        const notice = collectStaleVectorUpgradeNotice(
            {
                db: {} as never,
                teamDb: { isTeamRbacActive } as never,
                vectorManager: { getStats: () => ({ formatVersionStale: false, rebuildInProgress: false, itemCount: 0 }) } as never,
                teamVectorManager: undefined,
            },
            DEFAULT_BRIEFING_CONFIG,
            'memory-journal-mcp'
        )
        expect(notice).toBeUndefined()
        expect(isTeamRbacActive).not.toHaveBeenCalled()
    })

    it('AP1–AP5: bumps AUDIT_PROMPT_REVISION to 2026-12-04-audit-pass140 and embeds Pass 130 gates', async () => {
        expect(AUDIT_PROMPT_REVISION).toBe('2026-12-04-audit-pass140')
        const perfDef = getPerformanceAuditPromptDefinition()
        const rendered = await Promise.resolve(
            perfDef.handler(
                { target: 'memory-journal-mcp' },
                { searchByDateRange: () => ({ entries: [] }) } as never
            )
        )
        const text = rendered.messages[0]?.content.text ?? ''
        expect(text).toContain('Prompt revision: 2026-12-04-audit-pass140')
        expect(text).toContain("AND col != 'none'")
        expect(text).toContain('catalog-vs-payload scan inversions')
        expect(text).toContain('ID-only existence/template lookups')
    })
})
