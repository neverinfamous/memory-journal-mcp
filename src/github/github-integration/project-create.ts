import { logger } from '../../utils/logger.js'
import { HOST_FILESYSTEM_PATH_RE } from '../../utils/error-helpers.js'
import { sanitizeErrorForLogging } from '../../utils/security-utils.js'
import { isRecord } from '../../utils/type-guards.js'
import type { GitHubClient } from './client.js'
import type {
    CreatedGitHubProject,
    CreateGitHubProjectOptions,
    ProjectV2StatusOption,
} from '../../types/index.js'

export function toSafeGitHubError(error: unknown): string {
    const raw = error instanceof Error ? error.message : String(error)
    return sanitizeErrorForLogging(raw).replace(HOST_FILESYSTEM_PATH_RE, '<sanitized_path>')
}

const GITHUB_NOT_FOUND_RE = /not found|could not resolve|could not be found/i

function isGitHubNotFoundError(error: unknown): boolean {
    if (GITHUB_NOT_FOUND_RE.test(toSafeGitHubError(error))) {
        return true
    }
    if (isRecord(error) && Array.isArray(error['errors'])) {
        return error['errors'].some(
            (entry) => isRecord(entry) && entry['type'] === 'NOT_FOUND'
        )
    }
    return false
}

interface ProjectV2FieldNode {
    id?: string
    name?: string
    options?: {
        id: string
        name: string
        color?: string
    }[]
}

interface CreatedProjectV2Node {
    id: string
    number: number
    title: string
    url: string
    shortDescription: string | null
    public: boolean
    fields?: {
        nodes?: ProjectV2FieldNode[]
    }
}

interface OwnerLookupResponse {
    repositoryOwner: { id: string } | null
}

interface RepoLookupResponse {
    repository: { id: string } | null
}

interface CreateProjectV2Response {
    createProjectV2: { projectV2: CreatedProjectV2Node | null } | null
}

interface CopyProjectV2Response {
    copyProjectV2: { projectV2: CreatedProjectV2Node | null } | null
}

interface UpdateProjectV2Response {
    updateProjectV2: {
        projectV2: {
            shortDescription: string | null
            public: boolean
        } | null
    } | null
}

const CREATED_PROJECT_FIELDS = `
    id
    number
    title
    url
    shortDescription
    public
    fields(first: 20) {
        nodes {
            ... on ProjectV2SingleSelectField {
                id
                name
                options {
                    id
                    name
                    color
                }
            }
        }
    }
`

const OWNER_LOOKUP_QUERY = `
    query($owner: String!) {
        repositoryOwner(login: $owner) {
            id
        }
    }
`

const REPO_LOOKUP_QUERY = `
    query($owner: String!, $repo: String!) {
        repository(owner: $owner, name: $repo) {
            id
        }
    }
`

const CREATE_PROJECT_V2_MUTATION = `
    mutation($ownerId: ID!, $title: String!, $repositoryId: ID) {
        createProjectV2(input: { ownerId: $ownerId, title: $title, repositoryId: $repositoryId }) {
            projectV2 {
                ${CREATED_PROJECT_FIELDS}
            }
        }
    }
`

const COPY_PROJECT_V2_MUTATION = `
    mutation($projectId: ID!, $ownerId: ID!, $title: String!, $includeDraftIssues: Boolean!) {
        copyProjectV2(
            input: {
                projectId: $projectId
                ownerId: $ownerId
                title: $title
                includeDraftIssues: $includeDraftIssues
            }
        ) {
            projectV2 {
                ${CREATED_PROJECT_FIELDS}
            }
        }
    }
`

const LINK_PROJECT_TO_REPO_MUTATION = `
    mutation($projectId: ID!, $repositoryId: ID!) {
        linkProjectV2ToRepository(input: { projectId: $projectId, repositoryId: $repositoryId }) {
            repository {
                id
            }
        }
    }
`

const UPDATE_PROJECT_V2_MUTATION = `
    mutation($projectId: ID!, $shortDescription: String, $public: Boolean) {
        updateProjectV2(
            input: { projectId: $projectId, shortDescription: $shortDescription, public: $public }
        ) {
            projectV2 {
                shortDescription
                public
            }
        }
    }
`

function extractStatusMetadata(project: CreatedProjectV2Node): {
    statusFieldId: string | undefined
    statusOptions: ProjectV2StatusOption[]
} {
    const statusField = project.fields?.nodes?.find(
        (f) => f.name === 'Status' && f.options !== undefined && f.options.length > 0
    )
    const statusOptions: ProjectV2StatusOption[] = (statusField?.options ?? []).map((opt) => ({
        id: opt.id,
        name: opt.name,
        ...(opt.color !== undefined ? { color: opt.color } : {}),
    }))
    return { statusFieldId: statusField?.id, statusOptions }
}

function invalidateProjectCaches(client: GitHubClient, linkedRepo: boolean): void {
    if (typeof client.invalidateCache === 'function') {
        client.invalidateCache('kanban:')
        if (linkedRepo) {
            client.invalidateCache('context:repo')
        }
    }
}

export type CreateProjectResult =
    | { success: true; project: CreatedGitHubProject }
    | { success: false; error: string; notFound?: boolean }

async function lookupOwnerAndRepoIds(
    graphql: NonNullable<GitHubClient['graphqlWithAuth']>,
    options: CreateGitHubProjectOptions,
    shouldLookupRepo: boolean,
    warnings: string[]
): Promise<{ ownerId: string; repositoryId?: string } | { error: CreateProjectResult }> {
    let ownerLookup: OwnerLookupResponse
    try {
        ownerLookup = await graphql<OwnerLookupResponse>(OWNER_LOOKUP_QUERY, {
            owner: options.owner,
        })
    } catch (ownerErr) {
        if (isGitHubNotFoundError(ownerErr)) {
            return {
                error: {
                    success: false,
                    notFound: true,
                    error: `GitHub owner "${options.owner}" not found`,
                },
            }
        }
        throw ownerErr
    }

    const ownerId = ownerLookup.repositoryOwner?.id
    if (typeof ownerId !== 'string' || ownerId.length === 0) {
        return {
            error: {
                success: false,
                notFound: true,
                error: `GitHub owner "${options.owner}" not found`,
            },
        }
    }

    if (!shouldLookupRepo || options.repo === undefined) return { ownerId }
    try {
        const repoLookup = await graphql<RepoLookupResponse>(REPO_LOOKUP_QUERY, {
            owner: options.owner,
            repo: options.repo,
        })
        if (typeof repoLookup.repository?.id === 'string' && repoLookup.repository.id.length > 0) {
            return { ownerId, repositoryId: repoLookup.repository.id }
        }
        warnings.push(
            `Repository "${options.owner}/${options.repo}" not found; project created without repository link.`
        )
    } catch (repoErr) {
        if (isGitHubNotFoundError(repoErr)) {
            warnings.push(
                `Repository "${options.owner}/${options.repo}" not found; project created without repository link.`
            )
        } else {
            warnings.push(
                `Could not resolve repository "${options.owner}/${options.repo}" (${toSafeGitHubError(repoErr)}); project created without repository link.`
            )
        }
    }
    return { ownerId }
}

async function copyAndLinkProject(
    graphql: NonNullable<GitHubClient['graphqlWithAuth']>,
    options: CreateGitHubProjectOptions,
    ownerId: string,
    repositoryId: string | undefined,
    warnings: string[],
    resolveTemplateProjectId?: (
        owner: string,
        projectNumber: number,
        repo?: string
    ) => Promise<string | null>
): Promise<{ project: CreatedProjectV2Node | null; linkedToRepo: boolean } | { error: CreateProjectResult }> {
    const templateNumber = options.templateProjectNumber
    if (templateNumber === undefined) {
        const createRes = await graphql<CreateProjectV2Response>(CREATE_PROJECT_V2_MUTATION, {
            ownerId,
            title: options.title,
            ...(repositoryId !== undefined ? { repositoryId } : {}),
        })
        const project = createRes.createProjectV2?.projectV2 ?? null
        return { project, linkedToRepo: Boolean(project && repositoryId !== undefined) }
    }

    const sourceProjectId = resolveTemplateProjectId
        ? await resolveTemplateProjectId(options.owner, templateNumber, options.repo)
        : null
    if (sourceProjectId === null || sourceProjectId.length === 0) {
        return {
            error: {
                success: false,
                notFound: true,
                error: `Template project #${String(templateNumber)} not found for owner "${options.owner}"`,
            },
        }
    }
    const copyRes = await graphql<CopyProjectV2Response>(COPY_PROJECT_V2_MUTATION, {
        projectId: sourceProjectId,
        ownerId,
        title: options.title,
        includeDraftIssues: false,
    })
    const project = copyRes.copyProjectV2?.projectV2 ?? null
    if (project === null || repositoryId === undefined) {
        return { project, linkedToRepo: false }
    }
    try {
        await graphql(LINK_PROJECT_TO_REPO_MUTATION, { projectId: project.id, repositoryId })
        return { project, linkedToRepo: true }
    } catch (linkErr) {
        warnings.push(`Created project but failed to link repository: ${toSafeGitHubError(linkErr)}`)
        return { project, linkedToRepo: false }
    }
}

async function applyOptionalProjectMetadata(
    graphql: NonNullable<GitHubClient['graphqlWithAuth']>,
    created: CreatedProjectV2Node,
    options: CreateGitHubProjectOptions,
    warnings: string[]
): Promise<{ shortDescription: string | null; isPublic: boolean }> {
    let shortDescription = created.shortDescription
    let isPublic = created.public
    if (options.description === undefined && options.isPublic === undefined) {
        return { shortDescription, isPublic }
    }
    try {
        const updateRes = await graphql<UpdateProjectV2Response>(UPDATE_PROJECT_V2_MUTATION, {
            projectId: created.id,
            ...(options.description !== undefined ? { shortDescription: options.description } : {}),
            ...(options.isPublic !== undefined ? { public: options.isPublic } : {}),
        })
        const updated = updateRes.updateProjectV2?.projectV2
        if (updated) {
            shortDescription = updated.shortDescription
            isPublic = updated.public
        }
    } catch (updateErr) {
        warnings.push(
            `Created project #${String(created.number)}, but failed to update metadata: ${toSafeGitHubError(updateErr)}`
        )
    }
    return { shortDescription, isPublic }
}

function buildCreatedProjectPayload(
    created: CreatedProjectV2Node,
    options: CreateGitHubProjectOptions,
    linkedToRepo: boolean,
    shortDescription: string | null,
    isPublic: boolean,
    warnings: string[]
): CreatedGitHubProject {
    const { statusFieldId, statusOptions } = extractStatusMetadata(created)
    return {
        projectId: created.id,
        projectNumber: created.number,
        title: created.title,
        url: created.url,
        shortDescription,
        public: isPublic,
        owner: options.owner,
        ...(linkedToRepo && options.repo !== undefined ? { repo: options.repo } : {}),
        linkedToRepo,
        ...(options.templateProjectNumber !== undefined
            ? { copiedFromProjectNumber: options.templateProjectNumber }
            : {}),
        ...(statusFieldId !== undefined ? { statusFieldId } : {}),
        statusOptions,
        ...(warnings.length > 0 ? { warning: warnings.join(' ') } : {}),
    }
}

export async function createGitHubProjectV2(
    client: GitHubClient,
    options: CreateGitHubProjectOptions,
    resolveTemplateProjectId?: (
        owner: string,
        projectNumber: number,
        repo?: string
    ) => Promise<string | null>
): Promise<CreateProjectResult> {
    const graphql = client.graphqlWithAuth
    if (!graphql) return { success: false, error: 'GraphQL not available - no token' }

    const shouldLookupRepo = options.linkRepo !== false && options.repo !== undefined
    const warnings: string[] = []
    let linkedToRepo = false

    try {
        const ids = await lookupOwnerAndRepoIds(graphql, options, shouldLookupRepo, warnings)
        if ('error' in ids) return ids.error

        invalidateProjectCaches(client, Boolean(ids.repositoryId))

        const provision = await copyAndLinkProject(
            graphql,
            options,
            ids.ownerId,
            ids.repositoryId,
            warnings,
            resolveTemplateProjectId
        )
        if ('error' in provision) return provision.error
        const created = provision.project
        if (!created) {
            return { success: false, error: 'GitHub did not return the created project' }
        }
        linkedToRepo = provision.linkedToRepo

        const { shortDescription, isPublic } = await applyOptionalProjectMetadata(
            graphql,
            created,
            options,
            warnings
        )

        logger.info('Created GitHub Project v2', {
            module: 'GitHub',
            entityId: created.number,
            context: {
                owner: options.owner,
                repo: options.repo,
                linkedToRepo,
                templateProjectNumber: options.templateProjectNumber,
            },
        })

        return {
            success: true,
            project: buildCreatedProjectPayload(
                created,
                options,
                linkedToRepo,
                shortDescription,
                isPublic,
                warnings
            ),
        }
    } catch (error) {
        const errorMessage = toSafeGitHubError(error)
        logger.error('Failed to create GitHub Project v2', {
            module: 'GitHub',
            context: { owner: options.owner, repo: options.repo },
            error: errorMessage,
        })
        return { success: false, error: errorMessage }
    } finally {
        invalidateProjectCaches(client, linkedToRepo)
    }
}
