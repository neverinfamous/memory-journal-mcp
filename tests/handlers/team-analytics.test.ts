/**
 * Team Analytics Tool Handler Tests
 *
 * Tests the team analytics tool group: team_get_statistics, team_get_cross_project_insights
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { callTool as _callTool } from '../../src/handlers/tools/index.js'
import { runWithAuthContext } from '../../src/auth/auth-context.js'
import type { AuthenticatedContext } from '../../src/auth/transport-agnostic.js'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { getTeamAnalyticsTools } from '../../src/handlers/tools/team/analytics-tools.js'
import {
    TeamGetStatisticsSchemaMcp,
    TeamStatisticsOutputSchema,
    TeamCrossProjectInsightsSchemaMcp,
    TeamCrossProjectInsightsOutputSchema,
    TeamCollaborationMatrixSchemaMcp,
    TeamCollaborationMatrixOutputSchema,
} from '../../src/handlers/tools/team/schemas.js'
import { getTeamResourceDefinitions } from '../../src/handlers/resources/team.js'
import { teamCollaborationResource } from '../../src/handlers/resources/insights.js'
import type { ToolHandlerConfig } from '../../src/types/index.js'
import { ServerRuntime } from '../../src/utils/maintenance-lock.js'
import { isRecord } from '../../src/utils/type-guards.js'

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
describe('Team Analytics Tool Handlers', () => {
    let personalDb: DatabaseAdapter
    let teamDb: DatabaseAdapter
    const personalDbPath = './.test-output/vitest/test-team-analytics-personal.db'
    const teamDbPath = './.test-output/vitest/test-team-analytics-team.db'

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

        // Seed data for analytics
        const seed1 = await callTool(
            'team_create_entry',
            { workspace_id: 'default', 
                content: 'Project Alpha init',
                entry_type: 'technical_note',
                project_number: 101,
                project_owner: 'org',
                tags: ['planning', 'alpha'],
            },
            personalDb,
            undefined,
            undefined,
            undefined,
            undefined,
            teamDb
        )
        const seed2 = await callTool(
            'team_create_entry',
            { workspace_id: 'default', 
                content: 'Project Alpha task 1',
                entry_type: 'feature_implementation',
                project_number: 101,
                project_owner: 'org',
                tags: ['task'],
            },
            personalDb,
            undefined,
            undefined,
            undefined,
            undefined,
            teamDb
        )
        const seed3 = await callTool(
            'team_create_entry',
            { workspace_id: 'default', 
                content: 'Project Alpha task 2',
                entry_type: 'feature_implementation',
                project_number: 101,
                project_owner: 'org',
                tags: ['task'],
            },
            personalDb,
            undefined,
            undefined,
            undefined,
            undefined,
            teamDb
        )
        const seed4 = await callTool(
            'team_create_entry',
            { workspace_id: 'default', 
                content: 'Project Beta init',
                entry_type: 'technical_note',
                project_number: 202,
                tags: ['beta'],
            },
            personalDb,
            undefined,
            undefined,
            undefined,
            undefined,
            teamDb
        )
        console.error('DEBUG SEEDS', JSON.stringify({ seed1, seed2, seed3, seed4 }, null, 2))

        // Old project for testing inactive threshold
        const oldEntry = teamDb.createEntry({
            content: 'Old Project Gamma',
            entryType: 'technical_note',
            isPersonal: false,
            projectNumber: 303,
        })
        const rawDb = teamDb['connection'].getNativeDb() as any
        rawDb
            .prepare(
                `UPDATE memory_journal SET timestamp = datetime('now', '-10 days') WHERE id = ?`
            )
            .run(oldEntry.id)
        teamDb.flushSave()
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

    describe('team_get_statistics', () => {
        it('should return team statistics including authors', async () => {
            const result = (await callTool(
                'team_get_statistics',
                {},
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb
            )) as any

            expect(result.success).toBe(true)
            expect(result.totalEntries).toBeGreaterThanOrEqual(4)
            expect(result.authors).toBeDefined()
            expect(result.authors.length).toBeGreaterThan(0)
            expect(result.authors[0].author).toBeDefined()
            expect(result.authors[0].count).toBeGreaterThan(0)
        })

        it('should return error if team DB is not configured', async () => {
            const result = (await callTool('team_get_statistics', {}, personalDb)) as any

            expect(result.success).toBe(false)
            expect(result.error).toContain('Team database not configured')
        })

        it('should fallback gracefully if getAuthorStatistics throws', async () => {
            const originalGetStats = teamDb.getAuthorStatistics
            try {
                teamDb.getAuthorStatistics = () => {
                    throw new Error('Column not found')
                }
                const result = (await callTool(
                    'team_get_statistics',
                    {},
                    personalDb,
                    undefined,
                    undefined,
                    undefined,
                    undefined,
                    teamDb
                )) as any

                expect(result.success).toBe(false)
                expect(result.authors).toEqual([])
                expect(result.warning).toContain('Author statistics failed')
            } finally {
                teamDb.getAuthorStatistics = originalGetStats
            }
        })
    })

    describe('team_get_cross_project_insights', () => {
        it('should return cross-project insights above min_entries', async () => {
            const result = (await callTool(
                'team_get_cross_project_insights',
                { min_entries: 2 },
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb
            )) as any

            expect(result.project_count).toBeGreaterThanOrEqual(1)
            expect(result.projects[0].project_number).toBe(101)
            expect(result.projects[0].top_tags).toBeDefined()
            expect(result.projects[0].top_tags.some((t: any) => t.name === 'task')).toBe(true)

            expect(result.time_distribution).toBeDefined()
            expect(result.time_distribution.length).toBeGreaterThan(0)
            expect(result.time_distribution[0].percentage).toBeDefined()
        })

        it('should identify inactive projects', async () => {
            const result = (await callTool(
                'team_get_cross_project_insights',
                { min_entries: 1 },
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb
            )) as any

            expect(result.inactive_projects).toBeDefined()
            // Project 303 should be inactive (10 days old)
            expect(result.inactive_projects.some((p: any) => p.project_number === 303)).toBe(true)
        })

        it('should handle date ranges', async () => {
            const result = (await callTool(
                'team_get_cross_project_insights',
                { min_entries: 1, start_date: '2050-01-01', end_date: '2050-12-31' },
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb
            )) as any

            expect(result.project_count).toBe(0)
            expect(result.message).toContain('No projects found')
            expect(result.projects).toHaveLength(0)
            expect(result.inactive_projects).toHaveLength(0)
        })

        it('should return error if team DB is not configured', async () => {
            const result = (await callTool(
                'team_get_cross_project_insights',
                { min_entries: 1 },
                personalDb
            )) as any

            expect(result.error).toContain('Team database not configured')
        })
    })

    describe('team_get_collaboration_matrix', () => {
        it('should return collaboration matrix', async () => {
            const result = (await callTool(
                'team_get_collaboration_matrix',
                { period: 'month' },
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb
            )) as any

            expect(result.success).toBe(true)
            expect(result.authorActivity).toBeDefined()
            expect(result.crossAuthorLinks).toBeDefined()
        })

        it('should filter collaboration matrix by project_number', async () => {
            const call = (args: Record<string, unknown>) =>
                callTool('team_get_collaboration_matrix', args, personalDb, undefined, undefined, undefined, undefined, teamDb) as Promise<any>
            const all = await call({ period: 'month', workspace_id: 'default' })
            const beta = await call({ period: 'month', workspace_id: 'default', project_number: 202 })

            expect(beta.success).toBe(true)
            expect(beta.totalEntries).toBe(1)
            expect(all.totalEntries).toBeGreaterThan(beta.totalEntries)
        })

        it('should return error if team DB is not configured', async () => {
            const result = (await callTool(
                'team_get_collaboration_matrix',
                { period: 'month' },
                personalDb
            )) as any

            expect(result.success).toBe(false)
            expect(result.error).toContain('Team database not configured')
        })
    })
})

function expectRecord(val: unknown): Record<string, unknown> {
    if (!isRecord(val)) {
        throw new Error(`Expected record object, received ${typeof val}`)
    }
    return val
}

function assertAllFieldsDescribed(schema: unknown): void {
    const target =
        isRecord(schema) && 'out' in schema && isRecord(schema['out']) ? schema['out'] : schema
    if (!isRecord(target) || !isRecord(target['shape'])) {
        throw new Error('Expected ZodObject with shape')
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

describe('Team Analytics Hardening, Boundaries & Resources', () => {
    it('documents all MCP input fields with .describe() and enforces strict boundaries/scope isolation', async () => {
        assertAllFieldsDescribed(TeamGetStatisticsSchemaMcp)
        assertAllFieldsDescribed(TeamCrossProjectInsightsSchemaMcp)
        assertAllFieldsDescribed(TeamCollaborationMatrixSchemaMcp)
        expect(TeamGetStatisticsSchemaMcp.parse({ period: 'monthly' })['group_by']).toBeUndefined()
        expect(
            TeamGetStatisticsSchemaMcp.parse({ group_by: 'day', unknown_key_xyz: 123 })[
                'unknown_key_xyz'
            ]
        ).toBe(123)

        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `mj-team-analytics-${crypto.randomUUID()}-`))
        const personalDb = new DatabaseAdapter(path.join(tmpDir, 'personal.db'))
        const teamDb = new DatabaseAdapter(path.join(tmpDir, 'team.db'))
        try {
            await personalDb.initialize()
            await teamDb.initialize()
            teamDb.applyTeamSchema()

            const e1 = teamDb.createEntry({
                content: 'Kickoff aligned',
                entryType: 'standup',
                isPersonal: false,
                workspaceId: 'test-ws',
                projectNumber: 999,
                author: 'alice',
                tags: ['kickoff', 'project'],
            })
            const e2 = teamDb.createEntry({
                content: 'Mid-sprint check-in',
                entryType: 'standup',
                isPersonal: false,
                workspaceId: 'test-ws',
                projectNumber: 999,
                author: 'bob',
                tags: ['standup', 'project'],
            })
            const e3 = teamDb.createEntry({
                content: 'Release review',
                entryType: 'standup',
                isPersonal: false,
                workspaceId: 'test-ws',
                projectNumber: 999,
                author: 'alice',
                tags: ['release', 'project'],
            })
            teamDb.linkEntries(e2.id, e1.id, 'references')
            teamDb.linkEntries(e3.id, e2.id, 'implements')

            const runtime = new ServerRuntime()
            const config: ToolHandlerConfig = {
                projectRegistry: {
                    'memory-journal-mcp': { path: tmpDir, project_number: 5 },
                },
                runtime,
            }

            const invalidCases: Array<[string, Record<string, unknown>]> = [
                ['team_get_statistics', { workspace_id: '', project_number: 999 }],
                ['team_get_statistics', { workspace_id: '   ', project_number: 999 }],
                ['team_get_statistics', { workspace_id: 'test-ws' }],
                ['team_get_statistics', { workspace_id: '*' }],
                ['team_get_statistics', { workspace_id: 'default' }],
                ['team_get_statistics', { workspace_id: 'memory-journal-mcp', project_number: 999 }],
                ['team_get_statistics', { workspace_id: 'test-ws', project_number: 5 }],
                ['team_get_statistics', { workspace_id: 'test-ws', project_number: 0 }],
                ['team_get_statistics', { workspace_id: 'test-ws', project_number: '01' }],
                ['team_get_statistics', { workspace_id: 'test-ws', project_number: 'abc' }],
                ['team_get_statistics', { workspace_id: 'test-ws', project_number: 999, group_by: 'year' }],
                ['team_get_statistics', { workspace_id: 'test-ws', project_number: 999, unknown_key_xyz: 123 }],
                ['team_get_cross_project_insights', { workspace_id: '', project_number: 999 }],
                ['team_get_cross_project_insights', { workspace_id: '   ', project_number: 999 }],
                ['team_get_cross_project_insights', { workspace_id: 'test-ws' }],
                ['team_get_cross_project_insights', { workspace_id: '*' }],
                ['team_get_cross_project_insights', { workspace_id: 'default' }],
                ['team_get_cross_project_insights', { workspace_id: 'memory-journal-mcp', project_number: 999 }],
                ['team_get_cross_project_insights', { workspace_id: 'test-ws', project_number: 0 }],
                ['team_get_cross_project_insights', { workspace_id: 'test-ws', project_number: 999, min_entries: 0 }],
                ['team_get_cross_project_insights', { workspace_id: 'test-ws', project_number: 999, min_entries: -1 }],
                ['team_get_cross_project_insights', { workspace_id: 'test-ws', project_number: 999, min_entries: 1.5 }],
                ['team_get_cross_project_insights', { workspace_id: 'test-ws', project_number: 999, min_entries: 'abc' }],
                ['team_get_cross_project_insights', { workspace_id: 'test-ws', project_number: 999, limit: 0 }],
                ['team_get_cross_project_insights', { workspace_id: 'test-ws', project_number: 999, limit: 501 }],
                ['team_get_cross_project_insights', { workspace_id: 'test-ws', project_number: 999, start_date: '' }],
                ['team_get_cross_project_insights', { workspace_id: 'test-ws', project_number: 999, start_date: '2026-02-30' }],
                ['team_get_cross_project_insights', { workspace_id: 'test-ws', project_number: 999, start_date: '2026-03-01', end_date: '2026-01-01' }],
                ['team_get_cross_project_insights', { workspace_id: 'test-ws', project_number: 999, query: 'x' }],
                ['team_get_cross_project_insights', { workspace_id: 'test-ws', project_number: 999, unknown_key_xyz: 123 }],
                ['team_get_collaboration_matrix', { workspace_id: '', project_number: 999 }],
                ['team_get_collaboration_matrix', { workspace_id: '   ', project_number: 999 }],
                ['team_get_collaboration_matrix', { workspace_id: 'test-ws' }],
                ['team_get_collaboration_matrix', { workspace_id: '*' }],
                ['team_get_collaboration_matrix', { workspace_id: 'default' }],
                ['team_get_collaboration_matrix', { workspace_id: 'memory-journal-mcp', project_number: 999 }],
                ['team_get_collaboration_matrix', { workspace_id: 'test-ws', project_number: 0 }],
                ['team_get_collaboration_matrix', { workspace_id: 'test-ws', project_number: '01' }],
                ['team_get_collaboration_matrix', { workspace_id: 'test-ws', project_number: 999, period: 'year' }],
                ['team_get_collaboration_matrix', { workspace_id: 'test-ws', project_number: 999, limit: 0 }],
                ['team_get_collaboration_matrix', { workspace_id: 'test-ws', project_number: 999, limit: 101 }],
                ['team_get_collaboration_matrix', { workspace_id: 'test-ws', project_number: 999, limit: 1.5 }],
                ['team_get_collaboration_matrix', { workspace_id: 'test-ws', project_number: 999, limit: 'abc' }],
                ['team_get_collaboration_matrix', { workspace_id: 'test-ws', project_number: 999, query: 'x' }],
                ['team_get_collaboration_matrix', { workspace_id: 'test-ws', project_number: 999, unknown_key_xyz: 123 }],
            ]

            for (const [toolName, args] of invalidCases) {
                const res = expectRecord(
                    await callTool(toolName, args, personalDb, undefined, undefined, config, undefined, teamDb)
                )
                expect(res['success'], `${toolName} ${JSON.stringify(args)}`).toBe(false)
                expect(res['code'], `${toolName} ${JSON.stringify(args)}`).toBe('VALIDATION_ERROR')
            }

            // Valid calls including session_id, string coercions, crossAuthorLinks/impactFactor, and output schemas
            const statsRes = expectRecord(
                await callTool(
                    'team_get_statistics',
                    { workspace_id: 'test-ws', project_number: '999', session_id: 'sess-1', group_by: 'month' },
                    personalDb,
                    undefined,
                    undefined,
                    config,
                    undefined,
                    teamDb
                )
            )
            expect(statsRes['success']).toBe(true)
            expect(TeamStatisticsOutputSchema.safeParse(statsRes).success).toBe(true)

            const insightsRes = expectRecord(
                await callTool(
                    'team_get_cross_project_insights',
                    { workspace_id: 'test-ws', project_number: '999', session_id: 'sess-1', min_entries: '3', limit: '10' },
                    personalDb,
                    undefined,
                    undefined,
                    config,
                    undefined,
                    teamDb
                )
            )
            expect(insightsRes['success']).toBe(true)
            expect(insightsRes['project_count']).toBe(1)
            expect(TeamCrossProjectInsightsOutputSchema.safeParse(insightsRes).success).toBe(true)

            const matrixRes = expectRecord(
                await callTool(
                    'team_get_collaboration_matrix',
                    { workspace_id: 'test-ws', project_number: '999', session_id: 'sess-1', period: 'week', limit: '10' },
                    personalDb,
                    undefined,
                    undefined,
                    config,
                    undefined,
                    teamDb
                )
            )
            expect(matrixRes['success']).toBe(true)
            expect(matrixRes['totalAuthors']).toBe(2)
            expect(Array.isArray(matrixRes['crossAuthorLinks'])).toBe(true)
            expect((matrixRes['crossAuthorLinks'] as unknown[]).length).toBe(2)
            expect((matrixRes['impactFactor'] as unknown[]).length).toBe(2)
            expect(TeamCollaborationMatrixOutputSchema.safeParse(matrixRes).success).toBe(true)

            // Direct tool handler undefined-params defaulting when no registry blocks project resolution
            const bareTools = getTeamAnalyticsTools({ db: personalDb, teamDb })
            for (const tool of bareTools) {
                const res = expectRecord(await tool.handler(undefined))
                expect(res['success'], `${tool.name}(undefined)`).toBe(true)
            }

            // Team resources with seeded alice/bob DB
            const teamResources = getTeamResourceDefinitions()
            const recentResDef = teamResources.find((r) => r.uri === 'memory://team/recent')
            const statsResDef = teamResources.find((r) => r.uri === 'memory://team/statistics')
            expect(recentResDef).toBeDefined()
            expect(statsResDef).toBeDefined()
            const resCtx = {
                db: personalDb,
                teamDb,
                briefingConfig: { defaultWorkspaceId: 'test-ws', defaultProjectNumber: 999 },
            }
            const recentPayload = expectRecord(recentResDef?.handler('memory://team/recent', resCtx))
            const recentData = expectRecord(recentPayload['data'])
            expect(recentData['source']).toBe('team')
            expect(recentData['count']).toBe(3)

            const statsResPayload = expectRecord(statsResDef?.handler('memory://team/statistics', resCtx))
            const statsResData = expectRecord(statsResPayload['data'])
            expect(statsResData['configured']).toBe(true)
            expect(statsResData['source']).toBe('team')
            expect(statsResData['totalEntries']).toBe(3)
            expect(Array.isArray(statsResData['authors'])).toBe(true)

            const collabResPayload = expectRecord(
                teamCollaborationResource.handler('memory://insights/team-collaboration', resCtx)
            )
            const collabData = expectRecord(collabResPayload['data'])
            expect(collabData['success']).toBe(true)
            const nestedMatrix = expectRecord(collabData['matrix'])
            expect(nestedMatrix['totalAuthors']).toBe(2)
            expect((nestedMatrix['crossAuthorLinks'] as unknown[]).length).toBe(2)
        } finally {
            personalDb.close()
            teamDb.close()
            fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
        }
    })
})
