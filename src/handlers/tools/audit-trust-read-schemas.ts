/**
 * [INTENT] Read-side (`get_audit_trust`, `list_audit_runs`) dual schemas and alias promotion helpers.
 * [BOUNDARY] `normalizeAuditReadAliases` gates alias promotion on `getRequestContext()?.agentHealing !== false`
 * (leaving aliases unpromoted under `--no-agent-healing`) and throws ValidationError on conflicting values.
 */
import { z } from 'zod'
import { ValidationError } from '../../types/errors.js'
import { AUDIT_PROFILE_SLUG_RE } from '../../utils/project-registry-guards.js'
import { getRequestContext } from '../../utils/request-context.js'
import { parseCanonicalNonNegativeInt, parseCanonicalPositiveInt } from '../../utils/safe-positive-int.js'
import { isRecord } from '../../utils/type-guards.js'
import { sameWorkspaceScope, type RegistryEntry } from '../../utils/workspace-registry-match.js'
import {
    MAX_QUERY_PATHS,
    omitPromotedAliasKeys,
    promoteAliasField,
} from './audit-trust-paths.js'
import { relaxedNumber } from './schemas.js'

export const GIT_SHA_HEX_RE = /^[0-9a-f]{7,40}$/i
export const AUDIT_MODEL_CONTROL_RE = /[\p{Cc}\u2028\u2029]/u
export const MAX_AUDIT_MODEL_LEN = 128
const ISO_TIMESTAMP_RE =
    /^(\d{4})-(\d{2})-(\d{2})(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:?\d{2}))?$/

export function isValidIsoTimestamp(raw: string): boolean {
    if (AUDIT_MODEL_CONTROL_RE.test(raw)) return false
    const trimmed = raw.trim()
    const match = ISO_TIMESTAMP_RE.exec(trimmed)
    if (match === null) return false
    const y = Number(match[1])
    const m = Number(match[2])
    const d = Number(match[3])
    const cal = new Date(Date.UTC(y, m - 1, d))
    if (cal.getUTCFullYear() !== y || cal.getUTCMonth() + 1 !== m || cal.getUTCDate() !== d) {
        return false
    }
    return Number.isFinite(Date.parse(trimmed))
}

export const eqScalar = (a: unknown, b: unknown): boolean =>
    (typeof a === 'string' || typeof a === 'number') &&
    (typeof b === 'string' || typeof b === 'number') &&
    String(a).trim() === String(b).trim()

export const eqModel = (a: unknown, b: unknown): boolean =>
    typeof a === 'string' &&
    typeof b === 'string' &&
    !AUDIT_MODEL_CONTROL_RE.test(a) &&
    !AUDIT_MODEL_CONTROL_RE.test(b) &&
    a.trim() === b.trim()

export const eqTrim = (a: unknown, b: unknown): boolean =>
    typeof a === 'string' &&
    typeof b === 'string' &&
    !AUDIT_MODEL_CONTROL_RE.test(a) &&
    !AUDIT_MODEL_CONTROL_RE.test(b) &&
    a.trim() === b.trim()

export const eqSha = (a: unknown, b: unknown): boolean =>
    typeof a === 'string' &&
    typeof b === 'string' &&
    !AUDIT_MODEL_CONTROL_RE.test(a) &&
    !AUDIT_MODEL_CONTROL_RE.test(b) &&
    a.trim().toLowerCase() === b.trim().toLowerCase()

export const StrictAuditModelSchema = z
    .string()
    .max(MAX_AUDIT_MODEL_LEN)
    .refine((v) => !AUDIT_MODEL_CONTROL_RE.test(v), {
        error: 'model must not contain control characters or line separators.',
    })
    .refine((v) => v.trim().length >= 1, {
        error: 'model cannot be empty or whitespace.',
    })

export const coercedPosInt = z.preprocess(
    (v) => (typeof v === 'string' ? (parseCanonicalPositiveInt(v) ?? v) : v),
    z.number().int().positive()
)

export const coercedNonNegInt = z.preprocess(
    (v) => (typeof v === 'string' ? (parseCanonicalNonNegativeInt(v) ?? v) : v),
    z.number().int().min(0).max(100_000)
)

export const GetAuditTrustSchemaMcp = z
    .object({
        workspace_id: z.string().max(255).optional().describe('Target workspace identifier.'),
        workspaceId: z.string().max(255).optional().describe('Alias for workspace_id.'),
        project_number: relaxedNumber().optional().describe('Target numeric project identifier.'),
        projectNumber: relaxedNumber().optional().describe('Alias for project_number.'),
        paths: z
            .array(z.string().max(512))
            .max(MAX_QUERY_PATHS)
            .optional()
            .describe('Optional repo-relative POSIX file or directory paths to evaluate (use paths, not scope_paths; omit for full repository; use list_audit_runs to filter by audit_kind or view run history).'),
    })
    .strict()

export const GetAuditTrustStrictSchema = z
    .object({
        workspace_id: z.string().min(1).max(255).refine((s) => s.trim() !== '', {
            error: 'workspace_id cannot be empty or whitespace.',
        }).optional(),
        project_number: coercedPosInt.optional(),
        paths: z.array(z.string().max(512)).min(1).max(MAX_QUERY_PATHS).optional(),
    })
    .strict()

export const ListAuditRunsSchemaMcp = z
    .object({
        workspace_id: z
            .string()
            .max(255)
            .optional()
            .describe("Target workspace identifier (or '*' to list runs across all workspaces)."),
        workspaceId: z.string().max(255).optional().describe('Alias for workspace_id.'),
        project_number: relaxedNumber().optional().describe('Optional numeric project filter.'),
        projectNumber: relaxedNumber().optional().describe('Alias for project_number.'),
        audit_kind: z.string().max(64).optional().describe('Optional audit_kind slug filter.'),
        auditKind: z.string().max(64).optional().describe('Alias for audit_kind.'),
        tier: z
            .enum(['core', 'supplementary', 'domain'])
            .optional()
            .describe("Optional audit tier filter ('core' | 'supplementary' | 'domain')."),
        outcome: z
            .enum(['converged', 'passed', 'findings_open'])
            .optional()
            .describe("Optional outcome filter ('converged' | 'passed' | 'findings_open')."),
        head_sha: z.string().max(64).optional().describe('Optional Git commit SHA filter (7-40 hex chars; exact or prefix match).'),
        headSha: z.string().max(64).optional().describe('Alias for head_sha.'),
        model: z.string().max(MAX_AUDIT_MODEL_LEN).optional().describe('Optional exact model provenance filter.'),
        model_id: z.string().max(MAX_AUDIT_MODEL_LEN).optional().describe('Alias for model.'),
        modelId: z.string().max(MAX_AUDIT_MODEL_LEN).optional().describe('Alias for model.'),
        since: z
            .string()
            .max(64)
            .optional()
            .describe('Optional ISO-8601 timestamp lower bound (inclusive: audited_at >= since).'),
        limit: relaxedNumber().optional().describe('Maximum runs to return (1..500, default: 50).'),
        offset: relaxedNumber().optional().describe('Pagination offset (0..100000, default: 0).'),
    })
    .strict()

export const ListAuditRunsStrictSchema = z
    .object({
        workspace_id: z.string().min(1).max(255).refine((s) => s.trim() !== '', {
            error: 'workspace_id cannot be empty or whitespace.',
        }).optional(),
        project_number: coercedPosInt.optional(),
        audit_kind: z.string().regex(AUDIT_PROFILE_SLUG_RE, {
            error: 'audit_kind must match /^[a-z][a-z0-9-]{1,63}$/.',
        }).optional(),
        tier: z.enum(['core', 'supplementary', 'domain']).optional(),
        outcome: z.enum(['converged', 'passed', 'findings_open']).optional(),
        head_sha: z.string().regex(GIT_SHA_HEX_RE, { error: 'head_sha must be a 7..40 character hexadecimal Git commit SHA.' }).transform((v) => v.toLowerCase()).optional(),
        model: StrictAuditModelSchema.optional(),
        since: z
            .string()
            .min(1)
            .max(64)
            .refine(isValidIsoTimestamp, {
                error: 'since must be a valid ISO-8601 date (YYYY-MM-DD) or UTC/offset timestamp.',
            })
            .transform((v) => new Date(v.trim()).toISOString())
            .optional(),
        limit: coercedPosInt.refine((n) => n <= 500, {
            error: 'limit must be between 1 and 500.',
        }).optional(),
        offset: coercedNonNegInt.optional(),
    })
    .strict()

export function normalizeAuditReadAliases(
    params: unknown,
    registry?: Record<string, RegistryEntry | undefined>
): Record<string, unknown> {
    const raw = params ?? {}
    if (!isRecord(raw)) throw new ValidationError('Expected an options object.')
    const out: Record<string, unknown> = { ...raw }
    const omitted = new Set<string>()
    if (getRequestContext()?.agentHealing !== false) {
        const sameWs = (a: unknown, b: unknown): boolean =>
            typeof a === 'string' && typeof b === 'string'
                ? (a.trim() === '*' && b.trim() === '*') || sameWorkspaceScope(a, b, registry)
                : a === b
        promoteAliasField(raw, out, 'workspace_id', 'workspaceId', sameWs, omitted)
        promoteAliasField(raw, out, 'workspace_id', 'repo', sameWs, omitted)
        promoteAliasField(raw, out, 'workspace_id', 'repo_name', sameWs, omitted)
        promoteAliasField(raw, out, 'project_number', 'projectNumber', eqScalar, omitted)
        promoteAliasField(raw, out, 'audit_kind', 'auditKind', eqTrim, omitted)
        promoteAliasField(raw, out, 'head_sha', 'headSha', eqSha, omitted)
        promoteAliasField(raw, out, 'model', 'model_id', eqModel, omitted)
        promoteAliasField(raw, out, 'model', 'modelId', eqModel, omitted)
    }
    // [INVARIANT] Skip trim on control chars or whitespace-only strings so subsequent strict schema validation rejects them instead of normalizing them away.
    if (typeof out['audit_kind'] === 'string' && !AUDIT_MODEL_CONTROL_RE.test(out['audit_kind']) && out['audit_kind'].trim() !== '') {
        out['audit_kind'] = out['audit_kind'].trim()
    }
    if (typeof out['head_sha'] === 'string' && !AUDIT_MODEL_CONTROL_RE.test(out['head_sha']) && out['head_sha'].trim() !== '') {
        out['head_sha'] = out['head_sha'].trim()
    }
    if (typeof out['model'] === 'string' && !AUDIT_MODEL_CONTROL_RE.test(out['model']) && out['model'].trim() !== '') {
        out['model'] = out['model'].trim()
    }
    return omitPromotedAliasKeys(out, omitted)
}
