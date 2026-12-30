/**
 * [BOUNDARY] Strict/relaxed schema pairs for git tools.
 * [INVARIANT] Alias normalization respects `rejectAliasesWhenHealingDisabled` when `--no-agent-healing` is active.
 */
import { z } from 'zod'
import { ErrorFieldsMixin } from './error-fields-mixin.js'
import { relaxedNumber, StrictProjectNumberSchema } from './schemas/constants-and-primitives.js'
import { getRequestContext } from '../../utils/request-context.js'
import {
    checkHistoryAndSearchConflicts,
    checkMaxCountConflicts,
    coerceCanonicalProject,
    coerceRelaxed,
    rejectAliasesWhenHealingDisabled,
    StrictGitTargetSchema,
    strictNonBlankString,
} from './git-schema-helpers.js'

export {
    assertNonBlankGitTargetFields,
    assertNoStalenessAliasConflicts,
    CheckEntryStalenessInputSchemaMcp,
    CheckEntryStalenessParseSchema,
    isCrossPlatformAbsolutePath,
    isPathLikeGitTarget,
    normalizeGitHistoryInput,
    normalizeGitReleaseInfoInput,
    normalizeGitSearchInput,
    parseGitProjectNumber,
} from './git-schema-helpers.js'

const GIT_REPO_ALIAS_KEYS = ['repo_name', 'workspaceId'] as const
const GIT_HISTORY_ALIAS_KEYS = [
    'max_count',
    'limit',
    'sort_by',
    'tech_debt_audit',
    'repo_name',
    'workspaceId',
] as const
const GIT_UNRELEASED_ALIAS_KEYS = ['max_count', 'limit', 'repo_name', 'workspaceId'] as const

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
    rejectAliasesWhenHealingDisabled(d, GIT_REPO_ALIAS_KEYS, ctx)
})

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
        techDebtAudit: z.boolean().optional().describe('Filter for high impact (>= 0.5) commits with low trust (< 0.8) or failed validation'),
        tech_debt_audit: z.boolean().optional().describe('Alias for techDebtAudit'),
        summary: z.boolean().optional().describe('Skip per-file diffstat computation for fast commit metadata queries'),
        uncommitted: z.boolean().optional().describe('Include uncommitted working-tree status and diffstat (staged, unstaged, untracked) in uncommitted field'),
    })
    .strict()
    .superRefine((d, ctx) => {
        checkHistoryAndSearchConflicts(d, ctx)
        rejectAliasesWhenHealingDisabled(d, GIT_HISTORY_ALIAS_KEYS, ctx)
    })
    .transform((data) => {
        if (getRequestContext()?.agentHealing === false) return data
        const { max_count, limit, sort_by, tech_debt_audit, ...rest } = data
        const out = { ...rest }
        const resolvedMaxCount = coerceRelaxed(rest.maxCount ?? max_count ?? limit)
        const resolvedProject = coerceCanonicalProject(rest.project_number)
        const resolvedSortBy = rest.sortBy ?? sort_by
        const resolvedTechAudit = rest.techDebtAudit ?? tech_debt_audit
        if (resolvedMaxCount !== undefined) out.maxCount = resolvedMaxCount
        if (resolvedProject !== undefined) out.project_number = resolvedProject
        if (resolvedSortBy !== undefined) out.sortBy = resolvedSortBy
        if (resolvedTechAudit !== undefined) out.techDebtAudit = resolvedTechAudit
        return out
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
    rejectAliasesWhenHealingDisabled(d, GIT_REPO_ALIAS_KEYS, ctx)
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
        techDebtAudit: z.boolean().optional().describe('Filter for high impact (>= 0.5) commits with low trust (< 0.8) or failed validation'),
        tech_debt_audit: z.boolean().optional().describe('Alias for techDebtAudit'),
        summary: z.boolean().optional().describe('Skip per-file diffstat computation for fast commit search queries'),
    })
    .strict()
    .superRefine((d, ctx) => {
        checkHistoryAndSearchConflicts(d, ctx)
        rejectAliasesWhenHealingDisabled(d, GIT_HISTORY_ALIAS_KEYS, ctx)
    })
    .transform((data) => {
        if (getRequestContext()?.agentHealing === false) return data
        const { max_count, limit, sort_by, tech_debt_audit, ...rest } = data
        const out = { ...rest }
        const resolvedMaxCount = coerceRelaxed(rest.maxCount ?? max_count ?? limit)
        const resolvedProject = coerceCanonicalProject(rest.project_number)
        const resolvedSortBy = rest.sortBy ?? sort_by
        const resolvedTechAudit = rest.techDebtAudit ?? tech_debt_audit
        if (resolvedMaxCount !== undefined) out.maxCount = resolvedMaxCount
        if (resolvedProject !== undefined) out.project_number = resolvedProject
        if (resolvedSortBy !== undefined) out.sortBy = resolvedSortBy
        if (resolvedTechAudit !== undefined) out.techDebtAudit = resolvedTechAudit
        return out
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
        rejectAliasesWhenHealingDisabled(d, GIT_REPO_ALIAS_KEYS, ctx)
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
        rejectAliasesWhenHealingDisabled(d, GIT_REPO_ALIAS_KEYS, ctx)
    })
    .transform((data) => {
        if (getRequestContext()?.agentHealing === false) return data
        const { project_number: rawProject, ...rest } = data
        const out: typeof rest & { project_number?: number | string | undefined } = { ...rest }
        const resolvedProject = coerceCanonicalProject(rawProject)
        if (resolvedProject !== undefined) out.project_number = resolvedProject
        return out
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
        rejectAliasesWhenHealingDisabled(d, GIT_UNRELEASED_ALIAS_KEYS, ctx)
    })
    .transform(({ max_count, limit, ...d }) => {
        if (getRequestContext()?.agentHealing === false) return d
        const out = { ...d }
        const resolvedMaxCount = coerceRelaxed(d.maxCount ?? max_count ?? limit)
        const resolvedProject = coerceCanonicalProject(d.project_number)
        if (resolvedMaxCount !== undefined) out.maxCount = resolvedMaxCount
        if (resolvedProject !== undefined) out.project_number = resolvedProject
        return out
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
        rejectAliasesWhenHealingDisabled(d, GIT_UNRELEASED_ALIAS_KEYS, ctx)
    })
    .transform(({ max_count, limit, ...d }) => {
        if (getRequestContext()?.agentHealing === false) return d
        const out = { ...d, maxCount: coerceRelaxed(d.maxCount ?? max_count ?? limit) ?? 50 }
        const resolvedProject = coerceCanonicalProject(d.project_number)
        if (resolvedProject !== undefined) out.project_number = resolvedProject
        return out
    })

export const GitOutputSchema = z.object({ success: z.boolean().optional(), commits: z.array(z.unknown()).optional(),
    changelog: z.unknown().optional(),
    uncommitted: z.unknown().optional(),
    error: z.string().optional(),
}).extend(ErrorFieldsMixin.shape)
