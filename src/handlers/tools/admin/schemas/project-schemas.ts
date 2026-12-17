import { z } from 'zod'
import { PROJECT_KEY_CONTROL_CHAR_RE } from '../../../../utils/project-registry-guards.js'
import { getRequestContext } from '../../../../utils/request-context.js'
import { isRecord } from '../../../../utils/type-guards.js'
import { ErrorFieldsMixin } from '../../error-fields-mixin.js'
import { relaxedNumber } from '../../schemas.js'

const FORBIDDEN_RAW_MATCHER_KEY_LIST = ['__proto__', 'constructor', 'prototype'] as const

/**
 * [INVARIANT] Inspect raw `audit_matchers` keys before Zod v4 `z.record()` silently drops own `'__proto__'`.
 */
export function findForbiddenRawAuditMatcherKey(params: unknown): string | undefined {
    if (!isRecord(params)) return undefined
    const rawMatchers = params['audit_matchers']
    if (!isRecord(rawMatchers)) return undefined
    for (const key of FORBIDDEN_RAW_MATCHER_KEY_LIST) {
        if (Object.hasOwn(rawMatchers, key)) return key
    }
    return undefined
}

const AuditMatchersRecordSchemaMcp = z.record(
    z.string().max(64),
    z.array(z.string().max(512)).max(32)
)

/**
 * [INVARIANT] Reject own `__proto__`/`constructor`/`prototype` keys before Zod v4
 * `z.record()` silently strips `'__proto__'` during MCP SDK pre-handler validation.
 */
const AuditMatchersSchemaMcp = z.preprocess((val: unknown) => {
    if (isRecord(val)) {
        for (const key of FORBIDDEN_RAW_MATCHER_KEY_LIST) {
            if (Object.hasOwn(val, key)) {
                return `Forbidden audit_matchers key: '${key}'`
            }
        }
    }
    return val
}, AuditMatchersRecordSchemaMcp)

export const RegisterProjectSchemaMcp = z
    .object({
        name: z.string().max(255).describe('The key/name of the project in the registry.'),
        absolute_path: z.string().max(500).describe('The absolute path to the local repository.'),
        project_number: relaxedNumber()
            .optional()
            .describe('The GitHub Project number, if applicable.'),
        audit_profile: z
            .array(z.string().max(64))
            .max(32)
            .optional()
            .describe(
                'Optional supplementary/domain audit slugs (1..32 lowercase slugs matching /^[a-z][a-z0-9-]{1,63}$/, e.g. ["doc-audit", "briefing-audit"]).'
            ),
        audit_matchers: AuditMatchersSchemaMcp.optional().describe(
            'Optional custom repo-relative POSIX path-prefix matchers keyed by non-core audit_profile slug (1..32 keys, 1..32 prefixes each).'
        ),
    })
    .strict()

export const UpdateProjectSchemaMcp = z
    .object({
        name: z.string().max(255).describe('The current key/name of the project.'),
        new_name: z.string().max(255).optional().describe('The new key/name for the project (if renaming).'),
        absolute_path: z
            .string()
            .max(500)
            .optional()
            .describe('The new absolute path to the local repository.'),
        project_number: relaxedNumber().optional().describe('The new GitHub Project number.'),
        audit_profile: z
            .array(z.string().max(64))
            .max(32)
            .optional()
            .describe(
                'Optional supplementary/domain audit slugs (1..32 lowercase slugs matching /^[a-z][a-z0-9-]{1,63}$/). When omitted, existing audit_profile is preserved.'
            ),
        audit_matchers: AuditMatchersSchemaMcp.nullable()
            .optional()
            .describe(
                'Optional custom repo-relative POSIX path-prefix matchers keyed by non-core audit_profile slug. Omit to preserve existing matchers; pass null to clear.'
            ),
    })
    .strict()

export const DeleteProjectSchemaMcp = z
    .object({
        name: z.string().max(255).describe('The key/name of the project to delete.'),
    })
    .strict()

export const GetProjectSchemaMcp = z.preprocess(
    (val: unknown) => {
        if (getRequestContext()?.agentHealing === false) return val
        if (typeof val === 'object' && val !== null) {
            if (
                !Array.isArray(val) &&
                typeof Reflect.get(val, 'name') === 'string' &&
                !Object.hasOwn(val, 'project_name') &&
                !Object.hasOwn(val, 'project') &&
                !Object.hasOwn(val, 'repo') &&
                !Object.hasOwn(val, 'repo_name') &&
                !Object.hasOwn(val, 'id')
            ) {
                return val
            }
            const obj: Record<string, unknown> = { ...val }
            if (obj['name'] === undefined) {
                if ('project_name' in obj && typeof obj['project_name'] === 'string') {
                    obj['name'] = obj['project_name']
                } else if ('project' in obj && typeof obj['project'] === 'string') {
                    obj['name'] = obj['project']
                } else if ('repo' in obj && typeof obj['repo'] === 'string') {
                    obj['name'] = obj['repo']
                } else if ('repo_name' in obj && typeof obj['repo_name'] === 'string') {
                    obj['name'] = obj['repo_name']
                } else if (
                    'project_number' in obj &&
                    (typeof obj['project_number'] === 'string' ||
                        typeof obj['project_number'] === 'number')
                ) {
                    obj['name'] = String(obj['project_number'])
                } else if (
                    'id' in obj &&
                    (typeof obj['id'] === 'string' || typeof obj['id'] === 'number')
                ) {
                    obj['name'] = String(obj['id'])
                }
            }
            // [INVARIANT] Preserve conflicting or tainted aliases so .strict() fails closed instead of dropping them.
            if (
                typeof obj['name'] === 'string' &&
                obj['name'].length <= 255 &&
                !PROJECT_KEY_CONTROL_CHAR_RE.test(obj['name'])
            ) {
                const canonicalNorm = obj['name'].trim().toLowerCase()
                for (const aliasKey of ['project_name', 'project', 'repo', 'repo_name', 'id'] as const) {
                    const aliasVal = obj[aliasKey]
                    const isUntaintedAlias =
                        typeof aliasVal === 'number' ||
                        (typeof aliasVal === 'string' &&
                            aliasVal.length <= 255 &&
                            !PROJECT_KEY_CONTROL_CHAR_RE.test(aliasVal))
                    if (
                        aliasVal === undefined ||
                        (isUntaintedAlias &&
                            String(aliasVal).trim().toLowerCase() === canonicalNorm)
                    ) {
                        Reflect.deleteProperty(obj, aliasKey)
                    }
                }
            }
            return obj
        }
        return val
    },
    z
        .object({
            name: z
                .string()
                .max(255)
                .describe('The key/name or project number of the project to retrieve.'),
            project_number: relaxedNumber().optional(),
        })
        .strict()
)

export const ListProjectsSchemaMcp = z.object({}).strict()

export const ProjectOutputSchema = z
    .object({
        success: z.boolean().optional(),
        project: z
            .object({
                name: z.string(),
                path: z.string(),
                project_number: z.number().optional(),
                audit_profile: z.array(z.string()).optional(),
                audit_matchers: z.record(z.string(), z.array(z.string())).optional(),
            })
            .optional(),
        projects: z
            .record(
                z.string(),
                z.object({
                    path: z.string(),
                    project_number: z.number().optional(),
                    audit_profile: z.array(z.string()).optional(),
                    audit_matchers: z.record(z.string(), z.array(z.string())).optional(),
                })
            )
            .optional(),
        items: z.array(z.record(z.string(), z.unknown())).optional(),
        data: z.array(z.record(z.string(), z.unknown())).optional(),
        message: z.string().optional(),
        error: z.string().optional(),
    })
    .extend(ErrorFieldsMixin.shape)
