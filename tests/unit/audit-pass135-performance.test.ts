import { describe, it, expect, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as crypto from 'node:crypto'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { buildSearchQuery } from '../../src/database/sqlite-adapter/entries/search/fts-query-builder.js'
import { parseFrontmatter } from '../../src/markdown/frontmatter.js'
import { convertKeysToSnakeCase } from '../../src/codemode/api/key-normalizer.js'
import { readProjectRegistryPayload } from '../../src/codemode/worker/registry-state.js'
import { runAddSingleVectorEntry } from '../../src/vector/vector-search-manager/lifecycle-helpers.js'
import { createSchemaProxy, createProjectsProxy } from '../../src/codemode/proxy-namespaces.js'
import { LAZY_GROUP_METHOD_NAMES } from '../../src/codemode/proxy-helpers.js'
import { stripCommentsAndStrings } from '../../src/codemode/security-stripper.js'
import { preprocessBatchCreateEntries } from '../../src/handlers/tools/admin/schemas/batch-preprocessors.js'
import { healAgentHallucinations } from '../../src/handlers/tools/schemas/hallucination-healer.js'
import { sanitizeAuthor } from '../../src/utils/security-utils.js'
import { omitNonStrictCrossProjectKeys } from '../../src/handlers/tools/analytics.js'
import { MetricsAccumulator } from '../../src/observability/metrics.js'
import { formatPrometheusMetrics } from '../../src/observability/prometheus-formatter.js'
import { clearRepoMapCache, generateRepoMapMarkdown } from '../../src/handlers/resources/repo-map/index.js'
import { getToolsCatalogResourceDefinitions } from '../../src/handlers/resources/tools-catalog.js'
import { IssuesManager } from '../../src/github/github-integration/issues.js'
import type { GitHubClient } from '../../src/github/github-integration/client.js'
import { AUDIT_PROMPT_REVISION } from '../../src/handlers/prompts/adversarial-audit-factory.js'
import { getPerformanceAuditPromptDefinition } from '../../src/handlers/prompts/adversarial-performance.js'

const tempPaths: string[] = []

afterEach(() => {
    clearRepoMapCache()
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

describe('Pass 135 Performance Audit Remediations', () => {
    it('A-H1 & A-M1: seeds ws_entries with anchor_hits/tags and covers unscoped workflow/significant digests via Migration 033', async () => {
        const dir = makeTempDir('mj-p135-db')
        const dbPath = path.join(dir, 'test.db')
        const db = new DatabaseAdapter(dbPath)
        await db.initialize()

        try {
            const builtAnchor = buildSearchQuery(
                '',
                { sortBy: 'importance', anchorPath: 'src/index.ts', tags: ['perf'] },
                false,
                0,
                false,
                '',
                0
            )
            expect(builtAnchor.sql).toContain('id IN (SELECT entry_id FROM anchor_hits)')
            expect(builtAnchor.sql).toContain('id IN (SELECT et.entry_id FROM tags t JOIN entry_tags et')

            db.executeInTransaction(() => {
                for (let i = 0; i < 40; i++) {
                    db.createEntry({
                        workspaceId: i % 2 === 0 ? 'ws-a' : 'ws-b',
                        projectNumber: 1,
                        content: `Entry ${String(i)}`,
                        entryType: 'project_decision',
                        tags: i % 3 === 0 ? ['perf'] : ['other'],
                        anchors: i === 5 ? [{ anchorPath: 'src/index.ts', anchorType: 'file' }] : undefined,
                        ...(i === 10 ? { workflowRunId: 9001, workflowName: 'ci', workflowStatus: 'completed' } : {}),
                        ...(i === 15 ? { significanceType: 'architecture' } : {}),
                    })
                }
            })

            const nativeDb = (
                db as unknown as {
                    connection: { getNativeDb: () => { exec: (sql: string) => void; prepare: (sql: string) => { all: (...p: unknown[]) => { detail: string }[] } } }
                }
            ).connection.getNativeDb()
            nativeDb.exec('ANALYZE')

            const wfPlan = nativeDb
                .prepare(
                    `EXPLAIN QUERY PLAN SELECT id FROM memory_journal WHERE workflow_run_id IS NOT NULL AND deleted_at IS NULL ORDER BY timestamp DESC, id DESC LIMIT 5`
                )
                .all()
                .map((r) => r.detail)
                .join(' ')
            expect(wfPlan).toContain('idx_memory_journal_workflow_recent')

            const sigPlan = nativeDb
                .prepare(
                    `EXPLAIN QUERY PLAN SELECT id FROM memory_journal WHERE significance_type IS NOT NULL AND deleted_at IS NULL ORDER BY timestamp DESC, id DESC LIMIT 5`
                )
                .all()
                .map((r) => r.detail)
                .join(' ')
            expect(sigPlan).toContain('idx_memory_journal_significant_recent')

            const facets = db.getSearchFacets('', { anchorPath: 'src/index.ts', tags: ['perf'] })
            expect(Array.isArray(facets.tags)).toBe(true)
        } finally {
            db.close()
        }
    })

    it('A-L2: fails fast on frontmatter exceeding 100KB without scanning arbitrarily large trailing bodies', () => {
        const oversizedHeader = `---\n${'{"k":"'.padEnd(205_000, 'a')}\n`
        expect(() => parseFrontmatter(oversizedHeader)).toThrow(/100KB/)
    })

    it('B-M2..B-L4: preserves canonical identity, memoizes registry, skips disposed vector init, and strips comments lazily', async () => {
        const cleanInput = {
            content: 'Canonical decision',
            entry_type: 'project_decision',
            workspace_id: 'repo-a',
            project_number: 5,
            tags: ['perf'],
        }
        expect(convertKeysToSnakeCase(cleanInput, 'create_entry')).toBe(cleanInput)

        const rawReg = Object.freeze({
            alpha: Object.freeze({ path: 'C:/tmp/alpha', project_number: 2 }),
        })
        const r1 = readProjectRegistryPayload(rawReg)
        const r2 = readProjectRegistryPayload(rawReg)
        expect(r1).toBe(r2)
        const mutableReg = { alpha: { path: 'C:/tmp/alpha', project_number: 2 } }
        expect(readProjectRegistryPayload(mutableReg)).not.toBe(
            readProjectRegistryPayload(mutableReg)
        )

        let initCalled = false
        await runAddSingleVectorEntry({
            entry: {
                id: 1,
                entryType: 'technical_note',
                content: 'x',
                timestamp: new Date().toISOString(),
                isPersonal: true,
                significanceType: null,
                autoContext: null,
                deletedAt: null,
                isArchived: false,
                tags: [],
                version: 1,
            },
            dbAdapter: null,
            pendingRemovedIds: new Set(),
            isDisposed: () => true,
            initialize: async () => {
                initCalled = true
            },
            generateEmbedding: async () => new Float32Array(384),
        })
        expect(initCalled).toBe(false)

        const schemaProxy = createSchemaProxy(async () => ({}))
        const projectsProxy = createProjectsProxy({ admin: ['list_projects'] }, async () => ({}))
        expect(Array.isArray(Reflect.get(schemaProxy, LAZY_GROUP_METHOD_NAMES))).toBe(true)
        expect(Array.isArray(Reflect.get(projectsProxy, LAZY_GROUP_METHOD_NAMES))).toBe(true)

        const src = 'const a = "hello"; /* block */ const b = a + 1;'
        expect(stripCommentsAndStrings(src)).not.toContain('hello')
        expect(stripCommentsAndStrings('const x = y + 1;')).toBe('const x = y + 1;')
    })

    it('C-M1..C-L7: preserves canonical batch/healer identity, sanitizes authors, and formats metrics cleanly', () => {
        const batch = {
            entries: [
                { content: 'Item 1', workspace_id: 'ws', project_number: 1 },
                { content: 'Item 2', workspace_id: 'ws', project_number: 1 },
            ],
        }
        expect(preprocessBatchCreateEntries(batch)).toBe(batch)

        const agentPayload = {
            content: 'Architecture choice',
            entry_type: 'project_decision',
            workspace_id: 'ws',
            project_number: 1,
            project_owner: 'neverinfamous',
            is_archived: false,
            author: 'alice',
            auto_context: JSON.stringify({ commits: ['abcdef1'] }),
            anchors: [{ anchor_path: 'src/index.ts', anchor_type: 'file', status: 'valid' }],
            relationships: [{ to_entry_id: 2, relationship_type: 'implements' }],
        }
        expect(healAgentHallucinations(agentPayload)).toBe(agentPayload)

        expect(omitNonStrictCrossProjectKeys({ workspace_id: 'ws' })).toEqual({ workspace_id: 'ws' })
        expect(sanitizeAuthor('Alice Smith')).toBe('Alice Smith')
        expect(sanitizeAuthor('Bad\u0007Name')).toBe('BadName')

        const metrics = new MetricsAccumulator()
        metrics.record({
            toolName: 'create_entry',
            durationMs: 12,
            inputTokens: 50,
            outputTokens: 20,
            isError: false,
        })
        const prom = formatPrometheusMetrics(metrics)
        expect(prom).toContain('mcp_tool_calls_by_name_total{tool="create_entry"} 1')
    })

    it('D-M1..D-M4 & Pass 135 Prompt: scans repo-map iteratively, slices GitHub list caches, and bumps revision', async () => {
        const repoDir = makeTempDir('mj-p135-repomap')
        fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true })
        fs.writeFileSync(path.join(repoDir, 'src', 'app.ts'), '// app entry\nexport const x = 1\n', 'utf8')
        const md = await generateRepoMapMarkdown({
            workspaceId: 'p135-repo',
            repoPath: repoDir,
            options: { subpath: undefined, depth: 2, maxEntries: 50, includeGit: false, includeAnchors: false },
            anchors: null,
        })
        expect(md).toContain('src/')
        expect(md).toContain('app.ts')

        const defs = getToolsCatalogResourceDefinitions()
        expect(defs[0]?.uri).toBe('memory://tools/available')

        let listCalls = 0
        const store = new Map<string, unknown>()
        const mockClient: Pick<GitHubClient, 'octokit' | 'getCached' | 'setCache'> = {
            octokit: {
                issues: {
                    listForRepo: async () => {
                        listCalls += 1
                        return {
                            data: [
                                { number: 1, title: 'One', html_url: 'u1', state: 'open', milestone: null },
                                { number: 2, title: 'Two', html_url: 'u2', state: 'open', milestone: null },
                                { number: 3, title: 'Three', html_url: 'u3', state: 'open', milestone: null },
                            ],
                        }
                    },
                },
            } as unknown as GitHubClient['octokit'],
            getCached: (k: string) => store.get(k),
            setCache: (k: string, v: unknown) => {
                store.set(k, v)
            },
        }
        const issues = new IssuesManager(mockClient as unknown as GitHubClient)
        const first = await issues.getIssues('owner', 'repo', 'open', 5)
        const second = await issues.getIssues('owner', 'repo', 'open', 2)
        expect(first.length).toBe(3)
        expect(second.length).toBe(2)
        expect(listCalls).toBe(1)

        expect(AUDIT_PROMPT_REVISION).toMatch(/^\d{4}-\d{2}-\d{2}-audit-pass\d+$/)
        const promptDir = makeTempDir('mj-p135-prompt')
        const promptDb = new DatabaseAdapter(path.join(promptDir, 'prompt.db'), {
            projectRegistry: {},
        })
        await promptDb.initialize()
        try {
            const rendered = await Promise.resolve(
                getPerformanceAuditPromptDefinition().handler({ target: 'src/' }, promptDb)
            )
            const text = rendered.messages[0]?.content.text ?? ''
            expect(text).toContain(AUDIT_PROMPT_REVISION)
        } finally {
            promptDb.close()
        }
    })
})
