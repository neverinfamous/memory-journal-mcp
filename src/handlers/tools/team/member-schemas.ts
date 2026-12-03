/**
 * Zod schemas and input preprocessors for team member management tools.
 */

import { z } from 'zod'
import { ValidationError } from '../../../types/errors.js'
import { getRequestContext } from '../../../utils/request-context.js'
import { isRecord } from '../../../utils/type-guards.js'
import { ErrorFieldsMixin } from '../error-fields-mixin.js'
import { AUTHOR_CONTROL_CHAR_RE, strictAuthorField } from './alias-schemas.js'

const authorAliases = ['path', 'target', 'target_user', 'user', 'name', 'account', 'username', 'member']
const roleAliases = ['keep', 'mode', 'type', 'level', 'permission']

function preprocessMemberBase(val: unknown, rejectWorkspaceId: boolean): unknown {
    if (!isRecord(val)) return val

    const obj: Record<string, unknown> = { ...val }
    if (rejectWorkspaceId && obj['workspace_id'] !== undefined) {
        throw new ValidationError(
            'workspace_id is not accepted. Team membership is global and has no workspace column.',
            { field: 'workspace_id' }
        )
    }
    if (getRequestContext()?.agentHealing === false) return val

    let modified = false
    for (const key of authorAliases) {
        if (obj[key] !== undefined && obj['author'] === undefined) {
            obj['author'] = obj[key]
            Reflect.deleteProperty(obj, key)
            modified = true
            break
        }
        if (obj[key] !== undefined && obj['author'] === obj[key]) {
            Reflect.deleteProperty(obj, key)
            modified = true
        }
    }
    for (const key of roleAliases) {
        if (obj[key] !== undefined && obj['role'] === undefined) {
            obj['role'] = obj[key]
            Reflect.deleteProperty(obj, key)
            modified = true
            break
        }
        if (obj[key] !== undefined && obj['role'] === obj[key]) {
            Reflect.deleteProperty(obj, key)
            modified = true
        }
    }
    return modified ? obj : val
}

const preprocessMember = (val: unknown): unknown => preprocessMemberBase(val, true)
const preprocessMemberMcp = (val: unknown): unknown => preprocessMemberBase(val, false)

export const TeamMemberOutputSchema = z.object({
    id: z.number().int(),
    author: z.string(),
    role: z.enum(['admin', 'member', 'viewer']),
    displayName: z.string().nullable(),
    addedBy: z.string().nullable(),
    createdAt: z.string(),
    updatedAt: z.string(),
})

export const TeamAddMemberSchema = z.preprocess(
    preprocessMember,
    z
        .object({
            author: strictAuthorField('The author ID/username to add'),
            role: z.enum(['admin', 'member', 'viewer']).describe('The role to assign'),
            display_name: z
                .string()
                .trim()
                .min(1)
                .max(100)
                .refine((v) => !AUTHOR_CONTROL_CHAR_RE.test(v), {
                    message: 'Display name must not contain control characters',
                })
                .optional()
                .describe('Optional display name'),
        })
        .strict()
)

export const TeamAddMemberSchemaMcp = z.preprocess(
    preprocessMemberMcp,
    z
        .object({
            author: z.string().optional().describe('The author ID/username to add'),
            role: z.string().optional().describe('The role to assign (admin, member, viewer)'),
            display_name: z.string().optional().describe('Optional display name'),
        })
        .loose()
)

export const TeamRemoveMemberSchema = z.preprocess(
    preprocessMember,
    z
        .object({
            author: strictAuthorField('The author ID/username to remove'),
        })
        .strict()
)

export const TeamRemoveMemberSchemaMcp = z.preprocess(
    preprocessMemberMcp,
    z
        .object({
            author: z.string().optional().describe('The author ID/username to remove'),
        })
        .loose()
)

export const TeamUpdateMemberRoleSchema = z.preprocess(
    preprocessMember,
    z
        .object({
            author: strictAuthorField('The author ID/username to update'),
            role: z.enum(['admin', 'member', 'viewer']).describe('The new role to assign'),
        })
        .strict()
)

export const TeamUpdateMemberRoleSchemaMcp = z.preprocess(
    preprocessMemberMcp,
    z
        .object({
            author: z.string().optional().describe('The author ID/username to update'),
            role: z.string().optional().describe('The new role to assign (admin, member, viewer)'),
        })
        .loose()
)

export const TeamGetMemberSchema = z.preprocess(
    preprocessMember,
    z
        .object({
            author: strictAuthorField('The author ID/username to fetch'),
        })
        .strict()
)

export const TeamGetMemberSchemaMcp = z.preprocess(
    preprocessMemberMcp,
    z
        .object({
            author: z.string().optional().describe('The author ID/username to fetch'),
        })
        .loose()
)

export const TeamListMembersSchema = z.object({}).strict()

export const TeamAddMemberOutputSchema = z
    .object({
        success: z.boolean(),
        member: TeamMemberOutputSchema.optional(),
        message: z.string().optional(),
        error: z.string().optional(),
    })
    .extend(ErrorFieldsMixin.shape)

export const TeamRemoveMemberOutputSchema = z
    .object({
        success: z.boolean(),
        message: z.string().optional(),
        error: z.string().optional(),
    })
    .extend(ErrorFieldsMixin.shape)

export const TeamSingleMemberOutputSchema = z
    .object({
        success: z.boolean(),
        member: TeamMemberOutputSchema.optional(),
        error: z.string().optional(),
    })
    .extend(ErrorFieldsMixin.shape)

export const TeamListMembersOutputSchema = z
    .object({
        success: z.boolean(),
        members: z.array(TeamMemberOutputSchema).optional(),
        count: z.number().optional(),
        error: z.string().optional(),
    })
    .extend(ErrorFieldsMixin.shape)
