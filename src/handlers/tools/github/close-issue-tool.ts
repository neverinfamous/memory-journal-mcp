/**
 * GitHub Close Issue Tool - close_github_issue_with_entry
 */

import { z } from 'zod'
import type { ToolDefinition, ToolContext } from '../../../types/index.js'
import { ValidationError } from '../../../types/errors.js'
import { formatHandlerError } from '../../../utils/error-helpers.js'
import { logger } from '../../../utils/logger.js'
import { OPEN_WORLD_WRITE } from '../../../utils/annotations.js'
import { autoIndexEntry } from '../../../utils/vector-index-helpers.js'
import { getRequestContext } from '../../../utils/request-context.js'
import { fenceUntrustedInline } from '../../resources/shared.js'
import {
    coerceIntString,
    MAX_CONTENT_LENGTH,
    relaxedNumber,
    strictNonBlankString,
    StrictTagNameSchema,
} from '../schemas.js'
import { CloseGitHubIssueWithEntryOutputSchema } from './schemas.js'
import { unwrapFencedRemoteText } from './fencing-helpers.js'
import { githubOwnerRepoParseFields, resolveOwnerRepo, resolveProjectNumber } from './helpers.js'
import { moveIssueToDone, type KanbanMoveResult } from './close-issue-kanban.js'
import { resolveIssueEntryScope, scopeMismatchResponse } from './create-issue-tool.js'

const CloseIssueHandlerInputSchema = z
    .object({
        issue_number: z.preprocess(coerceIntString, z.number().int().positive()),
        resolution_notes: z.string().max(MAX_CONTENT_LENGTH).optional(),
        comment: z.string().max(MAX_CONTENT_LENGTH).optional(),
        move_to_done: z.boolean().optional().default(false),
        ...githubOwnerRepoParseFields,
        tags: z.array(StrictTagNameSchema).max(50).optional(),
        session_id: strictNonBlankString('session_id', 255).optional(),
    })
    .strict()

type CloseIssueInput = z.infer<typeof CloseIssueHandlerInputSchema>

async function resolveKanbanMoveIfRequested(
    context: ToolContext,
    input: CloseIssueInput,
    resolved: {
        owner: string
        repo: string
        detectedOwner?: string | null
        github: ToolContext['github']
    },
    issueNodeId: string | undefined,
    resolvedProjectNumber?: number
): Promise<KanbanMoveResult | undefined> {
    if (!input.move_to_done) return undefined
    if (!resolved.github || issueNodeId === undefined) {
        return { moved: false, error: 'Kanban move did not run.' }
    }
    const projectNum =
        resolvedProjectNumber ??
        resolveProjectNumber(
            context,
            resolved.repo,
            input.project_number,
            resolved.owner,
            resolved.detectedOwner
        )
    if (projectNum === undefined) {
        return {
            moved: false,
            error: 'project_number required when move_to_done is true',
        }
    }
    return moveIssueToDone(
        resolved.github,
        resolved.owner,
        resolved.repo,
        issueNodeId,
        projectNum
    )
}

interface ResolvedCloseIssueRepo {
    owner: string
    repo: string
    detectedOwner?: string | null
    github: NonNullable<ToolContext['github']>
}

// [SIDE-EFFECT] Asymmetric two-phase outbox compensation: deletes the entry on thrown error (logging and suppressing rollback failures so the original closeIssue error propagates, which may leave a `[PENDING]` orphan), or retains it stamped `[FAILED]` on falsy return.
async function dispatchCloseIssueOnGitHub(
    db: ToolContext['db'],
    resolved: ResolvedCloseIssueRepo,
    entryId: number,
    entryContent: string,
    issueNumber: number,
    comment: string | undefined,
    workspaceId: string
): Promise<{ url: string } | { errorResponse: Record<string, unknown> }> {
    let result: Awaited<ReturnType<typeof resolved.github.closeIssue>>
    try {
        result = await resolved.github.closeIssue(
            resolved.owner,
            resolved.repo,
            issueNumber,
            comment
        )
    } catch (err) {
        try {
            db.deleteEntry(entryId, false, workspaceId)
        } catch (cleanupErr) {
            logger.warning(
                `Failed to roll back outbox entry ${String(entryId)} after closeIssue error: ${cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)}`,
                { module: 'CloseGitHubIssue' }
            )
        }
        throw err
    }
    if (result === null || result === undefined) {
        db.updateEntry(entryId, {
            content:
                entryContent +
                '\n\n[FAILED] GitHub mutation failed: Could not close issue. Check GITHUB_TOKEN permissions.',
            workspaceId,
        })
        return {
            errorResponse: {
                success: false,
                error: 'Failed to close GitHub issue. Check GITHUB_TOKEN permissions.',
                code: 'API_ERROR',
                category: 'api',
                suggestion: 'Verify GitHub token has write access to issues.',
                recoverable: true,
            },
        }
    }
    return { url: result.url }
}

async function finalizeClosedIssueEntry(
    context: ToolContext,
    input: CloseIssueInput,
    resolved: ResolvedCloseIssueRepo,
    issueDetails: { title: string; url: string; nodeId?: string },
    safeIssueTitle: string,
    entryId: number,
    workspaceId: string,
    projectNumber: number | undefined,
    closedUrl: string
): Promise<Record<string, unknown>> {
    const { db } = context
    const finalContent =
        `Closed GitHub issue #${String(input.issue_number)}: ${safeIssueTitle}\n\n` +
        `URL: ${issueDetails.url}\n` +
        (input.resolution_notes ? `\nResolution: ${input.resolution_notes}` : '')

    const updatedEntry = db.updateEntry(entryId, {
        content: finalContent,
        issueUrl: issueDetails.url,
        tags: input.tags ?? ['github', 'issue-closed', 'resolution'],
        workspaceId,
    })

    const [kanbanResult, indexStatus] = await Promise.all([
        resolveKanbanMoveIfRequested(context, input, resolved, issueDetails.nodeId, projectNumber),
        autoIndexEntry(context.vectorManager, db, updatedEntry ?? entryId, workspaceId),
    ])
    const vectorWarning =
        indexStatus === 'failed' ? 'Journal entry saved, but vector indexing failed.' : undefined

    const kanbanFailed = input.move_to_done && kanbanResult?.moved !== true
    const closedIssue = {
        number: input.issue_number,
        title: fenceUntrustedInline(issueDetails.title),
        url: closedUrl,
        previousState: 'OPEN' as const,
        newState: 'CLOSED' as const,
    }
    const journalEntry = {
        id: entryId,
        linkedToIssue: input.issue_number,
        significanceType: 'blocker_resolved' as const,
    }
    if (kanbanFailed) {
        const kanbanMsg = kanbanResult?.error ?? 'Kanban move did not run.'
        return {
            success: false,
            error: kanbanMsg,
            code: 'GITHUB_API_ERROR',
            category: 'github',
            suggestion:
                'Move the linked Kanban item manually via move_kanban_item once the Project v2 board and item ID are verified.',
            recoverable: true,
            warning: vectorWarning !== undefined ? `${kanbanMsg}; ${vectorWarning}` : kanbanMsg,
            issue: closedIssue,
            journalEntry,
            kanban: kanbanResult,
            message: `Closed issue #${String(input.issue_number)} and created resolution entry #${String(entryId)}, but the Kanban move did not run.`,
        }
    }
    return {
        success: true,
        ...(vectorWarning !== undefined ? { warning: vectorWarning } : {}),
        issue: closedIssue,
        journalEntry,
        kanban: kanbanResult,
        message:
            `Closed issue #${String(input.issue_number)} and created resolution entry #${String(entryId)}` +
            (kanbanResult?.moved === true ? ' and moved to Done' : ''),
    }
}

async function executeCloseIssueMutation(
    context: ToolContext,
    input: CloseIssueInput,
    resolved: ResolvedCloseIssueRepo,
    issueDetails: { title: string; url: string; nodeId?: string },
    entryScope: { workspaceId: string; projectNumber: number | undefined }
): Promise<Record<string, unknown>> {
    const { db } = context
    const safeIssueTitle = unwrapFencedRemoteText(issueDetails.title)
    const entryContent =
        `[PENDING] Closing GitHub issue #${String(input.issue_number)}: ${safeIssueTitle}\n` +
        (input.resolution_notes ? `\nResolution: ${input.resolution_notes}` : '')

    const { workspaceId, projectNumber } = entryScope
    const effectiveSessionId = input.session_id ?? getRequestContext()?.sessionId
    const entry = db.createEntry({
        content: entryContent,
        entryType: 'bug_fix',
        tags: input.tags ?? ['github', 'issue-closed', 'resolution', 'pending'],
        isPersonal: false,
        significanceType: 'blocker_resolved',
        issueNumber: input.issue_number,
        projectNumber,
        projectOwner: resolved.owner,
        workspaceId,
        ...(effectiveSessionId !== undefined ? { sessionId: effectiveSessionId } : {}),
    })

    const closedRes = await dispatchCloseIssueOnGitHub(
        db,
        resolved,
        entry.id,
        entryContent,
        input.issue_number,
        input.comment,
        workspaceId
    )
    if ('errorResponse' in closedRes) return closedRes.errorResponse

    return await finalizeClosedIssueEntry(
        context,
        input,
        resolved,
        issueDetails,
        safeIssueTitle,
        entry.id,
        workspaceId,
        projectNumber,
        closedRes.url
    )
}

const CloseGitHubIssueSchemaMcp = z.object({
    issue_number: relaxedNumber().optional().describe('Issue number to close'),
    resolution_notes: z.string().optional().describe('Notes about how the issue was resolved'),
    comment: z.string().optional().describe('Comment to add to the issue before closing'),
    move_to_done: z.boolean().optional().default(false).describe('Move the associated Kanban item to "Done" column'),
    project_number: relaxedNumber().optional().describe('GitHub Project number (required if move_to_done is true unless registered for the repository in projectRegistry)'),
    workspace_id: z.string().optional().describe('Workspace identifier (defaults to current project)'),
    owner: z.string().optional().describe('Repository owner - LEAVE EMPTY to auto-detect'),
    repo: z.string().optional().describe('Repository name - LEAVE EMPTY to auto-detect'),
    tags: z.array(z.string()).optional().describe('Journal entry tags'),
    session_id: z
        .string()
        .optional()
        .describe('Optional session identifier for journal entry correlation'),
})

export function getCloseGitHubIssueTool(context: ToolContext): ToolDefinition {
    return {
        name: 'close_github_issue_with_entry',
        title: 'Close GitHub Issue with Resolution Entry',
        description:
            'Close a GitHub issue AND create a journal entry documenting the resolution.',
        group: 'github',
        inputSchema: CloseGitHubIssueSchemaMcp,
        outputSchema: CloseGitHubIssueWithEntryOutputSchema,
        annotations: OPEN_WORLD_WRITE,
        handler: async (params: unknown) => {
            try {
                const input = CloseIssueHandlerInputSchema.parse(params)
                if (input.workspace_id?.trim() === '*') {
                    return scopeMismatchResponse(
                        "workspace_id '*' is a read-only wildcard and cannot be used to close issues and create journal entries."
                    )
                }

                const resolved = await resolveOwnerRepo(context, input)
                if ('error' in resolved) return resolved.response

                const entryScope = resolveIssueEntryScope(
                    context,
                    resolved.repo,
                    input.workspace_id,
                    input.project_number,
                    'close issues and write journal entries',
                    resolved.owner,
                    resolved.detectedOwner
                )
                if ('errorResponse' in entryScope) return entryScope.errorResponse

                const issueDetails = await resolved.github.getIssue(
                    resolved.owner,
                    resolved.repo,
                    input.issue_number
                )
                if (!issueDetails) {
                    return {
                        success: false,
                        error: `Issue #${String(input.issue_number)} not found`,
                        code: 'RESOURCE_NOT_FOUND',
                        category: 'resource',
                        suggestion: 'Verify the issue number exists in this repository.',
                        recoverable: true,
                    }
                }

                if (issueDetails.state === 'CLOSED') {
                    return {
                        ...formatHandlerError(
                            new ValidationError(
                                `Issue #${String(input.issue_number)} is already closed`
                            )
                        ),
                        success: false,
                    }
                }

                return await executeCloseIssueMutation(context, input, resolved, issueDetails, entryScope)
            } catch (err) {
                return formatHandlerError(err)
            }
        },
    }
}
