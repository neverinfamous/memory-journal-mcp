/**
 * Team Vector Tool Handler Tests
 *
 * Tests the team vector tool group: team_semantic_search, team_get_vector_index_stats, team_rebuild_vector_index, team_add_to_vector_index
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { callTool as _callTool } from '../../src/handlers/tools/index.js'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { VectorSearchManager } from '../../src/vector/vector-search-manager/index.js'
import { runWithAuthContext } from '../../src/auth/auth-context.js'
import type { AuthenticatedContext } from '../../src/auth/transport-agnostic.js'
import { isRecord } from '../../src/utils/type-guards.js'
import {
    TeamAddToVectorIndexSchema,
    TeamAddToVectorIndexSchemaMcp,
    TeamSemanticSearchSchema,
    TeamSemanticSearchSchemaMcp,
} from '../../src/handlers/tools/team/schemas.js'
import {
    TeamGetVectorIndexStatsSchema,
    TeamGetVectorIndexStatsSchemaMcp,
    TeamRebuildVectorIndexSchemaMcp,
} from '../../src/handlers/tools/team/vector-tools.js'
import { TeamRebuildVectorIndexSchema } from '../../src/handlers/tools/team/vector-helpers.js'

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
                    defaultProjectNumber: 1,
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

describe('Team Vector Tool Handlers', () => {
    let personalDb: DatabaseAdapter
    let teamDb: DatabaseAdapter
    let vectorManager: VectorSearchManager
    const personalDbPath = './.test-output/vitest/test-team-vector-personal.db'
    const teamDbPath = './.test-output/vitest/test-team-vector-team.db'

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

        // Mock vector manager
        vectorManager = {
            search: async (query: string, _limit: number, _threshold: number) => {
                if (query === 'empty') return []
                return [{ entryId: 1, score: 0.8 }]
            },
            getStats: () => ({ itemCount: 10, modelName: 'test-model', dimensions: 384 }),
            rebuildIndex: async () => ({ success: true, indexed: 10, failed: 0, firstError: null, partial: false, errors: [] }),
            addEntry: async (id: number) => ({
                success: id !== 999,
                error: id === 999 ? 'Failed' : undefined,
            }),
            initialize: async () => {},
            deleteEntry: async () => {},
            close: async () => {},
        } as unknown as VectorSearchManager

        // Create the entry that the mock returns
        await callTool(
            'team_create_entry',
            { workspace_id: 'default', 
                project_number: 1,
                content: 'Vector matched',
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
            const fs = require('node:fs')
            if (fs.existsSync(personalDbPath)) fs.unlinkSync(personalDbPath)
            if (fs.existsSync(teamDbPath)) fs.unlinkSync(teamDbPath)
        } catch {
            // Ignore cleanup errors
        }
    })

    // Helper to get tools
    const callTeamTool = async (name: string, args: any) =>
        callTool(
            name,
            args,
            personalDb,
            undefined,
            undefined,
            undefined,
            undefined,
            teamDb,
            vectorManager
        )

    describe('team_semantic_search', () => {
        it('should return semantic search results', async () => {
            const result = (await callTeamTool('team_semantic_search', {
                project_number: 1,
                query: 'test',
            })) as any

            expect(result.query).toBe('test')
            expect(result.count).toBeGreaterThan(0)
            expect(result.entries[0].similarity).toBe(0.8)
            expect(result.entries[0].content).toContain('Vector matched')
        })

        it('should return project-scoped semantic search results when project_number is omitted', async () => {
            const result = (await callTeamTool('team_semantic_search', {
                query: 'test',
            })) as any

            expect(result.query).toBe('test')
            expect(result.count).toBeGreaterThan(0)
            expect(result.entries[0].projectNumber).toBe(1)
        })

        it('should filter out archived entries by default and include them when include_archived is true', async () => {
            teamDb.updateEntry(1, { isArchived: true })
            try {
                const excluded = (await callTeamTool('team_semantic_search', {
                    project_number: 1,
                    query: 'test',
                    include_archived: false,
                })) as any
                expect(excluded.count).toBe(0)

                const included = (await callTeamTool('team_semantic_search', {
                    project_number: 1,
                    query: 'test',
                    include_archived: true,
                })) as any
                expect(included.count).toBeGreaterThan(0)
            } finally {
                teamDb.updateEntry(1, { isArchived: false })
            }
        })

        it('should handle hints on empty results', async () => {
            const result = (await callTeamTool('team_semantic_search', {
                project_number: 1,
                query: 'empty',
            })) as any

            expect(result.count).toBe(0)
            expect(result.hint).toContain('No entries matched')
        })

        it('should require vector manager', async () => {
            const result = (await callTool(
                'team_semantic_search',
                {
                    project_number: 1,
                    query: 'test',
                },
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb
            )) as any
            expect(result.success).toBe(false)
            expect(result.error).toContain('Team vector search not available')
        })

        it('should require team DB', async () => {
            const result = (await callTool(
                'team_semantic_search',
                {
                    project_number: 1,
                    query: 'test',
                },
                personalDb
            )) as any
            expect(result.error).toContain('Team database not configured')
        })
    })

    describe('team_get_vector_index_stats', () => {
        it('should return vector stats', async () => {
            const result = (await callTeamTool('team_get_vector_index_stats', {})) as any

            expect(result.available).toBe(true)
            expect(result.itemCount).toBe(10)
        })

        it('should require vector manager', async () => {
            const result = (await callTool(
                'team_get_vector_index_stats',
                {},
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb
            )) as any
            expect(result.success).toBe(false)
            expect(result.available).toBe(false)
            expect(result.code).toBe('CONFIGURATION_ERROR')
            expect(result.category).toBe('configuration')
            expect(result.error).toContain('Team vector search not available')
        })
    })

    describe('team_rebuild_vector_index', () => {
        it('should rebuild index', async () => {
            const result = (await callTeamTool('team_rebuild_vector_index', {})) as any

            expect(result.success).toBe(true)
            expect(result.entriesIndexed).toBe(10)
        })

        it('should require vector manager', async () => {
            const result = (await callTool(
                'team_rebuild_vector_index',
                {},
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb
            )) as any
            expect(result.success).toBe(false)
            expect(result.error).toContain('Team vector search not available')
        })

        it('should require admin role when Team RBAC is active', async () => {
            teamDb.addTeamMember('admin-bootstrap', 'admin')
            teamDb.addTeamMember('test-user', 'member')
            try {
                const result = (await callTool(
                    'team_rebuild_vector_index',
                    {},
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
                    vectorManager
                )) as any
                expect(result.success).toBe(false)
                expect(result.error).toContain("required 'admin' role")
            } finally {
                teamDb.removeTeamMember('test-user')
                teamDb.removeTeamMember('admin-bootstrap')
            }
        })
    })

    describe('team_add_to_vector_index', () => {
        it('should add entry to index', async () => {
            const result = (await callTeamTool('team_add_to_vector_index', {
                project_number: 1,
                entry_id: 1,
            })) as any

            expect(result.success).toBe(true)
            expect(result.entryId).toBe(1)
        })

        it('should handle failure', async () => {
            // we mocked entry 999 to fail returning an error, but it first checks DB.
            // Let's create entry 999 manually. Wait, sqlite auto-increments. Let's just create a new entry and check.
            const result = (await callTeamTool('team_add_to_vector_index', {
                project_number: 1,
                entry_id: 9999,
            })) as any

            expect(result.success).toBe(false)
            expect(result.error).toContain('not found') // DB lookup fails first
        })

        it('should require vector manager', async () => {
            const result = (await callTool(
                'team_add_to_vector_index',
                {
                    project_number: 1,
                    entry_id: 1,
                },
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb
            )) as any
            expect(result.success).toBe(false)
            expect(result.error).toContain('Team vector search not available')
        })
    })

    describe('strict schema, .describe(), and boundary validation', () => {
        it('enforces .describe() coverage across all team vector MCP schemas and rejects blank workspace_id', () => {
            assertAllFieldsDescribed(TeamSemanticSearchSchemaMcp)
            assertAllFieldsDescribed(TeamGetVectorIndexStatsSchemaMcp)
            assertAllFieldsDescribed(TeamRebuildVectorIndexSchemaMcp)
            assertAllFieldsDescribed(TeamAddToVectorIndexSchemaMcp)

            expect(
                TeamSemanticSearchSchema.safeParse({ query: 'perf', workspace_id: '   ' }).success
            ).toBe(false)
            expect(
                TeamGetVectorIndexStatsSchema.safeParse({ workspace_id: '   ' }).success
            ).toBe(false)
            expect(
                TeamRebuildVectorIndexSchema.safeParse({ workspace_id: '   ' }).success
            ).toBe(false)
            expect(
                TeamAddToVectorIndexSchema.safeParse({ entry_id: 1, workspace_id: '   ' }).success
            ).toBe(false)
        })

        it('fails closed on blank workspace_id, bounds, and unknown keys across all 4 team vector handlers', async () => {
            const invalidCases: Array<[string, Record<string, unknown> | undefined]> = [
                ['team_get_vector_index_stats', { workspace_id: '' }],
                ['team_get_vector_index_stats', { workspace_id: '   ' }],
                ['team_get_vector_index_stats', { project_number: 0 }],
                ['team_get_vector_index_stats', { project_number: '01' }],
                ['team_get_vector_index_stats', { project_number: 'abc' }],
                ['team_get_vector_index_stats', { unknown_key_xyz: 123 }],
                ['team_rebuild_vector_index', { workspace_id: '' }],
                ['team_rebuild_vector_index', { workspace_id: '   ' }],
                ['team_rebuild_vector_index', { project_number: 0 }],
                ['team_rebuild_vector_index', { project_number: '01' }],
                ['team_rebuild_vector_index', { project_number: 'abc' }],
                ['team_rebuild_vector_index', { unknown_key_xyz: 123 }],
                ['team_semantic_search', undefined],
                ['team_semantic_search', {}],
                ['team_semantic_search', { project_number: 1, workspace_id: '', query: 'test' }],
                ['team_semantic_search', { project_number: 1, workspace_id: '   ', query: 'test' }],
                ['team_semantic_search', { project_number: 1, query: '   ' }],
                ['team_semantic_search', { project_number: 1, query: 'a'.repeat(501) }],
                ['team_semantic_search', { project_number: 1, query: 'test', q: 'conflict' }],
                ['team_semantic_search', { project_number: 1, query: 'test', tags: ['a'.repeat(101)] }],
                [
                    'team_semantic_search',
                    { project_number: 1, query: 'test', exclude_tags: Array(101).fill('a') },
                ],
                ['team_semantic_search', { project_number: 1, query: 'test', limit: 0 }],
                ['team_semantic_search', { project_number: 1, query: 'test', limit: 501 }],
                [
                    'team_semantic_search',
                    { project_number: 1, query: 'test', similarity_threshold: -0.1 },
                ],
                [
                    'team_semantic_search',
                    { project_number: 1, query: 'test', similarity_threshold: 1.5 },
                ],
                ['team_semantic_search', { project_number: 1, entry_id: 0 }],
                ['team_semantic_search', { project_number: 0, query: 'test' }],
                ['team_semantic_search', { project_number: 1, query: 'test', start_date: '2026-02-30' }],
                [
                    'team_semantic_search',
                    {
                        project_number: 1,
                        query: 'test',
                        start_date: '2026-12-31',
                        end_date: '2026-01-01',
                    },
                ],
                ['team_semantic_search', { project_number: 1, query: 'test', unknown_key_xyz: 123 }],
                ['team_add_to_vector_index', undefined],
                ['team_add_to_vector_index', {}],
                ['team_add_to_vector_index', { project_number: 1, entry_id: 0 }],
                ['team_add_to_vector_index', { project_number: 1, entry_id: 'abc' }],
                ['team_add_to_vector_index', { project_number: 1, entry_id: 1, workspace_id: '' }],
                ['team_add_to_vector_index', { project_number: 1, entry_id: 1, workspace_id: '   ' }],
                ['team_add_to_vector_index', { project_number: 1, entry_id: 1, workspace_id: '*' }],
                ['team_add_to_vector_index', { project_number: 0, entry_id: 1 }],
                ['team_add_to_vector_index', { project_number: 1, entry_id: 1, unknown_key_xyz: 123 }],
            ]

            for (const [toolName, args] of invalidCases) {
                const res = await callTeamTool(toolName, args)
                const payload = isRecord(res) ? res : {}
                expect(payload['success'], `${toolName} ${JSON.stringify(args)}`).toBe(false)
                expect(payload['code'], `${toolName} ${JSON.stringify(args)}`).toBe('VALIDATION_ERROR')
            }

            const scopedStats = await callTeamTool('team_get_vector_index_stats', {
                workspace_id: 'default',
                project_number: '1',
                session_id: 'sess-1',
            })
            expect(isRecord(scopedStats) ? scopedStats['scopeNote'] : undefined).toBe(
                'Database-wide team vector index statistics'
            )

            const undefRebuild = await callTeamTool('team_rebuild_vector_index', undefined)
            expect(isRecord(undefRebuild) ? undefRebuild['success'] : undefined).toBe(true)

            const suppressedHint = await callTeamTool('team_semantic_search', {
                project_number: 1,
                query: 'empty',
                hint_on_empty: false,
            })
            expect(isRecord(suppressedHint) ? suppressedHint['hint'] : undefined).toBeUndefined()
        })
    })
})
