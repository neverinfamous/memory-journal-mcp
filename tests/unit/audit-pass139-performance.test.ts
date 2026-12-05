import { describe, it, expect, vi } from 'vitest'
import { linkImportedRelationships } from '../../src/markdown/import-relationships.js'
import { generateSlug } from '../../src/markdown/exporter.js'
import { GitHubClient } from '../../src/github/github-integration/client.js'
import { IssuesManager } from '../../src/github/github-integration/issues.js'
import { RepositoryManager } from '../../src/github/github-integration/repository.js'
import {
    normalizeLinkEntriesInput,
    normalizeVisualizeRelationshipsInput,
} from '../../src/handlers/tools/relationship-normalizers.js'
import { LinkEntriesSchema, VisualizeInputSchema } from '../../src/handlers/tools/relationship-schemas.js'
import { ValidationError } from '../../src/types/errors.js'
import { AUDIT_PROMPT_REVISION } from '../../src/handlers/prompts/adversarial-audit-factory.js'
import { getPerformanceAuditPromptDefinition } from '../../src/handlers/prompts/adversarial-performance.js'

describe('Pass 139 Performance Audit Remediations', () => {
    it('A-L1 & A-L2: skips db.getRelationships when relationships array is empty and collapses slugs in one regex pass', () => {
        const getRelationships = vi.fn().mockReturnValue([])
        const res = linkImportedRelationships(
            { getRelationships } as never,
            10,
            [],
            'ws-a',
            new Map(),
            1
        )
        expect(res).toEqual({ linked: 0, rejected: [], missingTargets: [] })
        expect(getRelationships).not.toHaveBeenCalled()

        expect(generateSlug('Hello---World   Test!!')).toBe('hello-world-test')
        expect(generateSlug('---')).toBe('untitled')
    })

    it('D-M1 & D-M2: IssuesManager.getIssues and RepositoryManager.getWorkflowRuns align cappedLimit <= 100 on lookup and setCache', async () => {
        const client = new GitHubClient()
        const rawIssues = Array.from({ length: 100 }, (_, i) => ({
            number: i + 1,
            title: `Issue ${String(i + 1)}`,
            html_url: `https://example.test/issues/${String(i + 1)}`,
            state: 'open',
            milestone: null,
        }))
        const listForRepo = vi.fn().mockResolvedValue({ data: rawIssues })

        const rawRuns = Array.from({ length: 100 }, (_, i) => ({
            id: i + 1,
            name: `Run ${String(i + 1)}`,
            status: 'completed',
            conclusion: 'success',
            html_url: `https://example.test/runs/${String(i + 1)}`,
            head_branch: 'main',
            head_sha: 'deadbeef',
            created_at: '2026-12-01T00:00:00Z',
            updated_at: '2026-12-01T00:01:00Z',
        }))
        const listWorkflowRunsForRepo = vi.fn().mockResolvedValue({ data: { workflow_runs: rawRuns } })

        client.octokit = {
            issues: { listForRepo },
            rest: { actions: { listWorkflowRunsForRepo } },
        } as unknown as NonNullable<GitHubClient['octokit']>

        const issuesMgr = new IssuesManager(client)
        const firstIssues = await issuesMgr.getIssues('o', 'r', 'open', 150)
        expect(firstIssues).toHaveLength(100)
        const cachedIssues = await issuesMgr.getIssues('o', 'r', 'open', 120)
        expect(cachedIssues).toHaveLength(100)
        expect(listForRepo).toHaveBeenCalledTimes(1)

        const repoMgr = new RepositoryManager(client)
        const firstRuns = await repoMgr.getWorkflowRuns('o', 'r', 150)
        expect(firstRuns).toHaveLength(100)
        const cachedRuns = await repoMgr.getWorkflowRuns('o', 'r', 120)
        expect(cachedRuns).toHaveLength(100)
        expect(listWorkflowRunsForRepo).toHaveBeenCalledTimes(1)
    })

    it('D-L1: single-pass relationship normalizers preserve canonical identity, map aliases, reject conflicts, and satisfy strict schemas', () => {
        const canonicalLink = {
            from_entry_id: 1,
            to_entry_id: 2,
            relationship_type: 'references' as const,
        }
        expect(normalizeLinkEntriesInput(canonicalLink)).toBe(canonicalLink)
        const aliasedLink = LinkEntriesSchema.parse(
            normalizeLinkEntriesInput({
                from: '3',
                target_id: 4,
                rel: 'depends_on',
                message: 'blocks deployment',
            })
        )
        expect(aliasedLink).toMatchObject({
            from_entry_id: 3,
            to_entry_id: 4,
            relationship_type: 'blocked_by',
            description: 'blocks deployment',
        })
        expect(() =>
            normalizeLinkEntriesInput({ from_entry_id: 1, from: 2, to_entry_id: 3 })
        ).toThrow(ValidationError)

        const canonicalVis = { entry_id: 5, depth: 2, limit: 20, format: 'both' as const }
        expect(normalizeVisualizeRelationshipsInput(canonicalVis)).toBe(canonicalVis)
        const aliasedVis = VisualizeInputSchema.parse(
            normalizeVisualizeRelationshipsInput({
                id: '8',
                path: '3',
                keep: 900,
                q: 'perf',
                type: 'builds_on',
                format: ' MERMAID ',
            })
        )
        expect(aliasedVis).toMatchObject({
            entry_id: 8,
            depth: 3,
            limit: 500,
            tags: ['perf'],
            relationship_type: 'evolves_from',
            format: 'mermaid',
        })
        expect(() =>
            normalizeVisualizeRelationshipsInput({ tags: ['a'], q: 'b' })
        ).toThrow(ValidationError)
    })

    it('exposes bumped AUDIT_PROMPT_REVISION pass139 and Pass 139 AP updates', async () => {
        expect(AUDIT_PROMPT_REVISION).toBe('2026-12-05-audit-pass145')
        const def = getPerformanceAuditPromptDefinition()
        const rendered = await Promise.resolve(
            def.handler({ target: 'all' }, { searchByDateRange: () => ({ entries: [] }) } as never)
        )
        const text = typeof rendered === 'string' ? rendered : rendered.messages[0]?.content.text ?? ''
        expect(text).toContain('Prompt revision: 2026-12-05-audit-pass145')
        expect(text).toContain('cappedLimit = Math.min(Math.max(1, limit), 100)')
    })
})
