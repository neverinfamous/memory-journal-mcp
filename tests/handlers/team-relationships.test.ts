/**
 * Team Relationship Tool Handler Tests
 *
 * Tests the team relationship tool group: team_link_entries, team_visualize_relationships
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { callTool as _callTool } from '../../src/handlers/tools/index.js'
import { runWithAuthContext } from '../../src/auth/auth-context.js'
import type { AuthenticatedContext } from '../../src/auth/transport-agnostic.js'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import {
    TeamLinkEntriesSchema,
    TeamLinkEntriesSchemaMcp,
} from '../../src/handlers/tools/team/schemas/analytics-vector-schemas.js'
import { missingTeamProjectNumberError } from '../../src/handlers/tools/team/helpers.js'
import { requestContextStorage } from '../../src/utils/request-context.js'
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

describe('Team Relationship Tool Handlers', () => {
    let personalDb: DatabaseAdapter
    let teamDb: DatabaseAdapter
    const personalDbPath = './.test-output/vitest/test-team-relationships-personal.db'
    const teamDbPath = './.test-output/vitest/test-team-relationships-team.db'

    let e1: number, e2: number, e3: number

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

        // Seed entries for linking
        const res1 = (await callTool(
            'team_create_entry',
            { workspace_id: 'default', 
                project_number: 1,
                content: 'Node A',
                tags: ['node-tag'],
            },
            personalDb,
            undefined,
            undefined,
            undefined,
            undefined,
            teamDb
        )) as any
        const res2 = (await callTool(
            'team_create_entry',
            { workspace_id: 'default', 
                project_number: 1,
                content: 'Node B',
                tags: ['node-tag'],
            },
            personalDb,
            undefined,
            undefined,
            undefined,
            undefined,
            teamDb
        )) as any
        const res3 = (await callTool(
            'team_create_entry',
            { workspace_id: 'default', 
                project_number: 1,
                content: 'Node C',
            },
            personalDb,
            undefined,
            undefined,
            undefined,
            undefined,
            teamDb
        )) as any

        console.error('DEBUG RELATIONS', JSON.stringify({ res1, res2, res3 }, null, 2))

        expect(res1.success).toBe(true)
        expect(res2.success).toBe(true)

        e1 = res1.entry.id
        e2 = res2.entry.id
        e3 = res3.entry.id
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

    describe('team_link_entries', () => {
        it('should link two team entries', async () => {
            const result = (await callTool(
                'team_link_entries',
                {
                    project_number: 1,
                    from_entry_id: e1,
                    to_entry_id: e2,
                    relationship_type: 'blocked_by',
                    description: 'A depends on B',
                },
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb
            )) as any

            expect(result.success).toBe(true)
            expect(result.relationship.fromEntryId).toBe(e1)
            expect(result.relationship.toEntryId).toBe(e2)
            expect(result.relationship.relationshipType).toBe('blocked_by')
            expect(result.message).toContain('Linked entries')
            expect(result.duplicate).toBeUndefined()
        })

        it('should detect duplicate relationships', async () => {
            const result = (await callTool(
                'team_link_entries',
                {
                    project_number: 1,
                    from_entry_id: e1,
                    to_entry_id: e2,
                    relationship_type: 'blocked_by',
                },
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb
            )) as any

            expect(result.success).toBe(true)
            expect(result.duplicate).toBe(true)
            expect(result.message).toContain('already exists')
        })

        it('should return error if from_entry_id is not found', async () => {
            const result = (await callTool(
                'team_link_entries',
                {
                    project_number: 1,
                    from_entry_id: 999,
                    to_entry_id: e2,
                    relationship_type: 'references',
                },
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb
            )) as any

            expect(result.success).toBe(false)
            expect(result.error).toContain('Team entry 999 not found')
        })

        it('should return error if to_entry_id is not found', async () => {
            const result = (await callTool(
                'team_link_entries',
                {
                    project_number: 1,
                    from_entry_id: e1,
                    to_entry_id: 999,
                    relationship_type: 'references',
                },
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb
            )) as any

            expect(result.success).toBe(false)
            expect(result.error).toContain('Team entry 999 not found')
        })

        it('should return error if team DB is not configured', async () => {
            const result = (await callTool(
                'team_link_entries',
                {
                    project_number: 1,
                    from_entry_id: e1,
                    to_entry_id: e2,
                    relationship_type: 'references',
                },
                personalDb
            )) as any

            expect(result.success).toBe(false)
            expect(result.error).toContain('Team database not configured')
        })
    })

    describe('team_visualize_relationships', () => {
        beforeAll(async () => {
            await callTool(
                'team_link_entries',
                {
                    project_number: 1,
                    from_entry_id: e2,
                    to_entry_id: e3,
                    relationship_type: 'caused',
                },
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb
            )
        })

        it('should visualize relationships from entry ID with depth', async () => {
            const result = (await callTool(
                'team_visualize_relationships',
                {
                    project_number: 1,
                    entry_id: e1,
                    depth: 2,
                },
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb
            )) as any

            expect(result.success).toBe(true)
            expect(result.mermaid).toContain('graph LR')
            expect(result.mermaid).toContain('blocked_by')
            expect(result.mermaid).toContain('caused')
            expect(result.nodeCount).toBe(3) // A, B, C
            expect(result.edgeCount).toBe(2)
        })

        it('should visualize relationships by tag', async () => {
            const result = (await callTool(
                'team_visualize_relationships',
                {
                    project_number: 1,
                    tag: 'node-tag',
                },
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb
            )) as any

            expect(result.success).toBe(true)
            expect(result.mermaid).toContain('graph LR')
            expect(result.mermaid).toContain('blocked_by')
            // Node C does not have 'node-tag', but A and B do, and A->B.
            // But A, B have relations to each other.
            expect(result.nodeCount).toBeGreaterThanOrEqual(2)
            expect(result.edgeCount).toBeGreaterThanOrEqual(1)
        })

        it('should visualize recent relationships (default)', async () => {
            const result = (await callTool(
                'team_visualize_relationships',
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
            expect(result.mermaid).toContain('graph LR')
            expect(result.nodeCount).toBeGreaterThan(0)
        })

        it('should return empty graph if no entries match', async () => {
            const result = (await callTool(
                'team_visualize_relationships',
                {
                    project_number: 1,
                    tag: 'nonexistent-tag',
                },
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb
            )) as any

            expect(result.success).toBe(true)
            expect(result.mermaid).toContain('No entries found')
            expect(result.nodeCount).toBe(0)
            expect(result.edgeCount).toBe(0)
        })

        it('should return error if team DB is not configured', async () => {
            const result = (await callTool(
                'team_visualize_relationships',
                {
                    project_number: 1,
                },
                personalDb
            )) as any

            expect(result.success).toBe(false)
            expect(result.error).toContain('Team database not configured')
        })

        it('should normalize team mermaid node labels with extractPreview (CMS-04 headings, markers, path redaction)', async () => {
            const pathEntry = teamDb.createEntry({
                content: '## Accomplished\n- **Fixed** bug in C:\\Users\\alice\\Desktop\\secret\\app.ts',
                projectNumber: 1,
                entryType: 'technical_note',
            })
            const result = (await callTool(
                'team_visualize_relationships',
                {
                    project_number: 1,
                    entry_id: pathEntry.id,
                },
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb
            )) as { success: boolean; mermaid?: string; nodes?: { id: number; label: string }[] }

            expect(result.success).toBe(true)
            const node = result.nodes?.find((n) => n.id === pathEntry.id)
            expect(node?.label).toBeDefined()
            expect(node?.label).not.toContain('## Accomplished')
            expect(node?.label).not.toContain('alice')
            expect(node?.label).toContain('Fixed bug')
            expect(result.mermaid).not.toContain('alice')
        })

        it('should reject blank/control tag and blank workspace_id in team_visualize_relationships', async () => {
            for (const badTag of ['', '   ', 'bad\ntag', 'a'.repeat(101)]) {
                const res = await callTool(
                    'team_visualize_relationships',
                    { workspace_id: 'default', project_number: 1, tag: badTag },
                    personalDb,
                    undefined,
                    undefined,
                    undefined,
                    undefined,
                    teamDb
                )
                expect(res).toMatchObject({ success: false, code: 'VALIDATION_ERROR' })
            }

            const blankWs = await callTool(
                'team_visualize_relationships',
                { workspace_id: '   ', project_number: 1 },
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb
            )
            expect(blankWs).toMatchObject({ success: false, code: 'VALIDATION_ERROR' })

            const paddedTag = await callTool(
                'team_visualize_relationships',
                { workspace_id: 'default', project_number: 1, tag: '  node-tag  ' },
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb
            )
            expect(paddedTag).toMatchObject({ success: true })
        })

        it('should reject blank workspace_id in team_link_entries and coerce string IDs when agentHealing is false', async () => {
            const blankWs = await callTool(
                'team_link_entries',
                { workspace_id: '   ', project_number: 1, from_entry_id: e1, to_entry_id: e2 },
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb
            )
            expect(blankWs).toMatchObject({ success: false, code: 'VALIDATION_ERROR' })

            const emptyWs = await callTool(
                'team_link_entries',
                { workspace_id: '', project_number: 1, from_entry_id: e1, to_entry_id: e2 },
                personalDb,
                undefined,
                undefined,
                undefined,
                undefined,
                teamDb
            )
            expect(emptyWs).toMatchObject({ success: false, code: 'VALIDATION_ERROR' })

            const coerced = requestContextStorage.run({ agentHealing: false }, () =>
                TeamLinkEntriesSchema.safeParse({
                    workspace_id: 'default',
                    project_number: '1',
                    from_entry_id: String(e1),
                    to_entry_id: String(e2),
                })
            )
            expect(coerced.success).toBe(true)
            if (coerced.success) {
                expect(coerced.data.from_entry_id).toBe(e1)
                expect(coerced.data.to_entry_id).toBe(e2)
                expect(coerced.data.project_number).toBe(1)
            }
        })

        it('describes all TeamLinkEntriesSchemaMcp fields and avoids premature relationship_type default', () => {
            assertAllMcpFieldsDescribed(TeamLinkEntriesSchemaMcp)
            const parsed = TeamLinkEntriesSchemaMcp.parse({ from_entry_id: 1, to_entry_id: 2 })
            expect(parsed.relationship_type).toBeUndefined()
        })

        it('missingTeamProjectNumberError suggestion states explicit project_number requirement without rejecting wildcard unconditionally', () => {
            const err = missingTeamProjectNumberError()
            expect(err.code).toBe('VALIDATION_ERROR')
            expect(err.suggestion).toContain('requires an explicit project_number')
            expect(err.suggestion).not.toContain("rejects workspace_id: '*'")
        })
    })
})
