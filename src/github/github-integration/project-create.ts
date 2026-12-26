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

export function isGitHubNotFoundError(error: unknown): boolean {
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

import {
    COPY_PROJECT_V2_MUTATION,
    type CopyProjectV2Response,
    CREATE_PROJECT_V2_MUTATION,
    type CreatedProjectV2Node,
    type CreateProjectV2Response,
    LINK_PROJECT_TO_REPO_MUTATION,
    OWNER_LOOKUP_QUERY,
    type OwnerLookupResponse,
    REPO_LOOKUP_QUERY,
    type RepoLookupResponse,
    UPDATE_PROJECT_V2_MUTATION,
    type UpdateProjectV2Response,
} from './project-create-queries.js'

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
        client.invalidateCache('project-id:')
        if (linkedRepo) {
            client.invalidateCache('context:repo')
        }
    }
}

export type CreateProjectResult =
    | { success: true; project: CreatedGitHubProject }
    | { success: false; error: string; notFound?: boolean }

async function resolveOwnerId(
    graphql: NonNullable<GitHubClient['graphqlWithAuth']>,
    owner: string
): Promise<{ ownerId: string } | { error: CreateProjectResult }> {
    let ownerLookup: OwnerLookupResponse
    try {
        ownerLookup = await graphql<OwnerLookupResponse>(OWNER_LOOKUP_QUERY, { owner })
    } catch (ownerErr) {
        if (isGitHubNotFoundError(ownerErr)) {
            return {
                error: { success: false, notFound: true, error: `GitHub owner "${owner}" not found` },
            }
        }
        throw ownerErr
    }
    const ownerId = ownerLookup.repositoryOwner?.id
    if (typeof ownerId !== 'string' || ownerId.length === 0) {
        return {
            error: { success: false, notFound: true, error: `GitHub owner "${owner}" not found` },
        }
    }
    return { ownerId }
}

async function resolveOptionalRepoId(
    graphql: NonNullable<GitHubClient['graphqlWithAuth']>,
    owner: string,
    repo: string,
    warnings: string[]
): Promise<string | undefined> {
    try {
        const repoLookup = await graphql<RepoLookupResponse>(REPO_LOOKUP_QUERY, { owner, repo })
        if (typeof repoLookup.repository?.id === 'string' && repoLookup.repository.id.length > 0) {
            return repoLookup.repository.id
        }
        warnings.push(`Repository "${owner}/${repo}" not found; project created without repository link.`)
    } catch (repoErr) {
        if (isGitHubNotFoundError(repoErr)) {
            warnings.push(`Repository "${owner}/${repo}" not found; project created without repository link.`)
        } else {
            warnings.push(
                `Could not resolve repository "${owner}/${repo}" (${toSafeGitHubError(repoErr)}); project created without repository link.`
            )
        }
    }
    return undefined
}

async function lookupCreatePrerequisites(
    graphql: NonNullable<GitHubClient['graphqlWithAuth']>,
    options: CreateGitHubProjectOptions,
    shouldLookupRepo: boolean,
    warnings: string[],
    resolveTemplateProjectId?: (
        owner: string,
        projectNumber: number,
        repo?: string
    ) => Promise<string | null>
): Promise<{ ownerId: string; repositoryId?: string; sourceProjectId?: string } | { error: CreateProjectResult }> {
    const ownerPromise = resolveOwnerId(graphql, options.owner)
    const repoPromise =
        shouldLookupRepo && options.repo !== undefined
            ? resolveOptionalRepoId(graphql, options.owner, options.repo, warnings)
            : Promise.resolve(undefined)
    const templatePromise =
        options.templateProjectNumber !== undefined && resolveTemplateProjectId !== undefined
            ? resolveTemplateProjectId(options.owner, options.templateProjectNumber, options.repo)
            : Promise.resolve(undefined)

    const [ownerSettled, repoSettled, templateSettled] = await Promise.allSettled([
        ownerPromise,
        repoPromise,
        templatePromise,
    ])
    if (ownerSettled.status === 'rejected') throw ownerSettled.reason
    if ('error' in ownerSettled.value) return { error: ownerSettled.value.error }

    const repositoryId = repoSettled.status === 'fulfilled' ? repoSettled.value : undefined
    let sourceProjectId: string | undefined
    if (options.templateProjectNumber !== undefined) {
        if (templateSettled.status === 'rejected') throw templateSettled.reason
        const resolvedId = templateSettled.value
        if (typeof resolvedId !== 'string' || resolvedId.length === 0) {
            return {
                error: {
                    success: false,
                    notFound: true,
                    error: `Template project #${String(options.templateProjectNumber)} not found for owner "${options.owner}"`,
                },
            }
        }
        sourceProjectId = resolvedId
    }
    return {
        ownerId: ownerSettled.value.ownerId,
        ...(repositoryId !== undefined ? { repositoryId } : {}),
        ...(sourceProjectId !== undefined ? { sourceProjectId } : {}),
    }
}

async function linkCopiedProjectToRepo(
    graphql: NonNullable<GitHubClient['graphqlWithAuth']>,
    projectId: string,
    repositoryId: string,
    warnings: string[]
): Promise<boolean> {
    try {
        await graphql(LINK_PROJECT_TO_REPO_MUTATION, { projectId, repositoryId })
        return true
    } catch (linkErr) {
        warnings.push(`Created project but failed to link repository: ${toSafeGitHubError(linkErr)}`)
        return false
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

async function provisionProjectNode(
    graphql: NonNullable<GitHubClient['graphqlWithAuth']>,
    options: CreateGitHubProjectOptions,
    ids: { ownerId: string; repositoryId?: string; sourceProjectId?: string },
    warnings: string[]
): Promise<
    | { created: CreatedProjectV2Node; linkedToRepo: boolean; shortDescription: string | null; isPublic: boolean }
    | { error: CreateProjectResult }
> {
    let created: CreatedProjectV2Node | null
    let linkedToRepo = false
    let needsCopyRepoLink = false
    if (ids.sourceProjectId !== undefined) {
        const copyRes = await graphql<CopyProjectV2Response>(COPY_PROJECT_V2_MUTATION, {
            projectId: ids.sourceProjectId,
            ownerId: ids.ownerId,
            title: options.title,
            includeDraftIssues: false,
        })
        created = copyRes.copyProjectV2?.projectV2 ?? null
        // [INVARIANT] `copyProjectV2` does not accept `repositoryId`, requiring a follow-up `LINK_PROJECT_TO_REPO_MUTATION` call.
        needsCopyRepoLink = created !== null && ids.repositoryId !== undefined
    } else {
        const createRes = await graphql<CreateProjectV2Response>(CREATE_PROJECT_V2_MUTATION, {
            ownerId: ids.ownerId,
            title: options.title,
            ...(ids.repositoryId !== undefined ? { repositoryId: ids.repositoryId } : {}),
        })
        created = createRes.createProjectV2?.projectV2 ?? null
        linkedToRepo = Boolean(created && ids.repositoryId !== undefined)
    }
    if (!created) {
        return { error: { success: false, error: 'GitHub did not return the created project' } }
    }
    const [linkSettled, metaSettled] = await Promise.allSettled([
        needsCopyRepoLink && ids.repositoryId !== undefined
            ? linkCopiedProjectToRepo(graphql, created.id, ids.repositoryId, warnings)
            : Promise.resolve(linkedToRepo),
        applyOptionalProjectMetadata(graphql, created, options, warnings),
    ])
    const finalLinked = linkSettled.status === 'fulfilled' ? linkSettled.value : false
    const { shortDescription, isPublic } =
        metaSettled.status === 'fulfilled'
            ? metaSettled.value
            : { shortDescription: created.shortDescription, isPublic: created.public }
    return { created, linkedToRepo: finalLinked, shortDescription, isPublic }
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
        const ids = await lookupCreatePrerequisites(
            graphql,
            options,
            shouldLookupRepo,
            warnings,
            resolveTemplateProjectId
        )
        if ('error' in ids) return ids.error

        const provisioned = await provisionProjectNode(graphql, options, ids, warnings)
        if ('error' in provisioned) return provisioned.error
        const { created, shortDescription, isPublic } = provisioned
        linkedToRepo = provisioned.linkedToRepo

        logger.info('Created GitHub Project v2', {
            module: 'GitHub',
            entityId: created.number,
            context: { owner: options.owner, repo: options.repo, linkedToRepo, templateProjectNumber: options.templateProjectNumber },
        })

        return {
            success: true,
            project: buildCreatedProjectPayload(created, options, linkedToRepo, shortDescription, isPublic, warnings),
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
