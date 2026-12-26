/**
 * Audit-trust dual schemas and alias-promotion parsers.
 * [INTENT] Separates relaxed SDK-facing `*SchemaMcp` contracts from strict validation parsers.
 * [BOUNDARY] `parseRecordAuditRunInput` and `normalizeAuditReadAliases` gate alias promotion
 * (and nested `normalizeFindingCountsAliases` calls in `parseRecordAuditRunInput`) on
 * `getRequestContext()?.agentHealing !== false` (leaving aliases unpromoted under `--no-agent-healing`),
 * while direct `normalizeFindingCountsAliases` calls promote unconditionally and throw ValidationError on conflicts.
 */
import { z } from 'zod'
import type {
    AuditFindingCounts,
    AuditRunOutcome,
    AuditRunTier,
} from '../../database/core/audit-runs-interfaces.js'
import { ValidationError } from '../../types/errors.js'
import { AUDIT_PROFILE_SLUG_RE } from '../../utils/project-registry-guards.js'
import { getRequestContext } from '../../utils/request-context.js'
import { parseCanonicalNonNegativeInt, parseCanonicalPositiveInt } from '../../utils/safe-positive-int.js'
import { isRecord } from '../../utils/type-guards.js'
import { sameWorkspaceScope, type RegistryEntry } from '../../utils/workspace-registry-match.js'
import {
    BIG_FOUR_CORE_AUDITS,
    BIG_FOUR_CORE_AUDIT_SET,
    DEFAULT_SUPPLEMENTARY_AUDIT_PROFILE,
    KNOWN_DOMAIN_AUDIT_SET,
    MAX_AUDIT_PATH_BYTES,
    MAX_QUERY_PATHS,
    MAX_SCOPE_PATHS,
    assertAllowedAuditKind,
    assertMonotonicOutcomeCounts,
    inferAndValidateTier,
    normalizeAuditRepoPath,
    normalizeFindingCountsAliases,
    normalizeQueryPathsList,
    normalizeScopePathsList,
    omitPromotedAliasKeys,
    promoteAliasField,
} from './audit-trust-paths.js'
import { relaxedNumber } from './schemas.js'

export {
    BIG_FOUR_CORE_AUDITS,
    BIG_FOUR_CORE_AUDIT_SET,
    DEFAULT_SUPPLEMENTARY_AUDIT_PROFILE,
    KNOWN_DOMAIN_AUDIT_SET,
    MAX_AUDIT_PATH_BYTES,
    MAX_QUERY_PATHS,
    MAX_SCOPE_PATHS,
    normalizeAuditRepoPath,
    normalizeFindingCountsAliases,
    normalizeQueryPathsList,
    normalizeScopePathsList,
}

const GIT_SHA_HEX_RE = /^[0-9a-f]{7,40}$/i
const AUDIT_MODEL_CONTROL_RE = /[\p{Cc}\u2028\u2029]/u
const MAX_AUDIT_MODEL_LEN = 128
const ISO_TIMESTAMP_RE =
    /^(\d{4})-(\d{2})-(\d{2})(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:?\d{2}))?$/

function isValidIsoTimestamp(raw: string): boolean {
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

const eqScalar = (a: unknown, b: unknown): boolean =>
    (typeof a === 'string' || typeof a === 'number') &&
    (typeof b === 'string' || typeof b === 'number') &&
    String(a).trim() === String(b).trim()

const eqModel = (a: unknown, b: unknown): boolean =>
    typeof a === 'string' &&
    typeof b === 'string' &&
    !AUDIT_MODEL_CONTROL_RE.test(a) &&
    !AUDIT_MODEL_CONTROL_RE.test(b) &&
    a.trim() === b.trim()

const FINDING_COUNT_KEYS = ['critical', 'high', 'moderate', 'low'] as const

const eqFindingCounts = (a: unknown, b: unknown): boolean => {
    if (!isRecord(a) || !isRecord(b)) return false
    try {
        const na = normalizeFindingCountsAliases(a)
        const nb = normalizeFindingCountsAliases(b)
        for (const k of [...Object.keys(na), ...Object.keys(nb)]) {
            if (!(FINDING_COUNT_KEYS as readonly string[]).includes(k)) return false
        }
        for (const k of FINDING_COUNT_KEYS) {
            const va = na[k]
            const vb = nb[k]
            if (va === undefined && vb === undefined) continue
            if (!eqScalar(va, vb)) return false
        }
        return true
    } catch {
        return false
    }
}

const StrictAuditModelSchema = z
    .string()
    .max(MAX_AUDIT_MODEL_LEN)
    .refine((v) => !AUDIT_MODEL_CONTROL_RE.test(v), {
        error: 'model must not contain control characters or line separators.',
    })
    .refine((v) => v.trim().length >= 1, {
        error: 'model cannot be empty or whitespace.',
    })

const coercedPosInt = z.preprocess(
    (v) => (typeof v === 'string' ? (parseCanonicalPositiveInt(v) ?? v) : v),
    z.number().int().positive()
)

const coercedNonNegInt = z.preprocess(
    (v) => (typeof v === 'string' ? (parseCanonicalNonNegativeInt(v) ?? v) : v),
    z.number().int().min(0).max(100_000)
)

const FindingCountsMcpSchema = z
    .object({
        critical: relaxedNumber().optional().describe('Critical finding count (>= 0)'),
        high: relaxedNumber().optional().describe('High finding count (>= 0)'),
        moderate: relaxedNumber().optional().describe('Moderate finding count (>= 0)'),
        medium: relaxedNumber().optional().describe('Alias for moderate.'),
        low: relaxedNumber().optional().describe('Low finding count (>= 0)'),
    })
    .strict()

const FindingCountsStrictSchema = z
    .object({
        critical: coercedNonNegInt.optional(),
        high: coercedNonNegInt.optional(),
        moderate: coercedNonNegInt.optional(),
        low: coercedNonNegInt.optional(),
    })
    .strict()

export const RecordAuditRunSchemaMcp = z
    .object({
        workspace_id: z
            .string()
            .max(255)
            .optional()
            .describe('Explicit registered workspace identifier (e.g. "memory-journal-mcp").'),
        workspaceId: z.string().max(255).optional().describe('Alias for workspace_id.'),
        project_number: relaxedNumber()
            .optional()
            .describe('Explicit registered numeric project identifier.'),
        projectNumber: relaxedNumber().optional().describe('Alias for project_number.'),
        audit_kind: z
            .string()
            .max(64)
            .optional()
            .describe(
                'Canonical audit slug (/^[a-z][a-z0-9-]{1,63}$/, e.g. "code-quality", "comments", "performance", "security", "doc-audit", "briefing-audit").'
            ),
        auditKind: z.string().max(64).optional().describe('Alias for audit_kind.'),
        tier: z
            .enum(['core', 'supplementary', 'domain'])
            .optional()
            .describe("Audit tier ('core' for Big Four; 'supplementary' or 'domain' otherwise; auto-inferred when omitted)."),
        scope_paths: z
            .array(z.string().max(512))
            .max(MAX_SCOPE_PATHS)
            .optional()
            .describe('Repo-relative POSIX paths covered by the run, or ["*"] for full-repo audits (default: ["*"]).'),
        scopePaths: z
            .array(z.string().max(512))
            .max(MAX_SCOPE_PATHS)
            .optional()
            .describe('Alias for scope_paths.'),
        head_sha: z
            .string()
            .max(64)
            .optional()
            .describe('Git commit SHA (7-40 hex chars) audited by this run.'),
        headSha: z.string().max(64).optional().describe('Alias for head_sha.'),
        pass_count: relaxedNumber()
            .optional()
            .describe('Number of sequential audit passes completed (1..100; converged requires >= 2).'),
        passCount: relaxedNumber().optional().describe('Alias for pass_count.'),
        outcome: z
            .enum(['converged', 'passed', 'findings_open'])
            .describe("Run outcome: 'converged' (>= 2 passes, 0 open including low), 'passed' (>= 1 pass, 0 open including low), or 'findings_open' (>= 1 open finding, including unfixed low)."),
        open_counts: FindingCountsMcpSchema.optional().describe(
            'Unresolved open finding counts ({ critical, high, moderate, low }; accepts medium as alias for moderate). Defaults to all 0 on converged/passed.'
        ),
        openCounts: FindingCountsMcpSchema.optional().describe('Alias for open_counts.'),
        fixed_counts: FindingCountsMcpSchema.optional().describe(
            'Optional telemetry counts of findings remediated during the run ({ critical, high, moderate, low }; accepts medium as alias for moderate; never penalized).'
        ),
        fixedCounts: FindingCountsMcpSchema.optional().describe('Alias for fixed_counts.'),
        entry_id: relaxedNumber()
            .optional()
            .describe(
                'Optional active journal entry ID in the same workspace_id documenting this run (omit for cross-repo milestones logged in another workspace).'
            ),
        entryId: relaxedNumber().optional().describe('Alias for entry_id.'),
        model: z
            .string()
            .max(MAX_AUDIT_MODEL_LEN)
            .optional()
            .describe('Optional provenance model identifier using "<model>" or "<model> (<effort>)" (e.g. "gemini-4-carbon (medium)").'),
        model_id: z.string().max(MAX_AUDIT_MODEL_LEN).optional().describe('Alias for model.'),
        modelId: z.string().max(MAX_AUDIT_MODEL_LEN).optional().describe('Alias for model.'),
        audited_at: z
            .string()
            .max(64)
            .optional()
            .describe('Optional ISO-8601 UTC timestamp of the audit run (defaults to current time).'),
        auditedAt: z.string().max(64).optional().describe('Alias for audited_at.'),
    })
    .strict()

const RecordAuditRunStrictObjectSchema = z
    .object({
        workspace_id: z.string().min(1).max(255),
        project_number: coercedPosInt,
        audit_kind: z.string().regex(AUDIT_PROFILE_SLUG_RE, {
            error: 'audit_kind must match /^[a-z][a-z0-9-]{1,63}$/.',
        }),
        tier: z.enum(['core', 'supplementary', 'domain']).optional(),
        scope_paths: z.array(z.string().max(512)).min(1).max(MAX_SCOPE_PATHS).optional(),
        head_sha: z.string().regex(GIT_SHA_HEX_RE, {
            error: 'head_sha must be a 7..40 character hexadecimal Git commit SHA.',
        }),
        pass_count: coercedPosInt.refine((n) => n <= 100, {
            error: 'pass_count must be between 1 and 100.',
        }),
        outcome: z.enum(['converged', 'passed', 'findings_open']),
        open_counts: FindingCountsStrictSchema.optional(),
        fixed_counts: FindingCountsStrictSchema.optional(),
        entry_id: coercedPosInt.optional(),
        model: StrictAuditModelSchema.optional(),
        audited_at: z
            .string()
            .max(64)
            .refine(isValidIsoTimestamp, {
                error: 'audited_at must be a valid ISO-8601 timestamp.',
            })
            .optional(),
    })
    .strict()

export interface ValidatedRecordAuditRun {
    workspaceId: string
    projectNumber: number
    auditKind: string
    tier: AuditRunTier
    scopePaths: string[]
    headSha: string
    passCount: number
    outcome: AuditRunOutcome
    openCounts: AuditFindingCounts
    fixedCounts?: AuditFindingCounts
    entryId?: number
    model?: string
    auditedAt?: string
}

function toFullCounts(raw?: z.infer<typeof FindingCountsStrictSchema>): AuditFindingCounts {
    return {
        critical: raw?.critical ?? 0,
        high: raw?.high ?? 0,
        moderate: raw?.moderate ?? 0,
        low: raw?.low ?? 0,
    }
}

export function parseRecordAuditRunInput(
    params: unknown,
    registry?: Record<string, RegistryEntry | undefined>
): ValidatedRecordAuditRun {
    if (!isRecord(params)) {
        throw new ValidationError('record_audit_run requires an input object.')
    }
    const out: Record<string, unknown> = { ...params }
    const omitted = new Set<string>()
    const healingEnabled = getRequestContext()?.agentHealing !== false
    if (healingEnabled) {
        const eqSha = (a: unknown, b: unknown): boolean =>
            typeof a === 'string' && typeof b === 'string'
                ? a.trim().toLowerCase() === b.trim().toLowerCase()
                : a === b
        const eqWs = (a: unknown, b: unknown): boolean =>
            typeof a === 'string' && typeof b === 'string' ? sameWorkspaceScope(a, b, registry) : a === b
        const eqTrim = (a: unknown, b: unknown): boolean =>
            typeof a === 'string' && typeof b === 'string' ? a.trim() === b.trim() : a === b
        promoteAliasField(params, out, 'workspace_id', 'workspaceId', eqWs, omitted)
        promoteAliasField(params, out, 'workspace_id', 'repo', eqWs, omitted)
        promoteAliasField(params, out, 'workspace_id', 'repo_name', eqWs, omitted)
        promoteAliasField(params, out, 'project_number', 'projectNumber', eqScalar, omitted)
        promoteAliasField(params, out, 'audit_kind', 'auditKind', eqTrim, omitted)
        promoteAliasField(params, out, 'scope_paths', 'scopePaths', undefined, omitted)
        promoteAliasField(params, out, 'scope_paths', 'scope', undefined, omitted)
        promoteAliasField(params, out, 'head_sha', 'headSha', eqSha, omitted)
        promoteAliasField(params, out, 'pass_count', 'passCount', eqScalar, omitted)
        promoteAliasField(params, out, 'open_counts', 'openCounts', eqFindingCounts, omitted)
        promoteAliasField(params, out, 'fixed_counts', 'fixedCounts', eqFindingCounts, omitted)
        if (isRecord(out['open_counts'])) {
            out['open_counts'] = normalizeFindingCountsAliases(out['open_counts'])
        }
        if (isRecord(out['fixed_counts'])) {
            out['fixed_counts'] = normalizeFindingCountsAliases(out['fixed_counts'])
        }
        promoteAliasField(params, out, 'entry_id', 'entryId', eqScalar, omitted)
        promoteAliasField(params, out, 'model', 'model_id', eqModel, omitted)
        promoteAliasField(params, out, 'model', 'modelId', eqModel, omitted)
        promoteAliasField(params, out, 'audited_at', 'auditedAt', undefined, omitted)
    }
    if (typeof out['head_sha'] === 'string') out['head_sha'] = out['head_sha'].trim()
    if (typeof out['audit_kind'] === 'string') out['audit_kind'] = out['audit_kind'].trim()
    // [INVARIANT] Skip trim when control chars are present so leading/trailing \n or \t cannot be stripped before StrictAuditModelSchema rejects them (shared guard at list_audit_runs).
    if (typeof out['model'] === 'string' && !AUDIT_MODEL_CONTROL_RE.test(out['model'])) {
        out['model'] = out['model'].trim()
    }

    const parsed = RecordAuditRunStrictObjectSchema.parse(omitPromotedAliasKeys(out, omitted))
    const wsTrimmed = parsed.workspace_id.trim()
    if (wsTrimmed === '' || wsTrimmed === '*' || wsTrimmed.toLowerCase() === 'default') {
        throw new ValidationError(
            "record_audit_run requires an explicit registered workspace_id (cannot be blank, '*', or 'default')."
        )
    }
    assertAllowedAuditKind(parsed.audit_kind, wsTrimmed, registry)
    const scopePaths = normalizeScopePathsList(parsed.scope_paths)
    const tier = inferAndValidateTier(parsed.audit_kind, parsed.tier)
    const openCounts = toFullCounts(parsed.open_counts)
    assertMonotonicOutcomeCounts(parsed.outcome, parsed.pass_count, openCounts)

    return {
        workspaceId: wsTrimmed,
        projectNumber: parsed.project_number,
        auditKind: parsed.audit_kind,
        tier,
        scopePaths,
        headSha: parsed.head_sha.toLowerCase(),
        passCount: parsed.pass_count,
        outcome: parsed.outcome,
        openCounts,
        ...(parsed.fixed_counts !== undefined ? { fixedCounts: toFullCounts(parsed.fixed_counts) } : {}),
        ...(parsed.entry_id !== undefined ? { entryId: parsed.entry_id } : {}),
        ...(parsed.model !== undefined ? { model: parsed.model.trim() } : {}),
        ...(parsed.audited_at !== undefined ? { auditedAt: new Date(parsed.audited_at.trim()).toISOString() } : {}),
    }
}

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
        const eqTrim = (a: unknown, b: unknown): boolean =>
            typeof a === 'string' && typeof b === 'string' ? a.trim() === b.trim() : a === b
        const eqSha = (a: unknown, b: unknown): boolean =>
            typeof a === 'string' && typeof b === 'string'
                ? a.trim().toLowerCase() === b.trim().toLowerCase()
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
    if (typeof out['audit_kind'] === 'string' && out['audit_kind'].trim() !== '') {
        out['audit_kind'] = out['audit_kind'].trim()
    }
    if (typeof out['head_sha'] === 'string' && out['head_sha'].trim() !== '') {
        out['head_sha'] = out['head_sha'].trim()
    }
    if (typeof out['model'] === 'string' && !AUDIT_MODEL_CONTROL_RE.test(out['model']) && out['model'].trim() !== '') {
        out['model'] = out['model'].trim()
    }
    return omitPromotedAliasKeys(out, omitted)
}

export {
    AuditRunOutputRecordSchema,
    RecordAuditRunOutputSchema,
    GetAuditTrustOutputSchema,
    ListAuditRunsOutputSchema,
} from './audit-trust-output-schemas.js'
