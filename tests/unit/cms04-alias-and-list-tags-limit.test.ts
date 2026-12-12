import { describe, it, expect, vi } from 'vitest'
import { GetEntryByIdSchema, GetEntryByIdSchemaMcp, ListTagsSchema } from '../../src/handlers/tools/core/schemas.js'
import { TeamGetEntryByIdSchema, TeamGetEntryByIdSchemaMcp } from '../../src/handlers/tools/team/schemas/core-search-schemas.js'
import { getCoreTools } from '../../src/handlers/tools/core/tools.js'
import { getTeamCoreTools } from '../../src/handlers/tools/team/core-tools.js'
import { applyArgInterceptions } from '../../src/codemode/param-normalizer.js'
import { isCleanCanonicalGenericRecord } from '../../src/codemode/normalizers/generic-interceptions-fastpath.js'
import { normalizeAutoRouteArg } from '../../src/codemode/api/journal-auto-route-helpers.js'
import { assignScopedOpExtraFields } from '../../src/handlers/tools/codemode/json-entry-scope.js'
import { healIncludeRelationshipsField } from '../../src/handlers/tools/schemas/hallucination-healer-fields.js'
import { requestContextStorage } from '../../src/utils/request-context.js'
import type { IDatabaseAdapter } from '../../src/database/core/interfaces.js'
import type { ToolContext } from '../../src/types/index.js'

describe('CMS-04 Prevent-First Healing: include_relations aliases & list_tags limit', () => {
    describe('include_relations / camelCase alias healing', () => {
        it('promotes include_relations, includeRelations, and includeRelationships in GetEntryByIdSchema', () => {
            expect(GetEntryByIdSchema.parse({ entry_id: 42, include_relations: false }).include_relationships).toBe(false)
            expect(GetEntryByIdSchema.parse({ entry_id: 42, includeRelations: false }).include_relationships).toBe(false)
            expect(GetEntryByIdSchema.parse({ entry_id: 42, includeRelationships: true }).include_relationships).toBe(true)
        })

        it('strips equal duplicate alias and fails closed on conflicting canonical + alias in GetEntryByIdSchema', () => {
            expect(
                GetEntryByIdSchema.parse({
                    entry_id: 42,
                    include_relationships: false,
                    include_relations: false,
                }).include_relationships
            ).toBe(false)

            expect(() =>
                GetEntryByIdSchema.parse({
                    entry_id: 42,
                    include_relationships: true,
                    include_relations: false,
                })
            ).toThrow()

            expect(() =>
                GetEntryByIdSchema.parse({
                    entry_id: 42,
                    include_relations: 'yes',
                })
            ).toThrow()
        })

        it('respects agentHealing: false in GetEntryByIdSchema and TeamGetEntryByIdSchema', () => {
            requestContextStorage.run({ agentHealing: false }, () => {
                expect(() =>
                    GetEntryByIdSchema.parse({ entry_id: 42, include_relations: true })
                ).toThrow()
                expect(() =>
                    TeamGetEntryByIdSchema.parse({ entry_id: 42, include_relations: true })
                ).toThrow()
            })
        })

        it('promotes and fails closed on conflict in TeamGetEntryByIdSchema', () => {
            expect(
                TeamGetEntryByIdSchema.parse({ entry_id: 7, include_relations: false }).include_relationships
            ).toBe(false)
            expect(() =>
                TeamGetEntryByIdSchema.parse({
                    entry_id: 7,
                    include_relationships: true,
                    include_relations: false,
                })
            ).toThrow()
        })

        it('bypasses fastpath and normalizes include_relations in Code Mode applyArgInterceptions', () => {
            expect(isCleanCanonicalGenericRecord({ entry_id: 1, include_relations: true }, 'get_entry_by_id')).toBe(false)

            const res = applyArgInterceptions('get_entry_by_id', [{ entry_id: 1, include_relations: false }])
            expect('error' in res).toBe(false)
            if (!('error' in res)) {
                expect(res.args[0]).toEqual({ entry_id: 1, include_relationships: false })
            }

            const conflict = applyArgInterceptions('get_entry_by_id', [
                { entry_id: 1, include_relationships: true, include_relations: false },
            ])
            expect('error' in conflict).toBe(false)
            if (!('error' in conflict)) {
                expect(conflict.args[0]).toEqual({
                    entry_id: 1,
                    include_relationships: true,
                    include_relations: false,
                })
            }
        })

        it('enforces dual-schema parity on GetEntryByIdSchemaMcp and TeamGetEntryByIdSchemaMcp', () => {
            expect(GetEntryByIdSchemaMcp.parse({ entry_id: 42, include_relations: false }).include_relationships).toBe(false)
            expect(TeamGetEntryByIdSchemaMcp.parse({ entry_id: 42, include_relations: false }).include_relationships).toBe(false)
            expect(GetEntryByIdSchemaMcp.parse({ entry_id: 42 }).include_relationships).toBeUndefined()
            expect(() =>
                GetEntryByIdSchemaMcp.parse({ entry_id: 42, include_relationships: true, include_relations: false })
            ).toThrow()
            expect(() =>
                TeamGetEntryByIdSchemaMcp.parse({ entry_id: 42, include_relationships: true, include_relations: false })
            ).toThrow()
            requestContextStorage.run({ agentHealing: false }, () => {
                expect(() => GetEntryByIdSchemaMcp.parse({ entry_id: 42, include_relations: false })).toThrow()
                expect(() => TeamGetEntryByIdSchemaMcp.parse({ entry_id: 42, include_relations: false })).toThrow()
            })
        })

        it('ignores inherited prototype properties and preserves conflicts/non-booleans in JSON recovery & auto-route', () => {
            const inherited = Object.assign(Object.create({ include_relations: false }) as Record<string, unknown>, {
                entry_id: 5,
            })
            expect(healIncludeRelationshipsField(inherited)).toBe(false)
            expect(() => GetEntryByIdSchema.parse(inherited)).toThrow()

            const conflictParams: Record<string, unknown> = {}
            assignScopedOpExtraFields(
                'mj.core.getEntryById',
                conflictParams,
                { include_relationships: true, include_relations: false },
                undefined
            )
            expect(conflictParams).toEqual({ include_relationships: true, include_relations: false })

            const badTypeParams: Record<string, unknown> = {}
            assignScopedOpExtraFields(
                'mj.team.teamGetEntryById',
                badTypeParams,
                { include_relations: 'false' },
                undefined
            )
            expect(badTypeParams).toEqual({ include_relationships: 'false' })

            const nullCanonical = normalizeAutoRouteArg(
                [{ entry_id: 9, include_relationships: null, include_relations: false }],
                false
            )
            expect(nullCanonical?.['include_relationships']).toBeNull()
            expect(nullCanonical?.['include_relations']).toBe(false)
        })
    })

    describe('list_tags and team_list_tags optional limit', () => {
        const sampleTags = [
            { id: 1, name: 'alpha', usageCount: 10 },
            { id: 2, name: 'beta', usageCount: 5 },
            { id: 3, name: 'gamma', usageCount: 1 },
        ]

        it('validates ListTagsSchema limit bounds and string coercion', () => {
            expect(ListTagsSchema.parse({ workspace_id: '*', limit: 1000 }).limit).toBe(1000)
            expect(ListTagsSchema.parse({ workspace_id: '*', limit: '200' }).limit).toBe(200)
            expect(() => ListTagsSchema.parse({ limit: 0 })).toThrow()
            expect(() => ListTagsSchema.parse({ limit: -5 })).toThrow()
            expect(() => ListTagsSchema.parse({ limit: 5001 })).toThrow()
        })

        it('slices tags when limit is provided on list_tags and preserves all when omitted', async () => {
            const mockDb = { listTags: vi.fn(() => sampleTags) } as unknown as IDatabaseAdapter
            const ctx = { db: mockDb } as unknown as ToolContext
            const listTagsTool = getCoreTools(ctx).find((t) => t.name === 'list_tags')
            if (!listTagsTool) throw new Error('Expected list_tags tool')

            const allRes = (await listTagsTool.handler({ workspace_id: '*' })) as {
                success: boolean
                tags: { name: string; count: number }[]
                count: number
            }
            expect(allRes.success).toBe(true)
            expect(allRes.count).toBe(3)

            const limitedRes = (await listTagsTool.handler({ workspace_id: '*', limit: 2 })) as {
                success: boolean
                tags: { name: string; count: number }[]
                count: number
            }
            expect(limitedRes.success).toBe(true)
            expect(limitedRes.count).toBe(2)
            expect(limitedRes.tags.map((t) => t.name)).toEqual(['alpha', 'beta'])
        })

        it('slices tags when limit is provided on team_list_tags and rejects invalid limits', async () => {
            const mockTeamDb = { listTags: vi.fn(() => sampleTags) } as unknown as IDatabaseAdapter
            const ctx = {
                db: mockTeamDb,
                teamDb: mockTeamDb,
            } as unknown as ToolContext
            const teamListTags = getTeamCoreTools(ctx).find((t) => t.name === 'team_list_tags')
            if (!teamListTags) throw new Error('Expected team_list_tags tool')

            const limitedRes = (await teamListTags.handler({
                workspace_id: 'alpha',
                project_number: 5,
                limit: '1',
            })) as { success: boolean; tags: { name: string; count: number }[]; count: number }
            expect(limitedRes.success).toBe(true)
            expect(limitedRes.count).toBe(1)
            expect(limitedRes.tags[0]?.name).toBe('alpha')

            const badRes = (await teamListTags.handler({
                workspace_id: 'alpha',
                project_number: 5,
                limit: 0,
            })) as { success: boolean }
            expect(badRes.success).toBe(false)
        })
    })
})
