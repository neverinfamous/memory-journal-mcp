import { describe, it, expect, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as crypto from 'node:crypto'
import * as vm from 'node:vm'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { buildSearchQuery } from '../../src/database/sqlite-adapter/entries/search/fts-query-builder.js'
import { buildCandidateQueries } from '../../src/database/sqlite-adapter/lifecycle-query-builders.js'
import { deepCamelToSnake } from '../../src/handlers/tools/codemode/dispatch-key-normalizer.js'
import { convertKeysToSnakeCase } from '../../src/codemode/api/key-normalizer.js'
import { applyGenericInterceptions } from '../../src/codemode/normalizers/generic-interceptions.js'
import { applyToolHealingArgs, enforceToolInputElementBound } from '../../src/handlers/tools/call-guards.js'
import { getValidatedToolInputMax } from '../../src/utils/tool-input-bounds.js'
import { createSandboxExecutor } from '../../src/codemode/worker/nested-exec-scope.js'
import { healAgentHallucinations } from '../../src/handlers/tools/schemas/hallucination-healer.js'
import { iterAuditUriEntries } from '../../src/audit/audit-batch-scope.js'
import { IssuesManager } from '../../src/github/github-integration/issues.js'
import { GitHubClient } from '../../src/github/github-integration/client.js'
import { extractCachedLimitedSlice } from '../../src/github/github-integration/cache-helpers.js'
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

describe('Pass 136 Performance Audit Remediations', () => {
    it('A-H1 & A-H2 & A-M2 & A-M3: top_ids joins ws_entries/fts_hits, bounds combined tag binds <= 500, and supports selective tag_hits', async () => {
        const dir = makeTempDir('mj-p136-db')
        const db = new DatabaseAdapter(path.join(dir, 'test.db'))
        await db.initialize()
        try {
            const tags = Array.from({ length: 200 }, (_, i) => `tag-pos-${String(i)}`)
            const excludeTags = Array.from({ length: 200 }, (_, i) => `tag-neg-${String(i)}`)
            const builtImp = buildSearchQuery(
                '',
                { workspaceId: 'ws-a', sortBy: 'importance', tags, excludeTags },
                false,
                0,
                false,
                '',
                0
            )
            expect(builtImp.sql).toContain('FROM ws_entries w CROSS JOIN memory_journal e ON e.id = w.id')
            expect(builtImp.params.length).toBeLessThanOrEqual(500)

            const builtFts = buildSearchQuery(
                'performance',
                { workspaceId: 'ws-a', sortBy: 'blended', tags: ['rare-tag'] },
                true,
                0,
                false,
                '',
                0,
                'performance',
                'fts_content',
                ['perfor']
            )
            expect(builtFts.sql).toContain('FROM fts_hits fts CROSS JOIN memory_journal e ON e.id = fts.entry_id')
            expect(builtFts.sql).toContain("mj.content LIKE '%' || ? || '%'")

            const builtSelective = buildSearchQuery(
                '',
                { workspaceId: '*', sortBy: 'timestamp', tags: ['rare-tag'] },
                false,
                0,
                false,
                '',
                0,
                undefined,
                'fts_content',
                undefined,
                undefined,
                true
            )
            expect(builtSelective.sql).toContain('tag_hits AS MATERIALIZED')
            expect(builtSelective.sql).toContain('FROM tag_hits th CROSS JOIN memory_journal e ON e.id = th.entry_id')

            const lifecycle = buildCandidateQueries({
                pruneOlderThanDays: 30,
                archiveOlderThanDays: 60,
                hardDeleteOlderThanDays: 90,
                importanceThreshold: 0.3,
                workspaceId: 'ws-a',
                projectNumber: 5,
            })
            expect(lifecycle.cte).toContain('project_number = ?')
            expect(lifecycle.prune.sql).toContain('FROM seed_entries s CROSS JOIN memory_journal e ON e.id = s.id')

            const created = db.createEntry({
                workspaceId: 'ws-a',
                projectNumber: 5,
                content: 'Selective tag entry',
                tags: ['rare-only', 'second-tag'],
            })
            expect(created.tags).toEqual(['rare-only', 'second-tag'])
            const found = db.searchEntries('', { workspaceId: 'ws-a', tags: ['rare-only'] })
            expect(found.entries.map((e) => e.id)).toEqual([created.id])
        } finally {
            db.close()
        }
    })

    it('B-M1 & B-M2 & B-M3 & C-M1 & C-L3: preserves identity/bounds on canonical nested/non-create payloads & parses context once', async () => {
        const canonicalNested = {
            workspace_id: 'ws-a',
            project_number: 5,
            content: 'Canonical nested entry',
            tags: ['perf', 'audit'],
            anchors: [{ anchor_path: 'src/index.ts', anchor_type: 'file' }],
            relationships: [{ to_entry_id: 2, relationship_type: 'references' }],
        }
        expect(deepCamelToSnake(canonicalNested)).toBe(canonicalNested)

        const snakeResult = convertKeysToSnakeCase({
            workspace_id: 'ws-a',
            content: 'hello',
            tags: ['perf', 'audit'],
        })
        expect(snakeResult['tags']).toBeInstanceOf(Array)

        const execPayload = { code: 'return 1', context: { ok: true }, workspace_id: 'ws-a' }
        const execIntercepted = applyGenericInterceptions('mj_execute_code', [execPayload])
        expect('args' in execIntercepted && execIntercepted.args[0]).toBe(execPayload)

        const guardedArgs = { code: 'return 1', workspace_id: 'ws-a' }
        expect(enforceToolInputElementBound(guardedArgs)).toBeUndefined()
        expect(getValidatedToolInputMax(guardedArgs)).toBeGreaterThan(0)
        const healedDirect = applyToolHealingArgs('mj_execute_code', guardedArgs)
        expect('args' in healedDirect && getValidatedToolInputMax(healedDirect.args)).toBeGreaterThan(0)

        const nonCreateCanonical = {
            entry_ids: [1, 2, 3],
            permanent: true,
            workspace_id: 'ws-a',
            project_number: 5,
        }
        expect(healAgentHallucinations(nonCreateCanonical)).toBe(nonCreateCanonical)

        let parseCount = 0
        const origParse = JSON.parse
        JSON.parse = ((text: string, reviver?: (this: unknown, k: string, v: unknown) => unknown) => {
            if (text.includes('"singleParseCheck"')) parseCount++
            return origParse.call(JSON, text, reviver) as unknown
        }) as typeof JSON.parse
        try {
            const executor = createSandboxExecutor({
                shimMj: {},
                vmContextRef: { current: vm.createContext({}) },
                timeoutMs: 1000,
                readonlyMode: false,
                dryRunMode: false,
                pinnedWorkspaceRaw: 'ws-a',
                pinnedProjectRaw: 5,
                projectRegistryRaw: undefined,
                runIsolatedNestedCode: async () => ({ success: true, result: { ok: true } }),
            })
            const nestedRaw: unknown = await executor({
                code: 'return { ok: true }',
                context: JSON.stringify({ singleParseCheck: true, session_id: 'sess-1' }),
            })
            expect(
                typeof nestedRaw === 'object' &&
                    nestedRaw !== null &&
                    'success' in nestedRaw &&
                    nestedRaw.success
            ).toBe(true)
            expect(parseCount).toBe(1)
        } finally {
            JSON.parse = origParse
        }

        const uriGen = iterAuditUriEntries({ uri: 'memory://recent', other: 'ignored' })
        expect(Array.from(uriGen).map((x) => x.key)).toEqual(['uri'])
    })

    it('D-M3 & D-L1 & Prompts: closeIssue invalidates issue-comments without trailing colon and getIssues respects exhaustive flag', async () => {
        const client = new GitHubClient()
        const mgr = new IssuesManager(client)
        client.setCache('issue-comments:owner:repo:7', [{ id: 1 }])
        client.setCache('issues:owner:repo:open', {
            requestedLimit: 5,
            items: [{ number: 1, title: 'Only Issue', url: 'https://x', state: 'OPEN', milestone: null }],
            exhaustive: false,
        })

        expect(
            extractCachedLimitedSlice(client.getCached('issues:owner:repo:open'), 10, Array.isArray)
        ).toBeNull()
        expect(
            extractCachedLimitedSlice(
                { requestedLimit: 5, items: [{ number: 1 }], exhaustive: true },
                10,
                Array.isArray
            )
        ).toHaveLength(1)

        const octokitStub = {
            issues: {
                update: async () => ({ data: { html_url: 'https://github.com/owner/repo/issues/7' } }),
            },
        }
        Object.defineProperty(client, 'octokit', { value: octokitStub, configurable: true })
        await mgr.closeIssue('owner', 'repo', 7)
        expect(client.getCached('issue-comments:owner:repo:7')).toBeUndefined()

        expect(AUDIT_PROMPT_REVISION).toBe('2026-12-05-audit-pass145')
        const promptDir = makeTempDir('mj-p136-prompt')
        const promptDb = new DatabaseAdapter(path.join(promptDir, 'prompt.db'), {
            projectRegistry: {},
        })
        await promptDb.initialize()
        try {
            const rendered = await Promise.resolve(
                getPerformanceAuditPromptDefinition().handler({ target: 'src/' }, promptDb)
            )
            const text = rendered.messages[0]?.content.text ?? ''
            expect(text).toContain('usage_count < 256')
            expect(text).toContain('exhaustive')
        } finally {
            promptDb.close()
        }
    })
})
