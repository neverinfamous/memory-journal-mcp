import * as fs from 'node:fs'
import * as path from 'node:path'
import { z } from 'zod'
import type { ErrorResponse } from '../../types/error-types.js'
import { ValidationError } from '../../types/errors.js'
import type { ToolDefinition, ToolContext, ToolHandlerConfig } from '../../types/index.js'
import { formatHandlerError } from '../../utils/error-helpers.js'
import { sendProgress } from '../../utils/progress-utils.js'
import { fenceNonCanonicalRefOrKey } from '../../utils/security-utils.js'
import { createNullProtoRecord } from '../../utils/type-guards.js'
import {
    isEffectiveNetworkTransport,
    resolveEffectiveProjectRegistry,
} from '../../utils/workspace-resolver.js'
import { isPathContained } from '../resources/repo-map/scanner.js'
import { verifySafeLocalGitRootFromStatAsync } from '../resources/repo-map/git-files.js'
import { buildAllowedGitRoots } from './git-workdir.js'
import { resolveGitWorkingDirAsync, runCheckEntryStaleness } from './git-staleness.js'
import { countSemanticCommits, SEMANTIC_COMMIT_SCAN_CAP } from './git-staleness-noise.js'
import { ErrorFieldsMixin } from './error-fields-mixin.js'
import { IDEMPOTENT, READ_ONLY } from '../../utils/annotations.js'
import { StrictProjectNumberSchema } from './schemas.js'
import {
    CheckEntryStalenessInputSchemaMcp,
    GitAnalyzePatternsOptionsSchema,
    GitHistoryOptionsSchema,
    GitHistoryOptionsSchemaMcp,
    GitOutputSchema,
    GitReleaseInfoOptionsSchema,
    GitReleaseInfoOptionsSchemaMcp,
    GitSearchOptionsSchema,
    GitSearchOptionsSchemaMcp,
    GitUnreleasedOptionsSchema,
    normalizeGitHistoryInput,
    normalizeGitReleaseInfoInput,
    normalizeGitSearchInput,
} from './git-schemas.js'
import { getAuditTrustTools } from './audit-trust.js'
import {
    fetchCommits,
    fenceCommitEntries,
    fenceUnreleasedTag,
    fetchUncommittedWorkingTree,
    getUnreleasedChangelog,
    prefetchCommitFilesSince,
} from './git-commit-helpers.js'

export {
    AuditRunOutputRecordSchema,
    BIG_FOUR_CORE_AUDITS,
    GetAuditTrustOutputSchema,
    GetAuditTrustSchemaMcp,
    GetAuditTrustStrictSchema,
    ListAuditRunsOutputSchema,
    ListAuditRunsSchemaMcp,
    ListAuditRunsStrictSchema,
    RecordAuditRunOutputSchema,
    RecordAuditRunSchemaMcp,
} from './audit-trust-schemas.js'
export {
    CheckEntryStalenessInputSchemaMcp,
    CheckEntryStalenessParseSchema,
    GitAnalyzePatternsOptionsSchema,
    GitHistoryOptionsSchema,
    GitHistoryOptionsSchemaMcp,
    GitOutputSchema,
    GitReleaseInfoOptionsSchema,
    GitReleaseInfoOptionsSchemaMcp,
    GitSearchOptionsSchema,
    GitSearchOptionsSchemaMcp,
    GitUnreleasedOptionsSchema,
    normalizeGitHistoryInput,
    normalizeGitReleaseInfoInput,
    normalizeGitSearchInput,
} from './git-schemas.js'

const MaxUnreleasedCountSchema = z.number().int().positive().max(5000)
const MaxPatternCommitsSchema = z.number().int().positive().max(10000)
const OptionalStrictProjectNumberSchema = StrictProjectNumberSchema.optional()
export const CheckEntryStalenessOutputSchema = z
    .object({
        success: z.boolean().optional(),
        results: z
            .array(
                z.object({
                    anchorId: z.number(),
                    path: z.string(),
                    oldStatus: z.string(),
                    newStatus: z.string(),
                    commitsSince: z.number(),
                    isDeleted: z.boolean(),
                    error: z.string().optional(),
                })
            )
            .optional(),
        impacted_entries: z
            .array(
                z.object({
                    entry_id: z.number(),
                    relationship_type: z.string(),
                    source_entry_id: z.number(),
                })
            )
            .optional(),
        summary: z
            .object({
                checked: z.number(),
                changed: z.number(),
                invalidated: z.number(),
                errors: z.number(),
                unchangedOmitted: z.number(),
            })
            .optional(),
        skippedWorkspaces: z.array(z.string()).optional(),
        error: z.string().optional(),
    })
    .extend(ErrorFieldsMixin.shape)
const AnalyzeCommitPatternsOutputSchema = z
    .object({
        success: z.boolean().optional(),
        analysis: z.unknown().optional(),
        error: z.string().optional(),
    })
    .extend(ErrorFieldsMixin.shape)

// [BOUNDARY] Walks at most 10 ancestors within realAllowedRoots; returns { hasVerifiedGitRoot: false, ceilingDir: dirname(canonicalCwd) }
// for GIT_CEILING_DIRECTORIES-aware callers, while non-ceiling callers (getUncommittedStateAsync) must fail closed on !hasVerifiedGitRoot.
async function assertSafeGitRepoBoundaryAsync(
    cwd: string,
    config: ToolHandlerConfig | undefined
): Promise<{ canonicalCwd: string; ceilingDir: string; hasVerifiedGitRoot: boolean }> {
    const canonicalCwd = await fs.promises.realpath(cwd)
    const registry = resolveEffectiveProjectRegistry(
        config?.projectRegistry,
        config?.runtime,
        config?.allowedIoRoots
    )
    const allowedRoots = buildAllowedGitRoots(config, registry)
    const networkTransport = isEffectiveNetworkTransport(config?.runtime)
    const uniqueAllowedRoots = [...new Set(allowedRoots.filter((root) => root.length > 0))]
    const realAllowedRoots = await Promise.all(
        uniqueAllowedRoots.map((root) => fs.promises.realpath(root).catch(() => path.resolve(root)))
    )
    let current = canonicalCwd
    for (let depth = 0; depth < 10; depth++) {
        if (
            realAllowedRoots.length > 0 &&
            !realAllowedRoots.some((root) => isPathContained(root, current))
        ) {
            break
        }
        let dotGitStat: fs.Stats | null | 'error'
        try {
            // eslint-disable-next-line no-await-in-loop -- sequential ancestor walk short-circuits at nearest .git
            dotGitStat = await fs.promises.lstat(path.join(current, '.git'))
        } catch (err: unknown) {
            dotGitStat =
                typeof err === 'object' && err !== null && 'code' in err && err.code === 'ENOENT'
                    ? null
                    : 'error'
        }
        if (dotGitStat !== null) {
            const isSafe =
                dotGitStat !== 'error' &&
                // eslint-disable-next-line no-await-in-loop -- sequential validation of nearest .git entry
                (await verifySafeLocalGitRootFromStatAsync(
                    current,
                    dotGitStat,
                    realAllowedRoots.length > 0 ? realAllowedRoots : undefined
                ))
            if (!isSafe) {
                throw new ValidationError(
                    networkTransport
                        ? 'Target repository has an unsafe .git configuration.'
                        : `Target repository has an unsafe .git configuration: ${current}`
                )
            }
            return { canonicalCwd, ceilingDir: path.dirname(current), hasVerifiedGitRoot: true }
        }
        const parent = path.dirname(current)
        if (parent === current) break
        current = parent
    }
    return { canonicalCwd, ceilingDir: path.dirname(canonicalCwd), hasVerifiedGitRoot: false }
}

async function executeGetCommitHistory(
    params: unknown,
    context: ToolContext
): Promise<Record<string, unknown> | ErrorResponse> {
    try {
        const input = GitHistoryOptionsSchema.parse(normalizeGitHistoryInput(params ?? {}))
        const cwd = await resolveGitWorkingDirAsync(input, context.config)
        const { canonicalCwd, ceilingDir, hasVerifiedGitRoot } = await assertSafeGitRepoBoundaryAsync(cwd, context.config)
        if (input.uncommitted === true) {
            // [BOUNDARY] Vendored getUncommittedStateAsync cannot receive GIT_CEILING_DIRECTORIES; fail closed unless a verified .git root was found inside allowed roots.
            if (!hasVerifiedGitRoot) {
                throw new ValidationError('Target directory is not inside a verified git repository.')
            }
            await sendProgress(context.progress, 0, 1, 'Fetching working-tree state...')
            const historyRequested =
                input.maxCount !== undefined ||
                input.ref !== undefined ||
                input.since !== undefined ||
                input.sortBy !== undefined ||
                input.scope !== undefined ||
                input.techDebtAudit === true
            const isNetwork = isEffectiveNetworkTransport(context.config?.runtime)
            if (!historyRequested) {
                const uncommitted = await fetchUncommittedWorkingTree(canonicalCwd, input.path, isNetwork)
                await sendProgress(context.progress, 1, 1, 'Working-tree state fetched')
                return { success: true, commits: [], uncommitted }
            }
            const [uncommittedRes, commitsRes] = await Promise.allSettled([
                fetchUncommittedWorkingTree(canonicalCwd, input.path, isNetwork),
                fetchCommits(input, canonicalCwd, ceilingDir, isNetwork),
            ])
            if (uncommittedRes.status === 'rejected') throw uncommittedRes.reason
            if (commitsRes.status === 'rejected') throw commitsRes.reason
            await sendProgress(context.progress, 1, 1, 'Working-tree state and commit history fetched')
            return {
                success: true,
                commits: fenceCommitEntries(commitsRes.value),
                uncommitted: uncommittedRes.value,
            }
        }
        await sendProgress(context.progress, 0, 1, 'Fetching commit history...')
        const commits = await fetchCommits(
            input,
            canonicalCwd,
            ceilingDir,
            isEffectiveNetworkTransport(context.config?.runtime)
        )
        await sendProgress(context.progress, 1, 1, 'Commit history fetched')
        return { success: true, commits: fenceCommitEntries(commits) }
    } catch (err) {
        return formatHandlerError(err)
    }
}

async function executeSearchCommits(
    params: unknown,
    context: ToolContext
): Promise<Record<string, unknown> | ErrorResponse> {
    try {
        const input = GitSearchOptionsSchema.parse(normalizeGitSearchInput(params ?? {}))
        const cwd = await resolveGitWorkingDirAsync(input, context.config)
        const { canonicalCwd, ceilingDir } = await assertSafeGitRepoBoundaryAsync(cwd, context.config)
        await sendProgress(context.progress, 0, 1, `Searching commits for "${input.query}"...`)
        const commits = await fetchCommits(
            input,
            canonicalCwd,
            ceilingDir,
            isEffectiveNetworkTransport(context.config?.runtime)
        )
        await sendProgress(context.progress, 1, 1, 'Commit search complete')
        return { success: true, commits: fenceCommitEntries(commits) }
    } catch (err) {
        return formatHandlerError(err)
    }
}

async function executeGetReleaseInfo(
    params: unknown,
    context: ToolContext
): Promise<Record<string, unknown> | ErrorResponse> {
    try {
        const input = GitReleaseInfoOptionsSchema.parse(normalizeGitReleaseInfoInput(params ?? {}))
        const cwd = await resolveGitWorkingDirAsync(input, context.config)
        const { canonicalCwd, ceilingDir } = await assertSafeGitRepoBoundaryAsync(cwd, context.config)
        await sendProgress(context.progress, 0, 1, 'Fetching release info...')
        const commits = await fetchCommits(
            { ref: input.ref, maxCount: 10 },
            canonicalCwd,
            ceilingDir,
            isEffectiveNetworkTransport(context.config?.runtime)
        )
        await sendProgress(context.progress, 1, 1, 'Release info fetched')
        return { success: true, commits: fenceCommitEntries(commits) }
    } catch (err) {
        return formatHandlerError(err)
    }
}

async function executeGetUnreleasedCommits(
    params: unknown,
    context: ToolContext
): Promise<Record<string, unknown> | ErrorResponse> {
    try {
        const parsedMcp = GitUnreleasedOptionsSchema.parse(params ?? {})
        const maxCount =
            parsedMcp.maxCount !== undefined
                ? MaxUnreleasedCountSchema.parse(parsedMcp.maxCount)
                : undefined
        const projectNumber = OptionalStrictProjectNumberSchema.parse(parsedMcp.project_number)
        const input = { ...parsedMcp, maxCount, project_number: projectNumber }
        const cwd = await resolveGitWorkingDirAsync(input, context.config)
        const { canonicalCwd, ceilingDir } = await assertSafeGitRepoBoundaryAsync(cwd, context.config)
        await sendProgress(context.progress, 0, 1, 'Fetching unreleased commits...')
        const rawChangelog = await getUnreleasedChangelog(
            canonicalCwd,
            {
                ...(input.maxCount !== undefined ? { maxCount: input.maxCount } : {}),
                ...(input.summary === true ? { summary: true } : {}),
            },
            ceilingDir,
            isEffectiveNetworkTransport(context.config?.runtime)
        )
        await sendProgress(context.progress, 1, 1, 'Unreleased commits fetched')
        return {
            success: true,
            changelog: {
                ...rawChangelog,
                latestTag: fenceUnreleasedTag(rawChangelog.latestTag),
                commits: fenceCommitEntries(rawChangelog.commits),
            },
        }
    } catch (err) {
        return formatHandlerError(err)
    }
}

async function executeAnalyzeCommitPatterns(
    params: unknown,
    context: ToolContext
): Promise<Record<string, unknown> | ErrorResponse> {
    try {
        const parsedMcp = GitAnalyzePatternsOptionsSchema.parse(params ?? {})
        const max = MaxPatternCommitsSchema.parse(parsedMcp.maxCount ?? 50)
        const projectNumber = OptionalStrictProjectNumberSchema.parse(parsedMcp.project_number)
        const input = { ...parsedMcp, maxCount: max, project_number: projectNumber }
        const cwd = await resolveGitWorkingDirAsync(input, context.config)
        const { canonicalCwd, ceilingDir } = await assertSafeGitRepoBoundaryAsync(cwd, context.config)
        const progress = context.progress
        await sendProgress(progress, 0, 2, 'Fetching commits for analysis...')
        const commits = await fetchCommits(
            { maxCount: max },
            canonicalCwd,
            ceilingDir,
            isEffectiveNetworkTransport(context.config?.runtime)
        )
        await sendProgress(progress, 1, 2, 'Analyzing commits...')

        const analysis = {
            totalCommits: commits.length,
            byType: createNullProtoRecord<number>(),
            byAuthor: createNullProtoRecord<number>(),
            breakingCount: 0,
            totalInsertions: 0,
            totalDeletions: 0,
            totalImpact: 0,
            byCategory: createNullProtoRecord<number>(),
        }

        for (const c of commits) {
            if (c.type) {
                const typeKey = fenceNonCanonicalRefOrKey(c.type, true)
                analysis.byType[typeKey] = (analysis.byType[typeKey] ?? 0) + 1
            }
            if (c.author) {
                const authorKey = fenceNonCanonicalRefOrKey(c.author, true)
                analysis.byAuthor[authorKey] = (analysis.byAuthor[authorKey] ?? 0) + 1
            }
            if (c.isBreaking) {
                analysis.breakingCount++
            }

            analysis.totalInsertions += c.totalInsertions ?? 0
            analysis.totalDeletions += c.totalDeletions ?? 0

            if (c.metadata?.impact !== undefined) {
                const rawImp = c.metadata.impact
                const imp =
                    typeof rawImp === 'number'
                        ? rawImp
                        : typeof rawImp === 'string' && /^-?\d+(?:\.\d+)?$/.test(rawImp.trim())
                          ? Number(rawImp.trim())
                          : Number.NaN
                if (Number.isFinite(imp)) analysis.totalImpact += imp
            }

            const categories = c.metadata?.category ?? []
            for (const cat of categories) {
                const catKey = fenceNonCanonicalRefOrKey(cat, true)
                analysis.byCategory[catKey] = (analysis.byCategory[catKey] ?? 0) + 1
            }
        }

        await sendProgress(progress, 2, 2, 'Commit pattern analysis complete')
        return { success: true, analysis }
    } catch (err) {
        return formatHandlerError(err)
    }
}

function createCheckEntryStalenessTool(context: ToolContext): ToolDefinition {
    return {
        name: 'check_entry_staleness',
        title: 'Check Entry Staleness',
        description:
            "Check if a journal entry's anchors have been modified or deleted in git since the later of the entry timestamp and reviewed_at (scans up to 500 commits fail-closed, ignores docs/style/chore(docs|badges) commits, and reverts stale anchors to valid when no semantic commits remain).",
        group: 'git',
        inputSchema: CheckEntryStalenessInputSchemaMcp,
        outputSchema: CheckEntryStalenessOutputSchema,
        annotations: IDEMPOTENT,
        handler: (params: unknown) =>
            runCheckEntryStaleness(
                params,
                context,
                (anchorPath, since, cwd, maxCount) =>
                    fetchCommits(
                        { path: anchorPath, since, maxCount: SEMANTIC_COMMIT_SCAN_CAP, summary: true },
                        cwd,
                        path.dirname(cwd),
                        isEffectiveNetworkTransport(context.config?.runtime)
                    ).then((c) =>
                        countSemanticCommits(
                            c.map((x) => x.subject),
                            SEMANTIC_COMMIT_SCAN_CAP,
                            maxCount
                        )
                    ),
                (since, cwd, maxCount) => prefetchCommitFilesSince(since, cwd, maxCount, path.dirname(cwd))
            ),
    }
}

function createAnalyzeCommitPatternsTool(context: ToolContext): ToolDefinition {
    return {
        name: 'analyze_commit_patterns',
        title: 'Analyze Commit Patterns',
        description: 'Analyze commit patterns across recent repository history',
        group: 'git',
        inputSchema: GitAnalyzePatternsOptionsSchema,
        outputSchema: AnalyzeCommitPatternsOutputSchema,
        annotations: READ_ONLY,
        handler: (params: unknown) => executeAnalyzeCommitPatterns(params, context),
    }
}

export function getGitTools(context: ToolContext): ToolDefinition[] {
    return [
        {
            name: 'get_commit_history',
            title: 'Get Commit History',
            description: 'Retrieve commit history for the current repository',
            group: 'git',
            inputSchema: GitHistoryOptionsSchemaMcp,
            outputSchema: GitOutputSchema,
            annotations: READ_ONLY,
            handler: (params: unknown) => executeGetCommitHistory(params, context),
        },
        {
            name: 'search_commits',
            title: 'Search Commits',
            description: 'Search commit history by query',
            group: 'git',
            inputSchema: GitSearchOptionsSchemaMcp,
            outputSchema: GitOutputSchema,
            annotations: READ_ONLY,
            handler: (params: unknown) => executeSearchCommits(params, context),
        },
        {
            name: 'get_release_info',
            title: 'Get Release Info',
            description: 'Get latest release commits',
            group: 'git',
            inputSchema: GitReleaseInfoOptionsSchemaMcp,
            outputSchema: GitOutputSchema,
            annotations: READ_ONLY,
            handler: (params: unknown) => executeGetReleaseInfo(params, context),
        },
        {
            name: 'get_unreleased_commits',
            title: 'Get Unreleased Commits',
            description: 'Get commits since the last tag/release',
            group: 'git',
            inputSchema: GitUnreleasedOptionsSchema,
            outputSchema: GitOutputSchema,
            annotations: READ_ONLY,
            handler: (params?: unknown) => executeGetUnreleasedCommits(params, context),
        },
        createAnalyzeCommitPatternsTool(context),
        createCheckEntryStalenessTool(context),
        ...getAuditTrustTools(context),
    ]
}
