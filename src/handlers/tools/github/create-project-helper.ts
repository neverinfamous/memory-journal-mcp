/**
 * GitHub Project Creation Tool Handler Helper
 */

import { z } from 'zod'
import type { CreatedGitHubProject, ToolContext } from '../../../types/index.js'
import { formatHandlerError } from '../../../utils/error-helpers.js'
import { fenceUntrustedInline } from '../../resources/shared.js'
import { coerceIntString, strictNonBlankString } from '../schemas.js'
import { fenceKanbanStatus } from './fencing-helpers.js'
import {
    githubOwnerRepoParseFields,
    rejectWildcardWorkspaceWrite,
    resolveOwner,
} from './helpers.js'

const MAX_PROJECT_DESCRIPTION_LENGTH = 1000

const CreateGitHubProjectSchema = z
    .object({
        ...githubOwnerRepoParseFields,
        title: strictNonBlankString('title', 255),
        description: z.string().max(MAX_PROJECT_DESCRIPTION_LENGTH).optional(),
        public: z.boolean().optional(),
        link_repo: z.boolean().optional(),
        template_project_number: z.preprocess(coerceIntString, z.number().int().positive()).optional(),
    })
    .strict()

function projectCreateErrorResponse(
    error: string,
    notFound: boolean | undefined,
    owner: string,
    templateProjectNumber?: number
): Record<string, unknown> {
    if (notFound === true) {
        return {
            success: false,
            error,
            owner,
            ...(templateProjectNumber !== undefined
                ? { templateProjectNumber }
                : {}),
            code: 'RESOURCE_NOT_FOUND',
            category: 'resource',
            suggestion: 'Verify the GitHub owner and optional template_project_number exist.',
            recoverable: true,
        }
    }

    return {
        success: false,
        error,
        owner,
        code: 'GITHUB_API_ERROR',
        category: 'github',
        suggestion:
            'Verify GITHUB_TOKEN has `project` scope (and `repo` scope when linking to a repository).',
        recoverable: true,
    }
}

function formatCreatedProjectResponse(
    created: CreatedGitHubProject
): Record<string, unknown> {
    const fencedTitle = fenceUntrustedInline(created.title)
    const fencedDescription =
        created.shortDescription !== null ? fenceUntrustedInline(created.shortDescription) : null
    const fencedStatusOptions = created.statusOptions.map((opt) => ({
        ...opt,
        name: fenceKanbanStatus(opt.name),
    }))

    return {
        success: true,
        projectId: created.projectId,
        projectNumber: created.projectNumber,
        title: fencedTitle,
        url: created.url,
        shortDescription: fencedDescription,
        public: created.public,
        owner: created.owner,
        ...(created.repo !== undefined ? { repo: created.repo } : {}),
        linkedToRepo: created.linkedToRepo,
        ...(created.copiedFromProjectNumber !== undefined
            ? { copiedFromProjectNumber: created.copiedFromProjectNumber }
            : {}),
        ...(created.statusFieldId !== undefined ? { statusFieldId: created.statusFieldId } : {}),
        statusOptions: fencedStatusOptions,
        ...(created.warning !== undefined ? { warning: created.warning } : {}),
        message: `Created GitHub Project #${String(created.projectNumber)} (${fencedTitle})`,
        nextStep: `To register this project in Memory Journal, call register_project or update_project with project_number: ${String(created.projectNumber)}.`,
    }
}

export async function handleCreateGitHubProject(
    context: ToolContext,
    params: unknown
): Promise<unknown> {
    try {
        const input = CreateGitHubProjectSchema.parse(params)
        const wildcardErr = rejectWildcardWorkspaceWrite(
            input.workspace_id,
            'create GitHub projects'
        )
        if (wildcardErr !== undefined) return wildcardErr

        const resolved = await resolveOwner(
            context,
            input.owner,
            input.repo,
            'What GitHub username or organization should own this new project?',
            input.project_number,
            input.workspace_id
        )
        if ('error' in resolved) return resolved.response

        if (typeof resolved.github.createProject !== 'function') {
            return {
                success: false,
                error: 'GitHub project creation is not supported by the active GitHub integration.',
                code: 'CONFIGURATION_ERROR',
                category: 'configuration',
                recoverable: true,
            }
        }

        const shouldLinkRepo = input.link_repo !== false
        const targetRepo = shouldLinkRepo ? (resolved.repo ?? input.repo) : undefined
        const result = await resolved.github.createProject({
            owner: resolved.owner,
            title: input.title.trim(),
            ...(targetRepo !== undefined ? { repo: targetRepo } : {}),
            linkRepo: shouldLinkRepo,
            ...(input.description !== undefined ? { description: input.description } : {}),
            ...(input.public !== undefined ? { isPublic: input.public } : {}),
            ...(input.template_project_number !== undefined
                ? { templateProjectNumber: input.template_project_number }
                : {}),
        })

        if (!result.success) {
            return projectCreateErrorResponse(
                result.error,
                result.notFound,
                resolved.owner,
                input.template_project_number
            )
        }
        return formatCreatedProjectResponse(result.project)
    } catch (err) {
        return formatHandlerError(err)
    }
}
