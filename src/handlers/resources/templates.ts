/**
 * Memory Journal MCP Server - Template Resource Definitions
 *
 * Resources with URI templates (parameterized):
 * projects/{number}/timeline, issues/{issue_number}/entries, prs/{pr_number}/entries,
 * prs/{pr_number}/timeline, kanban/{project_number}, kanban/{+repo}/{project_number},
 * commits/{project_number}, commits/{project_number}/by-issue, commits/{project_number}/by-pr
 */

import { ICON_GIT, ICON_GITHUB, ICON_ISSUE, ICON_PR } from '../../constants/icons.js'
import { logger } from '../../utils/logger.js'
import { ASSISTANT_FOCUSED, MEDIUM_PRIORITY, withCacheHints } from '../../utils/resource-annotations.js'
import type { InternalResourceDef, ResourceContext } from './shared.js'
import {
    fenceUntrustedInline,
    getBaseUri,
    parseAllowedResourceQuery,
    resolveScopedGitHubRepo,
    isResourceError,
    resourceWorkspace,
    withResourceTokenMeta,
} from './shared.js'
import { getKanbanTemplateDefinitions } from './templates-kanban.js'
import { enrichCommits } from '../../github/commit-references/index.js'
import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server'
import {
    resolveProjectScope,
    collectProjectCommitMetadata,
    collectUniqueCommits,
    collapseShortCommitPrefixes,
    resolveCommitGithub,
    fenceEnrichedCommits,
    groupCommitsByIssue,
    groupCommitsByPr,
} from './template-helpers.js'

const EMPTY_TEMPLATE_QUERY_KEYS = new Set<string>()

function parsePositiveParam(
    uri: string,
    pattern: RegExp,
    resourceLabel: string,
    errorMessage: string
): number {
    const baseUri = getBaseUri(uri)
    parseAllowedResourceQuery(uri, EMPTY_TEMPLATE_QUERY_KEYS, resourceLabel)
    const match = pattern.exec(baseUri)
    const raw = match?.[1]
    if (raw === undefined || !/^[1-9]\d*$/.test(raw)) {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, errorMessage)
    }
    const parsed = Number.parseInt(raw, 10)
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, errorMessage)
    }
    return parsed
}

function withTokenMeta(data: Record<string, unknown>): unknown {
    return withResourceTokenMeta(data)
}

function handleProjectTimelineResource(uri: string, context: ResourceContext): unknown {
    const projectNumber = parsePositiveParam(
        uri,
        /^memory:\/\/projects\/(\d+)\/timeline$/,
        'memory://projects/{number}/timeline',
        'Invalid project number'
    )
    const scope = resolveProjectScope(context, projectNumber)
    if (scope.hint !== undefined) {
        return withTokenMeta({
            projectNumber,
            status: 'unresolved',
            error: scope.hint,
            entries: [],
            count: 0,
            hint: scope.hint,
        })
    }
    const { entries } = context.db.searchEntries('', {
        workspaceId: scope.workspaceId,
        projectNumber,
        limit: 50,
    })
    return withTokenMeta({ projectNumber, entries, count: entries.length })
}

function handleIssueEntriesResource(uri: string, context: ResourceContext): unknown {
    const issueNumber = parsePositiveParam(
        uri,
        /^memory:\/\/issues\/(\d+)\/entries$/,
        'memory://issues/{issue_number}/entries',
        'Invalid issue number'
    )
    const { entries } = context.db.searchEntries('', {
        workspaceId: resourceWorkspace(context),
        issueNumber,
        limit: 100,
    })
    return withTokenMeta({
        issueNumber,
        entries,
        count: entries.length,
        ...(entries.length === 0
            ? {
                  hint: 'No journal entries linked to this issue. Use create_entry with issue_number to link entries.',
              }
            : {}),
    })
}

function handlePrEntriesResource(uri: string, context: ResourceContext): unknown {
    const prNumber = parsePositiveParam(
        uri,
        /^memory:\/\/prs\/(\d+)\/entries$/,
        'memory://prs/{pr_number}/entries',
        'Invalid PR number'
    )
    const { entries } = context.db.searchEntries('', {
        workspaceId: resourceWorkspace(context),
        prNumber,
        limit: 100,
    })
    return withTokenMeta({
        prNumber,
        entries,
        count: entries.length,
        ...(entries.length === 0
            ? {
                  hint: 'No journal entries linked to this PR. Use create_entry with pr_number to link entries.',
              }
            : {}),
    })
}

// [BOUNDARY] GitHub failures degrade to `prMetadata: null` (debug-logged) so offline timelines still succeed; remote metadata fields are inline-fenced.
async function fetchPrMetadataForTimeline(
    context: ResourceContext,
    prNumber: number
): Promise<{
    prMetadata: {
        title: string
        state: string
        draft: boolean
        mergedAt: string | null
        closedAt: string | null
        author: string
        headBranch: string
        baseBranch: string
    } | null
    rawPrState: string | undefined
    rawPrMergedAt: string | null | undefined
    rawPrDraft: boolean
}> {
    let prMetadata: {
        title: string
        state: string
        draft: boolean
        mergedAt: string | null
        closedAt: string | null
        author: string
        headBranch: string
        baseBranch: string
    } | null = null
    let rawPrState: string | undefined
    let rawPrMergedAt: string | null | undefined
    let rawPrDraft = false

    try {
        const resolvedRepo = await resolveScopedGitHubRepo(context)
        if (!isResourceError(resolvedRepo)) {
            const pr = await resolvedRepo.github.getPullRequest(
                resolvedRepo.owner,
                resolvedRepo.repo,
                prNumber
            )
            if (pr) {
                rawPrState = pr.state
                rawPrMergedAt = pr.mergedAt
                rawPrDraft = pr.draft
                prMetadata = {
                    title: fenceUntrustedInline(pr.title),
                    state: pr.state,
                    draft: pr.draft,
                    mergedAt: pr.mergedAt,
                    closedAt: pr.closedAt,
                    author: fenceUntrustedInline(pr.author),
                    headBranch: fenceUntrustedInline(pr.headBranch),
                    baseBranch: fenceUntrustedInline(pr.baseBranch),
                }
            }
        }
    } catch (error: unknown) {
        logger.debug('GitHub PR metadata fetch failed for timeline resource', {
            module: 'resources/templates',
            prNumber,
            error: error instanceof Error ? error.message : String(error),
        })
    }

    return { prMetadata, rawPrState, rawPrMergedAt, rawPrDraft }
}

async function handlePrTimelineResource(
    uri: string,
    context: ResourceContext
): Promise<unknown> {
    const prNumber = parsePositiveParam(
        uri,
        /^memory:\/\/prs\/(\d+)\/timeline$/,
        'memory://prs/{pr_number}/timeline',
        'Invalid PR number'
    )
    const { prMetadata, rawPrState, rawPrMergedAt, rawPrDraft } = await fetchPrMetadataForTimeline(
        context,
        prNumber
    )
    const { entries } = context.db.searchEntries('', {
        workspaceId: resourceWorkspace(context),
        prNumber,
        limit: 100,
    })

    let timelineNote: string
    if (prMetadata && rawPrState !== undefined) {
        const stateDesc = rawPrState.toLowerCase()
        const mergedNote = rawPrMergedAt ? ' (merged)' : ''
        const draftNote = rawPrDraft ? ' [DRAFT]' : ''
        timelineNote = `PR #${String(prNumber)} is ${stateDesc}${mergedNote}${draftNote}`
    } else {
        timelineNote =
            'GitHub integration unavailable for live PR status. Entry timestamps show journal activity.'
    }

    return withTokenMeta({
        prNumber,
        prMetadata,
        entries,
        count: entries.length,
        timelineNote,
        ...(entries.length === 0
            ? {
                  hint: 'No journal entries linked to this PR. Use create_entry with pr_number to link entries.',
              }
            : {}),
    })
}

async function handleProjectCommitsResource(
    uri: string,
    context: ResourceContext
): Promise<unknown> {
    const projectNumber = parsePositiveParam(
        uri,
        /^memory:\/\/commits\/(\d+)$/,
        'memory://commits/{project_number}',
        'Invalid project number'
    )
    const scope = resolveProjectScope(context, projectNumber)
    if (scope.hint !== undefined) {
        return withTokenMeta({
            projectNumber,
            status: 'unresolved',
            error: scope.hint,
            commits: [],
            metadata: [],
            enrichedCommits: [],
            count: 0,
            hint: scope.hint,
        })
    }

    const { entries } = context.db.searchEntries('', {
        workspaceId: scope.workspaceId,
        projectNumber,
        limit: 200,
        skipImportanceAttachment: true,
    })
    const { rawUniqueCommits, metadata } = collectProjectCommitMetadata(entries)
    const enrichedCommits =
        rawUniqueCommits.length > 0 && scope.cwd !== undefined
            ? fenceEnrichedCommits(
                  await enrichCommits(
                      scope.cwd,
                      rawUniqueCommits,
                      resolveCommitGithub(context, scope)
                  )
              )
            : []
    const uniqueCommits = collapseShortCommitPrefixes(rawUniqueCommits, enrichedCommits)

    return withTokenMeta({
        projectNumber,
        commits: uniqueCommits,
        metadata,
        enrichedCommits,
        count: uniqueCommits.length,
    })
}

async function handleCommitsByIssueResource(
    uri: string,
    context: ResourceContext
): Promise<unknown> {
    const projectNumber = parsePositiveParam(
        uri,
        /^memory:\/\/commits\/(\d+)\/by-issue$/,
        'memory://commits/{project_number}/by-issue',
        'Invalid project number'
    )
    const scope = resolveProjectScope(context, projectNumber)
    if (scope.hint !== undefined) {
        return withTokenMeta({
            projectNumber,
            status: 'unresolved',
            error: scope.hint,
            issues: [],
            hint: scope.hint,
        })
    }
    const { entries } = context.db.searchEntries('', {
        workspaceId: scope.workspaceId,
        projectNumber,
        limit: 200,
        skipImportanceAttachment: true,
    })
    const uniqueCommits = collectUniqueCommits(entries)
    const issues =
        uniqueCommits.length > 0 && scope.cwd !== undefined
            ? groupCommitsByIssue(
                  await enrichCommits(scope.cwd, uniqueCommits, resolveCommitGithub(context, scope))
              )
            : []
    return withTokenMeta({ projectNumber, issues })
}

async function handleCommitsByPrResource(
    uri: string,
    context: ResourceContext
): Promise<unknown> {
    const projectNumber = parsePositiveParam(
        uri,
        /^memory:\/\/commits\/(\d+)\/by-pr$/,
        'memory://commits/{project_number}/by-pr',
        'Invalid project number'
    )
    const scope = resolveProjectScope(context, projectNumber)
    if (scope.hint !== undefined) {
        return withTokenMeta({
            projectNumber,
            status: 'unresolved',
            error: scope.hint,
            pullRequests: [],
            hint: scope.hint,
        })
    }
    const { entries } = context.db.searchEntries('', {
        workspaceId: scope.workspaceId,
        projectNumber,
        limit: 200,
        skipImportanceAttachment: true,
    })
    const uniqueCommits = collectUniqueCommits(entries)
    const pullRequests =
        uniqueCommits.length > 0 && scope.cwd !== undefined
            ? groupCommitsByPr(
                  await enrichCommits(scope.cwd, uniqueCommits, resolveCommitGithub(context, scope))
              )
            : []
    return withTokenMeta({ projectNumber, pullRequests })
}

export function getTemplateResourceDefinitions(): InternalResourceDef[] {
    return [
        {
            uri: 'memory://projects/{number}/timeline',
            name: 'Project Timeline',
            title: 'Project Activity Timeline',
            description: 'Project activity timeline',
            mimeType: 'application/json',
            icons: [ICON_GITHUB],
            annotations: withCacheHints(0, 'none', { ...MEDIUM_PRIORITY, audience: ['assistant'] }),
            handler: handleProjectTimelineResource,
        },
        {
            uri: 'memory://issues/{issue_number}/entries',
            name: 'Issue Entries',
            title: 'Entries Linked to Issue',
            description: 'All entries linked to a specific issue',
            mimeType: 'application/json',
            icons: [ICON_ISSUE],
            annotations: withCacheHints(0, 'none', { ...MEDIUM_PRIORITY, audience: ['assistant'] }),
            handler: handleIssueEntriesResource,
        },
        {
            uri: 'memory://prs/{pr_number}/entries',
            name: 'PR Entries',
            title: 'Entries Linked to PR',
            description: 'All entries linked to a specific pull request',
            mimeType: 'application/json',
            icons: [ICON_PR],
            annotations: withCacheHints(0, 'none', { ...MEDIUM_PRIORITY, audience: ['assistant'] }),
            handler: handlePrEntriesResource,
        },
        {
            uri: 'memory://prs/{pr_number}/timeline',
            name: 'PR Timeline',
            title: 'Combined PR and Journal Timeline',
            description: 'Combined PR + journal timeline with live PR metadata',
            mimeType: 'application/json',
            icons: [ICON_PR],
            annotations: withCacheHints(0, 'none', ASSISTANT_FOCUSED),
            handler: handlePrTimelineResource,
        },
        {
            uri: 'memory://commits/{project_number}',
            name: 'Project Commits',
            title: 'Project Commits from Summaries',
            description: 'Aggregates all commit SHAs from session summary auto_context',
            mimeType: 'application/json',
            icons: [ICON_GIT],
            annotations: withCacheHints(0, 'none', { ...MEDIUM_PRIORITY, audience: ['assistant'] }),
            handler: handleProjectCommitsResource,
        },
        {
            uri: 'memory://commits/{project_number}/by-issue',
            name: 'Commits by Issue',
            title: 'Project Commits Grouped by Issue',
            description: 'Groups project commits by referenced GitHub issues',
            mimeType: 'application/json',
            icons: [ICON_GIT],
            annotations: withCacheHints(0, 'none', { ...MEDIUM_PRIORITY, audience: ['assistant'] }),
            handler: handleCommitsByIssueResource,
        },
        {
            uri: 'memory://commits/{project_number}/by-pr',
            name: 'Commits by PR',
            title: 'Project Commits Grouped by PR',
            description: 'Groups project commits by referenced GitHub pull requests',
            mimeType: 'application/json',
            icons: [ICON_GIT],
            annotations: withCacheHints(0, 'none', { ...MEDIUM_PRIORITY, audience: ['assistant'] }),
            handler: handleCommitsByPrResource,
        },
        ...getKanbanTemplateDefinitions(),
    ]
}
