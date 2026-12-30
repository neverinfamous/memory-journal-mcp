import { logger } from '../../utils/logger.js'
import type { GitHubClient } from './client.js'
import { isCachedKanbanBoardOrNull } from './cache-helpers.js'
import { isGitHubNotFoundError } from './project-create.js'
import type { ProjectV2Data } from './kanban-columns.js'

export type ProjectSourceKind = 'user' | 'repository' | 'organization'

export interface UserProjectResponse {
    user: { projectV2: ProjectV2Data | null } | null
}
export interface RepoProjectResponse {
    repository: { projectV2: ProjectV2Data | null } | null
}
export interface OrgProjectResponse {
    organization: { projectV2: ProjectV2Data | null } | null
}

const PROJECT_DATA_FRAGMENT = `
    fragment ProjectData on ProjectV2 {
        id
        title
        fields(first: 20) {
            nodes {
                ... on ProjectV2SingleSelectField {
                    id
                    name
                    options { id name color }
                }
            }
        }
        items(first: $itemLimit) {
            pageInfo { hasNextPage }
            nodes {
                id type createdAt updatedAt
                fieldValues(first: 10) {
                    nodes {
                        ... on ProjectV2ItemFieldSingleSelectValue {
                            name
                            field { ... on ProjectV2SingleSelectField { name } }
                        }
                    }
                }
                content {
                    ... on Issue { number title url labels(first: 5) { nodes { name } } assignees(first: 5) { nodes { login } } }
                    ... on PullRequest { number title url labels(first: 5) { nodes { name } } assignees(first: 5) { nodes { login } } }
                    ... on DraftIssue { title }
                }
            }
        }
    }
`

export const USER_PROJECT_QUERY = `
    ${PROJECT_DATA_FRAGMENT}
    query($owner: String!, $number: Int!, $itemLimit: Int!) {
        user(login: $owner) { projectV2(number: $number) { ...ProjectData } }
    }
`
export const REPO_PROJECT_QUERY = `
    ${PROJECT_DATA_FRAGMENT}
    query($owner: String!, $repo: String!, $number: Int!, $itemLimit: Int!) {
        repository(owner: $owner, name: $repo) { projectV2(number: $number) { ...ProjectData } }
    }
`
export const ORG_PROJECT_QUERY = `
    ${PROJECT_DATA_FRAGMENT}
    query($owner: String!, $number: Int!, $itemLimit: Int!) {
        organization(login: $owner) { projectV2(number: $number) { ...ProjectData } }
    }
`

interface IdOnlyUserProjectResponse {
    user: { projectV2: { id: string } | null } | null
}
interface IdOnlyRepoProjectResponse {
    repository: { projectV2: { id: string } | null } | null
}
interface IdOnlyOrgProjectResponse {
    organization: { projectV2: { id: string } | null } | null
}

const USER_PROJECT_ID_QUERY = `
    query($owner: String!, $number: Int!) {
        user(login: $owner) {
            projectV2(number: $number) {
                id
            }
        }
    }
`

const REPO_PROJECT_ID_QUERY = `
    query($owner: String!, $repo: String!, $number: Int!) {
        repository(owner: $owner, name: $repo) {
            projectV2(number: $number) {
                id
            }
        }
    }
`

const ORG_PROJECT_ID_QUERY = `
    query($owner: String!, $number: Int!) {
        organization(login: $owner) {
            projectV2(number: $number) {
                id
            }
        }
    }
`

function projectLookupMiss(error: unknown): boolean {
    return isGitHubNotFoundError(error)
}

async function probeProjectIdSource(
    graphql: NonNullable<GitHubClient['graphqlWithAuth']>,
    source: ProjectSourceKind,
    owner: string,
    projectNumber: number,
    repo?: string
): Promise<string | null> {
    if (source === 'user') {
        const res = await graphql<IdOnlyUserProjectResponse>(USER_PROJECT_ID_QUERY, {
            owner,
            number: projectNumber,
        })
        return res.user?.projectV2?.id ?? null
    }
    if (source === 'repository') {
        if (!repo) return null
        const res = await graphql<IdOnlyRepoProjectResponse>(REPO_PROJECT_ID_QUERY, {
            owner,
            repo,
            number: projectNumber,
        })
        return res.repository?.projectV2?.id ?? null
    }
    const res = await graphql<IdOnlyOrgProjectResponse>(ORG_PROJECT_ID_QUERY, {
        owner,
        number: projectNumber,
    })
    return res.organization?.projectV2?.id ?? null
}

/**
 * Generic source probe across user/repository/organization GraphQL targets,
 * prioritizing any cached source in `projectSourceCache` and retrying only on not-found errors.
 */
export async function probeProjectSources<T>(
    owner: string,
    projectNumber: number,
    repo: string | undefined,
    projectSourceCache: Map<string, ProjectSourceKind>,
    rememberProjectSource: (cacheKey: string, source: ProjectSourceKind) => void,
    probe: (source: ProjectSourceKind) => Promise<T | null>,
    missLabel: string
): Promise<{ value: T | null; source: string }> {
    const cacheKey = `${owner}:${String(projectNumber)}:${repo ?? ''}`
    const defaultOrder: ProjectSourceKind[] = repo
        ? ['user', 'repository', 'organization']
        : ['user', 'organization']
    const cachedSource = projectSourceCache.get(cacheKey)
    const probeOrder: ProjectSourceKind[] =
        cachedSource !== undefined && defaultOrder.includes(cachedSource)
            ? [cachedSource, ...defaultOrder.filter((s) => s !== cachedSource)]
            : defaultOrder

    const probeAt = async (index: number): Promise<{ value: T | null; source: string }> => {
        const source = probeOrder[index]
        if (source === undefined) return { value: null, source: '' }
        try {
            const value = await probe(source)
            if (value !== null) {
                rememberProjectSource(cacheKey, source)
                return { value, source }
            }
        } catch (error) {
            if (!projectLookupMiss(error)) throw error
            logger.debug(`${source} ${missLabel} not found, trying next source...`, {
                module: 'GitHub',
            })
        }
        return probeAt(index + 1)
    }
    return probeAt(0)
}

/**
 * Lightweight `{ id }`-only project lookup across user/repository/organization sources,
 * checking `project-id:` cache first and then `kanban:` cache before issuing GraphQL queries.
 */
export async function fetchProjectIdFromSources(
    client: GitHubClient,
    projectSourceCache: Map<string, ProjectSourceKind>,
    rememberProjectSource: (cacheKey: string, source: ProjectSourceKind) => void,
    owner: string,
    projectNumber: number,
    repo?: string
): Promise<string | null> {
    const kanbanCacheKey = `kanban:${owner}:${String(projectNumber)}:${repo ?? ''}`
    const projectIdCacheKey = `project-id:${owner}:${String(projectNumber)}:${repo ?? ''}`
    if (typeof client.getCached === 'function') {
        const cachedProjectId = client.getCached(projectIdCacheKey)
        if (typeof cachedProjectId === 'string' || cachedProjectId === null) {
            return cachedProjectId
        }
        const cached = client.getCached(kanbanCacheKey)
        // [INVARIANT] Only reuse positive `kanban:` hits; `projects.ts` negative-caches projects lacking a Status field as `null`, which must still fall through for ID-only lookups.
        if (isCachedKanbanBoardOrNull(cached) && cached !== null) {
            return cached.projectId
        }
    }

    const graphql = client.graphqlWithAuth
    if (!graphql) return null

    const { value: resolvedId } = await probeProjectSources(
        owner,
        projectNumber,
        repo,
        projectSourceCache,
        rememberProjectSource,
        async (source) => {
            const id = await probeProjectIdSource(graphql, source, owner, projectNumber, repo)
            return id !== null && id.length > 0 ? id : null
        },
        'project ID'
    )
    if (typeof client.setCache === 'function') {
        // [SIDE-EFFECT] Negative-caches unresolved project lookups (null) for CACHE_TTL_MS.
        client.setCache(projectIdCacheKey, resolvedId)
    }
    return resolvedId
}
