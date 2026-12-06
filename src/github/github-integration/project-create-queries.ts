export interface ProjectV2FieldNode {
    id?: string
    name?: string
    options?: {
        id: string
        name: string
        color?: string
    }[]
}

export interface CreatedProjectV2Node {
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

export interface OwnerLookupResponse {
    repositoryOwner: { id: string } | null
}

export interface RepoLookupResponse {
    repository: { id: string } | null
}

export interface CreateProjectV2Response {
    createProjectV2: { projectV2: CreatedProjectV2Node | null } | null
}

export interface CopyProjectV2Response {
    copyProjectV2: { projectV2: CreatedProjectV2Node | null } | null
}

export interface UpdateProjectV2Response {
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

export const OWNER_LOOKUP_QUERY = `
    query($owner: String!) {
        repositoryOwner(login: $owner) {
            id
        }
    }
`

export const REPO_LOOKUP_QUERY = `
    query($owner: String!, $repo: String!) {
        repository(owner: $owner, name: $repo) {
            id
        }
    }
`

export const CREATE_PROJECT_V2_MUTATION = `
    mutation($ownerId: ID!, $title: String!, $repositoryId: ID) {
        createProjectV2(input: { ownerId: $ownerId, title: $title, repositoryId: $repositoryId }) {
            projectV2 {
                ${CREATED_PROJECT_FIELDS}
            }
        }
    }
`

export const COPY_PROJECT_V2_MUTATION = `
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

export const LINK_PROJECT_TO_REPO_MUTATION = `
    mutation($projectId: ID!, $repositoryId: ID!) {
        linkProjectV2ToRepository(input: { projectId: $projectId, repositoryId: $repositoryId }) {
            repository {
                id
            }
        }
    }
`

export const UPDATE_PROJECT_V2_MUTATION = `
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
