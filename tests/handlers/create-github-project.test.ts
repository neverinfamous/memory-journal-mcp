import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest'
import { callTool as _callTool } from '../../src/handlers/tools/index.js'
import { handleCreateGitHubProject } from '../../src/handlers/tools/github/create-project-helper.js'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { CreateGitHubProjectOutputSchema } from '../../src/handlers/tools/github/schemas.js'
import type { GitHubIntegration } from '../../src/github/github-integration/index.js'
import type { ToolHandlerConfig } from '../../src/types/index.js'

const defaultTestConfig = {
    runtime: {
        maintenanceManager: {
            withActiveJob: (fn: () => Promise<unknown>) => fn(),
            acquireMaintenanceLock: async () => {},
            releaseMaintenanceLock: () => {},
        },
    },
    allowedIoRoots: [process.cwd()],
} as unknown as ToolHandlerConfig

const callTool = (
    name: string,
    params: unknown,
    db: DatabaseAdapter,
    github: GitHubIntegration
) => _callTool(name, params, db, undefined, github, defaultTestConfig)

function createMockGitHub(overrides: Partial<Record<string, unknown>> = {}): GitHubIntegration {
    const defaults = {
        isApiAvailable: vi.fn().mockReturnValue(true),
        getRepoInfo: vi.fn().mockResolvedValue({
            owner: 'testowner',
            repo: 'testrepo',
            branch: 'main',
            remoteUrl: 'git@github.com:testowner/testrepo.git',
        }),
        getCachedRepoInfo: vi.fn().mockReturnValue({
            owner: 'testowner',
            repo: 'testrepo',
            branch: 'main',
            remoteUrl: 'git@github.com:testowner/testrepo.git',
        }),
        createProject: vi.fn().mockResolvedValue({
            success: true,
            project: {
                projectId: 'PVT_101',
                projectNumber: 12,
                title: 'New Board',
                url: 'https://github.com/users/testowner/projects/12',
                shortDescription: null,
                public: false,
                owner: 'testowner',
                repo: 'testrepo',
                linkedToRepo: true,
                statusFieldId: 'PVTSSF_1',
                statusOptions: [
                    { id: 'opt1', name: 'Todo' },
                    { id: 'opt2', name: 'In Progress' },
                    { id: 'opt3', name: 'Done' },
                ],
            },
        }),
    }
    return { ...defaults, ...overrides } as unknown as GitHubIntegration
}

describe('create_github_project tool handler', () => {
    let db: DatabaseAdapter

    beforeAll(async () => {
        db = new DatabaseAdapter(':memory:')
        await db.initialize()
    })

    afterAll(() => {
        db.close()
    })

    afterEach(() => {
        vi.restoreAllMocks()
    })

    it('rejects empty {} and invalid schema boundaries with structured VALIDATION_ERROR', async () => {
        const gh = createMockGitHub()

        for (const args of [
            {},
            { title: '' },
            { title: '   ' },
            { title: 'a'.repeat(256) },
            { title: 'Valid', description: 'b'.repeat(1001) },
            { title: 'Valid', template_project_number: 0 },
            { title: 'Valid', template_project_number: -3 },
            { title: 'Valid', template_project_number: 'abc' },
            { title: 'Valid', template_project_number: 1.5 },
            { title: 'Valid', unknown_key_xyz: 123 },
            { title: 'Valid', workspace_id: '*' },
        ]) {
            const res = (await callTool('create_github_project', args, db, gh)) as Record<
                string,
                unknown
            >
            expect(res['success']).toBe(false)
            expect(res['code']).toBe('VALIDATION_ERROR')
        }
    })

    it('returns CONFIGURATION_ERROR with requiresUserInput when owner cannot be detected', async () => {
        const gh = createMockGitHub({
            getRepoInfo: vi.fn().mockResolvedValue({
                owner: null,
                repo: null,
                branch: null,
                remoteUrl: null,
            }),
            getCachedRepoInfo: vi.fn().mockReturnValue(null),
        })

        const res = (await callTool(
            'create_github_project',
            { title: 'Orphan Project' },
            db,
            gh
        )) as Record<string, unknown>

        expect(res['success']).toBe(false)
        expect(res['code']).toBe('CONFIGURATION_ERROR')
        expect(res['requiresUserInput']).toBe(true)
    })

    it('creates a project with fenced outputs, nextStep hint, and OutputSchema compliance', async () => {
        const gh = createMockGitHub({
            createProject: vi.fn().mockResolvedValue({
                success: true,
                project: {
                    projectId: 'PVT_101',
                    projectNumber: 12,
                    title: 'Roadmap <script>',
                    url: 'https://github.com/users/testowner/projects/12',
                    shortDescription: 'Desc & notes',
                    public: true,
                    owner: 'testowner',
                    repo: 'testrepo',
                    linkedToRepo: true,
                    copiedFromProjectNumber: 5,
                    statusFieldId: 'PVTSSF_1',
                    statusOptions: [
                        { id: 'opt1', name: 'Ready' },
                        { id: 'opt2', name: 'Custom<Tag>' },
                    ],
                },
            }),
        })

        const res = (await callTool(
            'create_github_project',
            {
                title: '  Roadmap <script>  ',
                description: 'Desc & notes',
                public: true,
                template_project_number: '5',
            },
            db,
            gh
        )) as Record<string, unknown>

        expect(res['success']).toBe(true)
        expect(res['projectNumber']).toBe(12)
        expect(res['linkedToRepo']).toBe(true)
        expect(res['copiedFromProjectNumber']).toBe(5)
        expect(String(res['title'])).toContain('untrusted_remote_content')
        expect(String(res['shortDescription'])).toContain('untrusted_remote_content')
        expect(res['statusOptions']).toEqual([
            { id: 'opt1', name: 'Ready' },
            { id: 'opt2', name: expect.stringContaining('untrusted_remote_content') },
        ])
        expect(String(res['nextStep'])).toContain('register_project')
        expect(String(res['nextStep'])).toContain('12')

        const schemaCheck = CreateGitHubProjectOutputSchema.safeParse(res)
        expect(schemaCheck.success).toBe(true)

        expect(gh.createProject).toHaveBeenCalledWith({
            owner: 'testowner',
            title: 'Roadmap <script>',
            repo: 'testrepo',
            linkRepo: true,
            description: 'Desc & notes',
            isPublic: true,
            templateProjectNumber: 5,
        })
    })

    it('respects link_repo: false while still forwarding bare repo for template discovery', async () => {
        const gh = createMockGitHub({
            createProject: vi.fn().mockResolvedValue({
                success: true,
                project: {
                    projectId: 'PVT_101',
                    projectNumber: 12,
                    title: 'Standalone Board',
                    url: 'https://github.com/users/testowner/projects/12',
                    shortDescription: null,
                    public: false,
                    owner: 'testowner',
                    linkedToRepo: false,
                    statusOptions: [],
                },
            }),
        })

        const res = (await callTool(
            'create_github_project',
            { title: 'Standalone Board', link_repo: false },
            db,
            gh
        )) as Record<string, unknown>

        expect(gh.createProject).toHaveBeenCalledWith({
            owner: 'testowner',
            title: 'Standalone Board',
            repo: 'testrepo',
            linkRepo: false,
        })
        expect(res['linkedToRepo']).toBe(false)
        expect(res['repo']).toBeUndefined()
    })

    it('normalizes slash-qualified repo slugs and rejects owner mismatches fail-closed', async () => {
        const gh = createMockGitHub()

        await handleCreateGitHubProject(
            { db, github: gh, config: defaultTestConfig },
            { title: 'Slug Board', owner: 'testowner', repo: 'testowner/testrepo' }
        )

        expect(gh.createProject).toHaveBeenCalledWith({
            owner: 'testowner',
            title: 'Slug Board',
            repo: 'testrepo',
            linkRepo: true,
        })

        const directMismatch = (await handleCreateGitHubProject(
            { db, github: gh, config: defaultTestConfig },
            { title: 'Bad Slug', owner: 'testowner', repo: 'otherowner/testrepo' }
        )) as Record<string, unknown>

        expect(directMismatch['success']).toBe(false)
        expect(directMismatch['code']).toBe('VALIDATION_ERROR')

        const urlMismatch = (await callTool(
            'create_github_project',
            {
                title: 'Bad URL Slug',
                owner: 'testowner',
                repo: 'https://github.com/otherowner/testrepo',
            },
            db,
            gh
        )) as Record<string, unknown>

        expect(urlMismatch['success']).toBe(false)
        expect(urlMismatch['code']).toBe('VALIDATION_ERROR')
    })

    it('maps notFound and generic GraphQL failures to structured error codes and OutputSchema compliance', async () => {
        const missingGh = createMockGitHub({
            createProject: vi.fn().mockResolvedValue({
                success: false,
                notFound: true,
                error: 'Template project #999 not found at C:\\Users\\dev\\secret.json',
            }),
        })
        const missingRes = (await callTool(
            'create_github_project',
            { title: 'Copy', template_project_number: 999 },
            db,
            missingGh
        )) as Record<string, unknown>
        expect(missingRes['success']).toBe(false)
        expect(missingRes['code']).toBe('RESOURCE_NOT_FOUND')
        expect(missingRes['templateProjectNumber']).toBe(999)
        expect(String(missingRes['error'])).toContain('<sanitized_path>')
        expect(String(missingRes['error'])).not.toContain('C:\\Users\\dev')
        expect(CreateGitHubProjectOutputSchema.safeParse(missingRes).success).toBe(true)

        const apiErrGh = createMockGitHub({
            createProject: vi.fn().mockResolvedValue({
                success: false,
                error: 'Insufficient project scope at C:\\secret\\token.txt',
            }),
        })
        const longOwner = 'a'.repeat(70)
        const apiErrRes = (await callTool(
            'create_github_project',
            { title: 'Copy', owner: longOwner },
            db,
            apiErrGh
        )) as Record<string, unknown>
        expect(apiErrRes['success']).toBe(false)
        expect(apiErrRes['code']).toBe('GITHUB_API_ERROR')
        expect(String(apiErrRes['error'])).toContain('<sanitized_path>')
        expect(String(apiErrRes['owner'])).toContain('untrusted_remote_content')
    })

    it('sanitizes warning egress strings and fences non-canonical owner handles on success', async () => {
        const gh = createMockGitHub({
            createProject: vi.fn().mockResolvedValue({
                success: true,
                project: {
                    projectId: 'PVT_109',
                    projectNumber: 21,
                    title: 'Warn Board',
                    url: 'https://github.com/users/testowner/projects/21',
                    shortDescription: null,
                    public: false,
                    owner: 'bad<owner>',
                    linkedToRepo: false,
                    statusOptions: [],
                    warning: 'Link warning at C:\\Users\\dev\\repo.git',
                },
            }),
        })

        const res = (await callTool(
            'create_github_project',
            { title: 'Warn Board', owner: 'testowner' },
            db,
            gh
        )) as Record<string, unknown>

        expect(res['success']).toBe(true)
        expect(String(res['owner'])).toContain('untrusted_remote_content')
        expect(String(res['warning'])).toContain('<sanitized_path>')
        expect(String(res['warning'])).not.toContain('C:\\Users\\dev')
        expect(CreateGitHubProjectOutputSchema.safeParse(res).success).toBe(true)
    })
})
