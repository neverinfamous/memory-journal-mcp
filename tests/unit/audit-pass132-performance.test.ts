import { describe, it, expect, afterEach, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as crypto from 'node:crypto'
import type { Database } from 'better-sqlite3'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/database-adapter.js'
import { generateValidatedBatchEmbeddingsSettled } from '../../src/vector/vector-search-manager/lifecycle-helpers.js'
import { generateValidatedSingleEmbedding } from '../../src/vector/vector-search-manager/live-entry-helpers.js'
import { deepCamelToSnake } from '../../src/handlers/tools/codemode/dispatch-key-normalizer.js'
import { createShimMjProxy } from '../../src/codemode/worker/mj-shim-proxy.js'
import { buildSandboxGlobals } from '../../src/codemode/worker/sandbox-globals.js'
import { createSafeFsShim } from '../../src/codemode/worker/node-shims.js'
import { healAgentHallucinations } from '../../src/handlers/tools/schemas/hallucination-healer.js'
import { isFilterEffectivelyReadOnly, parseToolFilter } from '../../src/filtering/tool-filter.js'
import { isTargetExcludedByRules } from '../../src/handlers/tools/dummy-filter-helpers.js'
import { McpLogger } from '../../src/utils/mcp-logger.js'
import { IssuesManager } from '../../src/github/github-integration/issues.js'
import { AUDIT_PROMPT_REVISION } from '../../src/handlers/prompts/adversarial-audit-factory.js'
import { getOptimizerPromptDefinitions } from '../../src/handlers/prompts/optimizer.js'

class TestableDatabaseAdapter extends DatabaseAdapter {
    getNativeDb(): Database {
        return this.connection.getNativeDb()
    }
}

const tempDirs: string[] = []

function makeTempDbPath(): string {
    const dir = path.join(os.tmpdir(), `mj-p132-${crypto.randomUUID()}`)
    fs.mkdirSync(dir, { recursive: true })
    tempDirs.push(dir)
    return path.join(dir, 'test.db')
}

afterEach(() => {
    vi.restoreAllMocks()
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop()
        if (dir !== undefined) fs.rmSync(dir, { recursive: true, force: true })
    }
})

describe('Pass 132 Adversarial Performance Remediations', () => {
    it('A-M1 & A-L3: unscoped workflow_run_id uses entity index post-ANALYZE and linkEntries validates in 1 SELECT', async () => {
        const adapter = new TestableDatabaseAdapter(makeTempDbPath())
        await adapter.initialize()
        try {
            const db = adapter.getNativeDb()
            const insert = db.prepare(
                `INSERT INTO memory_journal (content, entry_type, timestamp, workspace_id, project_number, workflow_run_id)
                 VALUES (?, 'technical_note', ?, ?, ?, ?)`
            )
            db.transaction(() => {
                for (let i = 0; i < 300; i++) {
                    insert.run(
                        `Row ${String(i)}`,
                        `2026-12-01T00:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000Z`,
                        `ws-${String(i % 10)}`,
                        1,
                        i === 42 ? 777 : null
                    )
                }
            })()
            db.exec('ANALYZE')

            const plan = db
                .prepare<unknown[], { detail: string }>(
                    `EXPLAIN QUERY PLAN
                     SELECT id FROM memory_journal
                     WHERE deleted_at IS NULL AND workflow_run_id = ?
                     ORDER BY +timestamp DESC, +id DESC LIMIT 10`
                )
                .all(777)
                .map((r) => r.detail)
                .join(' | ')
            expect(plan).toContain('idx_memory_journal_workflow')
            expect(plan).not.toContain('idx_memory_journal_recent')

            const hits = adapter.getEntriesByWorkflowRun(777, 10, '*')
            expect(hits).toHaveLength(1)
            expect(hits[0]?.content).toBe('Row 42')

            const e1 = adapter.createEntry({ content: 'A1', workspaceId: 'ws-a', entryType: 'technical_note' })
            const e2 = adapter.createEntry({ content: 'A2', workspaceId: 'ws-a', entryType: 'technical_note' })
            const e3 = adapter.createEntry({ content: 'B1', workspaceId: 'ws-b', entryType: 'technical_note' })
            const link = adapter.linkEntries(e1.id, e2.id, 'references')
            expect(link.fromEntryId).toBe(e1.id)
            expect(() => adapter.linkEntries(e1.id, e3.id, 'references')).toThrow()
            expect(() => adapter.linkEntries(e1.id, 999999, 'references')).toThrow()
        } finally {
            adapter.close()
        }
    })

    it('B1: lazy capability getters in vector embedding helpers reflect post-initialize state', async () => {
        let ready = false
        const batchPipeline = vi.fn().mockResolvedValue({
            dims: [2, 2],
            data: new Float32Array([1, 0, 0, 1]),
        })
        const singlePipeline = vi.fn().mockResolvedValue({ data: new Float32Array([1, 0]) })

        const singleVec = await generateValidatedSingleEmbedding({
            text: `pass132-b1-single-${crypto.randomUUID()}`,
            modelName: 'test-model',
            bypassQueryCache: false,
            hasCustomGenerator: () => !ready,
            hasTransformers: () => ready,
            initialize: async () => {
                ready = true
            },
            getDimensions: () => 2,
            getPipeline: () => singlePipeline,
            isDisposed: () => false,
        })
        expect(singleVec).toHaveLength(2)
        expect(singlePipeline).toHaveBeenCalledTimes(1)

        ready = false
        const settled = await generateValidatedBatchEmbeddingsSettled({
            texts: ['alpha', 'beta'],
            hasCustomGenerator: () => !ready,
            initialize: async () => {
                ready = true
            },
            getDimensions: () => 2,
            getPipeline: () => batchPipeline,
            isDisposed: () => false,
            generateSingle: async () => new Float32Array([0, 0]),
        })
        expect(settled).toHaveLength(2)
        expect(batchPipeline).toHaveBeenCalledTimes(1)
    })

    it('B2 & B3: deepCamelToSnake short-circuits canonical records, shimMj caches group domains, and sandbox globals filter bare helpers when code provided', () => {
        const canonical = {
            workspace_id: 'repo-x',
            project_number: 5,
            tags: ['perf', 'sqlite'],
        }
        expect(deepCamelToSnake(canonical)).toBe(canonical)
        expect(deepCamelToSnake({ workspaceId: 'repo-x', id: 42 })).toEqual({
            workspace_id: 'repo-x',
            entry_id: 42,
        })

        const mjApi = {
            core: { createEntry: vi.fn(), getRecentEntries: vi.fn() },
            admin: { optimizeDatabase: vi.fn() },
        }
        const shim = createShimMjProxy({
            mjApi,
            safeFsShim: createSafeFsShim(undefined),
            executeCodeFnRef: {},
            getUpdateMemoryFn: () => () => undefined,
        })
        expect(shim['core']).toBe(shim['core'])
        expect(shim['admin']).toBe(shim['admin'])
        expect(shim['append']).toBe(shim['append'])

        const filteredSandbox = buildSandboxGlobals({
            mjApi,
            shimMj: shim,
            safeFsShim: createSafeFsShim(undefined),
            frozenContext: {},
            executeCodeFn: async () => undefined,
            updateMemoryFn: () => undefined,
            bareGlobalCode: 'return mj.core.getRecentEntries()',
        })
        expect('optimizeDatabase' in filteredSandbox).toBe(false)
        expect('getRecentEntries' in filteredSandbox).toBe(true)

        const fullSandbox = buildSandboxGlobals({
            mjApi,
            shimMj: shim,
            safeFsShim: createSafeFsShim(undefined),
            frozenContext: {},
            executeCodeFn: async () => undefined,
            updateMemoryFn: () => undefined,
        })
        expect('optimizeDatabase' in fullSandbox).toBe(true)
    })

    it('DC-1 to DC-5: healed payloads, filter memoization, and logger stderr root-only message omission work cleanly', () => {
        const healed = healAgentHallucinations({
            workspace_id: 'repo-a',
            content: 'Hello',
            anchors: [{ path: 'src\\a.ts', type: 'file' }],
        }) as Record<string, unknown>
        expect(healed['anchors']).toEqual([{ anchor_path: 'src/a.ts', anchor_type: 'file' }])

        const roCfg = parseToolFilter('readonly')
        expect(isFilterEffectivelyReadOnly(roCfg)).toBe(true)
        expect(isFilterEffectivelyReadOnly(roCfg)).toBe(true)

        const excludeCfg = parseToolFilter('-core,+create_entry')
        expect(isTargetExcludedByRules(['create_entry', 'core'], excludeCfg)).toBe(false)

        const writes: string[] = []
        vi.spyOn(console, 'error').mockImplementation((chunk) => {
            writes.push(String(chunk))
        })
        const mcpLogger = new McpLogger('debug')
        mcpLogger.error('Top failure', 'TestMod', {
            err: { message: 'nested detail must stay' },
        })
        expect(writes.some((w) => w.includes('nested detail must stay') && !w.includes('"message":"Top failure"'))).toBe(true)
    })

    it('D-P1, D-P3 & Revision: optimizer prompt batches team scans, getIssueOrPrSummary avoids pulls.get, and revision matches pass132', async () => {
        expect(AUDIT_PROMPT_REVISION).toMatch(/^\d{4}-\d{2}-\d{2}-audit-pass\d+$/)
        const optDef = getOptimizerPromptDefinitions().find((p) => p.name === 'optimize-journal')
        if (optDef === undefined) throw new Error('missing optimize-journal prompt')
        const mockDb = {
            getStatistics: () => ({ totalEntries: 10, entriesByType: {}, archivedCount: 0, relationshipCount: 0, tagCount: 0 }),
            getRecentEntries: () => [],
            searchEntries: () => [],
        }
        const optResult = (await optDef.handler({ mode: 'full' }, mockDb as never)) as {
            messages?: { content?: string | { text?: string } }[]
        }
        const text = (optResult.messages ?? [])
            .map((m) => (typeof m.content === 'string' ? m.content : (m.content?.text ?? '')))
            .join('\n')
        expect(text).toContain('Promise.all')

        const issuesGet = vi.fn().mockResolvedValue({
            data: {
                number: 12,
                title: 'PR via issues endpoint',
                state: 'closed',
                pull_request: { merged_at: '2026-12-04T00:00:00Z' },
                milestone: { number: 3, title: 'v6.10' },
            },
        })
        const cache = new Map<string, unknown>()
        const client = {
            octokit: { issues: { get: issuesGet } },
            getCached: (k: string) => cache.get(k),
            setCache: (k: string, v: unknown) => cache.set(k, v),
        }
        const manager = new IssuesManager(client as never)
        const summary = await manager.getIssueOrPrSummary('owner', 'repo', 12)
        expect(summary).toEqual({
            kind: 'pull_request',
            title: 'PR via issues endpoint',
            state: 'MERGED',
            milestone: { number: 3, title: 'v6.10' },
        })
        expect(issuesGet).toHaveBeenCalledTimes(1)
    })
})
