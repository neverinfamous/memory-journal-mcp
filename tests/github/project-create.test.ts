import { describe, it, expect, vi, afterEach } from 'vitest'
import { ProjectsManager } from '../../src/github/github-integration/projects.js'
import type { GitHubClient } from '../../src/github/github-integration/client.js'

describe('ProjectsManager.createProject', () => {
    afterEach(() => {
        vi.restoreAllMocks()
    })

    it('returns an error when GraphQL client is unavailable', async () => {
        const mockClient = { graphqlWithAuth: null } as unknown as GitHubClient
        const manager = new ProjectsManager(mockClient)

        const result = await manager.createProject({
            owner: 'neverinfamous',
            title: 'No Token Project',
        })

        expect(result).toEqual({
            success: false,
            error: 'GraphQL not available - no token',
        })
    })

    it('creates a new repository-linked project with Status metadata and invalidates caches', async () => {
        const graphqlWithAuth = vi
            .fn()
            .mockResolvedValueOnce({
                repositoryOwner: { id: 'U_owner1' },
            })
            .mockResolvedValueOnce({
                repository: { id: 'R_repo1' },
            })
            .mockResolvedValueOnce({
                createProjectV2: {
                    projectV2: {
                        id: 'PVT_101',
                        number: 12,
                        title: 'Q3 Roadmap',
                        url: 'https://github.com/users/neverinfamous/projects/12',
                        shortDescription: null,
                        public: false,
                        fields: {
                            nodes: [
                                {
                                    id: 'PVTSSF_status',
                                    name: 'Status',
                                    options: [
                                        { id: 'opt1', name: 'Todo', color: 'GREEN' },
                                        { id: 'opt2', name: 'In Progress', color: 'YELLOW' },
                                        { id: 'opt3', name: 'Done', color: 'PURPLE' },
                                    ],
                                },
                            ],
                        },
                    },
                },
            })

        const invalidateCache = vi.fn()
        const mockClient = { graphqlWithAuth, invalidateCache } as unknown as GitHubClient
        const manager = new ProjectsManager(mockClient)

        const result = await manager.createProject({
            owner: 'neverinfamous',
            repo: 'memory-journal-mcp',
            title: 'Q3 Roadmap',
        })

        expect(result.success).toBe(true)
        if (!result.success) throw new Error('Expected success')
        expect(result.project).toEqual({
            projectId: 'PVT_101',
            projectNumber: 12,
            title: 'Q3 Roadmap',
            url: 'https://github.com/users/neverinfamous/projects/12',
            shortDescription: null,
            public: false,
            owner: 'neverinfamous',
            repo: 'memory-journal-mcp',
            linkedToRepo: true,
            statusFieldId: 'PVTSSF_status',
            statusOptions: [
                { id: 'opt1', name: 'Todo', color: 'GREEN' },
                { id: 'opt2', name: 'In Progress', color: 'YELLOW' },
                { id: 'opt3', name: 'Done', color: 'PURPLE' },
            ],
        })
        expect(invalidateCache).toHaveBeenCalledWith('kanban:')
        expect(invalidateCache).toHaveBeenCalledWith('context:repo')
    })

    it('creates an unlinked owner-level project when linkRepo is false and updates description/public', async () => {
        const graphqlWithAuth = vi
            .fn()
            .mockResolvedValueOnce({
                repositoryOwner: { id: 'O_org1' },
            })
            .mockResolvedValueOnce({
                createProjectV2: {
                    projectV2: {
                        id: 'PVT_102',
                        number: 14,
                        title: 'Org Board',
                        url: 'https://github.com/orgs/acme/projects/14',
                        shortDescription: null,
                        public: false,
                        fields: { nodes: [] },
                    },
                },
            })
            .mockResolvedValueOnce({
                updateProjectV2: {
                    projectV2: {
                        shortDescription: 'Public org roadmap',
                        public: true,
                    },
                },
            })

        const invalidateCache = vi.fn()
        const mockClient = { graphqlWithAuth, invalidateCache } as unknown as GitHubClient
        const manager = new ProjectsManager(mockClient)

        const result = await manager.createProject({
            owner: 'acme',
            title: 'Org Board',
            linkRepo: false,
            description: 'Public org roadmap',
            isPublic: true,
        })

        expect(result.success).toBe(true)
        if (!result.success) throw new Error('Expected success')
        expect(result.project.linkedToRepo).toBe(false)
        expect(result.project.shortDescription).toBe('Public org roadmap')
        expect(result.project.public).toBe(true)
        expect(graphqlWithAuth).toHaveBeenCalledTimes(3)
        expect(invalidateCache).not.toHaveBeenCalledWith('context:repo')
    })

    it('returns notFound when repositoryOwner lookup resolves null', async () => {
        const graphqlWithAuth = vi.fn().mockResolvedValueOnce({ repositoryOwner: null })
        const mockClient = { graphqlWithAuth, invalidateCache: vi.fn() } as unknown as GitHubClient
        const manager = new ProjectsManager(mockClient)

        const result = await manager.createProject({
            owner: 'missing-owner',
            title: 'Board',
        })

        expect(result).toEqual({
            success: false,
            notFound: true,
            error: 'GitHub owner "missing-owner" not found',
        })
    })

    it('creates project unlinked with a warning when target repo does not exist', async () => {
        const graphqlWithAuth = vi
            .fn()
            .mockResolvedValueOnce({
                repositoryOwner: { id: 'U_owner1' },
            })
            .mockResolvedValueOnce({
                repository: null,
            })
            .mockResolvedValueOnce({
                createProjectV2: {
                    projectV2: {
                        id: 'PVT_103',
                        number: 15,
                        title: 'Fallback Board',
                        url: 'https://github.com/users/neverinfamous/projects/15',
                        shortDescription: null,
                        public: false,
                        fields: { nodes: [] },
                    },
                },
            })

        const mockClient = { graphqlWithAuth, invalidateCache: vi.fn() } as unknown as GitHubClient
        const manager = new ProjectsManager(mockClient)

        const result = await manager.createProject({
            owner: 'neverinfamous',
            repo: 'nonexistent-repo',
            title: 'Fallback Board',
        })

        expect(result.success).toBe(true)
        if (!result.success) throw new Error('Expected success')
        expect(result.project.linkedToRepo).toBe(false)
        expect(result.project.warning).toContain('not found; project created without repository link')
    })

    it('falls back cleanly without linking when REPO_LOOKUP_QUERY rejects with GraphQL not-found error', async () => {
        const graphqlWithAuth = vi
            .fn()
            .mockResolvedValueOnce({
                repositoryOwner: { id: 'U_owner1' },
            })
            .mockRejectedValueOnce(
                new Error("Could not resolve to a Repository with the name 'neverinfamous/missing'.")
            )
            .mockResolvedValueOnce({
                createProjectV2: {
                    projectV2: {
                        id: 'PVT_103b',
                        number: 19,
                        title: 'Unlinked On Repo Throw',
                        url: 'https://github.com/users/neverinfamous/projects/19',
                        shortDescription: null,
                        public: false,
                        fields: { nodes: [] },
                    },
                },
            })

        const mockClient = { graphqlWithAuth, invalidateCache: vi.fn() } as unknown as GitHubClient
        const manager = new ProjectsManager(mockClient)

        const result = await manager.createProject({
            owner: 'neverinfamous',
            repo: 'missing',
            title: 'Unlinked On Repo Throw',
        })

        expect(result.success).toBe(true)
        if (!result.success) throw new Error('Expected success')
        expect(result.project.linkedToRepo).toBe(false)
        expect(result.project.repo).toBeUndefined()
        expect(result.project.warning).toContain('not found; project created without repository link')
    })

    it('returns notFound when OWNER_LOOKUP_QUERY rejects with GraphQL not-found error', async () => {
        const graphqlWithAuth = vi
            .fn()
            .mockRejectedValueOnce(new Error("Could not resolve to a User with the login of 'ghost'."))
        const mockClient = { graphqlWithAuth, invalidateCache: vi.fn() } as unknown as GitHubClient
        const manager = new ProjectsManager(mockClient)

        const result = await manager.createProject({
            owner: 'ghost',
            title: 'Board',
        })

        expect(result).toEqual({
            success: false,
            notFound: true,
            error: 'GitHub owner "ghost" not found',
        })
    })

    it('copies a template project via copyProjectV2 and links it to the repository', async () => {
        const graphqlWithAuth = vi
            .fn()
            // 1a. owner lookup, 1b. repo lookup
            .mockResolvedValueOnce({
                repositoryOwner: { id: 'U_owner1' },
            })
            .mockResolvedValueOnce({
                repository: { id: 'R_repo1' },
            })
            // 2. probeProjectSource('user') for template project #5
            .mockResolvedValueOnce({
                user: {
                    projectV2: {
                        id: 'PVT_template5',
                        title: 'Template Board',
                        fields: { nodes: [] },
                        items: { pageInfo: { hasNextPage: false }, nodes: [] },
                    },
                },
            })
            // 3. copyProjectV2
            .mockResolvedValueOnce({
                copyProjectV2: {
                    projectV2: {
                        id: 'PVT_104',
                        number: 16,
                        title: 'Cloned Board',
                        url: 'https://github.com/users/neverinfamous/projects/16',
                        shortDescription: null,
                        public: false,
                        fields: {
                            nodes: [
                                {
                                    id: 'PVTSSF_tpl',
                                    name: 'Status',
                                    options: [
                                        { id: 'o1', name: 'Backlog' },
                                        { id: 'o2', name: 'Ready' },
                                    ],
                                },
                            ],
                        },
                    },
                },
            })
            // 4. linkProjectV2ToRepository
            .mockResolvedValueOnce({
                linkProjectV2ToRepository: { repository: { id: 'R_repo1' } },
            })

        const mockClient = { graphqlWithAuth, invalidateCache: vi.fn() } as unknown as GitHubClient
        const manager = new ProjectsManager(mockClient)

        const result = await manager.createProject({
            owner: 'neverinfamous',
            repo: 'memory-journal-mcp',
            title: 'Cloned Board',
            templateProjectNumber: 5,
        })

        expect(result.success).toBe(true)
        if (!result.success) throw new Error('Expected success')
        expect(result.project.copiedFromProjectNumber).toBe(5)
        expect(result.project.linkedToRepo).toBe(true)
        expect(result.project.statusOptions).toEqual([
            { id: 'o1', name: 'Backlog' },
            { id: 'o2', name: 'Ready' },
        ])
    })

    it('returns notFound when templateProjectNumber does not resolve', async () => {
        const graphqlWithAuth = vi
            .fn()
            .mockResolvedValueOnce({ repositoryOwner: { id: 'U_owner1' } })
            .mockResolvedValueOnce({ user: { projectV2: null } })
            .mockResolvedValueOnce({ organization: { projectV2: null } })

        const mockClient = { graphqlWithAuth, invalidateCache: vi.fn() } as unknown as GitHubClient
        const manager = new ProjectsManager(mockClient)

        const result = await manager.createProject({
            owner: 'neverinfamous',
            title: 'Missing Template',
            templateProjectNumber: 99999,
        })

        expect(result).toEqual({
            success: false,
            notFound: true,
            error: 'Template project #99999 not found for owner "neverinfamous"',
        })
    })

    it('discovers repository-level template project when linkRepo is false without emitting repo on unlinked payload', async () => {
        const graphqlWithAuth = vi
            .fn()
            // 1. owner lookup only (REPO_LOOKUP_QUERY is skipped when linkRepo === false)
            .mockResolvedValueOnce({
                repositoryOwner: { id: 'U_owner1' },
            })
            // 2. probeProjectSource('user') -> miss
            .mockResolvedValueOnce({ user: { projectV2: null } })
            // 3. probeProjectSource('repository') -> hit with repo passed through
            .mockResolvedValueOnce({
                repository: {
                    projectV2: {
                        id: 'PVT_repo_tpl5',
                        title: 'Repo Template Board',
                        fields: { nodes: [] },
                        items: { pageInfo: { hasNextPage: false }, nodes: [] },
                    },
                },
            })
            // 4. copyProjectV2
            .mockResolvedValueOnce({
                copyProjectV2: {
                    projectV2: {
                        id: 'PVT_104b',
                        number: 20,
                        title: 'Unlinked Copied Board',
                        url: 'https://github.com/users/neverinfamous/projects/20',
                        shortDescription: null,
                        public: false,
                        fields: { nodes: [] },
                    },
                },
            })

        const mockClient = { graphqlWithAuth, invalidateCache: vi.fn() } as unknown as GitHubClient
        const manager = new ProjectsManager(mockClient)

        const result = await manager.createProject({
            owner: 'neverinfamous',
            repo: 'memory-journal-mcp',
            linkRepo: false,
            title: 'Unlinked Copied Board',
            templateProjectNumber: 5,
        })

        expect(result.success).toBe(true)
        if (!result.success) throw new Error('Expected success')
        expect(result.project.linkedToRepo).toBe(false)
        expect(result.project.repo).toBeUndefined()
        expect(result.project.copiedFromProjectNumber).toBe(5)
        expect(graphqlWithAuth).toHaveBeenCalledTimes(4)
        expect(graphqlWithAuth).toHaveBeenNthCalledWith(
            3,
            expect.stringContaining('repository(owner: $owner, name: $repo)'),
            expect.objectContaining({ owner: 'neverinfamous', repo: 'memory-journal-mcp', number: 5 })
        )
    })

    it('preserves success with warning when secondary link or update step fails after creation', async () => {
        const graphqlWithAuth = vi
            .fn()
            .mockResolvedValueOnce({
                repositoryOwner: { id: 'U_owner1' },
            })
            .mockResolvedValueOnce({
                repository: { id: 'R_repo1' },
            })
            .mockResolvedValueOnce({
                user: {
                    projectV2: {
                        id: 'PVT_template5',
                        title: 'Template',
                        fields: { nodes: [] },
                        items: { pageInfo: { hasNextPage: false }, nodes: [] },
                    },
                },
            })
            .mockResolvedValueOnce({
                copyProjectV2: {
                    projectV2: {
                        id: 'PVT_105',
                        number: 17,
                        title: 'Partial Success',
                        url: 'https://github.com/users/neverinfamous/projects/17',
                        shortDescription: null,
                        public: false,
                        fields: { nodes: [] },
                    },
                },
            })
            .mockRejectedValueOnce(new Error('Repo link denied at C:\\secret\\token.txt'))
            .mockRejectedValueOnce(new Error('Update failed'))

        const invalidateCache = vi.fn()
        const mockClient = { graphqlWithAuth, invalidateCache } as unknown as GitHubClient
        const manager = new ProjectsManager(mockClient)

        const result = await manager.createProject({
            owner: 'neverinfamous',
            repo: 'memory-journal-mcp',
            title: 'Partial Success',
            templateProjectNumber: 5,
            description: 'Desc',
        })

        expect(result.success).toBe(true)
        if (!result.success) throw new Error('Expected success')
        expect(result.project.linkedToRepo).toBe(false)
        expect(result.project.warning).toContain('failed to link repository')
        expect(result.project.warning).toContain('<sanitized_path>')
        expect(result.project.warning).toContain('failed to update metadata')
        expect(invalidateCache).toHaveBeenCalledWith('kanban:')
    })

    it('sanitizes GraphQL errors when creation fails', async () => {
        const graphqlWithAuth = vi
            .fn()
            .mockRejectedValueOnce(new Error('Failed at C:\\Users\\dev\\secret.json'))
        const invalidateCache = vi.fn()
        const mockClient = { graphqlWithAuth, invalidateCache } as unknown as GitHubClient
        const manager = new ProjectsManager(mockClient)

        const result = await manager.createProject({
            owner: 'neverinfamous',
            title: 'Boom',
        })

        expect(result.success).toBe(false)
        if (result.success) throw new Error('Expected failure')
        expect(result.error).toContain('<sanitized_path>')
        expect(result.error).not.toContain('C:\\Users\\dev')
        expect(invalidateCache).toHaveBeenCalledWith('kanban:')
    })
})
