import * as path from 'node:path'
import { z } from 'zod'
import { ValidationError } from '../../types/errors.js'
import {
    PROJECT_KEY_CONTROL_CHAR_RE,
    isForbiddenProjectKey,
} from '../../utils/project-registry-guards.js'
import { ErrorFieldsMixin } from './error-fields-mixin.js'
import { relaxedNumber, StrictProjectNumberSchema } from './schemas/constants-and-primitives.js'
import { parseCanonicalPositiveInt, parsePositiveProjectNumber } from '../../utils/safe-positive-int.js'
import { getRequestContext } from '../../utils/request-context.js'
import { isRecord } from '../../utils/type-guards.js'

const PATH_LIKE_GIT_TARGET_RE = /[/\\:%~]|^\s|\s$|^\.|\.$|\.\./
const WIN32_DRIVE_ABS_RE = /^[A-Za-z]:[\\/]/
const WIN32_UNC_ABS_RE = /^[\\/]{2}[^.\\/?]+[\\/][^\\/]+/

export function isPathLikeGitTarget(target: string): boolean {
    return target.includes('\0') || PATH_LIKE_GIT_TARGET_RE.test(target)
}

/** Return true only for explicit absolute paths (drive/UNC on win32, POSIX root otherwise); callers reject drive-root-relative, drive-relative, and cross-OS prefixes when false on `networkTransport`. */
export function isCrossPlatformAbsolutePath(candidate: string): boolean {
    if (process.platform === 'win32') {
        return WIN32_DRIVE_ABS_RE.test(candidate) || WIN32_UNC_ABS_RE.test(candidate)
    }
    return path.posix.isAbsolute(candidate)
}

export function parseGitProjectNumber(raw: number | string | undefined): number | undefined {
    if (raw === undefined) return undefined
    const parsed = parsePositiveProjectNumber(raw)
    if (parsed === undefined) {
        throw new ValidationError(
            `Invalid project_number '${String(raw)}': expected a positive integer.`
        )
    }
    return parsed
}

export function assertNonBlankGitTargetFields(input: {
    repo?: string | undefined
    repo_name?: string | undefined
    workspace_id?: string | undefined
    workspaceId?: string | undefined
}): void {
    for (const [key, val] of [
        ['repo', input.repo],
        ['repo_name', input.repo_name],
        ['workspace_id', input.workspace_id],
        ['workspaceId', input.workspaceId],
    ] as const) {
        if (val === undefined) continue
        const trimmed = val.trim()
        if (
            trimmed === '' ||
            val.length > 255 ||
            PROJECT_KEY_CONTROL_CHAR_RE.test(val) ||
            (trimmed !== '*' && isForbiddenProjectKey(val))
        ) {
            throw new ValidationError(
                `Invalid ${key}: expected a valid repository or workspace identifier.`
            )
        }
    }
}

export {
    assertNoStalenessAliasConflicts,
    CheckEntryStalenessInputSchemaMcp,
    CheckEntryStalenessParseSchema,
} from './git-staleness-schemas.js'

function coerceRelaxed(v: number | string | undefined): number | undefined {
    if (v === undefined) return undefined
    if (typeof v === 'number') {
        return Number.isSafeInteger(v) && v > 0 ? v : Number.NaN
    }
    const trimmed = v.trim()
    if (trimmed === '') return Number.NaN
    return parseCanonicalPositiveInt(trimmed) ?? Number.NaN
}

function coerceCanonicalProject(v: number | string | undefined): number | undefined {
    if (v === undefined) return undefined
    if (typeof v === 'string' && v.trim() === '') return Number.NaN
    return parsePositiveProjectNumber(v) ?? Number.NaN
}

const strictNonBlankString = (fieldName: string, maxLen: number): z.ZodString =>
    z
        .string()
        .min(1, `${fieldName} cannot be empty or whitespace.`)
        .max(maxLen)
        .refine((v) => v.trim().length > 0, {
            error: `${fieldName} cannot be empty or whitespace.`,
        })

const StrictGitTargetSchema = strictNonBlankString('Repository or workspace identifier', 255).refine(
    (v) =>
        !/[\p{Cc}\u2028\u2029]/u.test(v) &&
        (v.trim() === '*' || !isForbiddenProjectKey(v)),
    { error: 'Invalid repository or workspace identifier.' }
)

function rejectAliasesWhenHealingDisabled(
    data: Record<string, unknown>,
    aliasKeys: readonly string[],
    ctx: z.RefinementCtx
): void {
    if (getRequestContext()?.agentHealing !== false) return
    for (const key of aliasKeys) {
        if (data[key] !== undefined) {
            ctx.addIssue({
                code: 'custom',
                path: [key],
                message: `Alias '${key}' is disabled under --no-agent-healing.`,
            })
        }
    }
}

export const GitHistoryOptionsSchema = z.object({
    ref: strictNonBlankString('ref', 255).optional(),
    path: strictNonBlankString('path', 500).optional(),
    maxCount: z.number().int().positive().max(10000).optional(),
    since: strictNonBlankString('since', 64).optional(),
    sortBy: z.enum(['date', 'impact']).optional(),
    scope: strictNonBlankString('scope', 255).optional(),
    techDebtAudit: z.boolean().optional(),
    summary: z.boolean().optional(),
    uncommitted: z.boolean().optional(),
    repo: StrictGitTargetSchema.optional(),
    repo_name: StrictGitTargetSchema.optional(),
    workspace_id: StrictGitTargetSchema.optional(),
    workspaceId: StrictGitTargetSchema.optional(),
    project_number: StrictProjectNumberSchema.optional(),
    cwd: strictNonBlankString('cwd', 500).optional(),
}).strict().superRefine((d, ctx) => {
    rejectAliasesWhenHealingDisabled(d, ['repo_name', 'workspaceId'], ctx)
})

function checkMaxCountConflicts(
    d: { maxCount?: number | string | undefined; max_count?: number | string | undefined; limit?: number | string | undefined },
    ctx: z.RefinementCtx
): void {
    const definedCount =
        (d.maxCount !== undefined ? 1 : 0) +
        (d.max_count !== undefined ? 1 : 0) +
        (d.limit !== undefined ? 1 : 0)
    if (definedCount < 2) return
    const defined: (number | undefined)[] = []
    if (d.maxCount !== undefined) defined.push(coerceRelaxed(d.maxCount))
    if (d.max_count !== undefined) defined.push(coerceRelaxed(d.max_count))
    if (d.limit !== undefined) defined.push(coerceRelaxed(d.limit))
    if (defined.some((v) => !Object.is(v, defined[0]))) {
        ctx.addIssue({
            code: 'custom',
            path: ['maxCount'],
            message: "Conflicting values provided for 'maxCount', 'max_count', or 'limit'.",
        })
    }
}

function coerceGitCountValue(val: unknown): unknown {
    if (typeof val === 'number' || typeof val === 'string') return coerceRelaxed(val)
    return val
}

// [INVARIANT] Short-circuits when agentHealing === false; fails closed on conflicting aliases before deletion; returns raw unchanged if unmodified.
function normalizeGitHistoryOrSearchInput(raw: unknown): unknown {
    if (!isRecord(raw)) return raw
    if (getRequestContext()?.agentHealing === false) return raw
    const rawMaxCount = raw['maxCount']
    const rawMaxUnderscore = raw['max_count']
    const rawLimit = raw['limit']
    const countFields =
        (rawMaxCount !== undefined ? 1 : 0) +
        (rawMaxUnderscore !== undefined ? 1 : 0) +
        (rawLimit !== undefined ? 1 : 0)
    if (countFields >= 2) {
        const coerced: unknown[] = []
        if (rawMaxCount !== undefined) coerced.push(coerceGitCountValue(rawMaxCount))
        if (rawMaxUnderscore !== undefined) coerced.push(coerceGitCountValue(rawMaxUnderscore))
        if (rawLimit !== undefined) coerced.push(coerceGitCountValue(rawLimit))
        if (coerced.some((v) => !Object.is(v, coerced[0]))) {
            throw new ValidationError("Conflicting values provided for 'maxCount', 'max_count', or 'limit'.")
        }
    }
    if (raw['sortBy'] !== undefined && raw['sort_by'] !== undefined && raw['sortBy'] !== raw['sort_by']) {
        throw new ValidationError("Conflicting values provided for 'sortBy' and 'sort_by'.")
    }
    if (
        raw['techDebtAudit'] !== undefined &&
        raw['tech_debt_audit'] !== undefined &&
        raw['techDebtAudit'] !== raw['tech_debt_audit']
    ) {
        throw new ValidationError("Conflicting values provided for 'techDebtAudit' and 'tech_debt_audit'.")
    }

    const needsMaxCountCoerce = typeof rawMaxCount === 'string'
    const needsProjCoerce = typeof raw['project_number'] === 'string'
    const hasMaxUnderscoreKey = Object.hasOwn(raw, 'max_count')
    const hasLimitKey = Object.hasOwn(raw, 'limit')
    const hasSortByKey = Object.hasOwn(raw, 'sort_by')
    const hasTechDebtKey = Object.hasOwn(raw, 'tech_debt_audit')
    if (
        !hasMaxUnderscoreKey &&
        !hasLimitKey &&
        !hasSortByKey &&
        !hasTechDebtKey &&
        !needsMaxCountCoerce &&
        !needsProjCoerce
    ) {
        return raw
    }

    const out: Record<string, unknown> = { ...raw }
    const effectiveMax = rawMaxCount ?? rawMaxUnderscore ?? rawLimit
    if (hasMaxUnderscoreKey) Reflect.deleteProperty(out, 'max_count')
    if (hasLimitKey) Reflect.deleteProperty(out, 'limit')
    if (effectiveMax !== undefined && (needsMaxCountCoerce || rawMaxCount === undefined)) {
        out['maxCount'] = coerceGitCountValue(effectiveMax)
    }
    if (hasSortByKey) {
        if (raw['sort_by'] !== undefined) out['sortBy'] ??= raw['sort_by']
        Reflect.deleteProperty(out, 'sort_by')
    }
    if (hasTechDebtKey) {
        if (raw['tech_debt_audit'] !== undefined) out['techDebtAudit'] ??= raw['tech_debt_audit']
        Reflect.deleteProperty(out, 'tech_debt_audit')
    }
    if (typeof raw['project_number'] === 'string') {
        out['project_number'] = coerceCanonicalProject(raw['project_number'])
    }
    return out
}

export function normalizeGitHistoryInput(raw: unknown): unknown {
    return normalizeGitHistoryOrSearchInput(raw)
}

export function normalizeGitSearchInput(raw: unknown): unknown {
    return normalizeGitHistoryOrSearchInput(raw)
}

export function normalizeGitReleaseInfoInput(raw: unknown): unknown {
    if (!isRecord(raw)) return raw
    if (getRequestContext()?.agentHealing === false) return raw
    if (typeof raw['project_number'] !== 'string') return raw
    return { ...raw, project_number: coerceCanonicalProject(raw['project_number']) }
}

function checkHistoryAndSearchConflicts(
    d: {
        maxCount?: number | string | undefined
        max_count?: number | string | undefined
        limit?: number | string | undefined
        sortBy?: string | undefined
        sort_by?: string | undefined
        techDebtAudit?: boolean | undefined
        tech_debt_audit?: boolean | undefined
    },
    ctx: z.RefinementCtx
): void {
    checkMaxCountConflicts(d, ctx)
    if (d.sortBy !== undefined && d.sort_by !== undefined && d.sortBy !== d.sort_by) {
        ctx.addIssue({
            code: 'custom',
            path: ['sortBy'],
            message: "Conflicting values provided for 'sortBy' and 'sort_by'.",
        })
    }
    if (
        d.techDebtAudit !== undefined &&
        d.tech_debt_audit !== undefined &&
        d.techDebtAudit !== d.tech_debt_audit
    ) {
        ctx.addIssue({
            code: 'custom',
            path: ['techDebtAudit'],
            message: "Conflicting values provided for 'techDebtAudit' and 'tech_debt_audit'.",
        })
    }
}

export const GitHistoryOptionsSchemaMcp = z
    .object({
        ref: z.string().optional().describe('Git reference (branch, tag, commit). Default: HEAD'),
        path: z.string().optional().describe('Filter by specific file or directory path'),
        maxCount: relaxedNumber().optional().describe('Maximum number of commits to return. Default: 50'),
        max_count: relaxedNumber().optional().describe('Alias for maxCount'),
        limit: relaxedNumber().optional().describe('Alias for maxCount'),
        repo: z.string().optional().describe('Target repository or workspace name'),
        repo_name: z.string().optional().describe('Alias for repo'),
        workspace_id: z.string().optional().describe('Target workspace identifier'),
        workspaceId: z.string().optional().describe('Alias for workspace_id'),
        project_number: relaxedNumber().optional().describe('Target GitHub project number'),
        cwd: z.string().optional().describe('Working directory path for git operations'),
        since: z.string().optional().describe('Show commits more recent than a specific date'),
        sortBy: z.string().optional().describe('Sort commits by date or impact score'),
        sort_by: z.string().optional().describe('Alias for sortBy'),
        scope: z.string().optional().describe('Filter commits by a specific scope'),
        techDebtAudit: z.boolean().optional().describe('Filter for high impact commits with low trust or missing validation'),
        tech_debt_audit: z.boolean().optional().describe('Alias for techDebtAudit'),
        summary: z.boolean().optional().describe('Skip per-file diffstat computation for fast commit metadata queries'),
        uncommitted: z.boolean().optional().describe('Include uncommitted working-tree status and diffstat (staged, unstaged, untracked) in uncommitted field'),
    })
    .strict()
    .superRefine((d, ctx) => {
        checkHistoryAndSearchConflicts(d, ctx)
        rejectAliasesWhenHealingDisabled(
            d,
            ['max_count', 'limit', 'sort_by', 'tech_debt_audit', 'repo_name', 'workspaceId'],
            ctx
        )
    })
    .transform((data) => {
        if (getRequestContext()?.agentHealing === false) return data
        const { max_count, limit, sort_by, tech_debt_audit, ...rest } = data
        const resolvedMaxCount = coerceRelaxed(rest.maxCount ?? max_count ?? limit)
        const resolvedProject = coerceCanonicalProject(rest.project_number)
        const resolvedSortBy = rest.sortBy ?? sort_by
        const resolvedTechAudit = rest.techDebtAudit ?? tech_debt_audit
        return {
            ...rest,
            ...(resolvedMaxCount !== undefined ? { maxCount: resolvedMaxCount } : {}),
            ...(resolvedProject !== undefined ? { project_number: resolvedProject } : {}),
            ...(resolvedSortBy !== undefined ? { sortBy: resolvedSortBy } : {}),
            ...(resolvedTechAudit !== undefined ? { techDebtAudit: resolvedTechAudit } : {}),
        }
    })

export const GitSearchOptionsSchema = z.object({
    query: strictNonBlankString('query', 500),
    maxCount: z.number().int().positive().max(10000).optional(),
    sortBy: z.enum(['date', 'impact']).optional(),
    scope: strictNonBlankString('scope', 255).optional(),
    techDebtAudit: z.boolean().optional(),
    summary: z.boolean().optional(),
    repo: StrictGitTargetSchema.optional(),
    repo_name: StrictGitTargetSchema.optional(),
    workspace_id: StrictGitTargetSchema.optional(),
    workspaceId: StrictGitTargetSchema.optional(),
    project_number: StrictProjectNumberSchema.optional(),
    cwd: strictNonBlankString('cwd', 500).optional(),
}).strict().superRefine((d, ctx) => {
    rejectAliasesWhenHealingDisabled(d, ['repo_name', 'workspaceId'], ctx)
})

export const GitSearchOptionsSchemaMcp = z
    .object({
        query: z.string().optional().describe('Search query to match in commit messages'),
        maxCount: relaxedNumber().optional().describe('Maximum number of commits to return. Default: 50'),
        max_count: relaxedNumber().optional().describe('Alias for maxCount'),
        limit: relaxedNumber().optional().describe('Alias for maxCount'),
        repo: z.string().optional().describe('Target repository or workspace name'),
        repo_name: z.string().optional().describe('Alias for repo'),
        workspace_id: z.string().optional().describe('Target workspace identifier'),
        workspaceId: z.string().optional().describe('Alias for workspace_id'),
        project_number: relaxedNumber().optional().describe('Target GitHub project number'),
        cwd: z.string().optional().describe('Working directory path for git operations'),
        sortBy: z.string().optional().describe('Sort commits by date or impact score'),
        sort_by: z.string().optional().describe('Alias for sortBy'),
        scope: z.string().optional().describe('Filter commits by a specific scope'),
        techDebtAudit: z.boolean().optional().describe('Filter for high impact commits with low trust or missing validation'),
        tech_debt_audit: z.boolean().optional().describe('Alias for techDebtAudit'),
        summary: z.boolean().optional().describe('Skip per-file diffstat computation for fast commit search queries'),
    })
    .strict()
    .superRefine((d, ctx) => {
        checkHistoryAndSearchConflicts(d, ctx)
        rejectAliasesWhenHealingDisabled(
            d,
            ['max_count', 'limit', 'sort_by', 'tech_debt_audit', 'repo_name', 'workspaceId'],
            ctx
        )
    })
    .transform((data) => {
        if (getRequestContext()?.agentHealing === false) return data
        const { max_count, limit, sort_by, tech_debt_audit, ...rest } = data
        const resolvedMaxCount = coerceRelaxed(rest.maxCount ?? max_count ?? limit)
        const resolvedProject = coerceCanonicalProject(rest.project_number)
        const resolvedSortBy = rest.sortBy ?? sort_by
        const resolvedTechAudit = rest.techDebtAudit ?? tech_debt_audit
        return {
            ...rest,
            ...(resolvedMaxCount !== undefined ? { maxCount: resolvedMaxCount } : {}),
            ...(resolvedProject !== undefined ? { project_number: resolvedProject } : {}),
            ...(resolvedSortBy !== undefined ? { sortBy: resolvedSortBy } : {}),
            ...(resolvedTechAudit !== undefined ? { techDebtAudit: resolvedTechAudit } : {}),
        }
    })

export const GitReleaseInfoOptionsSchema = z
    .object({
        ref: strictNonBlankString('ref', 255).optional(),
        repo: StrictGitTargetSchema.optional(),
        repo_name: StrictGitTargetSchema.optional(),
        workspace_id: StrictGitTargetSchema.optional(),
        workspaceId: StrictGitTargetSchema.optional(),
        project_number: StrictProjectNumberSchema.optional(),
        cwd: strictNonBlankString('cwd', 500).optional(),
    })
    .strict()
    .superRefine((d, ctx) => {
        rejectAliasesWhenHealingDisabled(d, ['repo_name', 'workspaceId'], ctx)
    })

export const GitReleaseInfoOptionsSchemaMcp = z
    .object({
        ref: z.string().optional().describe('Git reference (branch, tag, commit). Default: HEAD'),
        repo: z.string().optional().describe('Target repository or workspace name'),
        repo_name: z.string().optional().describe('Alias for repo'),
        workspace_id: z.string().optional().describe('Target workspace identifier'),
        workspaceId: z.string().optional().describe('Alias for workspace_id'),
        project_number: relaxedNumber().optional().describe('Target GitHub project number'),
        cwd: z.string().optional().describe('Working directory path for git operations'),
    })
    .strict()
    .superRefine((d, ctx) => {
        rejectAliasesWhenHealingDisabled(d, ['repo_name', 'workspaceId'], ctx)
    })
    .transform((data) => {
        if (getRequestContext()?.agentHealing === false) return data
        const { project_number: rawProject, ...rest } = data
        const resolvedProject = coerceCanonicalProject(rawProject)
        return {
            ...rest,
            ...(resolvedProject !== undefined ? { project_number: resolvedProject } : {}),
        }
    })

export const GitUnreleasedOptionsSchema = z
    .object({
        maxCount: relaxedNumber()
            .optional()
            .describe('Maximum number of unreleased commits to return (default: 100, max: 5000)'),
        max_count: relaxedNumber().optional().describe('Alias for maxCount'),
        limit: relaxedNumber().optional().describe('Alias for maxCount'),
        summary: z
            .boolean()
            .optional()
            .describe('Skip per-file diffstat computation for fast changelog retrieval'),
        repo: z.string().max(255).optional().describe('Target repository or workspace name'),
        repo_name: z.string().max(255).optional().describe('Alias for repo'),
        workspace_id: z.string().max(255).optional().describe('Target workspace identifier'),
        workspaceId: z.string().max(255).optional().describe('Alias for workspace_id'),
        project_number: relaxedNumber().optional().describe('Target GitHub project number'),
        cwd: z.string().max(500).optional().describe('Working directory path for git operations'),
    })
    .strict()
    .superRefine((d, ctx) => {
        checkMaxCountConflicts(d, ctx)
        rejectAliasesWhenHealingDisabled(d, ['max_count', 'limit', 'repo_name', 'workspaceId'], ctx)
    })
    .transform(({ max_count, limit, ...d }) => {
        if (getRequestContext()?.agentHealing === false) return d
        const resolvedMaxCount = coerceRelaxed(d.maxCount ?? max_count ?? limit)
        const resolvedProject = coerceCanonicalProject(d.project_number)
        return {
            ...d,
            ...(resolvedMaxCount !== undefined ? { maxCount: resolvedMaxCount } : {}),
            ...(resolvedProject !== undefined ? { project_number: resolvedProject } : {}),
        }
    })

export const GitAnalyzePatternsOptionsSchema = z
    .object({
        maxCount: relaxedNumber().optional().describe('Maximum number of commits to analyze. Default: 50'),
        max_count: relaxedNumber().optional().describe('Alias for maxCount'),
        limit: relaxedNumber().optional().describe('Alias for maxCount'),
        repo: z.string().max(255).optional().describe('Target repository or workspace name'),
        repo_name: z.string().max(255).optional().describe('Alias for repo'),
        workspace_id: z.string().max(255).optional().describe('Target workspace identifier'),
        workspaceId: z.string().max(255).optional().describe('Alias for workspace_id'),
        project_number: relaxedNumber().optional().describe('Target GitHub project number'),
        cwd: z.string().max(500).optional().describe('Working directory path for git operations'),
    })
    .strict()
    .superRefine((d, ctx) => {
        checkMaxCountConflicts(d, ctx)
        rejectAliasesWhenHealingDisabled(d, ['max_count', 'limit', 'repo_name', 'workspaceId'], ctx)
    })
    .transform(({ max_count, limit, ...d }) => {
        if (getRequestContext()?.agentHealing === false) return d
        const resolvedMaxCount = coerceRelaxed(d.maxCount ?? max_count ?? limit) ?? 50
        const resolvedProject = coerceCanonicalProject(d.project_number)
        return {
            ...d,
            maxCount: resolvedMaxCount,
            ...(resolvedProject !== undefined ? { project_number: resolvedProject } : {}),
        }
    })

export const GitOutputSchema = z.object({ success: z.boolean().optional(), commits: z.array(z.unknown()).optional(),
    changelog: z.unknown().optional(),
    uncommitted: z.unknown().optional(),
    error: z.string().optional(),
}).extend(ErrorFieldsMixin.shape)
