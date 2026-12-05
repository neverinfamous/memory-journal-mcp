import { describe, it, expect, afterEach, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as crypto from 'node:crypto'
import type { Request, Response } from 'express'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { buildSearchQuery } from '../../src/database/sqlite-adapter/entries/search/fts-query-builder.js'
import { applyArgInterceptions } from '../../src/codemode/param-normalizer.js'
import { healSessionSummaryContent } from '../../src/codemode/normalizers/shared-utils.js'
import { prepareBatchCreateInputs } from '../../src/handlers/tools/admin/batch-create-helpers.js'
import { SDK_PREPROCESSED_ARGS } from '../../src/server/mcp-server/tool-registration/healed-args-marker.js'
import { healAgentHallucinations } from '../../src/handlers/tools/schemas/hallucination-healer.js'
import { healSearchPayload } from '../../src/handlers/tools/schemas/hallucination-healer-search.js'
import { GitHistoryOptionsSchema, normalizeGitHistoryInput } from '../../src/handlers/tools/git-schemas.js'
import { tryQueueBatchImportUpdate, type PendingImportBatchUpdate } from '../../src/markdown/importer-batch-helpers.js'
import { createPropagateContextMiddleware } from '../../src/transports/http/server/context-middleware.js'
import { getRequestContext } from '../../src/utils/request-context.js'
import {
    assertSafeChildFileAsync,
    assertSafeDirectoryPathAsync,
    assertSafeFilePathAsync,
} from '../../src/utils/path-safety-async.js'
import { PathTraversalError } from '../../src/utils/path-safety.js'
import { resolveGitWorkingDirAsync } from '../../src/handlers/tools/git-workdir-async.js'
import { GitHubClient } from '../../src/github/github-integration/client.js'
import { RepositoryManager } from '../../src/github/github-integration/repository.js'
import { IssuesManager } from '../../src/github/github-integration/issues.js'
import { MilestonesManager } from '../../src/github/github-integration/milestones.js'
import { AUDIT_PROMPT_REVISION } from '../../src/handlers/prompts/adversarial-audit-factory.js'
import { getPerformanceAuditPromptDefinition } from '../../src/handlers/prompts/adversarial-performance.js'

const tempPaths: string[] = []

afterEach(() => {
    while (tempPaths.length > 0) {
        const target = tempPaths.pop()
        if (target !== undefined) {
            try {
                fs.rmSync(target, { recursive: true, force: true })
            } catch {
                // Ignore cleanup errors
            }
        }
    }
})

function makeTempDir(prefix: string): string {
    const dir = path.join(os.tmpdir(), `${prefix}-${crypto.randomUUID()}`)
    fs.mkdirSync(dir, { recursive: true })
    tempPaths.push(dir)
    return dir
}

describe('Pass 137 Performance Audit Remediations', () => {
    it('A-H1 & A-M1: pushes excludeTags/prStatus/excludeInvalidatedAnchors into seed CTEs and caps combined binds', async () => {
        const dir = makeTempDir('mj-p137-db')
        const db = new DatabaseAdapter(path.join(dir, 'test.db'))
        await db.initialize()
        try {
            const tags = Array.from({ length: 120 }, (_, i) => `pos-${String(i)}`)
            const excludeTags = Array.from({ length: 120 }, (_, i) => `neg-${String(i)}`)
            const builtImp = buildSearchQuery(
                '',
                {
                    workspaceId: 'ws-a',
                    sortBy: 'importance',
                    tags,
                    excludeTags,
                    prStatus: 'merged',
                    excludeInvalidatedAnchors: true,
                },
                false,
                0,
                false,
                '',
                0
            )
            expect(builtImp.sql).toContain('FROM ws_entries w CROSS JOIN memory_journal e ON e.id = w.id')
            expect(builtImp.params.length).toBeLessThanOrEqual(500)

            for (let i = 0; i < 40; i++) {
                db.createEntry({
                    workspaceId: 'ws-a',
                    projectNumber: 1,
                    content: `Dense commit narrative release note ${String(i)}`,
                    entryType: 'development_note',
                    tags: ['commit-narrative'],
                })
            }
            const kept = db.createEntry({
                workspaceId: 'ws-a',
                projectNumber: 1,
                content: 'Release retrospective note without commit tag',
                entryType: 'technical_note',
                tags: ['architecture'],
            })
            const searched = db.searchEntries('release', {
                workspaceId: 'ws-a',
                excludeTags: ['commit-narrative'],
                sortBy: 'importance',
                limit: 10,
            })
            expect(searched.entries.some((e) => e.id === kept.id)).toBe(true)
            expect(searched.entries.every((e) => !e.tags.includes('commit-narrative'))).toBe(true)
            const rangeRes = db.searchByDateRange('2020-01-01', '2030-01-01', {
                workspaceId: 'ws-a',
                excludeTags: ['commit-narrative'],
                limit: 10,
            })
            expect(rangeRes.entries.some((e) => e.id === kept.id)).toBe(true)
            expect(rangeRes.entries.every((e) => !e.tags.includes('commit-narrative'))).toBe(true)
        } finally {
            db.close()
        }
    })

    it('B-M1 & B-M3: preserves frozen input across normalizer stages and runs consecutive healSessionSummaryContent without /g lastIndex drift', () => {
        const frozenInput = Object.freeze({ entry_id: '42', repo: 'ws-alpha' })
        const res = applyArgInterceptions('check_entry_staleness', [frozenInput])
        expect('args' in res).toBe(true)
        if ('args' in res) {
            expect(res.args[0]).not.toBe(frozenInput)
            expect(frozenInput).toEqual({ entry_id: '42', repo: 'ws-alpha' })
        }

        const canonical = '## Accomplished\n- Fixed bug\n\n## Unfinished / Blocked\nNone.\n\n## Context for Next Session\nReady.\n\n## Commits\nNone.'
        const first = healSessionSummaryContent(canonical, { normalizeSynonyms: true, usePeriodOnNone: false })
        const second = healSessionSummaryContent(canonical, { normalizeSynonyms: true, usePeriodOnNone: false })
        expect(first).toBe(canonical)
        expect(second).toBe(canonical)
    })

    it('C-M1 & C-M2 & C-M3 & C-M4: batch scope cache, SDK_PREPROCESSED_ARGS fast path, git normalization, import preValidation forwarding, and HTTP default ALS binding', async () => {
        const dir = makeTempDir('mj-p137-c')
        const db = new DatabaseAdapter(path.join(dir, 'test.db'))
        await db.initialize()
        try {
            const entries = Array.from({ length: 12 }, (_, i) => ({
                content: `Batch entry ${String(i)}`,
                entry_type: 'technical_note' as const,
                is_personal: false,
                tags: [],
                auto_link: false,
            }))
            const prepared = await prepareBatchCreateInputs(
                entries,
                1,
                {
                    db,
                    config: {
                        defaultWorkspaceId: 'ws-batch',
                        defaultProjectNumber: 1,
                        projectRegistry: { 'ws-batch': { path: dir, project_number: 1 } },
                    },
                },
                'ws-batch'
            )
            expect(prepared).toHaveLength(12)
            expect(prepared.every((p) => p.input.workspaceId === 'ws-batch' && p.input.projectNumber === 1)).toBe(true)

            const sdkObj = { content: 'hi', title: 'Should not remap when SDK marked' }
            SDK_PREPROCESSED_ARGS.add(sdkObj)
            expect(healAgentHallucinations(sdkObj)).toBe(sdkObj)
            const sdkSearch = { query: 'hello', q: 'ignored' }
            SDK_PREPROCESSED_ARGS.add(sdkSearch)
            expect(healSearchPayload(sdkSearch)).toBe(sdkSearch)

            expect(() => normalizeGitHistoryInput({ maxCount: 2, max_count: 5 })).toThrow(/Conflicting values/)
            const gitParsed = GitHistoryOptionsSchema.parse(
                normalizeGitHistoryInput({ max_count: '7', sort_by: 'impact' })
            )
            expect(gitParsed.maxCount).toBe(7)
            expect(gitParsed.sortBy).toBe('impact')

            const getEntrySpy = vi.spyOn(db, 'getEntryById')
            const queue: PendingImportBatchUpdate[] = []
            const missRes = tryQueueBatchImportUpdate(
                {
                    filename: '999999.md',
                    body: 'Missing ID becomes create',
                    metadata: { mj_id: 999999, tags: [], workspace_id: 'ws-batch', project_number: 1 },
                },
                db,
                {
                    workspaceId: 'ws-batch',
                    project_number: 1,
                    config: { projectRegistry: { 'ws-batch': { path: dir, project_number: 1 } } },
                },
                undefined,
                { byWorkspace: new Map() },
                queue
            )
            expect(missRes.queued).toBe(false)
            if (!missRes.queued) {
                expect(missRes.validated).toBeDefined()
                expect(missRes.validated?.existing).toBeNull()
            }
            expect(getEntrySpy).toHaveBeenCalledTimes(1)

            const registry = { 'ws-batch': { path: dir, project_number: 1 } }
            const mw = createPropagateContextMiddleware(true, () => ({
                agentHealing: false,
                hasProjectRegistry: true,
                projectRegistry: registry,
            }))
            let capturedCtx: ReturnType<typeof getRequestContext>
            await new Promise<void>((resolve) => {
                const req: unknown = {
                    headers: {},
                    socket: { remoteAddress: '127.0.0.1' },
                }
                const res: unknown = {}
                mw(req as Request, res as Response, () => {
                    capturedCtx = getRequestContext()
                    resolve()
                })
            })
            expect(capturedCtx?.agentHealing).toBe(false)
            expect(capturedCtx?.hasProjectRegistry).toBe(true)
            expect(capturedCtx?.projectRegistry).toBe(registry)
        } finally {
            db.close()
        }
    })

    it('D-H1 & D-M1 & D-M4 & D-M5: async path safety, async git workdir, GitHub REST slice caps & exhaustive cache flags, bounded byte sizing', async () => {
        const root = makeTempDir('mj-p137-d')
        const sub = path.join(root, 'nested')
        fs.mkdirSync(sub, { recursive: true })
        const filePath = path.join(sub, 'note.md')
        fs.writeFileSync(filePath, '# Hello\n', 'utf-8')

        await expect(assertSafeDirectoryPathAsync(sub, [root])).resolves.toBeUndefined()
        await expect(assertSafeChildFileAsync(sub, 'note.md', filePath)).resolves.toBeUndefined()
        await expect(assertSafeFilePathAsync(filePath, [root])).resolves.toBeUndefined()
        await expect(assertSafeFilePathAsync(path.join(root, '..', 'escape.md'), [root])).rejects.toThrow(
            PathTraversalError
        )
        await expect(assertSafeChildFileAsync(sub, 'CON')).rejects.toThrow(PathTraversalError)

        const gitDir = makeTempDir('mj-p137-git')
        fs.mkdirSync(path.join(gitDir, '.git'), { recursive: true })
        const resolvedGitDir = await resolveGitWorkingDirAsync(
            { workspace_id: 'repo-async' },
            { projectRegistry: { 'repo-async': { path: gitDir, project_number: 1 } }, allowedIoRoots: [gitDir] }
        )
        expect(resolvedGitDir).toBe(gitDir)

        const client = new GitHubClient()
        const runs = Array.from({ length: 100 }, (_, i) => ({
            id: i + 1,
            name: `Run ${String(i + 1)}`,
            status: 'completed',
            conclusion: 'success',
            html_url: `https://example.test/runs/${String(i + 1)}`,
            head_branch: 'main',
            head_sha: 'abc123',
            created_at: '2026-12-01T00:00:00Z',
            updated_at: '2026-12-01T00:01:00Z',
        }))
        const listWorkflowRunsForRepo = vi.fn().mockResolvedValue({ data: { workflow_runs: runs } })
        const listComments = vi.fn().mockResolvedValue({
            data: [{ user: { login: 'u' }, body: 'hi', created_at: '2026-12-01T00:00:00Z' }],
        })
        const listMilestones = vi.fn().mockResolvedValue({ data: [] })
        client.octokit = {
            rest: { actions: { listWorkflowRunsForRepo } },
            issues: { listComments, listMilestones },
        } as unknown as NonNullable<GitHubClient['octokit']>

        const repoMgr = new RepositoryManager(client)
        const firstRuns = await repoMgr.getWorkflowRuns('o', 'r', 150)
        expect(firstRuns).toHaveLength(100)
        expect(listWorkflowRunsForRepo).toHaveBeenCalledWith(expect.objectContaining({ per_page: 100 }))

        const smallSlice = await repoMgr.getWorkflowRuns('o', 'r', 25)
        expect(smallSlice).toHaveLength(25)
        expect(listWorkflowRunsForRepo).toHaveBeenCalledTimes(1)

        const overCap = await repoMgr.getWorkflowRuns('o', 'r', 120)
        expect(overCap).toHaveLength(100)
        expect(listWorkflowRunsForRepo).toHaveBeenCalledTimes(1)

        const issuesMgr = new IssuesManager(client)
        await issuesMgr.getIssueComments('o', 'r', 1, 250)
        expect(listComments).toHaveBeenCalledWith(expect.objectContaining({ per_page: 100 }))

        const msMgr = new MilestonesManager(client)
        const msFirst = await msMgr.getMilestones('o', 'r', 'open', 5)
        const msSecond = await msMgr.getMilestones('o', 'r', 'open', 20)
        expect(msFirst).toEqual([])
        expect(msSecond).toEqual([])
        expect(listMilestones).toHaveBeenCalledTimes(1)

        const cyclic: { self?: unknown } = {}
        cyclic.self = cyclic
        expect(() => client.setCache('cyclic-key', cyclic)).not.toThrow()
        expect(client.getCached('cyclic-key')).toBe(cyclic)
    })

    it('exposes bumped AUDIT_PROMPT_REVISION pass137 and Pass 137 guidance', async () => {
        expect(AUDIT_PROMPT_REVISION).toBe('2026-12-05-audit-pass142')
        const def = getPerformanceAuditPromptDefinition()
        const rendered = await Promise.resolve(
            def.handler({ target: 'all' }, { searchByDateRange: () => ({ entries: [] }) } as never)
        )
        const text = typeof rendered === 'string' ? rendered : rendered.messages[0]?.content.text ?? ''
        expect(text).toContain('Prompt revision: 2026-12-05-audit-pass142')
        expect(text).toContain('SDK_PREPROCESSED_ARGS')
        expect(text).toContain('defer full unit/E2E test suites and benchmarks until after the final converged pass')
    })
})
