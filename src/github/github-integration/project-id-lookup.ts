import { logger } from '../../utils/logger.js'
import type { GitHubClient } from './client.js'
import { isCachedKanbanBoardOrNull } from './cache-helpers.js'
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
    const message = error instanceof Error ? error.message : String(error)
    return /not found|could not resolve|could not be found/i.test(message)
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
 * Lightweight `{ id }`-only project lookup across user/repository/organization sources,
 * checking `kanban:` cache first to avoid fetching full Kanban board payloads when only `id` is needed.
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
        if (isCachedKanbanBoardOrNull(cached)) {
            return cached?.projectId ?? null
        }
    }

    const graphql = client.graphqlWithAuth
    if (!graphql) return null

    const cacheKey = `${owner}:${String(projectNumber)}:${repo ?? ''}`
    const defaultOrder: ProjectSourceKind[] = repo
        ? ['user', 'repository', 'organization']
        : ['user', 'organization']
    const cachedSource = projectSourceCache.get(cacheKey)
    const probeOrder: ProjectSourceKind[] =
        cachedSource !== undefined && defaultOrder.includes(cachedSource)
            ? [cachedSource, ...defaultOrder.filter((s) => s !== cachedSource)]
            : defaultOrder

    const probeAt = async (index: number): Promise<string | null> => {
        const source = probeOrder[index]
        if (source === undefined) return null
        try {
            const id = await probeProjectIdSource(graphql, source, owner, projectNumber, repo)
            if (id !== null && id.length > 0) {
                rememberProjectSource(cacheKey, source)
                return id
            }
        } catch (error) {
            if (!projectLookupMiss(error)) throw error
            logger.debug(`${source} project ID not found, trying next source...`, {
                module: 'GitHub',
            })
        }
        return probeAt(index + 1)
    }
    const resolvedId = await probeAt(0)
    if (typeof client.setCache === 'function') {
        client.setCache(projectIdCacheKey, resolvedId)
    }
    return resolvedId
}
