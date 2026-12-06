import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../../src/github/github-integration/index.js', () => ({
    GitHubIntegration: vi.fn(),
    getGitHubIntegration: vi.fn().mockImplementation(() => new (vi.mocked(GitHubIntegration))()),
}))

vi.mock('../../src/handlers/resources/core/briefing/github-section.js', () => ({
    buildGitHubSection: vi.fn().mockResolvedValue({}),
}))

import { dynamicBriefingResource } from '../../src/handlers/resources/core/briefing/index.js'
import {
    __resetVectorNoticeCacheForTests,
    collectStaleVectorUpgradeNotice,
} from '../../src/handlers/resources/core/briefing/vector-notice.js'
import { DEFAULT_BRIEFING_CONFIG } from '../../src/handlers/resources/shared.js'
import { buildGitHubSection } from '../../src/handlers/resources/core/briefing/github-section.js'
import { buildTeamContext } from '../../src/handlers/resources/core/briefing/context-section.js'
import { logger } from '../../src/utils/logger.js'
import {
    GitHubIntegration,
    getGitHubIntegration,
} from '../../src/github/github-integration/index.js'

vi.mock('../../src/handlers/resources/core/briefing/context-section.js', () => {
    const journal = {
        totalEntries: 0,
        latestEntries: [],
        sessionSummaries: [{ id: 1, type: 'summary', preview: 'test' }],
    }
    return {
        buildJournalContext: vi.fn().mockReturnValue(journal),
        safeBuildJournalContext: vi.fn().mockReturnValue(journal),
        buildTeamContext: vi.fn().mockReturnValue(null),
        buildGraphContext: vi.fn().mockReturnValue(undefined),
    }
})

vi.mock('../../src/handlers/resources/core/briefing/user-message.js', () => ({
    formatUserMessage: vi.fn().mockReturnValue(''),
}))

describe('Briefing Resources', () => {
    beforeEach(() => {
        vi.clearAllMocks()
        __resetVectorNoticeCacheForTests()
    })

    it('dynamicBriefingResource handles URI extraction', async () => {
        const result = await dynamicBriefingResource.handler('memory://briefing/test-repo', {
            runtime: { type: 'stdio' },
            briefingConfig: {
                projectRegistry: {
                    'test-repo': { path: '/tmp/test', project_number: 5 },
                },
            },
        } as any)

        expect((result as any).data).toBeDefined()
        expect(getGitHubIntegration).toHaveBeenCalledTimes(1)
        expect(getGitHubIntegration).toHaveBeenCalledWith('/tmp/test', { type: 'stdio' })
    })

    it('dynamicBriefingResource returns unresolved guidance when repo is missing from non-empty registry', async () => {
        const result = await dynamicBriefingResource.handler('memory://briefing/missing-repo', {
            briefingConfig: {
                projectRegistry: {
                    'known-repo': { path: '/tmp/known', project_number: 5 },
                },
            },
        } as any)

        const text = String((result as any).data)
        expect(text).toContain('not a registered project')
        expect(text).toContain('list_projects')
        expect(text).toContain('memory://briefing/default')
    })

    it('dynamicBriefingResource does not call getGitHubIntegration or leak context.github for default without a registered path', async () => {
        const result = await dynamicBriefingResource.handler('memory://briefing/default', {
            github: { repo: 'leaked-cwd' } as never,
            runtime: { type: 'stdio' },
            briefingConfig: {
                projectRegistry: {
                    'memory-journal-mcp': { path: '/workspace/mj', project_number: 5 },
                },
            },
        } as any)

        expect((result as any).data).toBeDefined()
        expect(getGitHubIntegration).not.toHaveBeenCalled()
        expect(buildGitHubSection).toHaveBeenCalledWith(
            undefined,
            expect.anything(),
            undefined,
            undefined,
            expect.any(Function)
        )
    })

    it('skips team context when includeTeam is false and skips insights when insights is false', async () => {
        const computeDigest = vi.fn()
        const result = await dynamicBriefingResource.handler('memory://briefing/test-repo', {
            db: { computeDigest },
            teamDb: {},
            runtime: { type: 'stdio' },
            briefingConfig: {
                includeTeam: false,
                insights: false,
                projectRegistry: {
                    'test-repo': { path: '/tmp/test', project_number: 5 },
                },
            },
        } as any)

        expect((result as any).data).toBeDefined()
        expect(buildTeamContext).not.toHaveBeenCalled()
        expect(computeDigest).not.toHaveBeenCalled()
    })

    it('logs a warning when buildGitHubSection rejects and still builds briefing', async () => {
        const warnSpy = vi.spyOn(logger, 'warning').mockImplementation(() => undefined)
        vi.mocked(buildGitHubSection).mockRejectedValueOnce(new Error('gh exploded'))
        try {
            const result = await dynamicBriefingResource.handler('memory://briefing/test-repo', {
                runtime: { type: 'stdio' },
                briefingConfig: {
                    projectRegistry: {
                        'test-repo': { path: '/tmp/test', project_number: 5 },
                    },
                },
            } as any)

            expect((result as any).data).toBeDefined()
            expect(warnSpy).toHaveBeenCalledWith(
                'Briefing GitHub section failed (degraded)',
                expect.objectContaining({
                    module: 'BRIEFING',
                    operation: 'github-section',
                    error: 'gh exploded',
                })
            )
        } finally {
            warnSpy.mockRestore()
        }
    })

    it('skips buildGraphContext and buildInsightsSection on empty workspaces and suppresses CI when github is null without API token', async () => {
        const { buildGraphContext, safeBuildJournalContext } = await import(
            '../../src/handlers/resources/core/briefing/context-section.js'
        )
        const { formatUserMessage } = await import(
            '../../src/handlers/resources/core/briefing/user-message.js'
        )
        const computeDigest = vi.fn()
        vi.mocked(buildGitHubSection).mockResolvedValueOnce(null)
        vi.mocked(safeBuildJournalContext).mockReturnValueOnce({
            totalEntries: 0,
            latestEntries: [],
            sessionSummaries: undefined,
            lastModified: new Date().toISOString(),
            workspaceId: 'empty-ws',
            mirrorCandidates: [],
        })
        await dynamicBriefingResource.handler('memory://briefing/default', {
            db: { computeDigest },
            github: { isApiAvailable: () => false } as never,
            runtime: { type: 'stdio' },
            briefingConfig: {
                insights: true,
                workflowCount: 3,
                workflowStatusBreakdown: true,
                projectRegistry: {
                    'test-repo': { path: '/tmp/test', project_number: 5 },
                },
            },
        } as any)
        expect(buildGraphContext).not.toHaveBeenCalled()
        expect(computeDigest).not.toHaveBeenCalled()
        expect(formatUserMessage).toHaveBeenCalledWith(
            expect.objectContaining({
                ciSuppressed: true,
                githubConfigured: false,
            })
        )
    })

    it('suppresses CI when github is null even if GITHUB_TOKEN is configured and workflows are enabled', async () => {
        const { formatUserMessage } = await import(
            '../../src/handlers/resources/core/briefing/user-message.js'
        )
        vi.mocked(buildGitHubSection).mockResolvedValueOnce(null)
        await dynamicBriefingResource.handler('memory://briefing/default', {
            github: { isApiAvailable: () => true } as never,
            runtime: { type: 'stdio' },
            briefingConfig: {
                workflowCount: 3,
                workflowStatusBreakdown: true,
                projectRegistry: {
                    'test-repo': { path: '/tmp/test', project_number: 5 },
                },
            },
        } as any)
        expect(formatUserMessage).toHaveBeenCalledWith(
            expect.objectContaining({
                ciSuppressed: true,
                githubConfigured: true,
            })
        )
    })

    it('skips getStats when isFormatVersionStale is false, clears cache on upgrade, caches probed stats within TTL, and never caches probe-less managers', () => {
        const getStats = vi.fn().mockReturnValue({
            formatVersionStale: true,
            rebuildInProgress: false,
            itemCount: 12,
        })
        const vm = { getStats }
        const first = collectStaleVectorUpgradeNotice(
            { db: {} as never, vectorManager: vm as never },
            DEFAULT_BRIEFING_CONFIG,
            'ws'
        )
        const second = collectStaleVectorUpgradeNotice(
            { db: {} as never, vectorManager: vm as never },
            DEFAULT_BRIEFING_CONFIG,
            'ws'
        )
        expect(first?.itemCount).toBe(12)
        expect(second?.itemCount).toBe(12)
        expect(getStats).toHaveBeenCalledTimes(2)

        const fastGetStats = vi.fn().mockReturnValue({
            formatVersionStale: true,
            rebuildInProgress: false,
            itemCount: 9,
        })
        let stale = true
        const fastVm = { isFormatVersionStale: vi.fn(() => stale), getStats: fastGetStats }
        for (let i = 0; i < 2; i++) {
            expect(
                collectStaleVectorUpgradeNotice(
                    { db: {} as never, vectorManager: fastVm as never },
                    DEFAULT_BRIEFING_CONFIG,
                    'ws'
                )?.itemCount
            ).toBe(9)
        }
        expect(fastGetStats).toHaveBeenCalledTimes(1)

        stale = false
        expect(
            collectStaleVectorUpgradeNotice(
                { db: {} as never, vectorManager: fastVm as never },
                DEFAULT_BRIEFING_CONFIG,
                'ws'
            )
        ).toBeUndefined()
        expect(fastGetStats).toHaveBeenCalledTimes(1)
    })
})
