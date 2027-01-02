/**
 * Memory Journal MCP Server - Graph Resource Definitions
 *
 * Resources:
 * - memory://graph, memory://graph/{+repo} — compact recent relationship neighborhood
 *   (edge list + node labels + unlinked ids; no full content). Query: `?days=14&limit=15`.
 * - memory://actions/recent, memory://actions/recent/{+repo} — recent workflow runs
 */

import { ICON_GITHUB, ICON_RELATIONSHIPS } from '../../constants/icons.js'
import { ASSISTANT_FOCUSED, withCacheHints, withPriority } from '../../utils/resource-annotations.js'
import type { InternalResourceDef, ResourceContext, ResourceResult } from './shared.js'
import {
    getBaseUri,
    parseAllowedResourceQuery,
    resolveScopedGitHubRepo,
    isResourceError,
    resourceWorkspace,
    safeDecodeUriSegment,
    withResourceTokenMeta,
} from './shared.js'
import {
    fenceNonCanonicalRefOrKey,
    markUntrustedContent,
    markUntrustedContentInline,
} from '../../utils/security-utils.js'
import { sanitizeErrorMessageForResponse } from '../../utils/error-helpers.js'
import { logger } from '../../utils/logger.js'
import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server'
import { buildGraphNeighborhoodMarkdown } from './graph-neighborhood.js'
import { fenceUntrustedInline, sanitizeDisplayIdentifier } from './fencing-helpers.js'
import { hasInvalidRepoPathSegments, isForbiddenProjectKey } from '../../utils/write-scope.js'

import type { JournalEntry } from '../../types/index.js'

function fenceWorkflowActionEntry(
    e: JournalEntry
): Omit<JournalEntry, 'entryType' | 'significanceType' | 'validationStatus'> & {
    entryType: string
    significanceType: string | null
    validationStatus?: string
} {
    return {
        ...e,
        entryType: fenceNonCanonicalRefOrKey(e.entryType),
        ...(e.significanceType !== undefined && e.significanceType !== null
            ? { significanceType: fenceNonCanonicalRefOrKey(e.significanceType) }
            : {}),
        ...(e.workspaceId !== undefined
            ? { workspaceId: fenceNonCanonicalRefOrKey(e.workspaceId) }
            : {}),
        ...(e.validationStatus !== undefined && e.validationStatus !== null
            ? { validationStatus: fenceNonCanonicalRefOrKey(e.validationStatus) }
            : {}),
        timestamp: fenceNonCanonicalRefOrKey(e.timestamp, true),
        content: markUntrustedContent(e.content),
        ...(Array.isArray(e.tags) ? { tags: e.tags.map((t) => fenceUntrustedInline(t)) } : {}),
        ...(e.autoContext !== undefined && e.autoContext !== null
            ? { autoContext: markUntrustedContent(e.autoContext) }
            : {}),
        ...(e.workflowName !== undefined && e.workflowName !== null
            ? { workflowName: markUntrustedContentInline(e.workflowName) }
            : {}),
        ...(e.workflowStatus !== undefined && e.workflowStatus !== null
            ? { workflowStatus: markUntrustedContentInline(e.workflowStatus) }
            : {}),
        ...(e.prStatus !== undefined && e.prStatus !== null
            ? { prStatus: markUntrustedContentInline(e.prStatus) }
            : {}),
        ...(e.projectOwner !== undefined && e.projectOwner !== null
            ? { projectOwner: markUntrustedContentInline(e.projectOwner) }
            : {}),
        ...(e.issueUrl !== undefined && e.issueUrl !== null
            ? { issueUrl: markUntrustedContentInline(e.issueUrl) }
            : {}),
        ...(e.prUrl !== undefined && e.prUrl !== null
            ? { prUrl: markUntrustedContentInline(e.prUrl) }
            : {}),
        ...(e.sessionId !== undefined && e.sessionId !== null
            ? { sessionId: markUntrustedContentInline(e.sessionId) }
            : {}),
    }
}

/** memory://graph resources (static + dynamic repo template). */
export function getGraphNeighborhoodResourceDefinitions(): InternalResourceDef[] {
    const handler = (uri: string, context: ResourceContext): ResourceResult => {
        const match = /^memory:\/\/(?:journal\/)?graph(?:\/(.+))?$/.exec(getBaseUri(uri))
        if (match === null) {
            throw new ProtocolError(
                ProtocolErrorCode.InvalidParams,
                'Invalid repository name in memory://graph/{+repo}.'
            )
        }
        const repo = match[1] !== undefined ? safeDecodeUriSegment(match[1]) : undefined
        return { data: buildGraphNeighborhoodMarkdown(uri, context, repo) }
    }
    const base = {
        mimeType: 'text/markdown',
        icons: [ICON_RELATIONSHIPS],
        annotations: withCacheHints(0, 'none', withPriority(0.6, ASSISTANT_FOCUSED)),
        handler,
    }
    return [
        {
            ...base,
            uri: 'memory://graph',
            name: 'Graph Neighborhood',
            title: 'Recent Relationship Neighborhood',
            description:
                'Compact edge list of the recent (default 14d) relationship neighborhood for the active workspace: node labels, link degrees, and unlinked entry ids. Query: ?days=1-90&limit=1-100.',
        },
        {
            ...base,
            uri: 'memory://graph/{+repo}',
            name: 'Graph Neighborhood (Dynamic)',
            title: 'Project Relationship Neighborhood',
            description:
                'Same as memory://graph for an explicit registered repository/workspace (e.g. memory://graph/my-repo?days=14).',
        },
    ]
}

const EMPTY_ACTIONS_QUERY_KEYS = new Set<string>()

function parseRecentActionsTargetRepo(uri: string): string | undefined {
    parseAllowedResourceQuery(uri, EMPTY_ACTIONS_QUERY_KEYS, 'memory://actions/recent')
    const match = /^memory:\/\/actions\/recent(?:\/(.+))?$/.exec(getBaseUri(uri))
    if (match === null) {
        throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            'Invalid repository name for memory://actions/recent/{+repo}.'
        )
    }
    const decodedActionRepo =
        match[1] !== undefined ? safeDecodeUriSegment(match[1]) : undefined
    if (decodedActionRepo !== undefined && decodedActionRepo.length > 255) {
        throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            'Repository name exceeds maximum length of 255 characters for memory://actions/recent/{+repo}.'
        )
    }
    if (decodedActionRepo?.trim() === '*') {
        throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            'Wildcard "*" is not supported for memory://actions/recent/{+repo}.'
        )
    }
    if (
        decodedActionRepo !== undefined &&
        (isForbiddenProjectKey(decodedActionRepo) || hasInvalidRepoPathSegments(decodedActionRepo))
    ) {
        throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            `Invalid repository name '${sanitizeDisplayIdentifier(decodedActionRepo.trim(), 64)}' for memory://actions/recent/{+repo}.`
        )
    }
    const rawTarget = decodedActionRepo !== undefined ? decodedActionRepo.trim() : ''
    return rawTarget !== '' ? rawTarget : undefined
}

// [BOUNDARY] Explicit `targetRepo` fails closed (`InvalidParams`/`InternalError`, rejecting >255 chars, `*`, forbidden keys); omitted `targetRepo` degrades to DB (`source: 'database'`).
export function getGraphResourceDefinitions(): InternalResourceDef[] {
    return [
        {
            uri: 'memory://actions/recent',
            name: 'Recent Actions',
            title: 'Recent Workflow Runs',
            description: 'Recent workflow runs with CI status',
            mimeType: 'application/json',
            icons: [ICON_GITHUB],
            annotations: withCacheHints(0, 'none', ASSISTANT_FOCUSED),
            handler: async (uri: string, context: ResourceContext): Promise<ResourceResult> => {
                const targetRepo = parseRecentActionsTargetRepo(uri)

                try {
                    const resolved = await resolveScopedGitHubRepo(context, targetRepo)

                    if (!isResourceError(resolved)) {
                        const { owner, repo, github } = resolved
                        const runs = await github.getWorkflowRuns(owner, repo, 10)

                        const entries = runs.map((run) => ({
                            id: -1 * run.id,
                            entryType: 'tool_output',
                            content: `Workflow: ${markUntrustedContentInline(run.name)}\nStatus: ${markUntrustedContentInline(run.status)}\nConclusion: ${run.conclusion ? markUntrustedContentInline(run.conclusion) : 'pending'}\nBranch: ${markUntrustedContentInline(run.headBranch)}\nURL: ${markUntrustedContentInline(run.url)}`,
                            timestamp: fenceNonCanonicalRefOrKey(run.createdAt, true),
                            isPersonal: false,
                            significanceType: null,
                            workflowRunId: run.id,
                            workflowName: markUntrustedContentInline(run.name),
                            workflowStatus: markUntrustedContentInline(
                                run.conclusion ?? run.status
                            ),
                        }))

                        const data = { entries, count: entries.length, source: 'github_api' }
                        return { data: withResourceTokenMeta(data) }
                    } else if (targetRepo) {
                        throw new ProtocolError(
                            ProtocolErrorCode.InvalidParams,
                            `Repository not found or GitHub integration unavailable for: ${sanitizeDisplayIdentifier(targetRepo)}`
                        )
                    }
                } catch (error) {
                    if (error instanceof ProtocolError) throw error
                    const rawErr = error instanceof Error ? error.message : String(error)
                    const sanitizedErr = sanitizeErrorMessageForResponse(rawErr)
                    if (targetRepo) {
                        throw new ProtocolError(
                            ProtocolErrorCode.InternalError,
                            `GitHub integration failed: ${sanitizedErr}`
                        )
                    }
                    logger.warning('Recent actions GitHub fetch failed; falling back to DB', {
                        module: 'RESOURCES',
                        error: sanitizedErr,
                    })
                }

                const rawEntries = context.db.getWorkflowActionEntries(
                    10,
                    resourceWorkspace(context)
                )
                const entries = rawEntries.map(fenceWorkflowActionEntry)
                const data = { entries, count: entries.length, source: 'database' }
                return { data: withResourceTokenMeta(data) }
            },
        },
    ]
}

export function getDynamicGraphResourceDefinitions(): InternalResourceDef[] {
    const definitions = getGraphResourceDefinitions()
    const dynamicDefinitions: InternalResourceDef[] = []

    for (const def of definitions) {
        if (def.uri === 'memory://actions/recent') {
            dynamicDefinitions.push({
                ...def,
                uri: def.uri + '/{+repo}',
                name: def.name + ' (Dynamic)',
                description:
                    def.description +
                    ' (Supports explicit multi-project repository targeting via {repo})',
            })
        }
    }

    return [...definitions, ...dynamicDefinitions, ...getGraphNeighborhoodResourceDefinitions()]
}
