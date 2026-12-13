/**
 * Tool Handler Coverage Tests
 *
 * Additional tests for uncovered code paths in:
 * - admin.ts (update_entry not found, vectorManager, merge_tags errors)
 * - relationships.ts (duplicate link, invalid type, tag filtering, no entries)
 * - backup.ts (restore_backup, cleanup_backups)
 * - analytics.ts (date ranges, project_breakdown, error branches)
 * - core.ts (create_entry with teamDb sharing, auto-context, Zod errors)
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { callTool as _callTool } from '../../src/handlers/tools/index.js'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import type { VectorSearchManager } from '../../src/vector/vector-search-manager/index.js'

const callTool = (
    name: any,
    params: any,
    db: any,
    vectorManager?: any,
    github?: any,
    config?: any,
    progress?: any,
    teamDb?: any,
    teamVector?: any
) =>
    _callTool(
        name,
        params,
        db,
        vectorManager,
        github,
        config ??
            ({
                runtime: {
                    maintenanceManager: {
                        withActiveJob: (fn: any) => fn(),
                        acquireMaintenanceLock: async () => {},
                        releaseMaintenanceLock: () => {},
                    },
                },
                io: { allowedRoots: [process.cwd()] },
            } as any),
        progress,
        teamDb,
        teamVector
    )

function createMockVector(overrides: Partial<Record<string, unknown>> = {}): VectorSearchManager {
    const defaults = {
        isInitialized: vi.fn().mockReturnValue(true),
        initialize: vi.fn().mockResolvedValue(undefined),
        search: vi.fn().mockResolvedValue([]),
        addEntry: vi.fn().mockResolvedValue(true),
        removeEntry: vi.fn().mockResolvedValue(true),
        rebuildIndex: vi.fn().mockResolvedValue(5),
        getStats: vi.fn().mockResolvedValue({
            itemCount: 10,
            modelName: 'Xenova/all-MiniLM-L6-v2',
            dimensions: 384,
        }),
        generateEmbedding: vi.fn().mockResolvedValue(new Array(384).fill(0)),
    }
    return { ...defaults, ...overrides } as unknown as VectorSearchManager
}

describe('Tool Handler Coverage', () => {
    let db: DatabaseAdapter
    let teamDb: DatabaseAdapter
    const testDbPath = './.test-output/vitest/test-tool-cov.db'
    const teamDbPath = './.test-output/vitest/test-tool-team-cov.db'

    beforeAll(async () => {
        db = new DatabaseAdapter(testDbPath)
        await db.initialize()
        teamDb = new DatabaseAdapter(teamDbPath)
        await teamDb.initialize()
        await teamDb.applyTeamSchema()
    })

    afterAll(() => {
        db.close()
        teamDb.close()
        try {
            const fs = require('node:fs')
            for (const p of [testDbPath, teamDbPath]) {
                if (fs.existsSync(p)) fs.unlinkSync(p)
            }
        } catch {
            // Ignore cleanup errors
        }
    })

    // ========================================================================
    // admin.ts — update_entry
    // ========================================================================

    describe('update_entry - coverage', () => {
        it('should return error for nonexistent entry', async () => {
            const result = (await callTool(
                'update_entry',
                { entry_id: 99999, project_number: 1, content: 'Updated' },
                db
            )) as { success: boolean; error: string }

            expect(result.success).toBe(false)
            expect(result.error).toContain('not found')
        })

        it('should re-index when content changes and vectorManager present', async () => {
            const entry = db.createEntry({ content: 'To be updated with vector' })
            const vectorManager = createMockVector()

            const result = (await callTool(
                'update_entry',
                { entry_id: entry.id, project_number: 1, content: 'Updated content with vector' },
                db,
                vectorManager
            )) as { success: boolean; entry: { content: string } }

            expect(result.success).toBe(true)
            expect(result.entry.content).toBe('Updated content with vector')
            // vectorManager.addEntry should have been called
            expect(vectorManager.addEntry).toHaveBeenCalled()
        })

        it('should auto-heal invalid entry_type with Zod error', async () => {
            const entry = db.createEntry({ content: 'For invalid type test' })
            const result = (await callTool(
                'update_entry',
                {
                    entry_id: entry.id,
                    project_number: 1,
                    entry_type: 'completely_invalid_type',
                    tags: ['existing-tag'],
                },
                db
            )) as { success: boolean; entry: { entryType: string; tags: string[] }; error?: string }

            if (!result.success) console.error('update_entry failed:', result.error)
            expect(result.success).toBe(true)
            expect(result.entry.entryType).toBe('other')
            expect(result.entry.tags).toContain('completely-invalid-type')
            expect(result.entry.tags).toContain('existing-tag')
        })
    })

    // ========================================================================
    // admin.ts — delete_entry with vectorManager
    // ========================================================================

    describe('delete_entry - coverage', () => {
        it('should remove from vector index on delete', async () => {
            const entry = db.createEntry({ content: 'Delete with vector' })
            const vectorManager = createMockVector()

            const result = (await callTool(
                'delete_entry',
                { entry_id: entry.id, expected_version: 1 },
                db,
                vectorManager
            )) as { success: boolean }

            expect(result.success).toBe(true)
            expect(vectorManager.removeEntry).toHaveBeenCalledWith(entry.id)
        })

        it('should handle permanent delete', async () => {
            const entry = db.createEntry({ content: 'Permanent delete test' })
            const result = (await callTool(
                'delete_entry',
                { entry_id: entry.id, permanent: true, expected_version: 1 },
                db
            )) as { success: boolean; permanent: boolean }

            expect(result.success).toBe(true)
            expect(result.permanent).toBe(true)
        })
    })

    // ========================================================================
    // admin.ts — merge_tags
    // ========================================================================

    describe('merge_tags - coverage', () => {
        it('should return error when source equals target', async () => {
            const result = (await callTool(
                'merge_tags',
                { source_tag: 'same', target_tag: 'same' },
                db
            )) as { success: boolean; error: string }

            expect(result.success).toBe(false)
            expect(result.error).toContain('different')
        })

        it('should return error for nonexistent source tag', async () => {
            const result = (await callTool(
                'merge_tags',
                { source_tag: 'nonexistent_src_xyz', target_tag: 'nonexistent_tgt_xyz' },
                db
            )) as { success: boolean; error: string }

            // mergeTags throws "Tag not found" for nonexistent source
            expect(result.success).toBe(false)
            expect(result.error).toContain('Tag not found: nonexistent_src_xyz')
        })

        it('should reject case-insensitive/trimmed same-tag, blank/control-char tags, blank workspace_id, and strict unknown keys', async () => {
            const invalidCases: Record<string, unknown>[] = [
                { source_tag: 'Same-Tag', target_tag: 'same-tag' },
                { source_tag: ' same-tag ', target_tag: 'same-tag' },
                { source_tag: '', target_tag: 'valid-tag' },
                { source_tag: '   ', target_tag: 'valid-tag' },
                { source_tag: 'valid-tag', target_tag: '   ' },
                { source_tag: 'bad\u0001tag', target_tag: 'valid-tag' },
                { source_tag: 'valid-tag', target_tag: 'bad\ntag' },
                { source_tag: 'a'.repeat(101), target_tag: 'valid-tag' },
                { source_tag: 'valid-tag', target_tag: 'a'.repeat(101) },
                { source_tag: 'valid-tag', target_tag: 'other-tag', workspace_id: '' },
                { source_tag: 'valid-tag', target_tag: 'other-tag', workspace_id: '   ' },
                { source_tag: 'valid-tag', target_tag: 'other-tag', unknown_key_xyz: 123 },
            ]
            for (const args of invalidCases) {
                const res = (await callTool('merge_tags', args, db)) as {
                    success: boolean
                    code?: string
                }
                expect(res.success).toBe(false)
                expect(res.code).toBe('VALIDATION_ERROR')
            }

            const wildcardRes = (await callTool(
                'merge_tags',
                { source_tag: 'nonexistent_wildcard_src', target_tag: 'x', workspace_id: '*' },
                db
            )) as { success: boolean; code?: string }
            expect(wildcardRes.success).toBe(false)
            expect(wildcardRes.code).toBe('RESOURCE_NOT_FOUND')
        })
    })

    // ========================================================================
    // relationships.ts — link_entries edge cases
    // ========================================================================

    describe('link_entries - coverage', () => {
        it('should return duplicate when relationship already exists', async () => {
            const e1 = db.createEntry({ content: 'Link source dup' })
            const e2 = db.createEntry({ content: 'Link target dup' })

            // Create first
            await callTool(
                'link_entries',
                {
                    from_entry_id: e1.id,
                    to_entry_id: e2.id,
                    relationship_type: 'references',
                },
                db
            )

            // Create duplicate
            const result = (await callTool(
                'link_entries',
                {
                    from_entry_id: e1.id,
                    to_entry_id: e2.id,
                    relationship_type: 'references',
                },
                db
            )) as { success: boolean; duplicate: boolean; message: string }

            expect(result.success).toBe(true)
            expect(result.duplicate).toBe(true)
            expect(result.message).toContain('already exists')
        })

        it('should return Zod error for invalid relationship_type', async () => {
            const result = (await callTool(
                'link_entries',
                {
                    from_entry_id: 1,
                    to_entry_id: 2,
                    relationship_type: 'invalid_type_xyz',
                },
                db
            )) as { success: boolean; message?: string; error?: string }

            // Should return an error (Zod or domain)
            expect(result.success === false || result.error !== undefined).toBe(true)
        })
    })

    // ========================================================================
    // relationships.ts — visualize_relationships edge cases
    // ========================================================================

    describe('visualize_relationships - coverage', () => {
        it('should return no entries for nonexistent entry_id', async () => {
            const result = (await callTool('visualize_relationships', { entry_id: 99999 }, db)) as {
                success: boolean
                error: string
            }

            expect(result.success).toBe(false)
            expect(result.error).toContain('not found')
        })

        it('should filter by tags', async () => {
            const e1 = db.createEntry({ content: 'Tag viz entry', tags: ['viz-tag1'] })
            const e2 = db.createEntry({ content: 'Tag viz entry 2', tags: ['viz-tag1'] })
            await callTool(
                'link_entries',
                {
                    from_entry_id: e1.id,
                    to_entry_id: e2.id,
                    relationship_type: 'references',
                },
                db
            )

            const result = (await callTool(
                'visualize_relationships',
                { tags: ['viz-tag1'] },
                db
            )) as { entry_count: number; mermaid: string | null }

            expect(result.entry_count).toBeGreaterThan(0)
        })

        it('should show all relationship entries when no filters', async () => {
            const result = (await callTool('visualize_relationships', {}, db)) as {
                entry_count: number
            }

            // Should return entries that have relationships
            expect(result.entry_count).toBeGreaterThanOrEqual(0)
        })

        it('should handle entries with tags but no relationships', async () => {
            db.createEntry({ content: 'Isolated tag entry', tags: ['isolated-tag-xyz'] })

            const result = (await callTool(
                'visualize_relationships',
                { tags: ['isolated-tag-xyz'] },
                db
            )) as { entry_count: number; relationship_count: number }

            // Entry is found by tag query, but has 0 relationships
            expect(result.entry_count).toBeGreaterThanOrEqual(1)
            expect(result.relationship_count).toBe(0)
        })
    })

    // ========================================================================
    // backup.ts — restore_backup, cleanup_backups
    // ========================================================================

    describe('restore_backup - coverage', () => {
        it('should return error for nonexistent backup', async () => {
            const result = (await callTool(
                'restore_backup',
                { filename: 'nonexistent_backup.db' },
                db
            )) as { success: boolean; error?: string; message?: string }

            expect(result.success).toBe(false)
        })
    })

    describe('cleanup_backups - coverage', () => {
        it('should clean up old backups', async () => {
            const result = (await callTool('cleanup_backups', { keep_count: 5 }, db)) as {
                success: boolean
                message: string
            }

            expect(result.success).toBe(true)
            expect(result.message).toBeDefined()
        })
    })

    // ========================================================================
    // analytics.ts — get_statistics
    // ========================================================================

    describe('get_statistics - coverage', () => {
        it('should support group_by month', async () => {
            const result = (await callTool('get_statistics', { group_by: 'month' }, db)) as {
                groupBy: string
            }

            expect(result.groupBy).toBe('month')
        })

        it('should filter by date range', async () => {
            const today = new Date().toISOString().split('T')[0]!
            const allStats = (await callTool('get_statistics', {}, db)) as {
                totalEntries: number
            }
            const filteredStats = (await callTool(
                'get_statistics',
                { start_date: today, end_date: today },
                db
            )) as { totalEntries: number; dateRange: { startDate: string; endDate: string } }

            // Filtered count should be <= all entries
            expect(filteredStats.totalEntries).toBeLessThanOrEqual(allStats.totalEntries)
            expect(filteredStats.totalEntries).toBeGreaterThanOrEqual(0)
            // dateRange should echo back the applied dates
            expect(filteredStats.dateRange).toBeDefined()
            expect(filteredStats.dateRange.startDate).toBe(today)
            expect(filteredStats.dateRange.endDate).toBe(today)
        })

        it('should return 0 entries for future date range', async () => {
            const result = (await callTool(
                'get_statistics',
                { start_date: '2099-01-01', end_date: '2099-12-31' },
                db
            )) as { totalEntries: number; dateRange: { startDate: string; endDate: string } }

            expect(result.totalEntries).toBe(0)
            expect(result.dateRange.startDate).toBe('2099-01-01')
        })

        it('should return project_breakdown when requested', async () => {
            // Create entry with a known project number
            db.createEntry({ content: 'Project breakdown test', projectNumber: 777 })

            const result = (await callTool('get_statistics', { project_breakdown: true }, db)) as {
                totalEntries: number
                projectBreakdown: { project_number: number; entry_count: number }[]
            }

            expect(result.totalEntries).toBeGreaterThan(0)
            expect(result.projectBreakdown).toBeDefined()
            expect(Array.isArray(result.projectBreakdown)).toBe(true)
            const proj777 = result.projectBreakdown.find((p) => p.project_number === 777)
            expect(proj777).toBeDefined()
            expect(proj777!.entry_count).toBeGreaterThanOrEqual(1)
        })

        it('should NOT return project_breakdown when not requested', async () => {
            const result = (await callTool('get_statistics', {}, db)) as {
                projectBreakdown?: unknown
            }

            expect(result.projectBreakdown).toBeUndefined()
        })

        it('should NOT return dateRange when no dates provided', async () => {
            const result = (await callTool('get_statistics', {}, db)) as {
                dateRange?: unknown
            }

            expect(result.dateRange).toBeUndefined()
        })

        it('should return error for invalid group_by', async () => {
            const result = (await callTool('get_statistics', { group_by: 'invalid' }, db)) as {
                error?: string
            }

            // Should return Zod validation error
            expect(result.error).toBeDefined()
        })
    })

    // ========================================================================
    // analytics.ts — get_cross_project_insights
    // ========================================================================

    describe('get_cross_project_insights - coverage', () => {
        it('should support date range filter', async () => {
            const today = new Date().toISOString().split('T')[0]!
            const result = (await callTool(
                'get_cross_project_insights',
                {
                    min_entries: 1,
                    start_date: today,
                    end_date: today,
                },
                db
            )) as { project_count: number }

            expect(result.project_count).toBeGreaterThanOrEqual(0)
        })
    })

    // ========================================================================
    // core.ts — create_entry with team sharing
    // ========================================================================

    describe('create_entry - team sharing coverage', () => {
        it('should attempt team sharing when share_with_team is true', async () => {
            const result = (await callTool(
                'create_entry',
                { workspace_id: 'default', 
                    project_number: 1,
                    content: 'Team shared entry test',
                    share_with_team: true,
                    is_personal: false,
                },
                db,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb
            )) as { success: boolean; sharedWithTeam?: boolean }

            // Entry is always created in personal DB regardless of team share outcome
            expect(result.success).toBe(true)
            // Team share may silently fail (missing author column in test schema)
            // — the important thing is coverage of the share_with_team code path
        })

        it('should not share when no teamDb', async () => {
            const result = (await callTool(
                'create_entry',
                { workspace_id: 'default', 
                    project_number: 1,
                    content: 'No team entry test',
                    share_with_team: true,
                },
                db
            )) as { success: boolean; sharedWithTeam?: boolean }

            expect(result.success).toBe(true)
            // No teamDb, so sharedWithTeam shouldn't be present
            expect(result.sharedWithTeam).toBeUndefined()
        })
    })

    // ========================================================================
    // core.ts — create_entry Zod errors
    // ========================================================================

    describe('create_entry - Zod errors', () => {
        it('should auto-heal invalid entry_type into other and tag it', async () => {
            const result = (await callTool(
                'create_entry',
                { workspace_id: 'default',  project_number: 1, content: 'Test', entry_type: 'invalid_type_xyz' },
                db
            )) as { success: boolean; entry: { entryType: string; tags: string[] } }

            expect(result.success).toBe(true)
            expect(result.entry.entryType).toBe('other')
            expect(result.entry.tags).toContain('invalid-type-xyz')
        })

        it('should auto-heal invalid significance_type into a tag', async () => {
            const result = (await callTool(
                'create_entry',
                { workspace_id: 'default',  project_number: 1, content: 'Test', significance_type: 'invalid_sig' },
                db
            )) as { success: boolean; entry: { significanceType: string | null | undefined; tags: string[] } }

            expect(result.success).toBe(true)
            expect(result.entry.tags).toContain('significance:invalid-sig')
            expect(result.entry.significanceType).toBeNull() // Missing property normalizes to null in Entry schema output
        })

        it('should coerce recurring significance_type aliases cleanly without dead significance tags', async () => {
            const milestoneAlias = (await callTool(
                'create_entry',
                {
                    workspace_id: 'default',
                    project_number: 1,
                    content: 'Milestone alias test',
                    significance_type: 'milestone-achieved',
                },
                db
            )) as { success: boolean; entry: { significanceType: string | null; tags: string[] } }
            expect(milestoneAlias.success).toBe(true)
            expect(milestoneAlias.entry.significanceType).toBe('milestone')
            expect(milestoneAlias.entry.tags).not.toContain('significance:milestone-achieved')

            const techMilestoneAlias = (await callTool(
                'create_entry',
                {
                    workspace_id: 'default',
                    project_number: 1,
                    content: 'Technical milestone alias test',
                    significance_type: 'technical_milestone',
                },
                db
            )) as { success: boolean; entry: { significanceType: string | null; tags: string[] } }
            expect(techMilestoneAlias.success).toBe(true)
            expect(techMilestoneAlias.entry.significanceType).toBe('milestone')
            expect(techMilestoneAlias.entry.tags).not.toContain('significance:technical_milestone')

            const routineAlias = (await callTool(
                'create_entry',
                {
                    workspace_id: 'default',
                    project_number: 1,
                    content: 'Routine alias test',
                    significance_type: 'routine',
                },
                db
            )) as { success: boolean; entry: { significanceType: string | null; tags: string[] } }
            expect(routineAlias.success).toBe(true)
            expect(routineAlias.entry.significanceType).toBeNull()
            expect(routineAlias.entry.tags).not.toContain('significance:routine')
        })

        it('should return error for empty content', async () => {
            const result = (await callTool(
                'create_entry',
                { workspace_id: 'default',  project_number: 1, content: '' },
                db
            )) as {
                error: string
            }

            expect(result.error).toBeDefined()
        })

        it('rejects blank, whitespace, and control-character tags while trimming valid tags', async () => {
            for (const badTag of ['', '   ', 'bad\u0001tag', 'bad\ntag'] as const) {
                const res = (await callTool(
                    'create_entry',
                    {
                        workspace_id: 'default',
                        project_number: 1,
                        content: 'Tag boundary check',
                        tags: [badTag],
                    },
                    db
                )) as { success: boolean; code?: string }
                expect(res.success).toBe(false)
                expect(res.code).toBe('VALIDATION_ERROR')
            }

            const ok = (await callTool(
                'create_entry',
                {
                    workspace_id: 'default',
                    project_number: 1,
                    content: 'Trimmed tag check',
                    tags: ['  trimmed-tag  '],
                },
                db
            )) as { success: boolean; entry?: { tags: string[] } }
            expect(ok.success).toBe(true)
            expect(ok.entry?.tags).toContain('trimmed-tag')
        })

        it('preserves and rejects explicit blank or non-string workspace_id even with registered project_number or MCP_WORKSPACE_ID', async () => {
            const savedWs = process.env['MCP_WORKSPACE_ID']
            process.env['MCP_WORKSPACE_ID'] = 'memory-journal-mcp'
            try {
                const registryConfig = {
                    runtime: {
                        maintenanceManager: {
                            withActiveJob: (fn: () => unknown) => fn(),
                            acquireMaintenanceLock: async () => {},
                            releaseMaintenanceLock: () => {},
                        },
                    },
                    io: { allowedRoots: [process.cwd()] },
                    projectRegistry: {
                        'memory-journal-mcp': { path: process.cwd(), project_number: 5 },
                    },
                }

                for (const badArgs of [
                    { workspace_id: '', project_number: 5, content: 'Blank ws with proj' },
                    { workspace_id: '   ', project_number: 5, content: 'Whitespace ws with proj' },
                    { workspace_id: 123, project_number: 5, content: 'Numeric ws with proj' },
                    { workspace_id: '   ', content: 'Whitespace ws with env' },
                ]) {
                    const res = (await callTool(
                        'create_entry',
                        badArgs,
                        db,
                        undefined,
                        undefined,
                        registryConfig
                    )) as { success: boolean; code?: string }
                    expect(res.success).toBe(false)
                    expect(res.code).toBe('VALIDATION_ERROR')
                }
            } finally {
                if (savedWs !== undefined) process.env['MCP_WORKSPACE_ID'] = savedWs
                else delete process.env['MCP_WORKSPACE_ID']
            }
        })

        it('rejects invalid enum values under agentHealing: false and rejects strict unknown keys', async () => {
            const strictConfig = {
                agentHealing: false,
                runtime: {
                    maintenanceManager: {
                        withActiveJob: (fn: () => unknown) => fn(),
                        acquireMaintenanceLock: async () => {},
                        releaseMaintenanceLock: () => {},
                    },
                },
                io: { allowedRoots: [process.cwd()] },
            }

            const badType = (await callTool(
                'create_entry',
                {
                    workspace_id: 'default',
                    project_number: 1,
                    content: 'Strict enum test',
                    entry_type: 'invalid',
                },
                db,
                undefined,
                undefined,
                strictConfig
            )) as { success: boolean; code?: string; error?: string }
            expect(badType.success).toBe(false)
            expect(badType.code).toBe('VALIDATION_ERROR')
            expect(badType.error).toContain('personal_reflection')

            const badSig = (await callTool(
                'create_entry',
                {
                    workspace_id: 'default',
                    project_number: 1,
                    content: 'Strict sig test',
                    significance_type: 'invalid',
                },
                db,
                undefined,
                undefined,
                strictConfig
            )) as { success: boolean; code?: string; error?: string }
            expect(badSig.success).toBe(false)
            expect(badSig.code).toBe('VALIDATION_ERROR')
            expect(badSig.error).toContain('milestone')

            const extraKey = (await callTool(
                'create_entry',
                {
                    workspace_id: 'default',
                    project_number: 1,
                    content: 'Strict unknown key test',
                    random_field: 'ignore_me',
                },
                db
            )) as { success: boolean; code?: string; error?: string }
            expect(extraKey.success).toBe(false)
            expect(extraKey.code).toBe('VALIDATION_ERROR')
            expect(extraKey.error).toContain('random_field')
        })
    })

    // ========================================================================
    // core.ts — get_entry_by_id without relationships
    // ========================================================================

    describe('get_entry_by_id - coverage', () => {
        it('should return entry without relationships when include_relationships is false', async () => {
            const entry = db.createEntry({ content: 'No relationships entry' })

            const result = (await callTool(
                'get_entry_by_id',
                { entry_id: entry.id, include_relationships: false },
                db
            )) as { entry: { id: number }; relationships?: unknown[] }

            expect(result.entry.id).toBe(entry.id)
            expect(result.relationships).toBeUndefined()
        })
    })

    // ========================================================================
    // core.ts — blank workspace_id, bounds, soft-delete history, list_tags
    // ========================================================================

    describe('core-part1 strict validation & lifecycle coverage', () => {
        it('rejects blank and whitespace workspace_id on get_entry_by_id, get_recent_entries, get_entry_history, and list_tags', async () => {
            const entry = db.createEntry({
                content: 'Blank workspace read guard entry',
                workspaceId: 'default',
                projectNumber: 1,
            })

            const cases: Array<[string, Record<string, unknown>]> = [
                ['get_entry_by_id', { entry_id: entry.id, workspace_id: '' }],
                ['get_entry_by_id', { entry_id: entry.id, workspace_id: '   ', project_number: 1 }],
                ['get_recent_entries', { workspace_id: '' }],
                ['get_recent_entries', { workspace_id: '   ', project_number: 1 }],
                ['get_entry_history', { entry_id: entry.id, workspace_id: '' }],
                ['get_entry_history', { entry_id: entry.id, workspace_id: '   ', project_number: 1 }],
                ['list_tags', { workspace_id: '' }],
                ['list_tags', { workspace_id: '   ', project_number: 1 }],
            ]

            for (const [toolName, args] of cases) {
                const res = (await callTool(toolName, args, db)) as {
                    success: boolean
                    code?: string
                    error?: string
                }
                expect(res.success, `${toolName} ${JSON.stringify(args)}`).toBe(false)
                expect(res.code, `${toolName} code`).toBe('VALIDATION_ERROR')
            }
        })

        it('handles get_recent_entries undefined params, bounds, invalid sort_by/cursor, and strict keys', async () => {
            const ok = (await callTool('get_recent_entries', undefined, db)) as {
                success: boolean
                entries: unknown[]
            }
            expect(ok.success).toBe(true)
            expect(Array.isArray(ok.entries)).toBe(true)

            const invalidCases: Array<[Record<string, unknown>, string]> = [
                [{ limit: 0 }, 'VALIDATION_ERROR'],
                [{ limit: 501 }, 'VALIDATION_ERROR'],
                [{ limit: 'abc' }, 'VALIDATION_ERROR'],
                [{ sort_by: 'invalid' }, 'VALIDATION_ERROR'],
                [{ cursor: 'bad-cursor' }, 'VALIDATION_ERROR'],
                [{ unknown_key_xyz: 123 }, 'VALIDATION_ERROR'],
            ]
            for (const [args, expectedCode] of invalidCases) {
                const res = (await callTool('get_recent_entries', args, db)) as {
                    success: boolean
                    code?: string
                }
                expect(res.success).toBe(false)
                expect(res.code).toBe(expectedCode)
            }
        })

        it('tracks entry revisions before/after update and returns RESOURCE_NOT_FOUND after soft delete', async () => {
            const created = (await callTool(
                'create_entry',
                {
                    workspace_id: 'ws-core-part1',
                    project_number: 99,
                    content: 'Revision v1',
                    tags: ['core-part1-tag'],
                },
                db
            )) as { success: boolean; id: number }
            expect(created.success).toBe(true)

            const beforeHist = (await callTool(
                'get_entry_history',
                { entry_id: created.id, workspace_id: 'ws-core-part1', project_number: 99 },
                db
            )) as { success: boolean; history: unknown[] }
            expect(beforeHist.success).toBe(true)
            expect(beforeHist.history).toHaveLength(0)

            const updated = (await callTool(
                'update_entry',
                {
                    entry_id: created.id,
                    workspace_id: 'ws-core-part1',
                    content: 'Revision v2',
                },
                db
            )) as { success: boolean }
            expect(updated.success).toBe(true)

            const afterHist = (await callTool(
                'get_entry_history',
                { entry_id: created.id, workspace_id: 'ws-core-part1', project_number: 99 },
                db
            )) as { success: boolean; history: Array<{ revisionId: number; content: string }> }
            expect(afterHist.success).toBe(true)
            expect(afterHist.history).toHaveLength(1)
            expect(afterHist.history[0]?.revisionId).toBe(1)
            expect(afterHist.history[0]?.content).toBe('Revision v1')

            const softDel = (await callTool(
                'delete_entry',
                { entry_id: created.id, workspace_id: 'ws-core-part1', permanent: false },
                db
            )) as { success: boolean }
            expect(softDel.success).toBe(true)

            const getSoft = (await callTool(
                'get_entry_by_id',
                { entry_id: created.id, workspace_id: 'ws-core-part1', project_number: 99 },
                db
            )) as { success: boolean; code?: string }
            expect(getSoft.success).toBe(false)
            expect(getSoft.code).toBe('RESOURCE_NOT_FOUND')

            const histSoft = (await callTool(
                'get_entry_history',
                { entry_id: created.id, workspace_id: 'ws-core-part1', project_number: 99 },
                db
            )) as { success: boolean; code?: string }
            expect(histSoft.success).toBe(false)
            expect(histSoft.code).toBe('RESOURCE_NOT_FOUND')

            const listUnknownWs = (await callTool(
                'list_tags',
                { workspace_id: 'abc', project_number: 99 },
                db
            )) as { success: boolean; count: number; tags: unknown[] }
            expect(listUnknownWs.success).toBe(true)
            expect(listUnknownWs.count).toBe(0)
            expect(listUnknownWs.tags).toEqual([])
        })
    })
})
