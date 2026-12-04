/**
 * GitHub Kanban Tools - 5 tools
 *
 * Tools: get_kanban_board, move_kanban_item, add_kanban_item, delete_kanban_item, create_github_project
 */

import { z } from 'zod'
import type { ToolDefinition, ToolContext } from '../../../types/index.js'
import { relaxedNumber } from '../schemas.js'
import {
    KanbanBoardOutputSchema,
    MoveKanbanItemOutputSchema,
    AddKanbanItemOutputSchema,
    DeleteKanbanItemOutputSchema,
    CreateGitHubProjectOutputSchema,
} from './schemas.js'
import { githubScopeInputFields } from './helpers.js'
import {
    handleAddKanbanItem,
    handleDeleteKanbanItem,
    handleGetKanbanBoard,
    handleMoveKanbanItem,
} from './kanban-helpers.js'
import { handleCreateGitHubProject } from './create-project-helper.js'

const GetKanbanBoardInputSchema = z.object({
    ...githubScopeInputFields,
    project_number: relaxedNumber()
        .optional()
        .describe('GitHub Project number (optional if repo is registered)'),
    owner: z.string().optional().describe('Project owner - LEAVE EMPTY to auto-detect'),
    repo: z.string().optional().describe('Repository name - LEAVE EMPTY to auto-detect'),
    summary_only: z
        .boolean()
        .optional()
        .default(false)
        .describe(
            'Return column summaries only (name + itemCount), omitting individual items. Saves ~80% tokens.'
        ),
    item_limit: relaxedNumber()
        .optional()
        .describe(
            'Maximum items per column (default 25, max 100). Set to 0 for summary_only behavior.'
        ),
})

const MoveKanbanItemInputSchema = z.object({
    ...githubScopeInputFields,
    project_number: relaxedNumber()
        .optional()
        .describe('GitHub Project number (optional if repo is registered)'),
    item_id: z.string().describe('Project item ID (from get_kanban_board)'),
    target_status: z.string().describe('Target status column name (e.g., "In Progress", "Done")'),
    owner: z.string().optional().describe('Project owner - LEAVE EMPTY to auto-detect'),
    repo: z.string().optional().describe('Repository name - LEAVE EMPTY to auto-detect'),
})

const AddKanbanItemInputSchema = z.object({
    ...githubScopeInputFields,
    project_number: relaxedNumber()
        .optional()
        .describe('GitHub Project number (optional if repo is registered)'),
    issue_number: relaxedNumber().optional().describe('The number of the issue or PR to add'),
    owner: z.string().optional().describe('Repository owner - LEAVE EMPTY to auto-detect'),
    repo: z.string().optional().describe('Repository name - LEAVE EMPTY to auto-detect'),
})

const DeleteKanbanItemInputSchema = z.object({
    ...githubScopeInputFields,
    project_number: relaxedNumber()
        .optional()
        .describe('GitHub Project number (optional if repo is registered)'),
    item_id: z.string().describe('The project item ID to remove (from get_kanban_board)'),
    owner: z.string().optional().describe('Project owner - LEAVE EMPTY to auto-detect'),
    repo: z.string().optional().describe('Repository name - LEAVE EMPTY to auto-detect'),
})

const CreateGitHubProjectInputSchema = z.object({
    ...githubScopeInputFields,
    title: z.string().optional().describe('Title of the new GitHub Project v2 (Kanban board)'),
    description: z
        .string()
        .optional()
        .describe('Optional short description for the project (max 1000 chars)'),
    public: z
        .boolean()
        .optional()
        .describe('Whether the project is public (default: false / private)'),
    link_repo: z
        .boolean()
        .optional()
        .describe('Link the new project to the resolved repository (default: true when repo is resolved)'),
    template_project_number: relaxedNumber()
        .optional()
        .describe(
            'Optional existing GitHub Project number owned by the same owner to copy (preserves Board view layout and custom Status columns)'
        ),
    owner: z.string().optional().describe('Project owner (user or org) - LEAVE EMPTY to auto-detect'),
    repo: z
        .string()
        .optional()
        .describe('Repository name to link (or owner/repo) - LEAVE EMPTY to auto-detect'),
})

function buildGetKanbanBoardTool(context: ToolContext): ToolDefinition {
    return {
        name: 'get_kanban_board',
        title: 'Get Kanban Board',
        description:
            'View a GitHub Project v2 as a Kanban board with items grouped by Status column. Returns all columns with their items.',
        group: 'github',
        inputSchema: GetKanbanBoardInputSchema,
        outputSchema: KanbanBoardOutputSchema,
        annotations: {
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: true,
        },
        handler: (params: unknown) => handleGetKanbanBoard(context, params),
    }
}

function buildMoveKanbanItemTool(context: ToolContext): ToolDefinition {
    return {
        name: 'move_kanban_item',
        title: 'Move Kanban Item',
        description:
            'Move a Kanban item to a different status column. Requires the project board to have a Status field.',
        group: 'github',
        inputSchema: MoveKanbanItemInputSchema,
        outputSchema: MoveKanbanItemOutputSchema,
        annotations: {
            readOnlyHint: false,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: true,
        },
        handler: (params: unknown) => handleMoveKanbanItem(context, params),
    }
}

function buildAddKanbanItemTool(context: ToolContext): ToolDefinition {
    return {
        name: 'add_kanban_item',
        title: 'Add Kanban Item',
        description:
            'Add an existing GitHub Issue or Pull Request to a Kanban board (GitHub Project v2). Returns the project item ID on success.',
        group: 'github',
        inputSchema: AddKanbanItemInputSchema,
        outputSchema: AddKanbanItemOutputSchema,
        annotations: {
            readOnlyHint: false,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: true,
        },
        handler: (params: unknown) => handleAddKanbanItem(context, params),
    }
}

function buildDeleteKanbanItemTool(context: ToolContext): ToolDefinition {
    return {
        name: 'delete_kanban_item',
        title: 'Delete Kanban Item',
        description:
            'Remove an item from a GitHub Kanban board cleanly. This untethers it from the project but does NOT close or delete the underlying Issue/PR.',
        group: 'github',
        inputSchema: DeleteKanbanItemInputSchema,
        outputSchema: DeleteKanbanItemOutputSchema,
        annotations: {
            readOnlyHint: false,
            destructiveHint: false,
            idempotentHint: false,
            openWorldHint: true,
        },
        handler: (params: unknown) => handleDeleteKanbanItem(context, params),
    }
}

function buildCreateGitHubProjectTool(context: ToolContext): ToolDefinition {
    return {
        name: 'create_github_project',
        title: 'Create GitHub Project',
        description:
            'Create a new GitHub Project v2 (Kanban board) under a user or organization, optionally copying a template project Board layout and Status columns via template_project_number and linking to a repository.',
        group: 'github',
        inputSchema: CreateGitHubProjectInputSchema,
        outputSchema: CreateGitHubProjectOutputSchema,
        annotations: {
            readOnlyHint: false,
            destructiveHint: false,
            idempotentHint: false,
            openWorldHint: true,
        },
        handler: (params: unknown) => handleCreateGitHubProject(context, params),
    }
}

export function getKanbanTools(context: ToolContext): ToolDefinition[] {
    return [
        buildGetKanbanBoardTool(context),
        buildMoveKanbanItemTool(context),
        buildAddKanbanItemTool(context),
        buildDeleteKanbanItemTool(context),
        buildCreateGitHubProjectTool(context),
    ]
}
