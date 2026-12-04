import { describe, it, expect, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import BetterSqlite3 from 'better-sqlite3'
import { Client } from '@modelcontextprotocol/client'
import { InMemoryTransport } from '@modelcontextprotocol/server'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { MigrationManager } from '../../src/database/migrations/migration-manager.js'
import { queryEntriesSharingAnchors } from '../../src/database/sqlite-adapter/graph-pivots.js'
import { bucketInParams } from '../../src/database/sqlite-adapter/row-helpers.js'
import { healCodeModeScript } from '../../src/handlers/tools/codemode/code-healer.js'
import { buildApiProxy } from '../../src/codemode/worker-api-proxy.js'
import { stripCommentsAndStrings } from '../../src/codemode/security-stripper.js'
import { synthesizeNaturalLanguageOrEntryPayload } from '../../src/handlers/tools/codemode/natural-language-synthesizer.js'
import { isSyntacticallyValidJs } from '../../src/codemode/worker/nested-exec-payload.js'
import { embedTextsSequentiallySettled } from '../../src/vector/vector-search-manager/candidate-search.js'
import {
    ALREADY_HEALED_ARGS,
    ALREADY_HEALED_REQUESTS,
} from '../../src/server/mcp-server/tool-registration/healed-args-marker.js'
import { createServerInstance } from '../../src/server/mcp-server/tool-registration/register-tools.js'
import { ConfigManager } from '../../src/utils/config-manager.js'
import { ServerRuntime } from '../../src/utils/maintenance-lock.js'
import { DEFAULT_BRIEFING_CONFIG } from '../../src/handlers/resources/shared.js'
import { exceedsMaxToolInputElements } from '../../src/utils/tool-input-bounds.js'
import {
    getSerializedPayloadJson,
    injectTokenEstimate,
} from '../../src/observability/token-estimator.js'
import { getTeamMemberTools } from '../../src/handlers/tools/team/member-tools.js'
import { getDiagnosticTools } from '../../src/handlers/tools/core/diagnostic-tools.js'
import { enrichCommits } from '../../src/github/commit-references/enricher.js'
import { IssuesManager } from '../../src/github/github-integration/issues.js'
import { PullRequestsManager } from '../../src/github/github-integration/pull-requests.js'
import { MilestonesManager } from '../../src/github/github-integration/milestones.js'
import type { GitHubClient } from '../../src/github/github-integration/client.js'
import { AUDIT_PROMPT_REVISION } from '../../src/handlers/prompts/adversarial-audit-factory.js'
import { getPerformanceAuditPromptDefinition } from '../../src/handlers/prompts/adversarial-performance.js'
import type { IDatabaseAdapter } from '../../src/database/core/interfaces.js'
import type { ToolContext, ToolRegistration } from '../../src/types/index.js'
import type { VectorSearchManager } from '../../src/vector/vector-search-manager/index.js'
import type { GitHubIntegration } from '../../src/github/github-integration/index.js'

describe('Pass 98 Adversarial Performance Remediations', () => {
    it('A-M1, A-H1, A-H2, A-M2, A-L1: Migration 025 drops workspace index, anchors lock join order, and search scopes importance CTE', async () => {
        const memDb = new BetterSqlite3(':memory:')
        MigrationManager.runMigrations(memDb, false)
        const indexes = (
            memDb.prepare(`SELECT name FROM sqlite_master WHERE type = 'index'`).all() as { name: string }[]
        ).map((r) => r.name)
        expect(indexes).not.toContain('idx_memory_journal_workspace')
        expect(indexes).toContain('idx_memory_journal_ws_recent')
        expect(indexes).toContain('idx_memory_journal_ws_proj_recent')
        memDb.close()

        const tmpDb = path.join(os.tmpdir(), `mj-pass98-sql-${crypto.randomUUID()}.db`)
        const adapter = new DatabaseAdapter(tmpDb, { projectRegistry: {} })
        try {
            await adapter.initialize()
            const e1 = adapter.createEntry({
                entryType: 'technical_note',
                content: 'Alpha sqlite FTS blended optimization',
                workspaceId: 'ws-p98',
                projectNumber: 1,
                impactScore: 0.9,
                anchors: [{ anchorPath: 'src/a.ts', anchorType: 'file' }],
            })
            const e2 = adapter.createEntry({
                entryType: 'technical_note',
                content: 'Beta sqlite FTS blended optimization',
                workspaceId: 'ws-p98',
                projectNumber: 2,
                impactScore: 0.4,
                anchors: [{ anchorPath: 'src/a.ts', anchorType: 'file' }],
            })

            const ftsBlended = adapter.searchEntries('sqlite', {
                workspaceId: 'ws-p98',
                projectNumber: 1,
                sortBy: 'blended',
                limit: 5,
            })
            expect(ftsBlended.entries.map((e) => e.id)).toEqual([e1.id])

            const nonFtsImp = adapter.searchEntries('', {
                workspaceId: 'ws-p98',
                projectNumber: 2,
                sortBy: 'importance',
                limit: 5,
            })
            expect(nonFtsImp.entries.map((e) => e.id)).toEqual([e2.id])

            const nativeDb = adapter.connection.getNativeDb()
            const shared = queryEntriesSharingAnchors(
                nativeDb,
                e1.id,
                '2020-01-01T00:00:00.000Z',
                5,
                'ws-p98'
            )
            expect(shared.map((r) => r.entryId)).toEqual([e2.id])

            const planDetails = nativeDb
                .prepare<unknown[], { detail: string }>(
                    `EXPLAIN QUERY PLAN
                     WITH top_ids AS MATERIALIZED (
                         SELECT m.id AS entry_id, COUNT(DISTINCT other.anchor_path) AS shared
                         FROM entry_anchors mine
                         CROSS JOIN memory_journal me ON me.id = mine.entry_id AND me.deleted_at IS NULL AND me.workspace_id = ?
                         CROSS JOIN entry_anchors other ON other.anchor_path = mine.anchor_path AND other.entry_id != mine.entry_id
                         CROSS JOIN memory_journal m ON m.id = other.entry_id AND m.deleted_at IS NULL AND m.workspace_id = ?
                         WHERE mine.entry_id = ? AND m.timestamp >= ? AND julianday(m.timestamp) >= julianday(?)
                         GROUP BY m.id ORDER BY shared DESC, m.id DESC LIMIT ?
                     )
                     SELECT top.entry_id, m.entry_type, m.content, top.shared
                     FROM top_ids top CROSS JOIN memory_journal m ON m.id = top.entry_id`
                )
                .all('ws-p98', 'ws-p98', e1.id, '2020-01-01', '2020-01-01T00:00:00.000Z', 5)
                .map((r) => r.detail)
            expect(planDetails.join(' ')).toMatch(/SEARCH mine USING (?:COVERING )?INDEX/)
            expect(planDetails.join(' ')).not.toContain('idx_memory_journal_workspace')

            const chunks = bucketInParams([10, 20, 30])
            expect(chunks).toHaveLength(1)
            expect(chunks[0]?.params).toEqual([10, 20, 30, 30])
        } finally {
            adapter.close()
            for (const s of ['', '-wal', '-shm']) fs.rmSync(tmpDb + s, { force: true })
        }
    })

    it('B-M1, B-M2, B-L1-L4: fast-path healer, cached worker proxy meta, ASCII stripper, explicit code short-circuit, LRU syntax probe, iterative embeddings', async () => {
        expect(healCodeModeScript('const x = await mj.core.getRecentEntries({ limit: 5 });\nreturn x;')).toBe(
            'const x = await mj.core.getRecentEntries({ limit: 5 });\nreturn x;\n'
        )
        expect(healCodeModeScript('const y = tools.core.getRecentEntries();')).toContain('mj.core.getRecentEntries')

        const methods = Object.freeze({ core: Object.freeze(['get_recent_entries']) })
        const rpc = vi.fn(async () => ({ success: true }))
        const apiA = buildApiProxy(rpc, methods)
        const apiB = buildApiProxy(rpc, methods)
        expect(Reflect.ownKeys(apiA['core'] as object)).toEqual(Reflect.ownKeys(apiB['core'] as object))

        const stripped = stripCommentsAndStrings('const a = 1; // comment\nconst b = "str";')
        expect(stripped).toContain('const a = 1;')
        expect(stripped).not.toContain('comment')

        const explicit = synthesizeNaturalLanguageOrEntryPayload(
            'await mj.core.createEntry({ content: "hi" })',
            { code: 'await mj.core.createEntry({ content: "hi" })' },
            { code: 'await mj.core.createEntry({ content: "hi" })' }
        )
        expect(explicit).toBe('await mj.core.createEntry({ content: "hi" })')

        expect(isSyntacticallyValidJs('const a = 1 + 2')).toBe(true)
        expect(isSyntacticallyValidJs('const a = 1 + 2')).toBe(true)
        expect(isSyntacticallyValidJs('Note: plain prose without parens')).toBe(false)

        const settled = await embedTextsSequentiallySettled(['ok', 'fail'], 0, async (txt) => {
            if (txt === 'fail') throw new Error('boom')
            return new Float32Array([1, 2])
        })
        expect(settled[0]?.status).toBe('fulfilled')
        expect(settled[1]?.status).toBe('rejected')
    })

    it('C-M1, C-M2, C-L3: bridges ALREADY_HEALED_ARGS across SDK Zod clone, scans expando arrays backwards, and forwards serializedPayloadCache', async () => {
        const dense = Array.from({ length: 100 }, (_, i) => i)
        expect(exceedsMaxToolInputElements(dense, 100)).toBe(true)
        expect(exceedsMaxToolInputElements(dense, 101)).toBe(false)
        const withExpando = Object.assign(['a', 'b'], { extra: { nested: 1 } })
        expect(exceedsMaxToolInputElements(withExpando, 5)).toBe(true)
        expect(exceedsMaxToolInputElements(withExpando, 6)).toBe(false)

        const prePayload = { ok: true, _meta: { tokenEstimate: 12 } }
        const preJson = getSerializedPayloadJson(prePayload)
        const enriched = injectTokenEstimate(prePayload) as Record<string, unknown>
        expect(getSerializedPayloadJson(enriched)).toBe(preJson)

        const tmpDb = path.join(os.tmpdir(), `mj-pass98-srv-${crypto.randomUUID()}.db`)
        const adapter = new DatabaseAdapter(tmpDb, { projectRegistry: {} })
        await adapter.initialize()
        const runtime = new ServerRuntime()
        const configManager = new ConfigManager({
            rawToolFilter: undefined,
            toolFilterConfig: null,
            briefingConfig: DEFAULT_BRIEFING_CONFIG,
        })
        const diagInputSchema = getDiagnosticTools({} as ToolContext)[0]?.inputSchema
        if (diagInputSchema === undefined) throw new Error('Expected test_simple inputSchema')
        const toolDef: ToolRegistration = {
            name: 'test_simple',
            title: 'Test Simple',
            description: 'Test',
            group: 'core',
            inputSchema: diagInputSchema,
            annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
            handler: () => ({ success: true, message: 'ok' }),
        }
        const addSpy = vi.spyOn(ALREADY_HEALED_ARGS, 'add')
        const reqAddSpy = vi.spyOn(ALREADY_HEALED_REQUESTS, 'add')
        const server = createServerInstance(
            {
                db: adapter,
                vectorManager: undefined as unknown as VectorSearchManager,
                github: undefined as unknown as GitHubIntegration,
                configManager,
                runtime,
                allowedIoRoots: [],
            },
            { transport: 'stdio', dbPath: tmpDb },
            [],
            [],
            [toolDef],
            new Set(['test_simple']),
            { briefingConfig: DEFAULT_BRIEFING_CONFIG, runtime }
        )
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
        const client = new Client({ name: 'pass98-client', version: '1.0.0' })
        try {
            await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
            const res = await client.callTool({ name: 'test_simple', arguments: { message: 'hello' } })
            expect(res.isError).not.toBe(true)
            expect(reqAddSpy).toHaveBeenCalledTimes(1)
            expect(addSpy).toHaveBeenCalledTimes(2)
            const clonedToolArgs = addSpy.mock.calls[1]?.[0]
            expect(clonedToolArgs).toBeDefined()
            if (clonedToolArgs !== undefined) {
                expect(ALREADY_HEALED_ARGS.has(clonedToolArgs)).toBe(true)
            }
        } finally {
            addSpy.mockRestore()
            reqAddSpy.mockRestore()
            await Promise.all([client.close(), server.close()])
            adapter.close()
            for (const s of ['', '-wal', '-shm']) fs.rmSync(tmpDb + s, { force: true })
        }
    })

    it('D-M1, D-M2, D-M3, D-L1 & AP1-AP5: hoisted team/diagnostic schemas, repo-level git short-circuit, negative GitHub cache, Pass 98 prompts', async () => {
        const ctx = {} as ToolContext
        const teamA = getTeamMemberTools(ctx)
        const teamB = getTeamMemberTools(ctx)
        for (let i = 0; i < teamA.length; i++) {
            expect(teamA[i]?.outputSchema).toBe(teamB[i]?.outputSchema)
        }
        const diagA = getDiagnosticTools(ctx)
        const diagB = getDiagnosticTools(ctx)
        expect(diagA[1]?.inputSchema).toBe(diagB[1]?.inputSchema)
        expect(diagA[2]?.inputSchema).toBe(diagB[2]?.inputSchema)

        const nonRepoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mj-pass98-nongit-'))
        try {
            const out = await enrichCommits(nonRepoDir, [
                '1111111111111111111111111111111111111111',
                '2222222222222222222222222222222222222222',
            ])
            expect(out).toEqual([])
        } finally {
            fs.rmSync(nonRepoDir, { recursive: true, force: true })
        }

        const cache = new Map<string, unknown>()
        const issueGet = vi.fn(async ({ issue_number }: { issue_number: number }) =>
            issue_number === 99
                ? { data: { number: 99, pull_request: { url: 'https://example.test/pr/99' } } }
                : Promise.reject(Object.assign(new Error('Not Found'), { status: 404 }))
        )
        const pullGet = vi.fn(async () =>
            Promise.reject(Object.assign(new Error('Not Found'), { status: 404 }))
        )
        const milestoneGet = vi.fn(async () =>
            Promise.reject(Object.assign(new Error('Not Found'), { status: 404 }))
        )
        const mockClient = {
            octokit: {
                issues: { get: issueGet, getMilestone: milestoneGet },
                pulls: { get: pullGet },
            },
            getCached: (k: string) => (cache.has(k) ? cache.get(k) : undefined),
            setCache: (k: string, v: unknown) => {
                cache.set(k, v)
            },
        } as unknown as GitHubClient

        const issuesMgr = new IssuesManager(mockClient)
        const prsMgr = new PullRequestsManager(mockClient)
        const msMgr = new MilestonesManager(mockClient)
        expect(await issuesMgr.getIssue('o', 'r', 99)).toBeNull()
        expect(await issuesMgr.getIssue('o', 'r', 99)).toBeNull()
        expect(await issuesMgr.getIssue('o', 'r', 404)).toBeNull()
        expect(await issuesMgr.getIssue('o', 'r', 404)).toBeNull()
        expect(issueGet).toHaveBeenCalledTimes(2)

        expect(await prsMgr.getPullRequest('o', 'r', 404)).toBeNull()
        expect(await prsMgr.getPullRequest('o', 'r', 404)).toBeNull()
        expect(pullGet).toHaveBeenCalledTimes(1)

        expect(await msMgr.getMilestone('o', 'r', 404)).toBeNull()
        expect(await msMgr.getMilestone('o', 'r', 404)).toBeNull()
        expect(milestoneGet).toHaveBeenCalledTimes(1)

        expect(AUDIT_PROMPT_REVISION).toBe('2026-12-04-audit-pass125')
        const promptText =
            getPerformanceAuditPromptDefinition().handler(
                { target: 'memory-journal-mcp' },
                { searchByDateRange: () => ({ entries: [] }) } as unknown as IDatabaseAdapter
            ).messages[0]?.content.text ?? ''
        expect(promptText).toContain('top_ids AS MATERIALIZED')
        expect(promptText).toContain('parseResult.data')
        expect(promptText).toContain('isCached*OrNull')
    })
})
