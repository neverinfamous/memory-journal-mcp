/**
 * Team Admin Batch Tool Handler Tests
 *
 * Tests the team admin batch tool group: team_batch_create_entries, team_batch_update_entries, team_batch_delete_entries
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { callTool as _callTool } from '../../src/handlers/tools/index.js'
import { runWithAuthContext } from '../../src/auth/auth-context.js'
import type { AuthenticatedContext } from '../../src/auth/transport-agnostic.js'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import {
    TeamBatchDeleteEntriesSchemaMcp,
    TeamBatchUpdateEntriesSchemaMcp,
} from '../../src/handlers/tools/team/schemas.js'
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

describe('Team Admin Batch Tool Handlers', () => {
    let personalDb: DatabaseAdapter
    let teamDb: DatabaseAdapter
    const personalDbPath = './.test-output/vitest/test-team-admin-batch-personal.db'
    const teamDbPath = './.test-output/vitest/test-team-admin-batch-team.db'

    const teamVector = {
        addEntry: vi.fn().mockResolvedValue({ success: true }),
        deleteEntry: vi.fn().mockResolvedValue({ success: true }),
    }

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
        } catch {}
    })

    describe('team_batch_create_entries', () => {
        it('should return error if team DB is not configured', async () => {
            const result = (await callTool(
                'team_batch_create_entries',
                { entries: [{ workspace_id: 'default', content: 'test' }] },
                personalDb
            )) as any

            expect(result.success).toBe(false)
            expect(result.error).toContain('Team database not configured')
        })

        it('should return validation error if project_number is missing and no default is set', async () => {
            const result = (await callTool(
                'team_batch_create_entries',
                { entries: [{ workspace_id: 'default', content: 'test' }] },
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb,
                teamVector
            )) as any

            expect(result.success).toBe(false)
            expect(result.code).toBe('VALIDATION_ERROR')
            expect(result.error).toContain('Missing project_number')
        })

        it('should return validation error if project_number is missing even if defaultProjectNumber is configured', async () => {
            const customConfig = {
                defaultProjectNumber: 42,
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
                'team_batch_create_entries',
                { entries: [{ workspace_id: 'default', content: 'test fallback' }] },
                personalDb,
                undefined,
                undefined,
                customConfig,
                undefined,
                teamDb,
                teamVector
            )) as any

            expect(result.success).toBe(false)
            expect(result.code).toBe('VALIDATION_ERROR')
        })

        it('should successfully create multiple team entries with author injection', async () => {
            const entries = [
                { workspace_id: 'default', content: 'Team Batch C1', project_number: 1 },
                { workspace_id: 'default', content: 'Team Batch C2', project_number: 1 },
            ]

            const result = (await callTool(
                'team_batch_create_entries',
                { entries, auto_index: true },
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb,
                teamVector
            )) as any

            expect(result.success).toBe(true)
            expect(result.entries.length).toBe(2)
            expect(result.entries[0].content).toBe('Team Batch C1')
            
            // Should have author injected from AuthContext mock
            expect(result.entries[0].author).toBe('test-user')
            
            // Verify in db
            const authorMap = teamDb.getAuthorsForEntries([result.entries[0].id])
            expect(authorMap.get(result.entries[0].id)).toBe('test-user')

            expect(teamVector.addEntry).toHaveBeenCalledTimes(2) // 2 from here
        })

        it('should forward impact_score, trust_score, validation_status, auto_context, and relationships in team_batch_create_entries', async () => {
            const firstRes = (await callTool(
                'team_batch_create_entries',
                {
                    entries: [
                        {
                            workspace_id: 'default',
                            content: 'Target entry for batch link',
                            project_number: 1,
                        },
                    ],
                    auto_index: false,
                },
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb,
                teamVector
            )) as any
            const targetId = firstRes.entries[0].id

            const batchRes = (await callTool(
                'team_batch_create_entries',
                {
                    entries: [
                        {
                            workspace_id: 'default',
                            content: 'Batch entry with CMS metadata and relationship',
                            project_number: 1,
                            impact_score: 0.85,
                            trust_score: 0.95,
                            validation_status: 'passed',
                            auto_context: JSON.stringify({ commits: ['abc1234'] }),
                            relationships: [{ targetId, relationType: 'resolved' }],
                        },
                    ],
                    auto_index: false,
                },
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb,
                teamVector
            )) as any

            expect(batchRes.success).toBe(true)
            const created = teamDb.getEntryById(batchRes.entries[0].id)
            expect(created?.impactScore).toBe(0.85)
            expect(created?.trustScore).toBe(0.95)
            expect(created?.validationStatus).toBe('passed')
            expect(created?.autoContext).toBe(JSON.stringify({ commits: ['abc1234'] }))

            const rels = teamDb.getRelationships(batchRes.entries[0].id)
            expect(rels.some((r) => r.toEntryId === targetId && r.relationshipType === 'resolved')).toBe(true)
        })
    })

    describe('team_batch_update_entries', () => {
        it('should return error if team DB is not configured', async () => {
            const result = (await callTool(
                'team_batch_update_entries',
                { updates: [{ entry_id: 1, content: 'test' }] },
                personalDb
            )) as any

            expect(result.success).toBe(false)
            expect(result.error).toContain('Team database not configured')
        })

        it('should successfully update team entries', async () => {
            const createRes = (await callTool(
                'team_batch_create_entries',
                { entries: [{ workspace_id: 'default', content: 'Old Team 1', project_number: 1 }, { workspace_id: 'default', content: 'Old Team 2', project_number: 1 }] },
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb,
                teamVector
            )) as any

            const updates = [
                { entry_id: createRes.entries[0].id, content: 'New Team 1', project_number: 1 },
                { entry_id: createRes.entries[1].id, content: 'New Team 2', project_number: 1 },
            ]

            const result = (await callTool(
                'team_batch_update_entries',
                { updates },
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb,
                teamVector
            )) as any

            expect(result.success).toBe(true)
            expect(result.updated.length).toBe(2)
            expect(result.notFound.length).toBe(0)
            
            const e1 = teamDb.getEntryById(createRes.entries[0].id)
            expect(e1?.content).toBe('New Team 1')
            // Updates don't overwrite author
            const authorMap = teamDb.getAuthorsForEntries([createRes.entries[0].id])
            expect(authorMap.get(createRes.entries[0].id)).toBe('test-user')
        })
    })

    describe('team_batch_delete_entries', () => {
        it('should return error if team DB is not configured', async () => {
            const result = (await callTool(
                'team_batch_delete_entries',
                { entry_ids: [1] },
                personalDb
            )) as any

            expect(result.success).toBe(false)
            expect(result.error).toContain('Team database not configured')
        })

        it('should successfully delete team entries', async () => {
            const createRes = (await callTool(
                'team_batch_create_entries',
                { entries: [{ workspace_id: 'default', content: 'Del Team 1', project_number: 1 }] },
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb,
                teamVector
            )) as any

            const entry_ids = [createRes.entries[0].id]

            const result = (await callTool(
                'team_batch_delete_entries',
                { entry_ids, project_number: 1 },
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb,
                teamVector
            )) as any

            expect(result.success).toBe(true)
            expect(result.deleted.length).toBe(1)
            
            expect(teamDb.getEntryById(entry_ids[0])).toBeNull()
        })

        it('should deny permanent: true on team_batch_delete_entries when caller is not an admin', async () => {
            teamDb.addTeamMember('admin-bootstrap', 'admin')
            teamDb.addTeamMember('test-user', 'member')
            try {
                const createRes = (await callTool(
                    'team_batch_create_entries',
                    { entries: [{ workspace_id: 'default', content: 'Member entry', project_number: 1 }] },
                    personalDb,
                    undefined,
                    undefined,
                    undefined,
                    undefined,
                    teamDb,
                    teamVector
                )) as any

                const result = (await callTool(
                    'team_batch_delete_entries',
                    { entry_ids: [createRes.entries[0].id], project_number: 1, permanent: true },
                    personalDb,
                    undefined,
                    undefined,
                    {
                        teamDefaultRole: 'member',
                        runtime: {
                            maintenanceManager: {
                                withActiveJob: (fn: any) => fn(),
                                acquireMaintenanceLock: async () => {},
                                releaseMaintenanceLock: () => {},
                            },
                        },
                        io: { allowedRoots: [process.cwd()] },
                    },
                    undefined,
                    teamDb,
                    teamVector
                )) as any

                expect(result.success).toBe(false)
                expect(result.code).toBe('PERMISSION_DENIED')
                expect(result.error).toContain("Permanent deletion of team entries requires the 'admin' role")
            } finally {
                teamDb.removeTeamMember('test-user')
                teamDb.removeTeamMember('admin-bootstrap')
            }
        })

        it('rejects blank/wildcard workspace_id, empty/oversized/invalid entry_ids, missing project_number, unknown keys, and reports AGGREGATE_ERROR for missing IDs', async () => {
            const invalidCases: Record<string, unknown>[] = [
                { entry_ids: [1], workspace_id: '', project_number: 999 },
                { entry_ids: [1], workspace_id: '   ', project_number: 999 },
                { entry_ids: [1], workspace_id: '*', project_number: 999 },
                { entry_ids: [], workspace_id: 'test-ws', project_number: 999 },
                { entry_ids: [0], workspace_id: 'test-ws', project_number: 999 },
                { entry_ids: Array.from({ length: 51 }, (_, i) => i + 1), workspace_id: 'test-ws', project_number: 999 },
                { entry_ids: [1], workspace_id: 'test-ws', project_number: 0 },
                { entry_ids: [1], workspace_id: 'test-ws' },
                { entry_ids: [1], workspace_id: 'test-ws', project_number: 999, unknown_key_xyz: 123 },
            ]
            for (const args of invalidCases) {
                const resRaw = await callTool(
                    'team_batch_delete_entries',
                    args,
                    personalDb,
                    undefined,
                    undefined,
                    undefined,
                    undefined,
                    teamDb,
                    teamVector
                )
                const res = isRecord(resRaw) ? resRaw : {}
                expect(res['success'], `Expected failure for ${JSON.stringify(args)}`).toBe(false)
                expect(res['code'], `Expected VALIDATION_ERROR for ${JSON.stringify(args)}`).toBe('VALIDATION_ERROR')
            }

            const missingRaw = await callTool(
                'team_batch_delete_entries',
                { entry_ids: [999999], workspace_id: 'test-ws', project_number: 999, permanent: true },
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb,
                teamVector
            )
            const missing = isRecord(missingRaw) ? missingRaw : {}
            expect(missing['success']).toBe(false)
            expect(missing['code']).toBe('AGGREGATE_ERROR')
        })
    })

    describe('team_batch_create_entries strict boundaries', () => {
        it('rejects empty/oversized batches, blank content/tags, blank/wildcard workspace_id, missing project_number, and unknown keys', async () => {
            const overLimit = Array.from({ length: 51 }, (_, i) => ({
                workspace_id: 'test-ws',
                project_number: 999,
                content: `Item ${String(i)}`,
            }))
            const invalidCases: Record<string, unknown>[] = [
                {},
                { workspace_id: 'test-ws', project_number: 999, entries: [] },
                { workspace_id: 'test-ws', project_number: 999, entries: overLimit },
                { workspace_id: 'test-ws', project_number: 999, entries: [{ content: '   ' }] },
                { workspace_id: 'test-ws', project_number: 999, entries: [{ content: 'x', tags: ['   '] }] },
                { workspace_id: 'test-ws', project_number: 999, entries: [{ content: 'x', tags: ['bad\u0001tag'] }] },
                { workspace_id: '', project_number: 999, entries: [{ content: 'x' }] },
                { workspace_id: '   ', project_number: 999, entries: [{ content: 'x' }] },
                { workspace_id: '*', project_number: 999, entries: [{ content: 'x' }] },
                { workspace_id: 'test-ws', project_number: 999, entries: [{ workspace_id: '   ', content: 'x' }] },
                { workspace_id: 'test-ws', project_number: 999, entries: [{ workspace_id: '*', content: 'x' }] },
                { workspace_id: 'test-ws', entries: [{ content: 'missing project' }] },
                { workspace_id: 'test-ws', project_number: 999, entries: [{ content: 'x' }], unknown_key_xyz: 123 },
            ]

            for (const args of invalidCases) {
                const raw = await callTool(
                    'team_batch_create_entries',
                    args,
                    personalDb,
                    undefined,
                    undefined,
                    undefined,
                    undefined,
                    teamDb,
                    teamVector
                )
                const res = isRecord(raw) ? raw : {}
                expect(res['success'], `Expected failure for ${JSON.stringify(args)}`).toBe(false)
                expect(res['code'], `Expected VALIDATION_ERROR for ${JSON.stringify(args)}`).toBe('VALIDATION_ERROR')
            }
        })

        it('describes all TeamBatchUpdateEntriesSchemaMcp and TeamBatchDeleteEntriesSchemaMcp fields', () => {
            assertAllMcpFieldsDescribed(TeamBatchUpdateEntriesSchemaMcp)
            assertAllMcpFieldsDescribed(TeamBatchDeleteEntriesSchemaMcp)
        })
    })
})
