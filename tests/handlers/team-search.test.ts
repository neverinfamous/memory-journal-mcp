import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { callTool as _callTool } from '../../src/handlers/tools/index.js'
import { runWithAuthContext } from '../../src/auth/auth-context.js'
import type { AuthenticatedContext } from '../../src/auth/transport-agnostic.js'
import {
    TeamSearchSchemaMcp,
    TeamSearchByDateRangeSchemaMcp,
} from '../../src/handlers/tools/team/schemas.js'
import { isRecord } from '../../src/utils/type-guards.js'
import * as fs from 'fs'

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

describe('Team Search Tool Handlers', () => {
    let personalDb: DatabaseAdapter
    let teamDb: DatabaseAdapter

    const personalDbPath = './.test-output/vitest/test-team-search-personal.db'
    const teamDbPath = './.test-output/vitest/test-team-search-team.db'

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
                content: 'Strategic Search test 1',
                tags: ['strategy', 'shared'],
            },
            personalDb,
            undefined,
            undefined,
            undefined,
            undefined,
            teamDb
        )) as any
        const r2 = (await callTool(
            'team_create_entry',
            { workspace_id: 'default', 
                project_number: 1,
                content: 'Tactical Search test 2',
                tags: ['tactics'],
            },
            personalDb,
            undefined,
            undefined,
            undefined,
            undefined,
            teamDb
        )) as any

        expect(r1.success).toBe(true)
        expect(r2.success).toBe(true)
    })

    afterAll(() => {
        personalDb.close()
        teamDb.close()
        try {
            if (fs.existsSync(personalDbPath)) fs.unlinkSync(personalDbPath)
            if (fs.existsSync(teamDbPath)) fs.unlinkSync(teamDbPath)
        } catch {}
    })

    describe('team_search', () => {
        it('should search team entries', async () => {
            const result = (await callTool(
                'team_search',
                {
                    project_number: 1,
                    query: 'Strategic',
                },
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb
            )) as any
            expect(result.entries).toBeDefined()
            expect(result.entries.length).toBeGreaterThan(0)
            expect(result.entries[0].content).toContain('Strategic')
        })

        it('should return error if no team db', async () => {
            const result = (await callTool(
                'team_search',
                {
                    project_number: 1,
                    query: 'test',
                },
                personalDb
            )) as any
            expect(result.success).toBe(false)
            expect(result.error).toContain('not configured')
        })

        it('should return validation error when searching globally without project_number with non-flag tags', async () => {
            const result = (await callTool(
                'team_search',
                {
                    query: 'test',
                    tags: ['strategy'],
                },
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb
            )) as any
            expect(result.success).toBe(false)
            expect(result.code).toBe('VALIDATION_ERROR')
        })


    })


    describe('team_search_by_date_range', () => {
        it('should search team entries by date range', async () => {
            const result = (await callTool(
                'team_search_by_date_range',
                {
                    project_number: 1,
                    start_date: '2020-01-01',
                    end_date: '2030-01-01',
                    tags: ['shared'],
                },
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb
            )) as any

            expect(result.entries).toBeDefined()
            expect(result.entries.length).toBe(1)
            expect(result.entries[0].tags).toContain('shared')
        })

        it('should return error if inverted date range', async () => {
            const result = (await callTool(
                'team_search_by_date_range',
                {
                    project_number: 1,
                    start_date: '2030-01-01',
                    end_date: '2020-01-01',
                },
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb
            )) as any

            expect(result.success).toBe(false)
            expect(result.error).toContain('after end_date')
        })

        it('should return error if no team db', async () => {
            const result = (await callTool(
                'team_search_by_date_range',
                {
                    project_number: 1,
                    start_date: '2020-01-01',
                },
                personalDb
            )) as any
            expect(result.success).toBe(false)
        })

        it('should return validation error when searching globally without project_number and entry_type is not flag', async () => {
            const result = (await callTool(
                'team_search_by_date_range',
                {
                    start_date: '2020-01-01',
                    end_date: '2030-01-01',
                    entry_type: 'standup',
                },
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb
            )) as any
            expect(result.success).toBe(false)
            expect(result.code).toBe('VALIDATION_ERROR')
        })
    })

    describe('strict workspace_id, bounds, and unknown-key rejection', () => {
        it('rejects blank/whitespace workspace_id, invalid limits, and unknown keys on team_search and team_search_by_date_range', async () => {
            const invalidCases: Array<[string, Record<string, unknown>]> = [
                ['team_search', { workspace_id: '', project_number: 1, query: 'test' }],
                ['team_search', { workspace_id: '   ', project_number: 1, query: 'test' }],
                ['team_search', { workspace_id: 'default', project_number: 1, limit: 501 }],
                ['team_search', { workspace_id: 'default', project_number: 1, limit: 'abc' }],
                ['team_search', { workspace_id: 'default', project_number: 1, unknown_key_xyz: 123 }],
                ['team_search_by_date_range', { workspace_id: '', project_number: 1, start_date: '2020-01-01', end_date: '2030-01-01' }],
                ['team_search_by_date_range', { workspace_id: '   ', project_number: 1, start_date: '2020-01-01', end_date: '2030-01-01' }],
                ['team_search_by_date_range', { workspace_id: 'default', project_number: 1, start_date: '2020-01-01', end_date: '2030-01-01', limit: 501 }],
                ['team_search_by_date_range', { workspace_id: 'default', project_number: 1, start_date: '2020-01-01', end_date: '2030-01-01', unknown_key_xyz: 123 }],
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

        it('rejects blank and control-char tags/exclude_tags in team_search and describes TeamSearchSchemaMcp', async () => {
            assertAllMcpFieldsDescribed(TeamSearchSchemaMcp)

            const invalidTagCalls: Array<Record<string, unknown>> = [
                { workspace_id: 'default', project_number: 1, tags: [''] },
                { workspace_id: 'default', project_number: 1, tags: ['   '] },
                { workspace_id: 'default', project_number: 1, tags: ['bad\u0001tag'] },
                { workspace_id: 'default', project_number: 1, exclude_tags: [''] },
                { workspace_id: 'default', project_number: 1, exclude_tags: ['   '] },
                { workspace_id: 'default', project_number: 1, exclude_tags: ['bad\u0001tag'] },
            ]

            for (const args of invalidTagCalls) {
                const raw = await callTool(
                    'team_search',
                    args,
                    personalDb,
                    undefined,
                    undefined,
                    undefined,
                    undefined,
                    teamDb
                )
                const res = isRecord(raw) ? raw : {}
                expect(res['success'], `Expected failure for ${JSON.stringify(args)}`).toBe(false)
                expect(res['code'], `Expected VALIDATION_ERROR for ${JSON.stringify(args)}`).toBe(
                    'VALIDATION_ERROR'
                )
            }
        })

        it('rejects blank/control-char tags, exclude_tags, and oversized cursor in team_search_by_date_range', async () => {
            assertAllMcpFieldsDescribed(TeamSearchByDateRangeSchemaMcp)

            const invalidDateRangeCalls: Array<Record<string, unknown>> = [
                { workspace_id: 'default', project_number: 1, start_date: '2020-01-01', end_date: '2030-12-31', tags: [''] },
                { workspace_id: 'default', project_number: 1, start_date: '2020-01-01', end_date: '2030-12-31', tags: ['   '] },
                { workspace_id: 'default', project_number: 1, start_date: '2020-01-01', end_date: '2030-12-31', tags: ['bad\u0001tag'] },
                { workspace_id: 'default', project_number: 1, start_date: '2020-01-01', end_date: '2030-12-31', exclude_tags: [''] },
                { workspace_id: 'default', project_number: 1, start_date: '2020-01-01', end_date: '2030-12-31', exclude_tags: ['   '] },
                { workspace_id: 'default', project_number: 1, start_date: '2020-01-01', end_date: '2030-12-31', exclude_tags: ['bad\u0001tag'] },
                { workspace_id: 'default', project_number: 1, start_date: '2020-01-01', end_date: '2030-12-31', cursor: 'c'.repeat(501) },
            ]

            for (const args of invalidDateRangeCalls) {
                const raw = await callTool(
                    'team_search_by_date_range',
                    args,
                    personalDb,
                    undefined,
                    undefined,
                    undefined,
                    undefined,
                    teamDb
                )
                const res = isRecord(raw) ? raw : {}
                expect(res['success'], `Expected failure for ${JSON.stringify(args)}`).toBe(false)
                expect(res['code'], `Expected VALIDATION_ERROR for ${JSON.stringify(args)}`).toBe(
                    'VALIDATION_ERROR'
                )
            }
        })
    })
})
