/**
 * GitHub Insights Tools - 1 tool
 *
 * Tools: get_repo_insights
 */

import { z } from 'zod'
import type { ToolDefinition, ToolContext } from '../../../types/index.js'
import { formatHandlerError } from '../../../utils/error-helpers.js'
import {
    fenceNonCanonicalRefOrKey,
    markUntrustedContentInline,
} from '../../../utils/security-utils.js'
import { RepoInsightsOutputSchema } from './schemas.js'
import { githubOwnerRepoParseFields, githubScopeInputFields, resolveOwnerRepo } from './helpers.js'

const INSIGHT_SECTIONS = ['stars', 'traffic', 'referrers', 'paths', 'all'] as const
type InsightSectionKey = 'stars' | 'traffic' | 'referrers' | 'paths'
type RepoInsightsResult = z.infer<typeof RepoInsightsOutputSchema>
const InsightSectionEnumSchema = z.enum(INSIGHT_SECTIONS)

const RepoInsightsInputSchema = z
    .object({
        sections: z
            .union([InsightSectionEnumSchema, z.array(InsightSectionEnumSchema)], {
                error: 'Invalid section; expected one of "stars"|"traffic"|"referrers"|"paths"|"all"',
            })
            .optional()
            .default('stars'),
        ...githubOwnerRepoParseFields,
    })
    .strict()

function buildInsightSectionFailure(
    owner: string,
    repo: string,
    label: string
): {
    success: false
    error: string
    code: 'GITHUB_API_ERROR'
    category: 'connection'
    suggestion: string
    recoverable: true
} {
    return {
        success: false,
        error: `Failed to fetch repository ${label} for ${owner}/${repo}`,
        code: 'GITHUB_API_ERROR',
        category: 'connection',
        suggestion:
            'Verify GITHUB_TOKEN permissions (push access is required for traffic insights) and repository owner/name.',
        recoverable: true,
    }
}

function parseInsightSections(
    sections: z.infer<typeof RepoInsightsInputSchema>['sections']
): { sectionSet: Set<(typeof INSIGHT_SECTIONS)[number]>; section: string } {
    const rawList = Array.isArray(sections)
        ? sections.length > 0
            ? sections
            : (['stars'] as const)
        : [sections]
    const sectionSet = new Set<(typeof INSIGHT_SECTIONS)[number]>(rawList)
    let section: string
    if (sectionSet.has('all')) {
        section = 'all'
    } else if (sectionSet.size === 1) {
        section = Array.from(sectionSet)[0] ?? 'stars'
    } else {
        section = Array.from(sectionSet).join(',')
    }
    return { sectionSet, section }
}

async function fetchRepoInsightSections(
    github: NonNullable<ToolContext['github']>,
    owner: string,
    repo: string,
    sectionSet: Set<(typeof INSIGHT_SECTIONS)[number]>,
    result: RepoInsightsResult
): Promise<Record<string, unknown> | undefined> {
    const hasSection = (s: InsightSectionKey): boolean => sectionSet.has('all') || sectionSet.has(s)
    const wantStars = hasSection('stars')
    const wantTraffic = hasSection('traffic')
    const wantReferrers = hasSection('referrers')
    const wantPaths = hasSection('paths')

    const [stats, traffic, referrers, paths] = await Promise.all([
        wantStars ? github.getRepoStats(owner, repo) : Promise.resolve(undefined),
        wantTraffic ? github.getTrafficData(owner, repo) : Promise.resolve(undefined),
        wantReferrers ? github.getTopReferrers(owner, repo, 5) : Promise.resolve(undefined),
        wantPaths ? github.getPopularPaths(owner, repo, 5) : Promise.resolve(undefined),
    ])

    if (wantStars) {
        if (stats === null || stats === undefined) return buildInsightSectionFailure(owner, repo, 'stats')
        result.stars = stats.stars
        result.forks = stats.forks
        result.watchers = stats.watchers
        result.openIssues = stats.openIssues
        if (sectionSet.has('all')) {
            result.size = stats.size
            result.defaultBranch = fenceNonCanonicalRefOrKey(stats.defaultBranch)
        }
    }

    if (wantTraffic) {
        if (traffic === null || traffic === undefined) {
            return buildInsightSectionFailure(owner, repo, 'traffic')
        }
        result.traffic = traffic
    }

    if (wantReferrers) {
        if (referrers === null || referrers === undefined) {
            return buildInsightSectionFailure(owner, repo, 'referrers')
        }
        result.referrers = referrers.map((r) => ({
            ...r,
            referrer: markUntrustedContentInline(r.referrer),
        }))
    }

    if (wantPaths) {
        if (paths === null || paths === undefined) return buildInsightSectionFailure(owner, repo, 'paths')
        result.paths = paths.map((p) => ({
            ...p,
            path: markUntrustedContentInline(p.path),
            title: markUntrustedContentInline(p.title),
        }))
    }

    return undefined
}

async function executeGetRepoInsights(context: ToolContext, params: unknown): Promise<unknown> {
    try {
        const input = RepoInsightsInputSchema.parse(params)
        const resolved = await resolveOwnerRepo(context, input, 'should I get insights for')
        if ('error' in resolved) return resolved.response

        const { owner, repo } = resolved
        const { sectionSet, section } = parseInsightSections(input.sections)
        const result: RepoInsightsResult = {
            success: true,
            owner,
            repo,
            section,
        }

        const failure = await fetchRepoInsightSections(
            resolved.github,
            owner,
            repo,
            sectionSet,
            result
        )
        return failure ?? result
    } catch (err) {
        return formatHandlerError(err)
    }
}

const RepoInsightsSchemaMcp = z.object({
    ...githubScopeInputFields,
    sections: z
        .union([z.string(), z.array(z.string())])
        .optional()
        .describe(
            'Data section to return: stars (default), traffic, referrers, paths, or all. Use "all" for full payload.'
        ),
    owner: z
        .string()
        .optional()
        .describe('Repository owner - LEAVE EMPTY to auto-detect'),
    repo: z
        .string()
        .optional()
        .describe('Repository name - LEAVE EMPTY to auto-detect'),
})

// ============================================================================
// Tool Definitions
// ============================================================================

export function getGitHubInsightsTools(context: ToolContext): ToolDefinition[] {
    return [
        {
            name: 'get_repo_insights',
            title: 'Repository Insights',
            description:
                'Get repository insights: stars, forks, traffic (clones/views), referrers, and popular paths. Use "sections" to control token usage: stars (~50 tokens), traffic (~100), referrers (~100), paths (~100), or all (~350).',
            group: 'github',
            inputSchema: RepoInsightsSchemaMcp,
            outputSchema: RepoInsightsOutputSchema,
            annotations: {
                readOnlyHint: true,
                destructiveHint: false,
                idempotentHint: true,
                openWorldHint: true,
            },
            handler: async (params: unknown) => executeGetRepoInsights(context, params),
        },
    ]
}
