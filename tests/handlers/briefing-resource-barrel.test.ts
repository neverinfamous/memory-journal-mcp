import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../../src/github/github-integration/index.js', () => ({
    GitHubIntegration: vi.fn(),
    getGitHubIntegration: vi.fn().mockImplementation(() => new (vi.mocked(GitHubIntegration))()),
}))

vi.mock('../../src/handlers/resources/core/briefing/github-section.js', () => ({
    buildGitHubSection: vi.fn().mockResolvedValue({}),
}))

import { dynamicBriefingResource } from '../../src/handlers/resources/core/briefing/index.js'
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

    it('dynamicBriefingResource handles URI extraction with missing repo in registry', async () => {
        const result = await dynamicBriefingResource.handler('memory://briefing/missing-repo', {
            briefingConfig: {
                projectRegistry: {},
            },
        } as any)

        expect((result as any).data).toBeDefined()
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
        expect(buildGitHubSection).toHaveBeenCalledWith(undefined, expect.anything(), undefined)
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

    it('skips buildGraphContext when workspace has zero entries/summaries', async () => {
        const { buildGraphContext, safeBuildJournalContext } = await import(
            '../../src/handlers/resources/core/briefing/context-section.js'
        )
        vi.mocked(safeBuildJournalContext).mockReturnValueOnce({
            totalEntries: 0,
            latestEntries: [],
            sessionSummaries: undefined,
            lastModified: new Date().toISOString(),
            workspaceId: 'empty-ws',
            mirrorCandidates: [],
        })
        await dynamicBriefingResource.handler('memory://briefing/test-repo', {
            runtime: { type: 'stdio' },
            briefingConfig: {
                projectRegistry: {
                    'test-repo': { path: '/tmp/test', project_number: 5 },
                },
            },
        } as any)
        expect(buildGraphContext).not.toHaveBeenCalled()
    })
})
