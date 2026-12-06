/**
 * Team Member Management Tools - 5 tools
 *
 * Tools: team_add_member, team_remove_member, team_update_member_role, team_list_members, team_get_member
 */

import { ValidationError } from '../../../types/errors.js'
import type { ToolDefinition, ToolContext } from '../../../types/index.js'
import { formatHandlerError } from '../../../utils/error-helpers.js'
import { sanitizeAuthor } from '../../../utils/security-utils.js'
import { TEAM_DB_ERROR_RESPONSE, triggerTeamNotifications } from './helpers.js'
import { getCallerIdentity } from './rbac.js'
import {
    TeamAddMemberOutputSchema,
    TeamAddMemberSchema,
    TeamAddMemberSchemaMcp,
    TeamGetMemberSchema,
    TeamGetMemberSchemaMcp,
    TeamListMembersOutputSchema,
    TeamListMembersSchema,
    TeamRemoveMemberOutputSchema,
    TeamRemoveMemberSchema,
    TeamRemoveMemberSchemaMcp,
    TeamSingleMemberOutputSchema,
    TeamUpdateMemberRoleSchema,
    TeamUpdateMemberRoleSchemaMcp,
} from './member-schemas.js'

function sanitizeMemberRecord<
    T extends { author: string; displayName?: string | null; addedBy?: string | null },
>(member: T): T {
    return {
        ...member,
        author: sanitizeAuthor(member.author),
        ...(member.displayName !== undefined
            ? {
                  displayName:
                      member.displayName !== null ? sanitizeAuthor(member.displayName) : null,
              }
            : {}),
        ...(member.addedBy !== undefined
            ? { addedBy: member.addedBy !== null ? sanitizeAuthor(member.addedBy) : null }
            : {}),
    }
}

// ============================================================================
// Tool Definitions
// ============================================================================

const UNSUPPORTED_MEMBER_RESPONSE = {
    success: false,
    error: 'Database adapter does not support team membership',
    code: 'UNSUPPORTED',
    category: 'configuration',
    suggestion: 'Use a team database adapter with RBAC membership support enabled.',
    recoverable: false,
} as const

function executeTeamAddMember(
    teamDb: NonNullable<ToolContext['teamDb']>,
    context: ToolContext,
    params: unknown
): unknown {
    if (teamDb.addTeamMember === undefined) return { ...UNSUPPORTED_MEMBER_RESPONSE }

    const input = TeamAddMemberSchema.parse(params)
    const caller = getCallerIdentity()

    if (typeof teamDb.listAuthorAliases === 'function') {
        const aliases = teamDb.listAuthorAliases(undefined, '*')
        const conflictingAlias = aliases.find(
            (a) => a.alias.toLowerCase() === input.author.toLowerCase()
        )
        if (conflictingAlias !== undefined) {
            throw new ValidationError(
                `Cannot add team member '${input.author}' because it is already registered as an author alias for '${conflictingAlias.canonicalAuthor}'.`,
                {
                    author: input.author,
                    canonicalAuthor: conflictingAlias.canonicalAuthor,
                }
            )
        }
    }

    // Notice: wrapWithRbac will ensure caller is 'admin' BEFORE we get here,
    // UNLESS the table is empty, in which case RBAC is inactive and allows everyone.
    // The MembersManager natively handles the bootstrap logic inside `addTeamMember`.
    const member = teamDb.addTeamMember(input.author, input.role, caller, input.display_name)
    triggerTeamNotifications(context)
    const safeMember = sanitizeMemberRecord(member)
    return { success: true, member: safeMember, message: `Added ${safeMember.author} as ${safeMember.role}` }
}

function executeTeamRemoveMember(
    teamDb: NonNullable<ToolContext['teamDb']>,
    context: ToolContext,
    params: unknown
): unknown {
    if (teamDb.removeTeamMember === undefined) return { ...UNSUPPORTED_MEMBER_RESPONSE }

    const { author } = TeamRemoveMemberSchema.parse(params)
    const caller = getCallerIdentity()
    if (author.toLowerCase() === caller.toLowerCase()) {
        return {
            success: false,
            error: 'Cannot remove yourself. Have another admin do it.',
            code: 'VALIDATION_ERROR',
            category: 'validation',
            suggestion: 'Have another admin remove your account.',
            recoverable: false,
        }
    }

    const success = teamDb.removeTeamMember(author)
    if (!success) {
        return {
            success: false,
            error: `Member ${author} not found`,
            code: 'RESOURCE_NOT_FOUND',
            category: 'resource',
            suggestion: 'Verify the member author ID via team_list_members and try again.',
            recoverable: false,
        }
    }
    triggerTeamNotifications(context)
    return { success: true, message: `Removed ${author} from team` }
}

function executeTeamUpdateMemberRole(
    teamDb: NonNullable<ToolContext['teamDb']>,
    context: ToolContext,
    params: unknown
): unknown {
    if (teamDb.updateTeamMemberRole === undefined) return { ...UNSUPPORTED_MEMBER_RESPONSE }

    const { author, role } = TeamUpdateMemberRoleSchema.parse(params)
    if (role !== 'admin' && teamDb.listTeamMembers !== undefined) {
        const existing = teamDb.getTeamMember !== undefined ? teamDb.getTeamMember(author) : null
        if (existing?.role === 'admin') {
            const admins = teamDb.listTeamMembers().filter((m) => m.role === 'admin')
            if (admins.length <= 1) {
                return {
                    success: false,
                    error: 'Cannot demote the last admin in the team. Promote another member to admin first.',
                    code: 'VALIDATION_ERROR',
                    category: 'validation',
                    suggestion: 'Promote another member to admin before demoting this member.',
                    recoverable: false,
                }
            }
        }
    }
    const updated = teamDb.updateTeamMemberRole(author, role)
    if (!updated) {
        return {
            success: false,
            error: `Member ${author} not found`,
            code: 'RESOURCE_NOT_FOUND',
            category: 'resource',
            suggestion: 'Verify the member author ID via team_list_members and try again.',
            recoverable: false,
        }
    }
    triggerTeamNotifications(context)
    return { success: true, member: sanitizeMemberRecord(updated) }
}

function executeTeamListMembers(teamDb: NonNullable<ToolContext['teamDb']>, params: unknown): unknown {
    if (teamDb.listTeamMembers === undefined) return { ...UNSUPPORTED_MEMBER_RESPONSE }
    TeamListMembersSchema.parse(params ?? {})

    const members = teamDb.listTeamMembers().map(sanitizeMemberRecord)
    return { success: true, members, count: members.length }
}

function executeTeamGetMember(teamDb: NonNullable<ToolContext['teamDb']>, params: unknown): unknown {
    if (teamDb.getTeamMember === undefined) return { ...UNSUPPORTED_MEMBER_RESPONSE }

    const { author } = TeamGetMemberSchema.parse(params)
    const member = teamDb.getTeamMember(author)
    if (!member) {
        return {
            success: false,
            error: `Member ${author} not found`,
            code: 'RESOURCE_NOT_FOUND',
            category: 'resource',
            suggestion: 'Verify the member author ID via team_list_members and try again.',
            recoverable: false,
        }
    }
    return { success: true, member: sanitizeMemberRecord(member) }
}

function buildTeamMemberAddRemoveTools(context: ToolContext): ToolDefinition[] {
    const { teamDb } = context

    return [
        {
            name: 'team_add_member',
            title: 'Add Team Member',
            description: 'Add a new member to the team with a specific role. On an empty member table, the first call must assign role: "admin" to the caller (author) to bootstrap admin access. Requires TEAM_DB_PATH.',
            group: 'team',
            inputSchema: TeamAddMemberSchemaMcp,
            outputSchema: TeamAddMemberOutputSchema,
            annotations: {
                readOnlyHint: false,
                destructiveHint: false,
                idempotentHint: false,
                openWorldHint: false,
            },
            capabilities: {
                requiresAdminScope: true, // This maps to requiring 'admin' role in wrapWithRbac
            },
            handler: (params: unknown) => {
                try {
                    if (!teamDb) return { ...TEAM_DB_ERROR_RESPONSE }
                    return executeTeamAddMember(teamDb, context, params)
                } catch (err) {
                    return formatHandlerError(err)
                }
            },
        },
        {
            name: 'team_remove_member',
            title: 'Remove Team Member',
            description: 'Remove a member from the team. Requires TEAM_DB_PATH.',
            group: 'team',
            inputSchema: TeamRemoveMemberSchemaMcp,
            outputSchema: TeamRemoveMemberOutputSchema,
            annotations: {
                readOnlyHint: false,
                destructiveHint: true,
                idempotentHint: false,
                openWorldHint: false,
            },
            capabilities: {
                requiresAdminScope: true,
            },
            handler: (params: unknown) => {
                try {
                    if (!teamDb) return { ...TEAM_DB_ERROR_RESPONSE }
                    return executeTeamRemoveMember(teamDb, context, params)
                } catch (err) {
                    return formatHandlerError(err)
                }
            },
        },
    ]
}

function buildTeamUpdateMemberRoleTool(context: ToolContext): ToolDefinition {
    const { teamDb } = context

    return {
        name: 'team_update_member_role',
        title: 'Update Team Member Role',
        description: 'Update the role of an existing team member. Requires TEAM_DB_PATH.',
        group: 'team',
        inputSchema: TeamUpdateMemberRoleSchemaMcp,
        outputSchema: TeamSingleMemberOutputSchema,
        annotations: {
            readOnlyHint: false,
            destructiveHint: false,
            idempotentHint: false,
            openWorldHint: false,
        },
        capabilities: {
            requiresAdminScope: true,
        },
        handler: (params: unknown) => {
            try {
                if (!teamDb) return { ...TEAM_DB_ERROR_RESPONSE }
                return executeTeamUpdateMemberRole(teamDb, context, params)
            } catch (err) {
                return formatHandlerError(err)
            }
        },
    }
}

function buildTeamMemberReadTools(context: ToolContext): ToolDefinition[] {
    const { teamDb } = context

    return [
        {
            name: 'team_list_members',
            title: 'List Team Members',
            description: 'List all registered team members and their roles. Requires TEAM_DB_PATH.',
            group: 'team',
            inputSchema: TeamListMembersSchema,
            outputSchema: TeamListMembersOutputSchema,
            annotations: {
                readOnlyHint: true,
                destructiveHint: false,
                idempotentHint: true,
                openWorldHint: false,
            },
            handler: (params: unknown) => {
                try {
                    if (!teamDb) return { ...TEAM_DB_ERROR_RESPONSE }
                    return executeTeamListMembers(teamDb, params)
                } catch (err) {
                    return formatHandlerError(err)
                }
            },
        },
        {
            name: 'team_get_member',
            title: 'Get Team Member',
            description: 'Get details about a specific team member. Requires TEAM_DB_PATH.',
            group: 'team',
            inputSchema: TeamGetMemberSchemaMcp,
            outputSchema: TeamSingleMemberOutputSchema,
            annotations: {
                readOnlyHint: true,
                destructiveHint: false,
                idempotentHint: true,
                openWorldHint: false,
            },
            handler: (params: unknown) => {
                try {
                    if (!teamDb) return { ...TEAM_DB_ERROR_RESPONSE }
                    return executeTeamGetMember(teamDb, params)
                } catch (err) {
                    return formatHandlerError(err)
                }
            },
        },
    ]
}

export function getTeamMemberTools(context: ToolContext): ToolDefinition[] {
    return [
        ...buildTeamMemberAddRemoveTools(context),
        buildTeamUpdateMemberRoleTool(context),
        ...buildTeamMemberReadTools(context),
    ]
}
