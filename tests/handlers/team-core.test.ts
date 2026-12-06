import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { callTool as _callTool } from '../../src/handlers/tools/index.js'
import { runWithAuthContext } from '../../src/auth/auth-context.js'
import type { AuthenticatedContext } from '../../src/auth/transport-agnostic.js'
import { requestContextStorage } from '../../src/utils/request-context.js'
import { isRecord } from '../../src/utils/type-guards.js'
import {
    TeamCreateEntrySchemaMcp,
    TeamGetRecentSchemaMcp,
    TeamGetEntryByIdSchemaMcp,
    TeamListDeletedEntriesSchemaMcp,
    TeamUpdateEntrySchemaMcp,
    TeamRestoreEntrySchemaMcp,
    TeamBatchCreateEntriesSchemaMcp,
} from '../../src/handlers/tools/team/schemas.js'
import { AddAuthorAliasSchemaMcp } from '../../src/handlers/tools/team/alias-schemas.js'
import * as fs from 'fs'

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

describe('Team Core Tool Handlers', () => {
    let personalDb: DatabaseAdapter
    let teamDb: DatabaseAdapter

    const personalDbPath = './.test-output/vitest/test-team-core-personal.db'
    const teamDbPath = './.test-output/vitest/test-team-core-team.db'
    let entry1Id: number

    beforeAll(async () => {
        try {
            if (fs.existsSync(personalDbPath)) fs.unlinkSync(personalDbPath)
            if (fs.existsSync(teamDbPath)) fs.unlinkSync(teamDbPath)
        } catch {}

        personalDb = new DatabaseAdapter(personalDbPath)
        await personalDb.initialize()

        teamDb = new DatabaseAdapter(teamDbPath)
        await teamDb.initialize()
        teamDb.applyTeamSchema()

        const r1 = (await callTool(
            'team_create_entry',
            { workspace_id: 'default', 
                project_number: 1,
                content: 'Core test 1',
                tags: ['core-1', 'shared'],
            },
            personalDb,
            undefined,
            undefined,
            undefined,
            undefined,
            teamDb
        )) as any
        entry1Id = r1.entry.id
        await callTool(
            'team_create_entry',
            { workspace_id: 'default', 
                project_number: 1,
                content: 'Core test 2',
                tags: ['shared'],
            },
            personalDb,
            undefined,
            undefined,
            undefined,
            undefined,
            teamDb
        )
    })

    afterAll(() => {
        personalDb.close()
        teamDb.close()
        try {
            if (fs.existsSync(personalDbPath)) fs.unlinkSync(personalDbPath)
            if (fs.existsSync(teamDbPath)) fs.unlinkSync(teamDbPath)
        } catch {}
    })

    describe('team_get_entry_by_id', () => {
        it('should get a team entry by id', async () => {
            const result = (await callTool(
                'team_get_entry_by_id',
                {
                    project_number: 1,
                    entry_id: entry1Id,
                },
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb
            )) as any
            expect(result.success).toBe(true)
            expect(result.entry.content).toBe('Core test 1')
            expect(result.entry.author).toBeDefined()
            expect(result.importance?.breakdown?.trustModifier).toBeDefined()
        })

        it('should persist workflow metadata on team_create_entry', async () => {
            const created = (await callTool(
                'team_create_entry',
                {
                    workspace_id: 'default',
                    project_number: 1,
                    content: 'Workflow metadata test',
                    workflow_run_id: 987654,
                    workflow_name: 'CI Pipeline',
                    workflow_status: 'completed',
                },
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb
            )) as any
            expect(created.success).toBe(true)
            expect(created.entry.workflowRunId).toBe(987654)
            expect(created.entry.workflowName).toBe('CI Pipeline')
            expect(created.entry.workflowStatus).toBe('completed')
        })

        it('should normalize snake_case relationships in team_create_entry and preserve workspace_id in TeamLinkEntriesSchemaMcp', async () => {
            const { TeamLinkEntriesSchemaMcp } = await import(
                '../../src/handlers/tools/team/schemas/analytics-vector-schemas.js'
            )
            const parsedLink = TeamLinkEntriesSchemaMcp.parse({
                from: 1,
                to: 2,
                type: 'implements',
                workspace_id: 'alpha',
            })
            expect(parsedLink.workspace_id).toBe('alpha')
            expect(parsedLink.from_entry_id).toBe(1)
            expect(parsedLink.to_entry_id).toBe(2)

            const created = (await callTool(
                'team_create_entry',
                {
                    workspace_id: 'default',
                    project_number: 1,
                    content: 'Snake-case relationships test',
                    relationships: [{ target_id: entry1Id, relation_type: 'relates_to' }],
                },
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb
            )) as any
            expect(created.success).toBe(true)
        })

        it('should return error if not found', async () => {
            const result = (await callTool(
                'team_get_entry_by_id',
                {
                    project_number: 1,
                    entry_id: 9999,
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
            expect(result.suggestion).toContain('mj.team.teamGetRecent')
            expect(result.suggestion).toContain('mj.team.teamSearch')
        })

        it('should return error if no team db', async () => {
            const result = (await callTool(
                'team_get_entry_by_id',
                {
                    project_number: 1,
                    entry_id: entry1Id,
                },
                personalDb
            )) as any
            expect(result.success).toBe(false)
            expect(result.error).toContain('not configured')
        })
    })

    describe('team_get_recent', () => {
        it('should get recent entries', async () => {
            const result = (await callTool(
                'team_get_recent',
                {
                    project_number: 1,
                    limit: 10,
                },
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb
            )) as any
            expect(result.entries).toBeDefined()
            expect(result.entries.length).toBeGreaterThanOrEqual(2)
            expect(result.count).toBe(result.entries.length)
        })

        it('should return error if no team db', async () => {
            const result = (await callTool(
                'team_get_recent',
                {
                    project_number: 1,
                    limit: 10,
                },
                personalDb
            )) as any
            expect(result.success).toBe(false)
        })
    })

    describe('team_list_tags', () => {
        it('should list tags', async () => {
            const result = (await callTool(
                'team_list_tags',
                {
                    project_number: 1,
                },
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb
            )) as any
            expect(result.success).toBe(true)
            expect(result.tags).toBeDefined()
            expect(result.tags.some((t: any) => t.name === 'shared')).toBe(true)
            expect(result.count).toBeDefined()
        })

        it('should return error if no team db', async () => {
            const result = (await callTool(
                'team_list_tags',
                {
                    project_number: 1,
                },
                personalDb
            )) as any
            expect(result.success).toBe(false)
        })
    })

    describe('strict schema, .describe(), and boundary validation', () => {
        function assertAllFieldsDescribed(schema: unknown): void {
            const target =
                isRecord(schema) && 'out' in schema && isRecord(schema['out']) ? schema['out'] : schema
            if (!isRecord(target) || !isRecord(target['shape'])) {
                throw new Error('Expected ZodObject or ZodPipe wrapping ZodObject with shape')
            }
            for (const [key, field] of Object.entries(target['shape'])) {
                const description =
                    isRecord(field) && typeof field['description'] === 'string'
                        ? field['description']
                        : undefined
                expect(description, `Missing .describe() on '${key}'`).toBeDefined()
                expect((description ?? '').trim().length, `Blank .describe() on '${key}'`).toBeGreaterThan(0)
            }
        }

        it('enforces .describe() coverage across team core, admin, and alias MCP schemas', () => {
            assertAllFieldsDescribed(TeamCreateEntrySchemaMcp)
            assertAllFieldsDescribed(TeamGetRecentSchemaMcp)
            assertAllFieldsDescribed(TeamGetEntryByIdSchemaMcp)
            assertAllFieldsDescribed(TeamListDeletedEntriesSchemaMcp)
            assertAllFieldsDescribed(TeamUpdateEntrySchemaMcp)
            assertAllFieldsDescribed(TeamRestoreEntrySchemaMcp)
            assertAllFieldsDescribed(TeamBatchCreateEntriesSchemaMcp)
            assertAllFieldsDescribed(AddAuthorAliasSchemaMcp)
        })

        it('rejects blank content, blank/control tags, blank/wildcard workspace_id, invalid bounds, and unknown keys', async () => {
            const invalidCases: Array<[string, Record<string, unknown>]> = [
                ['team_create_entry', {}],
                ['team_create_entry', { workspace_id: 'test-ws', project_number: 999, content: '' }],
                ['team_create_entry', { workspace_id: 'test-ws', project_number: 999, content: '   ' }],
                ['team_create_entry', { workspace_id: 'test-ws', project_number: 999, content: 'x', tags: [''] }],
                ['team_create_entry', { workspace_id: 'test-ws', project_number: 999, content: 'x', tags: ['   '] }],
                ['team_create_entry', { workspace_id: 'test-ws', project_number: 999, content: 'x', tags: ['bad\u0001tag'] }],
                ['team_create_entry', { workspace_id: 'test-ws', project_number: 999, content: 'x', tags: ['a'.repeat(101)] }],
                ['team_create_entry', { workspace_id: '', project_number: 999, content: 'x' }],
                ['team_create_entry', { workspace_id: '   ', project_number: 999, content: 'x' }],
                ['team_create_entry', { workspace_id: '*', project_number: 999, content: 'x' }],
                ['team_create_entry', { workspace_id: 'test-ws', content: 'missing project' }],
                ['team_create_entry', { workspace_id: 'test-ws', project_number: 0, content: 'x' }],
                ['team_create_entry', { workspace_id: 'test-ws', project_number: 999, content: 'x', impact_score: 1.5 }],
                ['team_create_entry', { workspace_id: 'test-ws', project_number: 999, content: 'x', validation_status: 'invalid' }],
                ['team_create_entry', { workspace_id: 'test-ws', project_number: 999, content: 'x', unknown_key_xyz: 123 }],
                ['team_get_recent', { workspace_id: '', project_number: 999 }],
                ['team_get_recent', { workspace_id: '   ', project_number: 999 }],
                ['team_get_recent', { workspace_id: 'test-ws', project_number: 999, limit: 0 }],
                ['team_get_recent', { workspace_id: 'test-ws', project_number: 999, limit: 501 }],
                ['team_get_recent', { workspace_id: 'test-ws', project_number: 999, limit: 'abc' }],
                ['team_get_recent', { workspace_id: 'test-ws', project_number: 999, unknown_key_xyz: 123 }],
                ['team_get_entry_by_id', { entry_id: entry1Id, workspace_id: '', project_number: 1 }],
                ['team_get_entry_by_id', { entry_id: entry1Id, workspace_id: '   ', project_number: 1 }],
                ['team_get_entry_by_id', { entry_id: entry1Id, workspace_id: 'default', project_number: 1, unknown_key_xyz: 123 }],
                ['team_list_tags', { workspace_id: '', project_number: 999 }],
                ['team_list_tags', { workspace_id: '   ', project_number: 999 }],
                ['team_list_tags', { workspace_id: 'test-ws', project_number: 0 }],
                ['team_list_tags', { workspace_id: 'test-ws', project_number: 999, unknown_key_xyz: 123 }],
            ]

            for (const [toolName, args] of invalidCases) {
                const raw = await callTool(
                    toolName,
                    args,
                    personalDb,
                    undefined,
                    undefined,
                    undefined,
                    undefined,
                    teamDb
                )
                const res = isRecord(raw) ? raw : {}
                expect(res['success'], `Expected failure for ${toolName} ${JSON.stringify(args)}`).toBe(false)
                expect(res['code'], `Expected VALIDATION_ERROR for ${toolName} ${JSON.stringify(args)}`).toBe('VALIDATION_ERROR')
            }
        })

        it('heals invalid entry_type under default agentHealing and rejects it when agentHealing is false', async () => {
            const healedRaw = await callTool(
                'team_create_entry',
                {
                    workspace_id: 'test-ws',
                    project_number: 999,
                    content: 'Healed team type entry',
                    entry_type: 'invalid',
                },
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb
            )
            const healed = isRecord(healedRaw) ? healedRaw : {}
            expect(healed['success']).toBe(true)
            const entry = isRecord(healed['entry']) ? healed['entry'] : {}
            expect(entry['entryType']).toBe('other')
            expect(entry['tags']).toEqual(['invalid'])

            const strictRaw = await requestContextStorage.run({ agentHealing: false }, () =>
                callTool(
                    'team_create_entry',
                    {
                        workspace_id: 'test-ws',
                        project_number: 999,
                        content: 'Strict team type entry',
                        entry_type: 'invalid',
                    },
                    personalDb,
                    undefined,
                    undefined,
                    undefined,
                    undefined,
                    teamDb
                )
            )
            const strictRes = isRecord(strictRaw) ? strictRaw : {}
            expect(strictRes['success']).toBe(false)
            expect(strictRes['code']).toBe('VALIDATION_ERROR')
        })
    })
})
