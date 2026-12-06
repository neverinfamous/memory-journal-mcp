/**
 * Team Admin Tool Handler Tests
 *
 * Tests the team admin tool group: team_update_entry, team_delete_entry, team_merge_tags
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { callTool as _callTool } from '../../src/handlers/tools/index.js'
import { runWithAuthContext } from '../../src/auth/auth-context.js'
import type { AuthenticatedContext } from '../../src/auth/transport-agnostic.js'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { TeamDeleteEntrySchemaMcp } from '../../src/handlers/tools/team/schemas.js'
import { isRecord } from '../../src/utils/type-guards.js'

function assertAllMcpFieldsDescribed(schema: { out: unknown }): void {
    const out = schema.out
    if (!isRecord(out) || !isRecord(out['shape'])) {
        throw new Error('Expected ZodPipe wrapping ZodObject with shape')
    }
    for (const [key, field] of Object.entries(out['shape'])) {
        const description =
            isRecord(field) && typeof field['description'] === 'string'
                ? field['description']
                : undefined
        expect(description, `Missing .describe() on field '${key}'`).toBeDefined()
        expect((description ?? '').trim().length, `Blank .describe() on '${key}'`).toBeGreaterThan(0)
    }
}

const TEST_AUTH_CONTEXT: AuthenticatedContext = {
    authenticated: true,
    claims: { sub: 'test-user', scopes: ['team', 'write', 'admin'], exp: 0, iat: 0, iss: '', aud: '' },
    scopes: ['team', 'write', 'admin'],
}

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
    runWithAuthContext(TEST_AUTH_CONTEXT, () =>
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
    )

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

    describe('strict schema and boundary validation for team mutations & deleted-entry listing', () => {
        it('rejects whitespace-only content, blank/control/oversized tags, blank/wildcard workspace_id, invalid bounds, and unknown keys on team_update_entry', async () => {
            const createRaw = await callTool(
                'team_create_entry',
                {
                    workspace_id: 'test-ws',
                    project_number: 999,
                    content: 'Original team mutation entry',
                    tags: ['keep-tag'],
                },
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb
            )
            const createObj = isRecord(createRaw) ? createRaw : {}
            expect(createObj['success']).toBe(true)
            const entryObj = isRecord(createObj['entry']) ? createObj['entry'] : {}
            const entryId = typeof entryObj['id'] === 'number' ? entryObj['id'] : -1
            expect(entryId).toBeGreaterThan(0)

            const invalidUpdates: Record<string, unknown>[] = [
                { entry_id: entryId, workspace_id: 'test-ws', project_number: 999, content: '' },
                { entry_id: entryId, workspace_id: 'test-ws', project_number: 999, content: '   ' },
                { entry_id: entryId, workspace_id: 'test-ws', project_number: 999, tags: [''] },
                { entry_id: entryId, workspace_id: 'test-ws', project_number: 999, tags: ['   '] },
                { entry_id: entryId, workspace_id: 'test-ws', project_number: 999, tags: ['bad\u0001tag'] },
                { entry_id: entryId, workspace_id: 'test-ws', project_number: 999, tags: ['a'.repeat(101)] },
                { entry_id: entryId, workspace_id: '', project_number: 999, content: 'x' },
                { entry_id: entryId, workspace_id: '   ', project_number: 999, content: 'x' },
                { entry_id: entryId, workspace_id: '*', project_number: 999, content: 'x' },
                { entry_id: 0, workspace_id: 'test-ws', project_number: 999, content: 'x' },
                { entry_id: entryId, workspace_id: 'test-ws', project_number: 0, content: 'x' },
                { entry_id: entryId, workspace_id: 'test-ws', project_number: 999, expected_version: 0, content: 'x' },
                { entry_id: entryId, workspace_id: 'test-ws', project_number: 999, impact_score: 1.5 },
                { entry_id: entryId, workspace_id: 'test-ws', project_number: 999, validation_status: 'invalid' },
                { entry_id: entryId, workspace_id: 'test-ws', project_number: 999 },
                { entry_id: entryId, workspace_id: 'test-ws', project_number: 999, content: 'x', unknown_key_xyz: 123 },
            ]

            for (const args of invalidUpdates) {
                const resRaw = await callTool(
                    'team_update_entry',
                    args,
                    personalDb,
                    undefined,
                    undefined,
                    undefined,
                    undefined,
                    teamDb
                )
                const res = isRecord(resRaw) ? resRaw : {}
                expect(res['success'], `Expected failure for ${JSON.stringify(args)}`).toBe(false)
                expect(res['code'], `Expected VALIDATION_ERROR for ${JSON.stringify(args)}`).toBe('VALIDATION_ERROR')
            }

            // Verify tags and content remained untouched after rejected mutations
            const fetched = teamDb.getEntryById(entryId, 'test-ws')
            expect(fetched?.content).toBe('Original team mutation entry')
            expect(fetched?.tags).toEqual(['keep-tag'])

            // Verify version increment and VERSION_CONFLICT
            const v2Raw = await callTool(
                'team_update_entry',
                { entry_id: entryId, workspace_id: 'test-ws', project_number: 999, expected_version: 1, content: 'V2' },
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb
            )
            const v2 = isRecord(v2Raw) ? v2Raw : {}
            expect(v2['success']).toBe(true)

            const conflictRaw = await callTool(
                'team_update_entry',
                { entry_id: entryId, workspace_id: 'test-ws', project_number: 999, expected_version: 1, content: 'V3' },
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb
            )
            const conflict = isRecord(conflictRaw) ? conflictRaw : {}
            expect(conflict['success']).toBe(false)
            expect(conflict['code']).toBe('VERSION_CONFLICT')
        })

        it('rejects invalid boundaries on team_delete_entry, team_restore_entry, and team_list_deleted_entries', async () => {
            const createRaw = await callTool(
                'team_create_entry',
                {
                    workspace_id: 'test-ws',
                    project_number: 999,
                    content: 'Delete restore lifecycle entry',
                },
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb
            )
            const createObj = isRecord(createRaw) ? createRaw : {}
            const entryObj = isRecord(createObj['entry']) ? createObj['entry'] : {}
            const entryId = typeof entryObj['id'] === 'number' ? entryObj['id'] : -1
            expect(entryId).toBeGreaterThan(0)

            // Restoring an active (non-deleted) entry returns RESOURCE_NOT_FOUND
            const restoreActiveRaw = await callTool(
                'team_restore_entry',
                { entry_id: entryId, workspace_id: 'test-ws', project_number: 999 },
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb
            )
            const restoreActive = isRecord(restoreActiveRaw) ? restoreActiveRaw : {}
            expect(restoreActive['success']).toBe(false)
            expect(restoreActive['code']).toBe('RESOURCE_NOT_FOUND')

            // Stale expected_version on team_delete_entry returns CONCURRENCY_ERROR
            const staleDeleteRaw = await callTool(
                'team_delete_entry',
                { entry_id: entryId, workspace_id: 'test-ws', project_number: 999, expected_version: 99 },
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb
            )
            const staleDelete = isRecord(staleDeleteRaw) ? staleDeleteRaw : {}
            expect(staleDelete['success']).toBe(false)
            expect(staleDelete['code']).toBe('CONCURRENCY_ERROR')

            const invalidToolCalls: Array<[string, Record<string, unknown>]> = [
                ['team_delete_entry', { entry_id: entryId, workspace_id: '', project_number: 999 }],
                ['team_delete_entry', { entry_id: entryId, workspace_id: '   ', project_number: 999 }],
                ['team_delete_entry', { entry_id: entryId, workspace_id: '*', project_number: 999 }],
                ['team_delete_entry', { entry_id: 0, workspace_id: 'test-ws', project_number: 999 }],
                ['team_delete_entry', { entry_id: entryId, workspace_id: 'test-ws', project_number: 0 }],
                ['team_delete_entry', { entry_id: entryId, workspace_id: 'test-ws', project_number: 999, expected_version: 0 }],
                ['team_delete_entry', { entry_id: entryId, workspace_id: 'test-ws', project_number: 999, unknown_key_xyz: 123 }],
                ['team_restore_entry', { entry_id: entryId, workspace_id: '', project_number: 999 }],
                ['team_restore_entry', { entry_id: entryId, workspace_id: '   ', project_number: 999 }],
                ['team_restore_entry', { entry_id: entryId, workspace_id: '*', project_number: 999 }],
                ['team_restore_entry', { entry_id: 0, workspace_id: 'test-ws', project_number: 999 }],
                ['team_restore_entry', { entry_id: entryId, workspace_id: 'test-ws', project_number: 0 }],
                ['team_restore_entry', { entry_id: entryId, workspace_id: 'test-ws', project_number: 999, unknown_key_xyz: 123 }],
                ['team_list_deleted_entries', { workspace_id: '', project_number: 999 }],
                ['team_list_deleted_entries', { workspace_id: '   ', project_number: 999 }],
                ['team_list_deleted_entries', { workspace_id: '*', project_number: 999 }],
                ['team_list_deleted_entries', { workspace_id: 'test-ws' }],
                ['team_list_deleted_entries', { workspace_id: 'test-ws', project_number: 999, limit: 0 }],
                ['team_list_deleted_entries', { workspace_id: 'test-ws', project_number: 999, limit: 501 }],
                ['team_list_deleted_entries', { workspace_id: 'test-ws', project_number: 999, offset: -1 }],
                ['team_list_deleted_entries', { workspace_id: 'test-ws', project_number: 999, unknown_key_xyz: 123 }],
            ]

            for (const [toolName, args] of invalidToolCalls) {
                const resRaw = await callTool(
                    toolName,
                    args,
                    personalDb,
                    undefined,
                    undefined,
                    undefined,
                    undefined,
                    teamDb
                )
                const res = isRecord(resRaw) ? resRaw : {}
                expect(res['success'], `Expected failure for ${toolName} ${JSON.stringify(args)}`).toBe(false)
                expect(res['code'], `Expected VALIDATION_ERROR for ${toolName} ${JSON.stringify(args)}`).toBe('VALIDATION_ERROR')
            }

            // Missing project_number on team_list_deleted_entries reports accurate suggestion
            const missingProjRaw = await callTool(
                'team_list_deleted_entries',
                { workspace_id: 'test-ws' },
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb
            )
            const missingProj = isRecord(missingProjRaw) ? missingProjRaw : {}
            expect(missingProj['suggestion']).toBe(
                'Specify a registered workspace_id or explicit project_number.'
            )
        })

        it('describes all TeamDeleteEntrySchemaMcp fields', () => {
            assertAllMcpFieldsDescribed(TeamDeleteEntrySchemaMcp)
        })
    })
})
