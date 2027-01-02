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

/**
 * [INTENT] Empty `{}` is intentionally deferred to handler-side `validateOptionalAuditMatchers`
 * so both empty and invalid matchers return structured recoverable `VALIDATION_ERROR` responses.
 * [INVARIANT] Bounded `<= 32` own-key cap runs in `AuditMatchersSchemaMcp` preprocess *before*
 * Zod v4 `z.record()` clones/validates arbitrary entries.
 */
const MAX_AUDIT_MATCHERS_KEYS = 32
const AuditMatchersRecordSchemaMcp = z
    .record(z.string().max(64), z.array(z.string().max(512)).max(32))
    .refine(
        (obj) => Object.keys(obj).length <= MAX_AUDIT_MATCHERS_KEYS,
        { error: 'audit_matchers must contain at most 32 entries.' }
    )

/**
 * [INVARIANT] Reject own `__proto__`/`constructor`/`prototype` keys and oversized maps before
 * Zod v4 `z.record()` silently strips `'__proto__'` or clones excess keys during pre-handler validation.
 */
const AuditMatchersSchemaMcp = z.preprocess((val: unknown) => {
    if (isRecord(val)) {
        for (const key of FORBIDDEN_RAW_MATCHER_KEY_LIST) {
            if (Object.hasOwn(val, key)) {
                return `Forbidden audit_matchers key: '${key}'`
            }
        }
        let keyCount = 0
        for (const key in val) {
            if (!Object.hasOwn(val, key)) continue
            keyCount++
            if (keyCount > MAX_AUDIT_MATCHERS_KEYS) {
                return 'audit_matchers must contain at most 32 entries.'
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
            .nullable()
            .optional()
            .describe(
                'Optional supplementary/domain audit slugs (1..32 lowercase slugs matching /^[a-z][a-z0-9-]{1,63}$/). Omit to preserve existing audit_profile; pass null to clear back to default.'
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

const PROJECT_NAME_ALIAS_KEYS = [
    'project_name',
    'project',
    'repo',
    'repo_name',
    'workspace_id',
    'workspaceId',
    'workspace',
] as const

const PROJECT_ALIAS_CLEANUP_KEYS = [...PROJECT_NAME_ALIAS_KEYS, 'id'] as const

function resolveProjectNameAlias(obj: Record<string, unknown>): string | undefined {
    for (const key of PROJECT_NAME_ALIAS_KEYS) {
        if (Object.hasOwn(obj, key) && typeof obj[key] === 'string') return obj[key]
    }
    for (const key of ['project_number', 'id'] as const) {
        const val = Object.hasOwn(obj, key) ? obj[key] : undefined
        if (typeof val === 'string' || typeof val === 'number') return String(val)
    }
    return undefined
}

export const GetProjectSchemaMcp = z.preprocess(
    (val: unknown) => {
        if (getRequestContext()?.agentHealing === false) return val
        if (isRecord(val)) {
            if (
                typeof Reflect.get(val, 'name') === 'string' &&
                !PROJECT_ALIAS_CLEANUP_KEYS.some((key) => Object.hasOwn(val, key))
            ) {
                return val
            }
            const obj: Record<string, unknown> = { ...val }
            if (obj['name'] === undefined) {
                const resolved = resolveProjectNameAlias(obj)
                if (resolved !== undefined) obj['name'] = resolved
            }
            // [INVARIANT] Preserve conflicting or tainted aliases so .strict() fails closed instead of dropping them.
            if (
                typeof obj['name'] === 'string' &&
                obj['name'].length <= 255 &&
                !PROJECT_KEY_CONTROL_CHAR_RE.test(obj['name'])
            ) {
                const canonicalNorm = obj['name'].trim().toLowerCase()
                for (const aliasKey of PROJECT_ALIAS_CLEANUP_KEYS) {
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
