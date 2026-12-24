import { describe, it, expect, vi, beforeEach } from 'vitest'
import { getTeamAliasTools } from '../../src/handlers/tools/team/alias-tools.js'
import {
    ConsolidateAuthorsSchemaMcp,
    ListAuthorAliasesSchemaMcp,
    ResolveAuthorSchemaMcp,
} from '../../src/handlers/tools/team/alias-schemas.js'
import type { ToolContext } from '../../src/types/index.js'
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

describe('Team Alias Tools', () => {
    let mockContext: Partial<ToolContext>
    let tools: ReturnType<typeof getTeamAliasTools>

    beforeEach(() => {
        mockContext = {
            resolvedAuthor: 'test_admin',
            teamDb: {
                getTeamMember: vi.fn().mockReturnValue(null),
                resolveTeamRole: vi.fn().mockReturnValue(null), // By default, aliases are not existing members
                addAuthorAlias: vi.fn(),
                removeAuthorAlias: vi.fn(),
                listAuthorAliases: vi.fn(),
                resolveAuthor: vi.fn(),
                consolidateAuthors: vi.fn(),
            } as any
        }
        tools = getTeamAliasTools(mockContext as ToolContext)
    })

    const getTool = (name: string) => tools.find(t => t.name === name)!

    describe('team_add_author_alias', () => {
        it('successfully adds an alias', async () => {
            mockContext.teamDb!.addAuthorAlias = vi.fn().mockReturnValue({
                id: 1,
                alias: 'alex',
                canonicalAuthor: 'alexander',
                createdAt: '2026-06-06',
                createdBy: 'test_admin'
            })
            const tool = getTool('team_add_author_alias')
            const result = await tool.handler({ alias: 'alex', canonical_author: 'alexander' }) as any

            expect(result.success).toBe(true)
            expect(result.alias.canonicalAuthor).toBe('alexander')
            expect(mockContext.teamDb!.addAuthorAlias).toHaveBeenCalledWith('alex', 'alexander', 'test-author', 'default')
        })

        it('rejects if alias is an existing member role', async () => {
            mockContext.teamDb!.getTeamMember = vi.fn().mockReturnValue({ author: 'existing_user', role: 'viewer' })
            const tool = getTool('team_add_author_alias')

            const result = await tool.handler({ alias: 'existing_user', canonical_author: 'alexander' }) as any
            expect(result.success).toBe(false)
            expect(result.error).toMatch(/Cannot alias 'existing_user' because it is an existing team member/)
        })
    })

    describe('team_remove_author_alias', () => {
        it('successfully removes an alias', async () => {
            mockContext.teamDb!.removeAuthorAlias = vi.fn().mockReturnValue(true)
            const tool = getTool('team_remove_author_alias')
            const result = await tool.handler({ alias: 'alex' }) as any

            expect(result.success).toBe(true)
            expect(mockContext.teamDb!.removeAuthorAlias).toHaveBeenCalledWith('alex', 'default')
        })

        it('returns RESOURCE_NOT_FOUND if alias does not exist', async () => {
            mockContext.teamDb!.removeAuthorAlias = vi.fn().mockReturnValue(false)
            const tool = getTool('team_remove_author_alias')

            const result = await tool.handler({ alias: 'unknown' }) as any
            expect(result.success).toBe(false)
            expect(result.error).toMatch(/not found/)
        })
    })

    describe('team_list_author_aliases', () => {
        it('successfully lists aliases', async () => {
            mockContext.teamDb!.listAuthorAliases = vi.fn().mockReturnValue([
                { alias: 'alex', canonicalAuthor: 'alexander' }
            ])
            const tool = getTool('team_list_author_aliases')
            const result = await tool.handler({}) as any

            expect(result.aliases).toHaveLength(1)
            expect(result.aliases[0].alias).toBe('alex')
        })
    })

    describe('team_resolve_author', () => {
        it('successfully resolves an author', async () => {
            mockContext.teamDb!.resolveAuthor = vi.fn().mockReturnValue('alexander')
            const tool = getTool('team_resolve_author')
            const result = await tool.handler({ author: 'alex' }) as any

            expect(result.original_author).toBe('alex')
            expect(result.canonical_author).toBe('alexander')
            expect(result.is_aliased).toBe(true)
        })

        it('returns false for is_aliased if author is not aliased', async () => {
            mockContext.teamDb!.resolveAuthor = vi.fn().mockReturnValue('alex')
            const tool = getTool('team_resolve_author')
            const result = await tool.handler({ author: 'alex' }) as any

            expect(result.canonical_author).toBe('alex')
            expect(result.is_aliased).toBe(false)
        })
    })

    describe('team_consolidate_authors', () => {
        it('successfully consolidates authors', async () => {
            mockContext.teamDb!.consolidateAuthors = vi.fn().mockReturnValue(42)
            const tool = getTool('team_consolidate_authors')
            const result = await tool.handler({ canonical_author: 'alexander', project_number: 5 }) as any

            expect(result.success).toBe(true)
            expect(result.updated_count).toBe(42)
            expect(mockContext.teamDb!.consolidateAuthors).toHaveBeenCalledWith('alexander', 'default', 5)
        })

        it('passes a concrete workspace into consolidateAuthors', async () => {
            const consolidate = vi.fn().mockReturnValue(1)
            mockContext.teamDb!.consolidateAuthors = consolidate
            mockContext.config = { projectRegistry: {} }
            const tool = getTool('team_consolidate_authors')
            const result: unknown = await tool.handler({
                canonical_author: 'alexander',
                workspace_id: 'alpha',
                project_number: 5,
            })

            expect(consolidate).toHaveBeenCalledWith('alexander', 'alpha', 5)
            if (typeof result !== 'object' || result === null || !('success' in result)) {
                throw new Error('consolidate handler did not return a result')
            }
            expect(result.success).toBe(true)
        })
    })

    describe('author boundary validation & round-trip consistency', () => {
        it('rejects >100-char aliases and control characters to prevent sanitizeAuthor round-trip truncation', async () => {
            const addTool = getTool('team_add_author_alias')
            const removeTool = getTool('team_remove_author_alias')
            const listTool = getTool('team_list_author_aliases')
            const resolveTool = getTool('team_resolve_author')
            const consolidateTool = getTool('team_consolidate_authors')

            const over100 = 'a'.repeat(101)
            const withControl = 'alice\nbob'
            const withSeparator = 'alice\u2028bob'

            const invalidPayloads: Array<[ReturnType<typeof getTool>, Record<string, unknown>]> = [
                [addTool, { alias: over100, canonical_author: 'canon' }],
                [addTool, { alias: 'valid', canonical_author: over100 }],
                [addTool, { alias: withControl, canonical_author: 'canon' }],
                [addTool, { alias: 'valid', canonical_author: withSeparator }],
                [removeTool, { alias: over100 }],
                [removeTool, { alias: withControl }],
                [listTool, { canonical_author: over100 }],
                [listTool, { canonical_author: withControl }],
                [resolveTool, { author: over100 }],
                [resolveTool, { author: withControl }],
                [consolidateTool, { canonical_author: over100 }],
                [consolidateTool, { canonical_author: withControl }],
            ]

            for (const [tool, payload] of invalidPayloads) {
                const res = (await tool.handler(payload)) as {
                    success: boolean
                    code?: string
                }
                expect(res.success).toBe(false)
                expect(res.code).toBe('VALIDATION_ERROR')
            }
            expect(mockContext.teamDb!.addAuthorAlias).not.toHaveBeenCalled()
            expect(mockContext.teamDb!.removeAuthorAlias).not.toHaveBeenCalled()
        })

        it('permits exactly 100-char author identifiers without truncation', async () => {
            const exactly100 = 'a'.repeat(100)
            const canon100 = 'c'.repeat(100)
            mockContext.teamDb!.addAuthorAlias = vi.fn().mockReturnValue({
                id: 1,
                alias: exactly100,
                canonicalAuthor: canon100,
                createdAt: '2026-12-01',
                createdBy: 'test_admin',
            })
            const tool = getTool('team_add_author_alias')
            const res = (await tool.handler({
                alias: exactly100,
                canonical_author: canon100,
            })) as { success: boolean; alias?: { alias: string; canonicalAuthor: string } }

            expect(res.success).toBe(true)
            expect(res.alias?.alias).toBe(exactly100)
            expect(res.alias?.canonicalAuthor).toBe(canon100)
        })

        it('rejects blank/whitespace workspace_id, wildcard writes, invalid project_number, and strict unknown keys across alias tools', async () => {
            const addTool = getTool('team_add_author_alias')
            const removeTool = getTool('team_remove_author_alias')
            const listTool = getTool('team_list_author_aliases')
            const resolveTool = getTool('team_resolve_author')
            const consolidateTool = getTool('team_consolidate_authors')

            const invalidCases: Array<[ReturnType<typeof getTool>, Record<string, unknown>]> = [
                [addTool, {}],
                [addTool, { alias: '', canonical_author: 'canon' }],
                [addTool, { alias: '   ', canonical_author: 'canon' }],
                [addTool, { alias: 'alex', canonical_author: '' }],
                [addTool, { alias: 'alex', canonical_author: '   ' }],
                [addTool, { alias: 'alex', canonical_author: 'canon', workspace_id: '' }],
                [addTool, { alias: 'alex', canonical_author: 'canon', workspace_id: '   ' }],
                [addTool, { alias: 'alex', canonical_author: 'canon', workspace_id: '*' }],
                [addTool, { alias: 'alex', canonical_author: 'canon', project_number: 0 }],
                [addTool, { alias: 'alex', canonical_author: 'canon', project_number: 'abc' }],
                [addTool, { alias: 'alex', canonical_author: 'canon', unknown_key_xyz: 123 }],
                [removeTool, { alias: 'alex', workspace_id: '' }],
                [removeTool, { alias: 'alex', workspace_id: '   ' }],
                [removeTool, { alias: 'alex', workspace_id: '*' }],
                [removeTool, { alias: 'alex', project_number: 'abc' }],
                [removeTool, { alias: 'alex', unknown_key_xyz: 123 }],
                [listTool, { workspace_id: '' }],
                [listTool, { workspace_id: '   ' }],
                [listTool, { project_number: 'abc' }],
                [listTool, { unknown_key_xyz: 123 }],
                [resolveTool, { author: 'alex', workspace_id: '' }],
                [resolveTool, { author: 'alex', workspace_id: '   ' }],
                [resolveTool, { author: 'alex', workspace_id: '*' }],
                [resolveTool, { author: 'alex', unknown_key_xyz: 123 }],
                [consolidateTool, { canonical_author: 'canon', workspace_id: '' }],
                [consolidateTool, { canonical_author: 'canon', workspace_id: '   ' }],
                [consolidateTool, { canonical_author: 'canon', workspace_id: '*' }],
                [consolidateTool, { canonical_author: 'canon', unknown_key_xyz: 123 }],
            ]

            for (const [tool, payload] of invalidCases) {
                const raw = await tool.handler(payload)
                const res = isRecord(raw) ? raw : {}
                expect(res['success'], `Expected failure for ${tool.name} ${JSON.stringify(payload)}`).toBe(false)
                expect(res['code'], `Expected VALIDATION_ERROR for ${tool.name} ${JSON.stringify(payload)}`).toBe('VALIDATION_ERROR')
            }
            expect(mockContext.teamDb!.addAuthorAlias).not.toHaveBeenCalled()
            expect(mockContext.teamDb!.removeAuthorAlias).not.toHaveBeenCalled()
        })

        it('describes ListAuthorAliasesSchemaMcp, handles undefined params, and rejects blank canonical_author', async () => {
            assertAllMcpFieldsDescribed(ListAuthorAliasesSchemaMcp)
            assertAllMcpFieldsDescribed(ResolveAuthorSchemaMcp)
            assertAllMcpFieldsDescribed(ConsolidateAuthorsSchemaMcp)

            mockContext.teamDb!.listAuthorAliases = vi.fn().mockReturnValue([])
            const listTool = getTool('team_list_author_aliases')
            const undefRes = await listTool.handler(undefined)
            expect(isRecord(undefRes) ? undefRes : {}).toMatchObject({ success: true, aliases: [] })

            for (const payload of [
                { canonical_author: '' },
                { canonical_author: '   ' },
            ]) {
                const res = await listTool.handler(payload)
                expect(isRecord(res) ? res : {}).toMatchObject({
                    success: false,
                    code: 'VALIDATION_ERROR',
                })
            }
        })
    })
})
