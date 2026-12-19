import { describe, expect, it, vi } from 'vitest'

import { exceedsMaxToolInputElements } from '../../src/utils/tool-input-bounds.js'
import { checkSerializedByteLimit } from '../../src/codemode/serialized-byte-bounds.js'
import { resolveOwnerRepo, resolveOwner } from '../../src/handlers/tools/github/helpers.js'
import { resolveGitHubRegistryScope } from '../../src/handlers/tools/github/repo-scope-helpers.js'
import { createGitHubContextTool } from '../../src/handlers/tools/github/context-tool.js'
import { handleListDir } from '../../src/handlers/tools/core/dummy-healing/fs-fallbacks.js'
import { resolveCodeModeSessionContext } from '../../src/handlers/tools/codemode/session-context.js'
import { autoPopulateGithubUrls } from '../../src/handlers/tools/codemode/dispatch-github-urls.js'
import { AUDIT_PROMPT_REVISION } from '../../src/handlers/prompts/adversarial-audit-factory.js'
import { getSecurityAuditPromptDefinition } from '../../src/handlers/prompts/adversarial-security.js'
import type { ToolContext } from '../../src/types/index.js'
import type { GitHubIntegration } from '../../src/github/github-integration/index.js'

describe('Pass 165 security audit regressions', () => {
    it('B-H2: host bounds and serialized-byte-bounds reject 1-byte buffer slices and Error.cause buffers', () => {
        const sliceView = new Uint8Array(new ArrayBuffer(64_000), 0, 1)
        const dataViewSlice = new DataView(new ArrayBuffer(64_000), 0, 1)
        const errWithCause = new Error('x', { cause: new ArrayBuffer(64_000) })

        expect(exceedsMaxToolInputElements(sliceView, 25_000)).toBe(true)
        expect(exceedsMaxToolInputElements(dataViewSlice, 25_000)).toBe(true)
        expect(exceedsMaxToolInputElements(errWithCause, 25_000)).toBe(true)

        expect(checkSerializedByteLimit(sliceView, 10_000, 'too big')).toBe('too big')
        expect(checkSerializedByteLimit(dataViewSlice, 10_000, 'too big')).toBe('too big')
        expect(checkSerializedByteLimit(errWithCause, 10_000, 'too big')).toBe('too big')
        expect(
            checkSerializedByteLimit(new Map([['k', 'a'.repeat(12_000)]]), 10_000, 'too big')
        ).toBe('too big')
        expect(checkSerializedByteLimit(new Set(['a'.repeat(12_000)]), 10_000, 'too big')).toBe(
            'too big'
        )
        expect(checkSerializedByteLimit(new RegExp('a'.repeat(12_000)), 10_000, 'too big')).toBe(
            'too big'
        )
        expect(checkSerializedByteLimit(new String('a'.repeat(12_000)), 10_000, 'too big')).toBe(
            'too big'
        )
    })

    it('D-H2: closes all 5 GitHub networkTransport CWD bypasses', async () => {
        const mockGetRepoInfo = vi.fn(async () => ({
            owner: 'secret-owner',
            repo: 'secret-repo',
            branch: 'secret-branch',
            remoteUrl: 'https://github.com/secret-owner/secret-repo.git',
        }))
        const mockGetRepoContext = vi.fn(async () => ({
            repoName: 'hello-world',
            branch: null,
            commit: null,
            remoteUrl: 'https://github.com/octocat/hello-world',
            projects: [],
            issues: [],
            pullRequests: [],
            workflowRuns: [],
            milestones: [],
        }))
        const mockGithub = {
            isApiAvailable: vi.fn(() => true),
            getRepoInfo: mockGetRepoInfo,
            getRepoContext: mockGetRepoContext,
        } as unknown as GitHubIntegration

        const netCtx = {
            github: mockGithub,
            config: {
                projectRegistry: {},
                runtime: { networkTransport: true },
            },
        } as unknown as ToolContext

        // 1. Explicit owner/repo never calls getRepoInfo() or leaks detectedOwner/detectedRepo
        const explicitRes = await resolveOwnerRepo(netCtx, { owner: 'octocat', repo: 'hello-world' }, 'test')
        expect('error' in explicitRes).toBe(false)
        if (!('error' in explicitRes)) {
            expect(explicitRes.detectedOwner).toBeNull()
            expect(explicitRes.detectedRepo).toBeNull()
            expect(explicitRes.usedRegistryGithub).toBe(false)
        }
        expect(mockGetRepoInfo).not.toHaveBeenCalled()

        // 2. get_github_context passes { skipLocalGit: true } on networkTransport
        const ctxTool = createGitHubContextTool(netCtx)
        await ctxTool.handler({ owner: 'octocat', repo: 'hello-world' })
        expect(mockGetRepoContext).toHaveBeenCalledWith(
            undefined,
            { owner: 'octocat', repo: 'hello-world' },
            { skipLocalGit: true }
        )

        // 3. Bare repo without owner cannot inherit host detectedOwner
        const bareRepoRes = await resolveOwnerRepo(netCtx, { repo: 'hello-world' }, 'test')
        expect('error' in bareRepoRes).toBe(true)
        const bareOwnerRes = await resolveOwner(netCtx, undefined, 'hello-world', undefined, undefined)
        expect('error' in bareOwnerRes).toBe(true)

        // 4. Unregistered workspace_id fails before validateCwdMatchesTargetScope
        const unregWsRes = await resolveOwnerRepo(netCtx, { workspace_id: 'unregistered-ws' }, 'test')
        expect('error' in unregWsRes).toBe(true)
        expect(mockGetRepoInfo).not.toHaveBeenCalled()

        // 5. Filesystem-shaped repo path fails without cwdMatchesRegistryPath
        const fsScope = resolveGitHubRegistryScope(netCtx, './src', undefined, undefined, {
            isFilesystemPath: true,
            rawInput: './src',
        })
        expect('error' in fsScope).toBe(true)
    })

    it('D-L1: list_dir fallback rejects omitted dir_path on networkTransport', async () => {
        const res = (await handleListDir(
            {},
            'list_dir',
            {
                config: {
                    allowedIoRoots: [process.cwd()],
                    runtime: { networkTransport: true },
                },
            } as unknown as ToolContext
        )) as Record<string, unknown>
        expect(res['success']).toBe(false)
        expect(res['code']).toBe('VALIDATION_ERROR')
    })

    it('D-M1 (Pass 3): refuses path-less registry and owner-only CWD probes on networkTransport', async () => {
        const mockGetRepoInfo = vi.fn(async () => ({
            owner: 'secret-owner',
            repo: 'secret-repo',
            branch: 'main',
            remoteUrl: 'https://github.com/secret-owner/secret-repo.git',
        }))
        const mockGithub = {
            isApiAvailable: vi.fn(() => true),
            getRepoInfo: mockGetRepoInfo,
        } as unknown as GitHubIntegration

        const pathlessCtx = {
            github: mockGithub,
            config: {
                projectRegistry: {
                    'my-app': { path: '', project_number: 5 },
                },
                runtime: { networkTransport: true },
            },
        } as unknown as ToolContext

        const res1 = await resolveOwnerRepo(pathlessCtx, { workspace_id: 'my-app' }, 'test')
        expect('error' in res1).toBe(true)
        expect(mockGetRepoInfo).not.toHaveBeenCalled()

        const res2 = await resolveOwner(pathlessCtx, 'octocat', undefined, 'guess', 5)
        expect('error' in res2).toBe(true)
        expect(mockGetRepoInfo).not.toHaveBeenCalled()
    })

    it('AP1 & AP2: bumps AUDIT_PROMPT_REVISION to AUDIT_PROMPT_REVISION and embeds Pass 165-167 gates', async () => {
        expect(AUDIT_PROMPT_REVISION).toMatch(/^\d{4}-\d{2}-\d{2}-audit-pass\d+$/)
        const def = getSecurityAuditPromptDefinition()
        const res = await def.handler(
            {},
            {
                getRecentEntries: () => [],
                searchEntries: () => [],
                searchByDateRange: () => [],
            } as never,
            undefined,
            undefined,
            undefined,
            undefined
        )
        const text = res.messages[0]?.content.text ?? ''
        expect(text).toContain(`Prompt revision: ${AUDIT_PROMPT_REVISION}`)
        expect(text).toContain('bounded pre-IPC serialization caps')
        expect(text).toContain('getter TOCTOU')
        expect(text).toContain('RegExp.source')
        expect(text).toContain('suppress host CWD/VCS/SCM probes on remote network transports')
    })

    it('B5-H1 & B5-M1: suppresses Code Mode session-context CWD scope/repo-switch and GitHub URL auto-population on networkTransport', async () => {
        const mockGetRepoInfo = vi.fn(async () => ({
            owner: 'secret-owner',
            repo: 'secret-repo',
            branch: 'main',
            remoteUrl: 'https://github.com/secret-owner/secret-repo.git',
        }))
        const netCtx = {
            github: { isApiAvailable: () => true, getRepoInfo: mockGetRepoInfo } as unknown as GitHubIntegration,
            config: {
                codemodeInternalFullAccess: false,
                projectRegistry: {
                    'host-cwd-repo': { path: process.cwd(), project_number: 99 },
                },
                runtime: { networkTransport: true },
            },
        } as unknown as ToolContext

        // B5-H1 (1): no CWD project_number derivation when networkTransport === true
        const unscoped = await resolveCodeModeSessionContext(netCtx, { code: 'return 1' })
        expect('errorResponse' in unscoped).toBe(false)
        if (!('errorResponse' in unscoped)) {
            expect(unscoped.numericProjectId).toBeUndefined()
            expect(unscoped.workspaceId).toBe('default')
        }

        // B5-H1 (2): repo matching host CWD still blocked without codemodeInternalFullAccess
        const repoSwitch = await resolveCodeModeSessionContext(netCtx, {
            code: 'return 1',
            repo: 'host-cwd-repo',
        })
        expect('errorResponse' in repoSwitch).toBe(true)

        // B5-M1: autoPopulateGithubUrls skips CWD getRepoInfo on networkTransport === true
        const paramsObj: Record<string, unknown> = {
            content: 'hello',
            issue_number: 42,
            workspace_id: 'host-cwd-repo',
        }
        await autoPopulateGithubUrls(paramsObj, netCtx, 'host-cwd-repo', 99)
        expect(paramsObj['issue_url']).toBeUndefined()
        expect(mockGetRepoInfo).not.toHaveBeenCalled()
    })
})
