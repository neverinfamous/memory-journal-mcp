import { describe, it, expect, vi, beforeEach } from 'vitest'
import { getTeamMemberTools } from '../../src/handlers/tools/team/member-tools.js'
import {
    TeamAddMemberSchema,
    TeamAddMemberSchemaMcp,
    TeamGetMemberSchemaMcp,
    TeamRemoveMemberSchemaMcp,
    TeamUpdateMemberRoleSchemaMcp,
} from '../../src/handlers/tools/team/member-schemas.js'
import type { ToolContext } from '../../src/types/index.js'
import { getCallerIdentity } from '../../src/handlers/tools/team/rbac.js'
import { requestContextStorage } from '../../src/utils/request-context.js'
import { isRecord } from '../../src/utils/type-guards.js'

function assertAllMcpShapeFieldsDescribed(schema: { out: unknown }): void {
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

describe('Team Member Management Tools', () => {
    let mockContext: Partial<ToolContext>
    let tools: ReturnType<typeof getTeamMemberTools>

    beforeEach(() => {
        mockContext = {
            teamDb: {
                addTeamMember: vi.fn(),
                removeTeamMember: vi.fn(),
                updateTeamMemberRole: vi.fn(),
                getTeamMember: vi.fn(),
                listTeamMembers: vi.fn(),
                isTeamRbacActive: vi.fn().mockReturnValue(true)
            } as any
        }
        tools = getTeamMemberTools(mockContext as ToolContext)
    })

    const getTool = (name: string) => tools.find(t => t.name === name)!

    describe('team_add_member', () => {
        it('requires TEAM_DB_PATH', () => {
            const tool = getTeamMemberTools({} as ToolContext).find(t => t.name === 'team_add_member')!
            const result = tool.handler({ author: 'test_user', role: 'viewer' }) as any
            expect(result.success).toBe(false)
            expect(result.error).toMatch(/Team database not configured/)
        })

        it('returns unsupported if database adapter lacks method', () => {
            delete mockContext.teamDb!.addTeamMember
            const tool = getTool('team_add_member')
            const result = tool.handler({ author: 'test_user', role: 'viewer' }) as any
            expect(result.success).toBe(false)
            expect(result.code).toBe('UNSUPPORTED')
        })

        it('successfully adds a member', () => {
            mockContext.teamDb!.addTeamMember = vi.fn().mockReturnValue({ author: 'test_user', role: 'viewer' })
            const tool = getTool('team_add_member')
            const result = tool.handler({ author: 'test_user', role: 'viewer' }) as any
            
            expect(result.success).toBe(true)
            expect(result.member.role).toBe('viewer')
            expect(mockContext.teamDb!.addTeamMember).toHaveBeenCalledWith('test_user', 'viewer', expect.any(String), undefined)
        })

        it('handles database errors gracefully', () => {
            mockContext.teamDb!.addTeamMember = vi.fn().mockImplementation(() => { throw new Error('DB Error') })
            const tool = getTool('team_add_member')
            const result = tool.handler({ author: 'test_user', role: 'viewer' }) as any
            expect(result.success).toBe(false)
            expect(result.error).toBe('DB Error')
        })
    })

    describe('team_remove_member', () => {
        it('successfully removes a member', () => {
            mockContext.teamDb!.removeTeamMember = vi.fn().mockReturnValue(true)
            const tool = getTool('team_remove_member')
            const result = tool.handler({ author: 'test_user' }) as any
            
            expect(result.success).toBe(true)
            expect(mockContext.teamDb!.removeTeamMember).toHaveBeenCalledWith('test_user')
        })
    })

    describe('team_update_member_role', () => {
        it('successfully updates a member role', () => {
            mockContext.teamDb!.updateTeamMemberRole = vi.fn().mockReturnValue({ author: 'test_user', role: 'admin' })
            const tool = getTool('team_update_member_role')
            const result = tool.handler({ author: 'test_user', role: 'admin' }) as any
            
            expect(result.success).toBe(true)
            expect(result.member.role).toBe('admin')
            expect(mockContext.teamDb!.updateTeamMemberRole).toHaveBeenCalledWith('test_user', 'admin')
        })
    })

    describe('team_get_member', () => {
        it('successfully gets a member', () => {
            mockContext.teamDb!.getTeamMember = vi.fn().mockReturnValue({ author: 'test_user', role: 'member' })
            const tool = getTool('team_get_member')
            const result = tool.handler({ author: 'test_user' }) as any
            
            expect(result.success).toBe(true)
            expect(result.member.role).toBe('member')
        })

        it('returns RESOURCE_NOT_FOUND when member does not exist', () => {
            mockContext.teamDb!.getTeamMember = vi.fn().mockReturnValue(null)
            const tool = getTool('team_get_member')
            const result = tool.handler({ author: 'test_user' }) as any
            
            expect(result.success).toBe(false)
            expect(result.code).toBe('RESOURCE_NOT_FOUND')
        })
    })

    describe('team_list_members', () => {
        it('successfully lists members', () => {
            mockContext.teamDb!.listTeamMembers = vi.fn().mockReturnValue([{ author: 'admin', role: 'admin' }])
            const tool = getTool('team_list_members')
            const result = tool.handler({}) as any
            
            expect(result.success).toBe(true)
            expect(result.members).toHaveLength(1)
            expect(result.members[0].author).toBe('admin')
        })
    })

    describe('strict validation, aliases, and structured errors', () => {
        it('provides .describe() on all member *SchemaMcp fields', () => {
            assertAllMcpShapeFieldsDescribed(TeamAddMemberSchemaMcp)
            assertAllMcpShapeFieldsDescribed(TeamRemoveMemberSchemaMcp)
            assertAllMcpShapeFieldsDescribed(TeamUpdateMemberRoleSchemaMcp)
            assertAllMcpShapeFieldsDescribed(TeamGetMemberSchemaMcp)
        })

        it('rejects control characters in author and blank or control-char display_name', () => {
            const addTool = getTool('team_add_member')
            const updateTool = getTool('team_update_member_role')
            const removeTool = getTool('team_remove_member')
            const getToolDef = getTool('team_get_member')

            const invalidPayloads: Array<[ReturnType<typeof getTool>, Record<string, unknown>]> = [
                [addTool, { author: 'bad\nauthor', role: 'viewer' }],
                [addTool, { author: 'bad\u0001author', role: 'viewer' }],
                [addTool, { author: 'alice', role: 'viewer', display_name: '' }],
                [addTool, { author: 'alice', role: 'viewer', display_name: '   ' }],
                [addTool, { author: 'alice', role: 'viewer', display_name: 'Alice\nAdmin' }],
                [updateTool, { author: 'bad\nauthor', role: 'member' }],
                [removeTool, { author: 'bad\u2028author' }],
                [getToolDef, { author: 'bad\u0007author' }],
            ]

            for (const [toolDef, payload] of invalidPayloads) {
                const res = toolDef.handler(payload)
                const rec = isRecord(res) ? res : {}
                expect(rec['success']).toBe(false)
                expect(rec['code']).toBe('VALIDATION_ERROR')
            }
        })

        it('heals target_user/duplicate aliases under default healing and rejects aliases when agentHealing is false', () => {
            const healed = TeamAddMemberSchema.safeParse({ target_user: 'alice', role: 'viewer' })
            expect(healed.success).toBe(true)

            const duplicateSame = TeamAddMemberSchema.safeParse({
                author: 'alice',
                target_user: 'alice',
                role: 'viewer',
            })
            expect(duplicateSame.success).toBe(true)

            const conflicting = TeamAddMemberSchema.safeParse({
                author: 'alice',
                user: 'bob',
                role: 'viewer',
            })
            expect(conflicting.success).toBe(false)

            const noHealing = requestContextStorage.run(
                { agentHealing: false, correlationId: 'test-member-no-heal' },
                () => TeamAddMemberSchema.safeParse({ target_user: 'alice', role: 'viewer' })
            )
            expect(noHealing.success).toBe(false)
        })

        it('includes ErrorFieldsMixin metadata on self-removal, last-admin demotion, and not-found errors', () => {
            const removeTool = getTool('team_remove_member')
            mockContext.teamDb!.removeTeamMember = vi.fn().mockReturnValue(false)
            const notFoundRemove = removeTool.handler({ author: 'ghost' })
            const removeRec = isRecord(notFoundRemove) ? notFoundRemove : {}
            expect(removeRec['code']).toBe('RESOURCE_NOT_FOUND')
            expect(removeRec['category']).toBe('resource')
            expect(removeRec['recoverable']).toBe(false)

            const selfRemove = removeTool.handler({ author: getCallerIdentity() })
            const selfRemoveRec = isRecord(selfRemove) ? selfRemove : {}
            expect(selfRemoveRec['code']).toBe('VALIDATION_ERROR')
            expect(selfRemoveRec['category']).toBe('validation')
            expect(selfRemoveRec['recoverable']).toBe(false)

            const updateTool = getTool('team_update_member_role')
            mockContext.teamDb!.getTeamMember = vi.fn().mockReturnValue({ author: 'admin1', role: 'admin' })
            mockContext.teamDb!.listTeamMembers = vi.fn().mockReturnValue([{ author: 'admin1', role: 'admin' }])
            const lastAdmin = updateTool.handler({ author: 'admin1', role: 'viewer' })
            const lastAdminRec = isRecord(lastAdmin) ? lastAdmin : {}
            expect(lastAdminRec['code']).toBe('VALIDATION_ERROR')
            expect(lastAdminRec['category']).toBe('validation')
            expect(lastAdminRec['recoverable']).toBe(false)

            mockContext.teamDb!.getTeamMember = vi.fn().mockReturnValue(null)
            const notFoundGet = getTool('team_get_member').handler({ author: 'ghost' })
            const getRec = isRecord(notFoundGet) ? notFoundGet : {}
            expect(getRec['code']).toBe('RESOURCE_NOT_FOUND')
            expect(getRec['category']).toBe('resource')
            expect(getRec['recoverable']).toBe(false)

            const removeNoDb = getTeamMemberTools({ resolvedAuthor: 'test_admin' } as ToolContext)
                .find((t) => t.name === 'team_remove_member')!
                .handler({ author: 'test_user' })
            expect(isRecord(removeNoDb) ? removeNoDb : {}).toMatchObject({
                success: false,
                code: 'CONFIGURATION_ERROR',
            })

            for (const badRemove of [
                { author: '' },
                { author: '   ' },
                { author: 'bad\nauthor' },
                { author: 'test_user', unknown_key_xyz: 123 },
            ]) {
                const invalidRes = removeTool.handler(badRemove)
                expect(isRecord(invalidRes) ? invalidRes : {}).toMatchObject({
                    success: false,
                    code: 'VALIDATION_ERROR',
                })
            }
        })
    })
})
