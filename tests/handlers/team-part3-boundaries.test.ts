import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { callTool } from '../../src/handlers/tools/index.js'
import { getTeamTools } from '../../src/handlers/tools/team/index.js'
import {
    TeamUpdateEntrySchema,
    TeamUpdateEntrySchemaMcp,
    TeamVisualizeRelationshipsSchemaMcp,
} from '../../src/handlers/tools/team/schemas.js'
import type { ToolHandlerConfig } from '../../src/types/index.js'
import { ServerRuntime } from '../../src/utils/maintenance-lock.js'
import { requestContextStorage } from '../../src/utils/request-context.js'
import { isRecord } from '../../src/utils/type-guards.js'

function readRec(value: unknown): Record<string, unknown> {
    return isRecord(value) ? value : {}
}

function assertAllFieldsDescribed(schema: unknown, label: string): void {
    const target =
        isRecord(schema) && 'out' in schema && isRecord(schema['out']) ? schema['out'] : schema
    if (!isRecord(target) || !isRecord(target['shape'])) {
        throw new Error(`Expected ZodObject or ZodPipe wrapping ZodObject with shape for ${label}`)
    }
    for (const [key, field] of Object.entries(target['shape'])) {
        const description =
            isRecord(field) && typeof field['description'] === 'string'
                ? field['description']
                : undefined
        expect(description, `Missing .describe() on ${label}.${key}`).toBeDefined()
        expect((description ?? '').trim().length, `Blank .describe() on ${label}.${key}`).toBeGreaterThan(0)
    }
}

describe('Team Part 3 Suite 11 Schema & Handler Boundaries', () => {
    let workDir: string
    let personalDb: DatabaseAdapter
    let teamDb: DatabaseAdapter
    let config: ToolHandlerConfig

    beforeEach(async () => {
        workDir = path.join(os.tmpdir(), `mj-team-part3-${crypto.randomUUID()}`)
        fs.mkdirSync(workDir, { recursive: true })
        personalDb = new DatabaseAdapter(path.join(workDir, 'personal.db'))
        await personalDb.initialize()
        teamDb = new DatabaseAdapter(path.join(workDir, 'team.db'))
        await teamDb.initialize()
        teamDb.applyTeamSchema()
        config = {
            defaultWorkspaceId: 'test-ws',
            projectRegistry: {
                'test-ws': { path: workDir, project_number: 999 },
            },
            runtime: new ServerRuntime(),
        }
    })

    afterEach(() => {
        personalDb.close()
        teamDb.close()
        fs.rmSync(workDir, { recursive: true, force: true })
    })

    it('describes all Team Part 3 MCP schemas and removes premature TeamVisualizeRelationshipsSchemaMcp.depth default', () => {
        const tools = getTeamTools({ db: personalDb, teamDb, config })
        const scopedToolNames = [
            'team_add_to_vector_index',
            'team_batch_update_entries',
            'team_export_entries',
            'team_get_entry_by_id',
            'team_get_vector_index_stats',
            'team_list_author_aliases',
            'team_list_tags',
            'team_remove_member',
            'team_search_by_date_range',
            'team_visualize_relationships',
            'team_semantic_search',
            'team_get_cross_project_insights',
            'team_update_entry',
        ]
        for (const name of scopedToolNames) {
            const tool = tools.find((t) => t.name === name)
            expect(tool, `Expected tool ${name}`).toBeDefined()
            if (tool) {
                assertAllFieldsDescribed(tool.inputSchema, name)
            }
        }
        assertAllFieldsDescribed(TeamUpdateEntrySchemaMcp, 'TeamUpdateEntrySchemaMcp')

        const parsed = TeamVisualizeRelationshipsSchemaMcp.parse({})
        expect(parsed.depth).toBeUndefined()
    })

    it('handles undefined params, clamps limit > 500, and validates bounds/tags on team_visualize_relationships', async () => {
        teamDb.createEntry({
            entryType: 'technical_note',
            content: 'Seeded team visualization entry',
            tags: ['architecture'],
            isPersonal: false,
            workspaceId: 'test-ws',
            projectNumber: 999,
            author: 'alice',
        })

        const tools = getTeamTools({ db: personalDb, teamDb, config })
        const vizTool = tools.find((t) => t.name === 'team_visualize_relationships')
        expect(vizTool).toBeDefined()
        if (vizTool) {
            const undefRes = readRec(await vizTool.handler(undefined))
            expect(undefRes['success']).toBe(true)
            expect(undefRes['nodeCount']).toBe(1)
        }

        const clamped = readRec(
            await callTool(
                'team_visualize_relationships',
                { workspace_id: 'test-ws', project_number: 999, limit: 501 },
                personalDb,
                undefined,
                undefined,
                config,
                undefined,
                teamDb
            )
        )
        expect(clamped['success']).toBe(true)
        expect(clamped['nodeCount']).toBe(1)

        const invalidCases: Array<Record<string, unknown>> = [
            { workspace_id: 'test-ws', project_number: 999, limit: 0 },
            { workspace_id: 'test-ws', project_number: 999, depth: 0 },
            { workspace_id: 'test-ws', project_number: 999, depth: 6 },
            { workspace_id: 'test-ws', project_number: 999, entry_id: 0 },
            { workspace_id: 'test-ws', project_number: 999, entry_id: 'abc' },
            { workspace_id: 'test-ws', project_number: 999, tag: '' },
            { workspace_id: 'test-ws', project_number: 999, tag: '   ' },
            { workspace_id: 'test-ws', project_number: 999, tag: 'bad\u0001tag' },
            { workspace_id: '   ', project_number: 999 },
            { workspace_id: 'test-ws', project_number: 999, unknown_key_xyz: 123 },
        ]
        for (const args of invalidCases) {
            const res = readRec(
                await requestContextStorage.run({ agentHealing: false }, async () =>
                    callTool(
                        'team_visualize_relationships',
                        args,
                        personalDb,
                        undefined,
                        undefined,
                        config,
                        undefined,
                        teamDb
                    )
                )
            )
            expect(res['success'], `Expected failure for ${JSON.stringify(args)}`).toBe(false)
            expect(res['code'], `Expected VALIDATION_ERROR for ${JSON.stringify(args)}`).toBe(
                'VALIDATION_ERROR'
            )
        }
    })

    it('rejects blank and control-char tags/exclude_tags in team_semantic_search', async () => {
        const invalidTagCases: Array<Record<string, unknown>> = [
            { workspace_id: 'test-ws', project_number: 999, query: 'arch', tags: [''] },
            { workspace_id: 'test-ws', project_number: 999, query: 'arch', tags: ['   '] },
            { workspace_id: 'test-ws', project_number: 999, query: 'arch', tags: ['bad\u0001tag'] },
            { workspace_id: 'test-ws', project_number: 999, query: 'arch', exclude_tags: [''] },
            { workspace_id: 'test-ws', project_number: 999, query: 'arch', exclude_tags: ['   '] },
            {
                workspace_id: 'test-ws',
                project_number: 999,
                query: 'arch',
                exclude_tags: ['bad\u0001tag'],
            },
        ]
        for (const args of invalidTagCases) {
            const res = readRec(
                await callTool(
                    'team_semantic_search',
                    args,
                    personalDb,
                    undefined,
                    undefined,
                    config,
                    undefined,
                    teamDb
                )
            )
            expect(res['success'], `Expected failure for ${JSON.stringify(args)}`).toBe(false)
            expect(res['code'], `Expected VALIDATION_ERROR for ${JSON.stringify(args)}`).toBe(
                'VALIDATION_ERROR'
            )
        }
    })

    it('supports session_id: null on team_update_entry / team_batch_update_entries and validates batch bounds', async () => {
        const createdRes = readRec(
            await callTool(
                'team_create_entry',
                {
                    workspace_id: 'test-ws',
                    project_number: 999,
                    content: 'Initial team entry for batch update',
                    tags: ['team-shared'],
                    session_id: 'sess-initial',
                },
                personalDb,
                undefined,
                undefined,
                config,
                undefined,
                teamDb
            )
        )
        expect(createdRes['success']).toBe(true)
        const createdId = Number(readRec(createdRes['entry'])['id'])

        expect(
            TeamUpdateEntrySchemaMcp.safeParse({
                workspace_id: 'test-ws',
                entry_id: createdId,
                session_id: null,
            }).success
        ).toBe(true)
        expect(
            TeamUpdateEntrySchema.safeParse({
                workspace_id: 'test-ws',
                entry_id: createdId,
                session_id: null,
            }).success
        ).toBe(true)

        const clearedSession = readRec(
            await callTool(
                'team_update_entry',
                { workspace_id: 'test-ws', entry_id: createdId, session_id: null },
                personalDb,
                undefined,
                undefined,
                config,
                undefined,
                teamDb
            )
        )
        expect(clearedSession['success']).toBe(true)
        expect(readRec(clearedSession['entry'])['sessionId']).toBeNull()

        const batchUpdated = readRec(
            await callTool(
                'team_batch_update_entries',
                {
                    workspace_id: 'test-ws',
                    project_number: 999,
                    updates: [
                        {
                            entry_id: createdId,
                            content: 'Batch updated with session_id null',
                            session_id: null,
                        },
                    ],
                },
                personalDb,
                undefined,
                undefined,
                config,
                undefined,
                teamDb
            )
        )
        expect(batchUpdated['success']).toBe(true)

        const overLimitUpdates = Array.from({ length: 51 }, (_, i) => ({
            entry_id: i + 1,
            content: `Item ${String(i)}`,
        }))
        const invalidBatchCases: Array<Record<string, unknown>> = [
            { workspace_id: 'test-ws', project_number: 999, updates: [] },
            { workspace_id: 'test-ws', project_number: 999, updates: overLimitUpdates },
            {
                workspace_id: 'test-ws',
                project_number: 999,
                updates: [{ entry_id: createdId, content: '   ' }],
            },
            {
                workspace_id: 'test-ws',
                project_number: 999,
                updates: [{ entry_id: createdId, tags: ['   '] }],
            },
            {
                workspace_id: 'test-ws',
                project_number: 999,
                updates: [{ entry_id: createdId, tags: ['bad\u0001tag'] }],
            },
            {
                workspace_id: '   ',
                project_number: 999,
                updates: [{ entry_id: createdId, content: 'x' }],
            },
            {
                workspace_id: 'test-ws',
                project_number: 999,
                updates: [{ entry_id: createdId, content: 'x' }],
                unknown_key_xyz: 123,
            },
        ]
        for (const args of invalidBatchCases) {
            const res = readRec(
                await callTool(
                    'team_batch_update_entries',
                    args,
                    personalDb,
                    undefined,
                    undefined,
                    config,
                    undefined,
                    teamDb
                )
            )
            expect(res['success'], `Expected failure for ${JSON.stringify(args)}`).toBe(false)
            expect(res['code'], `Expected VALIDATION_ERROR for ${JSON.stringify(args)}`).toBe(
                'VALIDATION_ERROR'
            )
        }

        const staleConflict = readRec(
            await callTool(
                'team_batch_update_entries',
                {
                    workspace_id: 'test-ws',
                    project_number: 999,
                    updates: [{ entry_id: createdId, content: 'Stale', expected_version: 99 }],
                },
                personalDb,
                undefined,
                undefined,
                config,
                undefined,
                teamDb
            )
        )
        expect(staleConflict['success']).toBe(false)
        expect(staleConflict['code']).toBe('AGGREGATE_ERROR')
    })

    it('returns structured CONFIGURATION_ERROR across Team Part 3 tools when teamDb or teamVectorManager is unavailable', async () => {
        const missingDbCases: Array<[string, Record<string, unknown>]> = [
            ['team_get_vector_index_stats', {}],
            ['team_list_author_aliases', {}],
            ['team_batch_update_entries', { workspace_id: 'test-ws', project_number: 999, updates: [{ entry_id: 1, content: 'x' }] }],
        ]
        for (const [toolName, args] of missingDbCases) {
            const res = readRec(
                await callTool(toolName, args, personalDb, undefined, undefined, config)
            )
            expect(res['success'], `${toolName} missing teamDb`).toBe(false)
            expect(res['code'], `${toolName} missing teamDb code`).toBe('CONFIGURATION_ERROR')
            expect(res['category'], `${toolName} missing teamDb category`).toBe('configuration')
            if (toolName === 'team_get_vector_index_stats') {
                expect(res['available']).toBe(false)
            }
        }

        const missingVectorRes = readRec(
            await callTool(
                'team_get_vector_index_stats',
                {},
                personalDb,
                undefined,
                undefined,
                config,
                undefined,
                teamDb
            )
        )
        expect(missingVectorRes['success']).toBe(false)
        expect(missingVectorRes['available']).toBe(false)
        expect(missingVectorRes['code']).toBe('CONFIGURATION_ERROR')
        expect(missingVectorRes['category']).toBe('configuration')
    })
})
