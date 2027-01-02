/**
 * GitHub Kanban Tool Handler Helpers
 * [BOUNDARY] Enforces `rejectWildcardWorkspaceWrite`, strict Zod bounds (`item_limit` 0..100), and Kanban/handle egress fencing.
 */

import { z } from 'zod'
import type { KanbanBoard, ToolContext } from '../../../types/index.js'
import { formatHandlerError, sanitizeErrorMessageForResponse } from '../../../utils/error-helpers.js'
import { fenceUntrustedInline } from '../../resources/shared.js'
import { coerceIntString, strictNonBlankString } from '../schemas.js'
import {
    githubOwnerRepoParseFields,
    rejectWildcardWorkspaceWrite,
    resolveOwner,
    resolveOwnerRepo,
    resolveProjectNumber,
} from './helpers.js'
import { ensureInlineFenced, fenceKanbanStatus, fenceUntrustedHandle } from './fencing-helpers.js'

export const MISSING_PROJECT_NUMBER_ERROR = {
    success: false,
    error: 'project_number is required and could not be resolved from registry. Please supply it explicitly.',
    code: 'VALIDATION_ERROR',
    category: 'validation',
    suggestion: 'Pass project_number explicitly or register the workspace in projectRegistry.',
    recoverable: true,
}

const GetKanbanBoardSchema = z
    .object({
        ...githubOwnerRepoParseFields,
        summary_only: z.boolean().optional().default(false),
        item_limit: z
            .preprocess((val) => {
                if (typeof val !== 'string') return val
                const trimmed = val.trim()
                if (!/^(?:0|[1-9]\d*)$/.test(trimmed)) return val
                const parsed = Number(trimmed)
                return Number.isSafeInteger(parsed) && String(parsed) === trimmed ? parsed : val
            }, z.number().int().min(0).max(100))
            .optional()
            .default(25),
    })
    .strict()

const MoveKanbanItemSchema = z
    .object({
        ...githubOwnerRepoParseFields,
        item_id: strictNonBlankString('item_id', 255),
        target_status: strictNonBlankString('target_status', 255),
    })
    .strict()

const AddKanbanItemSchema = z
    .object({
        ...githubOwnerRepoParseFields,
        issue_number: z.preprocess(coerceIntString, z.number().int().positive()),
    })
    .strict()

const DeleteKanbanItemSchema = z
    .object({
        ...githubOwnerRepoParseFields,
        item_id: strictNonBlankString('item_id', 255),
    })
    .strict()

function kanbanBoardNotFoundResponse(projectNum: number, owner: string): Record<string, unknown> {
    return {
        success: false,
        error: `Project #${String(projectNum)} not found or Status field not configured`,
        projectNumber: projectNum,
        owner: fenceUntrustedHandle(owner),
        hint: 'Projects can be at user, repository, or organization level.',
        code: 'RESOURCE_NOT_FOUND',
        category: 'resource',
        suggestion: 'Verify the project number and owner. Use GitHub to check project settings.',
        recoverable: true,
    }
}

function formatKanbanBoardResponse(
    board: KanbanBoard,
    summaryOnly: boolean,
    itemLimit: number
): Record<string, unknown> {
    const projectTitle = fenceUntrustedInline(board.projectTitle)
    const fencedStatusOptions = board.statusOptions.map((opt) => ({
        ...opt,
        name: fenceKanbanStatus(opt.name),
    }))
    if (summaryOnly || itemLimit === 0) {
        return {
            ...board,
            projectTitle,
            statusOptions: fencedStatusOptions,
            columns: board.columns.map((col) => ({
                status: fenceKanbanStatus(col.status),
                statusOptionId: col.statusOptionId,
                items: [],
                itemCount: col.items.length,
            })),
            summaryOnly: true,
            itemDirectory: board.columns.flatMap((col) =>
                col.items.map((item) => ({
                    id: item.id,
                    title: fenceUntrustedInline(item.title),
                    status: item.status !== null ? fenceKanbanStatus(item.status) : null,
                }))
            ),
        }
    }

    return {
        ...board,
        projectTitle,
        statusOptions: fencedStatusOptions,
        columns: board.columns.map((col) => {
            const fencedColStatus = fenceKanbanStatus(col.status)
            const sliced = col.items.slice(0, itemLimit).map((item) => ({
                ...item,
                status: item.status !== null ? fenceKanbanStatus(item.status) : null,
                title: fenceUntrustedInline(item.title),
                ...(item.labels !== undefined
                    ? { labels: item.labels.map(ensureInlineFenced) }
                    : {}),
                ...(item.assignees !== undefined
                    ? { assignees: item.assignees.map(fenceUntrustedHandle) }
                    : {}),
            }))
            return col.items.length <= itemLimit
                ? { ...col, status: fencedColStatus, items: sliced, itemCount: col.items.length }
                : { ...col, status: fencedColStatus, items: sliced, itemCount: col.items.length, truncated: true }
        }),
    }
}

function kanbanMutationError(
    error: string,
    extra: Record<string, unknown>
): Record<string, unknown> {
    return {
        success: false,
        ...extra,
        error,
        code: 'GITHUB_API_ERROR',
        category: 'github',
        suggestion:
            'Verify the target exists on this project board and GITHUB_TOKEN has project write permissions.',
        recoverable: true,
    }
}

async function resolveKanbanBoardForOwner(
    context: ToolContext,
    input: {
        owner?: string | undefined
        repo?: string | undefined
        project_number?: number | undefined
        workspace_id?: string | undefined
    },
    options?: {
        requireUserInput?: boolean
        notFoundHint?: boolean
    }
): Promise<
    | { board: KanbanBoard; projectNum: number; github: NonNullable<ToolContext['github']> }
    | { errorResponse: Record<string, unknown> }
> {
    const resolved = await resolveOwner(
        context,
        input.owner,
        input.repo,
        undefined,
        input.project_number,
        input.workspace_id
    )
    if ('error' in resolved) return { errorResponse: resolved.response }

    const effectiveRepo = resolved.repo ?? input.repo
    const projectNum = resolveProjectNumber(
        context,
        effectiveRepo,
        input.project_number,
        resolved.owner,
        resolved.detectedOwner
    )
    if (projectNum === undefined) {
        return {
            errorResponse: options?.requireUserInput
                ? {
                      ...MISSING_PROJECT_NUMBER_ERROR,
                      requiresUserInput: true,
                      instruction:
                          'Ask the user: "What is the GitHub Project number for this repository? (Usually found in the URL: projects/<number>)"',
                  }
                : MISSING_PROJECT_NUMBER_ERROR,
        }
    }

    const board = await resolved.github.getProjectKanban(
        resolved.owner,
        projectNum,
        effectiveRepo
    )
    if (!board) {
        return {
            errorResponse: options?.notFoundHint
                ? kanbanBoardNotFoundResponse(projectNum, resolved.owner)
                : {
                      success: false,
                      error: `Project #${String(projectNum)} not found`,
                      code: 'RESOURCE_NOT_FOUND',
                      category: 'resource',
                      suggestion: 'Verify the project number and owner.',
                      recoverable: true,
                  },
        }
    }

    return { board, projectNum, github: resolved.github }
}

async function resolveProjectIdForOwner(
    context: ToolContext,
    input: {
        owner?: string | undefined
        project_number?: number | undefined
        repo?: string | undefined
        workspace_id?: string | undefined
    }
): Promise<
    | { projectId: string; projectNum: number; github: NonNullable<ToolContext['github']> }
    | { errorResponse: Record<string, unknown> }
> {
    const resolved = await resolveOwner(
        context,
        input.owner,
        input.repo,
        undefined,
        input.project_number,
        input.workspace_id
    )
    if ('error' in resolved) return { errorResponse: resolved.response }

    const effectiveRepo = resolved.repo ?? input.repo
    const projectNum = resolveProjectNumber(
        context,
        effectiveRepo,
        input.project_number,
        resolved.owner,
        resolved.detectedOwner
    )
    if (projectNum === undefined) {
        return { errorResponse: MISSING_PROJECT_NUMBER_ERROR }
    }

    const projectId =
        typeof resolved.github.getProjectId === 'function'
            ? await resolved.github.getProjectId(resolved.owner, projectNum, effectiveRepo)
            : (await resolved.github.getProjectKanban(resolved.owner, projectNum, effectiveRepo))?.projectId ?? null
    if (projectId === null || projectId === '') {
        return {
            errorResponse: kanbanNotFound(
                `Project #${String(projectNum)} not found`,
                'Verify the project number and owner.'
            ),
        }
    }

    return { projectId, projectNum, github: resolved.github }
}

export async function handleGetKanbanBoard(
    context: ToolContext,
    params: unknown
): Promise<unknown> {
    try {
        const input = GetKanbanBoardSchema.parse(params)
        const scoped = await resolveKanbanBoardForOwner(context, input, {
            requireUserInput: true,
            notFoundHint: true,
        })
        if ('errorResponse' in scoped) return scoped.errorResponse
        return formatKanbanBoardResponse(scoped.board, input.summary_only, input.item_limit)
    } catch (err) {
        return formatHandlerError(err)
    }
}

export async function handleMoveKanbanItem(
    context: ToolContext,
    params: unknown
): Promise<unknown> {
    try {
        const input = MoveKanbanItemSchema.parse(params)
        const wildcardErr = rejectWildcardWorkspaceWrite(input.workspace_id, 'move Kanban items')
        if (wildcardErr !== undefined) return wildcardErr

        const scoped = await resolveKanbanBoardForOwner(context, input)
        if ('errorResponse' in scoped) return scoped.errorResponse
        const { board, projectNum, github } = scoped

        const trimmedTargetStatus = input.target_status.trim()
        const statusOption = board.statusOptions.find(
            (opt) => opt.name.toLowerCase() === trimmedTargetStatus.toLowerCase()
        )
        if (!statusOption) {
            return {
                success: false, error: `Status "${fenceUntrustedInline(trimmedTargetStatus)}" not found`,
                availableStatuses: board.statusOptions.map((o) => fenceKanbanStatus(o.name)),
                code: 'VALIDATION_ERROR', category: 'validation',
                suggestion: 'Use one of the available status column names.', recoverable: true,
            }
        }
        const result = await github.moveProjectItem(
            board.projectId, input.item_id, board.statusFieldId, statusOption.id
        )
        const fencedStatus = fenceKanbanStatus(statusOption.name)
        if (!result.success) {
            return kanbanMutationError(
                result.error !== undefined && result.error !== ''
                    ? sanitizeErrorMessageForResponse(result.error)
                    : `Failed to move item ${input.item_id} to "${fencedStatus}"`,
                { itemId: input.item_id, projectNumber: projectNum }
            )
        }
        return {
            success: true, itemId: input.item_id, newStatus: fencedStatus,
            projectNumber: projectNum, message: `Moved item to "${fencedStatus}"`,
        }
    } catch (err) {
        return formatHandlerError(err)
    }
}

function kanbanNotFound(error: string, suggestion: string): Record<string, unknown> {
    return { success: false, error, code: 'RESOURCE_NOT_FOUND', category: 'resource', suggestion, recoverable: true }
}

async function resolveAddKanbanTargets(
    github: NonNullable<ToolContext['github']>,
    owner: string,
    repo: string,
    issueNumber: number,
    projectNum: number
): Promise<{ nodeId: string | undefined; projectId: string | null }> {
    const [issueDetails, projectId] = await Promise.all([
        github.getIssue(owner, repo, issueNumber),
        typeof github.getProjectId === 'function'
            ? github.getProjectId(owner, projectNum, repo)
            : github.getProjectKanban(owner, projectNum, repo).then((b) => b?.projectId ?? null),
    ])
    let nodeId = issueDetails?.nodeId
    nodeId ??= (await github.getPullRequest(owner, repo, issueNumber))?.nodeId
    return { nodeId, projectId }
}

export async function handleAddKanbanItem(
    context: ToolContext,
    params: unknown
): Promise<unknown> {
    try {
        const input = AddKanbanItemSchema.parse(params)
        const wildcardErr = rejectWildcardWorkspaceWrite(input.workspace_id, 'add Kanban items')
        if (wildcardErr !== undefined) return wildcardErr

        const resolved = await resolveOwnerRepo(context, input)
        if ('error' in resolved) return resolved.response

        const projectNum = resolveProjectNumber(
            context,
            resolved.repo,
            input.project_number,
            resolved.owner,
            resolved.detectedOwner
        )
        if (projectNum === undefined) return MISSING_PROJECT_NUMBER_ERROR

        const { nodeId, projectId } = await resolveAddKanbanTargets(
            resolved.github,
            resolved.owner,
            resolved.repo,
            input.issue_number,
            projectNum
        )
        if (!nodeId) {
            return kanbanNotFound(
                `Issue or PR #${String(input.issue_number)} not found or lacks a nodeId`,
                'Verify the issue or PR number exists in the target repository and retry.'
            )
        }
        if (projectId === null || projectId === '') {
            return kanbanNotFound(
                `Project #${String(projectNum)} not found`,
                'Verify the GitHub Project v2 number and owner, then retry.'
            )
        }

        const result = await resolved.github.addProjectItem(projectId, nodeId)
        if (!result.success) {
            return kanbanMutationError(
                result.error !== undefined && result.error !== ''
                    ? sanitizeErrorMessageForResponse(result.error)
                    : `Failed to add Issue/PR #${String(input.issue_number)} to Project #${String(projectNum)}`,
                { projectNumber: projectNum }
            )
        }
        return {
            success: true, itemId: result.itemId, projectNumber: projectNum,
            message: `Added Issue/PR #${String(input.issue_number)} to Project #${String(projectNum)}`,
        }
    } catch (err) {
        return formatHandlerError(err)
    }
}

export async function handleDeleteKanbanItem(
    context: ToolContext,
    params: unknown
): Promise<unknown> {
    try {
        const input = DeleteKanbanItemSchema.parse(params)
        const wildcardErr = rejectWildcardWorkspaceWrite(input.workspace_id, 'delete Kanban items')
        if (wildcardErr !== undefined) return wildcardErr

        const scoped = await resolveProjectIdForOwner(context, input)
        if ('errorResponse' in scoped) return scoped.errorResponse
        const { projectId, projectNum, github } = scoped

        const result = await github.deleteProjectItem(projectId, input.item_id)
        if (!result.success) {
            return kanbanMutationError(
                result.error !== undefined && result.error !== ''
                    ? sanitizeErrorMessageForResponse(result.error)
                    : `Failed to delete item ${input.item_id} from Project #${String(projectNum)}`,
                { itemId: input.item_id, projectNumber: projectNum }
            )
        }
        return {
            success: true,
            itemId: input.item_id,
            projectNumber: projectNum,
            message: `Deleted item ${input.item_id} from Project #${String(projectNum)}`,
        }
    } catch (err) {
        return formatHandlerError(err)
    }
}
