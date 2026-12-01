/**
 * Team Admin Tool Handler Tests
 *
 * Tests the team admin tool group: team_update_entry, team_delete_entry, team_merge_tags
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { callTool as _callTool } from '../../src/handlers/tools/index.js'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'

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

vi.mock('../../src/auth/auth-context.js', async (importOriginal: any) => {
    const actual = await importOriginal()
    return {
        ...actual,
        getAuthContext: () => ({
            authenticated: true,
            claims: { sub: 'test-user', scopes: ['team', 'write', 'admin'] },
        }),
    }
})

describe('Team Admin Tool Handlers', () => {
    let personalDb: DatabaseAdapter
    let teamDb: DatabaseAdapter
    const personalDbPath = './.test-output/vitest/test-team-admin-personal.db'
    const teamDbPath = './.test-output/vitest/test-team-admin-team.db'

    beforeAll(async () => {
        try {
            const fs = require('node:fs')
            if (fs.existsSync(personalDbPath)) fs.unlinkSync(personalDbPath)
            if (fs.existsSync(teamDbPath)) fs.unlinkSync(teamDbPath)
        } catch {}

        personalDb = new DatabaseAdapter(personalDbPath)
        await personalDb.initialize()

        teamDb = new DatabaseAdapter(teamDbPath)
        await teamDb.initialize()
        teamDb.applyTeamSchema()
    })

    afterAll(() => {
        personalDb.close()
        teamDb.close()
        try {
            const fs = require('node:fs')
            if (fs.existsSync(personalDbPath)) fs.unlinkSync(personalDbPath)
            if (fs.existsSync(teamDbPath)) fs.unlinkSync(teamDbPath)
        } catch {
            // Ignore cleanup errors
        }
    })

    describe('team_update_entry', () => {
        it('should update an existing team entry', async () => {
            const createResult = (await callTool(
                'team_create_entry',
                { workspace_id: 'default', 
                    project_number: 1,
                    content: 'Original content',
                    entry_type: 'technical_note',
                    tags: ['old-tag'],
                },
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb
            )) as any

            console.error('DEBUG TEAM ADMIN CREATE ENTRY', JSON.stringify(createResult, null, 2))
            expect(createResult.success).toBe(true)
            const entryId = createResult.entry.id

            const updateResult = (await callTool(
                'team_update_entry',
                {
                    project_number: 1,
                    entry_id: entryId,
                    content: 'Updated content',
                    entry_type: 'bug_fix',
                    tags: ['new-tag'],
                },
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb
            )) as any

            expect(updateResult.success).toBe(true)
            expect(updateResult.entry.content).toBe('Updated content')
            expect(updateResult.entry.entryType).toBe('bug_fix')
            expect(updateResult.entry.tags).toEqual(['new-tag'])
        })

        it('should return error if team DB is not configured', async () => {
            const result = (await callTool(
                'team_update_entry',
                {
                    project_number: 1,
                    entry_id: 999,
                    content: 'test',
                },
                personalDb
            )) as any

            expect(result.success).toBe(false)
            expect(result.error).toContain('Team database not configured')
        })

        it('should return error if entry is not found', async () => {
            const result = (await callTool(
                'team_update_entry',
                {
                    project_number: 1,
                    entry_id: 9999,
                    content: 'test',
                },
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb
            )) as any

            expect(result.success).toBe(false)
            expect(result.error).toContain('Team entry 9999 not found')
            expect(result.code).toBe('RESOURCE_NOT_FOUND')
        })

        it('should update metadata fields on team entry', async () => {
            const createResult = (await callTool(
                'team_create_entry',
                { workspace_id: 'default', 
                    project_number: 1,
                    content: 'Team metadata test',
                },
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb
            )) as any

            expect(createResult.success).toBe(true)
            const entryId = createResult.entry.id

            const updateResult = (await callTool(
                'team_update_entry',
                {
                    entry_id: entryId,
                    project_number: 1,
                    significance_type: 'decision',
                    issue_number: 42,
                    pr_number: 7,
                    pr_status: 'merged',
                },
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb
            )) as any

            expect(updateResult.success).toBe(true)
            expect(updateResult.entry.projectNumber).toBe(1)
            expect(updateResult.entry.significanceType).toBe('decision')
            expect(updateResult.entry.issueNumber).toBe(42)
            expect(updateResult.entry.prNumber).toBe(7)
            expect(updateResult.entry.prStatus).toBe('merged')
        })

        it('should successfully update an entry when project_number is omitted by falling back to its existing project number', async () => {
            const createResult = (await callTool(
                'team_create_entry',
                { workspace_id: 'default', 
                    project_number: 1,
                    content: 'test',
                },
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb
            )) as any

            const customConfig = {
                defaultProjectNumber: undefined,
                runtime: {
                    maintenanceManager: {
                        withActiveJob: (fn: any) => fn(),
                        acquireMaintenanceLock: async () => {},
                        releaseMaintenanceLock: () => {},
                    },
                },
                io: { allowedRoots: [process.cwd()] },
            }

            const result = (await callTool(
                'team_update_entry',
                {
                    entry_id: createResult.entry.id,
                    content: 'updated without project number parameter',
                },
                personalDb,
                undefined,
                undefined,
                customConfig,
                undefined,
                teamDb
            )) as any

            expect(result.success).toBe(true)
            expect(result.entry.projectNumber).toBe(1)
        })

        it('should successfully fallback to defaultProjectNumber on update', async () => {
            const createResult = (await callTool(
                'team_create_entry',
                { workspace_id: 'default', 
                    project_number: 1,
                    content: 'test',
                },
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb
            )) as any

            const customConfig = {
                defaultProjectNumber: 1,
                runtime: {
                    maintenanceManager: {
                        withActiveJob: (fn: any) => fn(),
                        acquireMaintenanceLock: async () => {},
                        releaseMaintenanceLock: () => {},
                    },
                },
                io: { allowedRoots: [process.cwd()] },
            }

            const result = (await callTool(
                'team_update_entry',
                {
                    entry_id: createResult.entry.id,
                    content: 'updated with default fallback',
                },
                personalDb,
                undefined,
                undefined,
                customConfig,
                undefined,
                teamDb
            )) as any

            expect(result.success).toBe(true)
            expect(result.entry.projectNumber).toBe(1)
        })

        it('should reject changing the project number of an entry to a conflicting project', async () => {
            const createResult = (await callTool(
                'team_create_entry',
                {
                    workspace_id: 'default',
                    project_number: 1,
                    content: 'project 1 entry',
                },
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb
            )) as any

            const result = (await callTool(
                'team_update_entry',
                {
                    entry_id: createResult.entry.id,
                    project_number: 2,
                    content: 'trying to move to project 2',
                },
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb
            )) as any

            expect(result.success).toBe(false)
            expect(result.code).toBe('RESOURCE_NOT_FOUND')
        })
    })

    describe('team_delete_entry', () => {
        it('should soft-delete an existing team entry', async () => {
            const createResult = (await callTool(
                'team_create_entry',
                { workspace_id: 'default', 
                    project_number: 1,
                    content: 'To be deleted',
                },
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb
            )) as any

            const entryId = createResult.entry.id

            const deleteResult = (await callTool(
                'team_delete_entry',
                {
                    project_number: 1,
                    entry_id: entryId,
                    expected_version: 1,
                },
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb
            )) as any

            expect(deleteResult.success).toBe(true)
            expect(deleteResult.message).toContain('soft-deleted')

            // Verify it cannot be updated
            const updateResult = (await callTool(
                'team_update_entry',
                {
                    project_number: 1,
                    entry_id: entryId,
                    content: 'Cannot update deleted',
                },
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb
            )) as any

            expect(updateResult.success).toBe(false)
            expect(updateResult.error).toContain('not found')
        })

        it('should return error if team DB is not configured', async () => {
            const result = (await callTool(
                'team_delete_entry',
                {
                    project_number: 1,
                    entry_id: 999,
                    expected_version: 1,
                },
                personalDb
            )) as any

            expect(result.success).toBe(false)
            expect(result.error).toContain('Team database not configured')
        })

        it('should return error if entry is not found', async () => {
            const result = (await callTool(
                'team_delete_entry',
                {
                    project_number: 1,
                    entry_id: 9999,
                    expected_version: 1,
                },
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb
            )) as any

            expect(result.success).toBe(false)
            expect(result.error).toContain('not found')
        })
    })

    describe('team_merge_tags', () => {
        it('should merge source tag into target tag for team entries', async () => {
            // Create entries with source tag
            await callTool(
                'team_create_entry',
                { workspace_id: 'default', 
                    project_number: 1,
                    content: '1',
                    tags: ['merge-source-tag'],
                },
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb
            )
            await callTool(
                'team_create_entry',
                { workspace_id: 'default', 
                    project_number: 1,
                    content: '2',
                    tags: ['merge-source-tag', 'other-tag'],
                },
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb
            )
            await callTool(
                'team_create_entry',
                { workspace_id: 'default', 
                    project_number: 1,
                    content: '3',
                    tags: ['merge-target-tag'],
                },
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb
            )

            const mergeResult = (await callTool(
                'team_merge_tags',
                { source_tag: 'merge-source-tag', target_tag: 'merge-target-tag', project_number: 1 },
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb
            )) as any

            expect(mergeResult.success).toBe(true)
            expect(mergeResult.entriesUpdated).toBeGreaterThanOrEqual(2)
            expect(mergeResult.sourceDeleted).toBe(true)

            // Verify search by source tag returns empty
            const searchSource = (await callTool(
                'team_search',
                {
                    project_number: 1,
                    tags: ['merge-source-tag'],
                },
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb
            )) as any

            expect(searchSource.count).toBe(0)

            // Verify search by target tag returns at least 3
            const searchTarget = (await callTool(
                'team_search',
                {
                    project_number: 1,
                    tags: ['merge-target-tag'],
                },
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb
            )) as any

            expect(searchTarget.count).toBeGreaterThanOrEqual(3)
        }, 30000)

        it('should return error if source and target are the same', async () => {
            const result = (await callTool(
                'team_merge_tags',
                { source_tag: 'same-tag', target_tag: 'same-tag' },
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb
            )) as any

            expect(result.success).toBe(false)
            expect(result.error).toContain('must be different')
            expect(result.code).toBe('VALIDATION_ERROR')
        })

        it('should return error if team DB is not configured', async () => {
            const result = (await callTool(
                'team_merge_tags',
                { source_tag: 'a', target_tag: 'b' },
                personalDb
            )) as any

            expect(result.success).toBe(false)
            expect(result.error).toContain('Team database not configured')
        })

        it('should reject case-insensitive same-tag, blank/control-char tags, blank workspace_id, and strict unknown keys', async () => {
            const invalidCases: Record<string, unknown>[] = [
                { source_tag: 'Same-Tag', target_tag: 'same-tag', project_number: 1 },
                { source_tag: '   ', target_tag: 'valid-tag', project_number: 1 },
                { source_tag: 'valid-tag', target_tag: '   ', project_number: 1 },
                { source_tag: 'bad\u0001tag', target_tag: 'valid-tag', project_number: 1 },
                { source_tag: 'valid-tag', target_tag: 'bad\ntag', project_number: 1 },
                { source_tag: 'a'.repeat(101), target_tag: 'valid-tag', project_number: 1 },
                { source_tag: 'valid-tag', target_tag: 'other-tag', project_number: 1, workspace_id: '   ' },
                { source_tag: 'valid-tag', target_tag: 'other-tag', project_number: 1, unknown_key_xyz: 123 },
            ]
            for (const args of invalidCases) {
                const res = (await callTool(
                    'team_merge_tags',
                    args,
                    personalDb,
                    undefined,
                    undefined,
                    undefined,
                    undefined,
                    teamDb
                )) as { success: boolean; code?: string }
                expect(res.success).toBe(false)
                expect(res.code).toBe('VALIDATION_ERROR')
            }
        })
    })
})
