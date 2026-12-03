import { describe, it, expect, vi, beforeEach } from 'vitest'
import { simpleGit } from 'simple-git'
import { enrichCommits } from '../../../../src/github/commit-references/enricher.js'
import type { GitHubIntegration } from '../../../../src/github/github-integration/index.js'

const { mockLog } = vi.hoisted(() => ({
    mockLog: vi.fn(),
}))

vi.mock('simple-git', () => {
    const mockCommit = {
        hash: '1234567890abcdef',
        message: 'Fix some bug',
        body: 'This fixes #42 and closes #43',
        author_name: 'Test Author',
        date: '2023-01-01T00:00:00Z',
    }
    mockLog.mockResolvedValue({
        all: [mockCommit],
        latest: mockCommit,
        total: 1,
    })
    return {
        simpleGit: vi.fn(() => ({
            log: mockLog,
        })),
    }
})

describe('enrichCommits', () => {
    beforeEach(() => {
        vi.clearAllMocks()
        const mockCommit = {
            hash: '1234567890abcdef',
            message: 'Fix some bug',
            body: 'This fixes #42 and closes #43',
            author_name: 'Test Author',
            date: '2023-01-01T00:00:00Z',
        }
        mockLog.mockResolvedValue({
            all: [mockCommit],
            latest: mockCommit,
            total: 1,
        })
    })

    it('enriches commits without github integration', async () => {
        const enriched = await enrichCommits('/fake/dir', ['1234567890abcdef'])

        expect(enriched).toHaveLength(1)
        expect(enriched[0].hash).toBe('1234567890abcdef')
        expect(enriched[0].subject).toBe('Fix some bug')
        expect(enriched[0].references).toHaveLength(2)
        expect(enriched[0].references[0].type).toBe('unknown')
        expect(enriched[0].references[0].number).toBe(42)
    })

    it('resolves references when github integration is provided', async () => {
        const mockGithub = {
            getCachedRepoInfo: vi.fn().mockReturnValue({ owner: 'owner', repo: 'repo' }),
            getRepoInfo: vi.fn().mockResolvedValue({ owner: 'owner', repo: 'repo' }),
            isApiAvailable: vi.fn().mockReturnValue(true),
            getIssue: vi.fn().mockImplementation(async (owner, repo, number) => {
                if (number === 42) {
                    return {
                        title: 'Issue 42',
                        state: 'OPEN',
                        milestone: { number: 1, title: 'v1.0' },
                    }
                }
                return null
            }),
            getPullRequest: vi.fn().mockImplementation(async (owner, repo, number) => {
                if (number === 43) {
                    return {
                        title: 'PR 43',
                        state: 'MERGED',
                    }
                }
                return null
            }),
        } as unknown as GitHubIntegration

        const enriched = await enrichCommits('/fake/dir', ['1234567890abcdef'], mockGithub)

        expect(enriched).toHaveLength(1)
        expect(enriched[0].references).toHaveLength(2)
        expect(enriched[0].references[0].type).toBe('issue')
        expect(enriched[0].references[0].title).toBe('Issue 42')
        expect(enriched[0].references[0].milestone?.title).toBe('v1.0')
        expect(enriched[0].references[1].type).toBe('pull_request')
        expect(enriched[0].references[1].title).toBe('PR 43')
        expect(enriched[0].references[1].state).toBe('MERGED')
    })

    it('deduplicates commits sharing the same canonical hash (e.g., short + full SHA)', async () => {
        const dupCommit = {
            hash: '1234567890abcdef1234567890abcdef12345678',
            message: 'Fix #42',
            body: '',
            author_name: 'Test Author',
            date: '2023-01-01T00:00:00Z',
        }
        mockLog.mockResolvedValueOnce({
            all: [dupCommit, { ...dupCommit }],
            latest: dupCommit,
            total: 2,
        })

        const enriched = await enrichCommits('/fake/dir', ['1234567', dupCommit.hash])
        expect(vi.mocked(simpleGit)).toHaveBeenCalledOnce()
        expect(enriched).toHaveLength(1)
        expect(enriched[0]?.hash).toBe(dupCommit.hash)
    })
})
