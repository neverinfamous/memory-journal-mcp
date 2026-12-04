import { describe, it, expect, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as crypto from 'node:crypto'
import { MessageChannel } from 'node:worker_threads'
import Database from 'better-sqlite3'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { buildSearchQuery } from '../../src/database/sqlite-adapter/entries/search/fts-query-builder.js'
import { parseYamlFrontmatter } from '../../src/markdown/converters/yaml-parser.js'
import { VectorSearchManager } from '../../src/vector/vector-search-manager/index.js'
import { handleRpcRequest } from '../../src/codemode/worker-rpc-handler.js'
import { buildWorkerApiProxyCore } from '../../src/codemode/worker/worker-api-proxy-core.js'
import { deepCamelToSnake } from '../../src/handlers/tools/codemode/dispatch-key-normalizer.js'
import {
    healCodeModeScriptWithMeta,
    isValidJsScript,
} from '../../src/handlers/tools/codemode/code-healer.js'
import { buildSandboxGlobals } from '../../src/codemode/worker/sandbox-globals.js'
import { createSafeFsShim } from '../../src/codemode/worker/node-shims.js'
import {
    invalidateRegistryFileCache,
    readCachedConfigObject,
    writeProjectRegistryFile,
} from '../../src/utils/registry-config-file.js'
import { normalizeAuditResourceUri } from '../../src/audit/audit-query-helpers.js'
import { healSessionSummaryContent } from '../../src/codemode/normalizers/shared-utils.js'
import {
    injectProjectNames,
    isProjectNamesInjected,
} from '../../src/handlers/tools/arg-interceptions.js'
import { MetricsAccumulator } from '../../src/observability/metrics.js'
import { formatPrometheusMetrics } from '../../src/observability/prometheus-formatter.js'
import { escapeCell, sliceUntrustedInline } from '../../src/handlers/resources/fencing-helpers.js'
import {
    clearRepoMapCache,
    generateRepoMapMarkdown,
} from '../../src/handlers/resources/repo-map/index.js'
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
                // ignore cleanup errors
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

describe('Pass 134 Performance Audit Remediations', () => {
    it('A-M1..A-M3: validation_status recency elides temp B-tree and non-FTS facet queries pre-filter filter tags', async () => {
        const dir = makeTempDir('mj-p134-db')
        const dbPath = path.join(dir, 'audit134.db')
        const adapter = new DatabaseAdapter(dbPath, { projectRegistry: {} })
        try {
            await adapter.initialize()
            const baseMs = Date.now()
            for (let i = 0; i < 60; i++) {
                adapter.createEntry({
                    content: `Pass 134 entry ${String(i)}`,
                    entryType: i % 3 === 0 ? 'project_decision' : 'technical_note',
                    workspaceId: i % 2 === 0 ? 'ws-alpha' : 'ws-beta',
                    validationStatus: i % 10 === 0 ? 'passed' : 'none',
                    tags: i % 5 === 0 ? ['perf-tag'] : ['other-tag'],
                    timestamp: new Date(baseMs + i * 1000).toISOString(),
                })
            }

            const facets = adapter.getSearchFacets('', {
                workspaceId: '*',
                tags: ['perf-tag'],
            })
            expect(facets.entryTypes).toEqual(
                expect.arrayContaining([
                    { name: 'project_decision', count: 4 },
                    { name: 'technical_note', count: 8 },
                ])
            )

            adapter.close()
            const nativeDb = new Database(dbPath)
            try {
                nativeDb.exec('ANALYZE')
                const q = buildSearchQuery(
                    '',
                    { workspaceId: '*', validationStatus: 'passed', limit: 10 },
                    false,
                    0,
                    false,
                    '',
                    0
                )
                const plan = nativeDb
                    .prepare(`EXPLAIN QUERY PLAN ${q.sql}`)
                    .all(...q.params)
                    .map((r) =>
                        typeof r === 'object' &&
                        r !== null &&
                        'detail' in r &&
                        typeof r.detail === 'string'
                            ? r.detail
                            : ''
                    )
                    .join(' | ')
                expect(plan).toContain('idx_memory_journal_validation_recent')
                expect(plan).not.toContain('USE TEMP B-TREE')
            } finally {
                nativeDb.close()
            }
        } finally {
            try {
                adapter.close()
            } catch {
                // already closed
            }
        }
    })

    it('A-L1: parses LF, CRLF, and lone-CR YAML frontmatter without full-body pre-normalization', () => {
        const crlfDoc = '---\r\ntitle: Pass 134\r\ntags:\r\n  - alpha\r\n---\r\nLine 1\r\nLine 2'
        const crDoc = '---\rtitle: Lone CR\r---\rBody line 1\rBody line 2'
        const bodyOnly = 'No frontmatter header\r\n\r\nJust markdown body'

        const parsedCrlf = parseYamlFrontmatter(crlfDoc)
        expect(parsedCrlf.metadata['title']).toBe('Pass 134')
        expect(parsedCrlf.body).toBe('Line 1\nLine 2')

        const parsedCr = parseYamlFrontmatter(crDoc)
        expect(parsedCr.metadata['title']).toBe('Lone CR')
        expect(parsedCr.body).toBe('Body line 1\nBody line 2')

        const parsedPlain = parseYamlFrontmatter(bodyOnly)
        expect(Object.keys(parsedPlain.metadata)).toHaveLength(0)
        expect(parsedPlain.body).toBe(bodyOnly)
    })

    it('B-H1..B-L2: VectorSearchManager guards empty vector tables before initialize and worker core separates normalizers', async () => {
        const dir = makeTempDir('mj-p134-vec')
        const dbPath = path.join(dir, 'empty-vec.db')
        const adapter = new DatabaseAdapter(dbPath, { projectRegistry: {} })
        await adapter.initialize()
        let initCalls = 0
        const vm = new VectorSearchManager(adapter, {
            embeddingGenerator: async () => {
                initCalls += 1
                return [1, 0, 0]
            },
        })
        try {
            vm.initialize = async () => {
                initCalls += 1
            }
            const emptySearch = await vm.search('latency probe', 5, 0.2)
            expect(emptySearch).toEqual([])
            expect(initCalls).toBe(0)

            await expect(vm.searchByEntryId(999_999, 5, 0.2)).rejects.toThrow(
                /Entry 999999 not found/
            )
            expect(initCalls).toBe(0)
        } finally {
            adapter.close()
        }

        // B-M1: worker-rpc-handler intercepts args when interceptArgs: true
        const captured: unknown[] = []
        const { port1, port2 } = new MessageChannel()
        try {
            const msgPromise = new Promise<unknown>((resolve) => {
                port1.once('message', (msg) => resolve(msg))
            })
            await handleRpcRequest(
                {
                    id: 1,
                    group: 'core',
                    method: 'createEntry',
                    args: [{ text: 'aliased arg' }],
                },
                {
                    core: {
                        createEntry: async (arg: unknown) => {
                            captured.push(arg)
                            return { success: true }
                        },
                    },
                },
                port2,
                { core: ['createEntry'] },
                undefined,
                {
                    interceptArgs: true,
                }
            )
            const rpcReply = await msgPromise
            expect(rpcReply).toEqual({ id: 1, result: { success: true } })
            expect(captured[0]).toEqual({ content: 'aliased arg' })
        } finally {
            port1.close()
            port2.close()
        }

        // B-M1 pure worker proxy core builds without normalizers
        const rpcCalls: string[] = []
        const coreProxy = buildWorkerApiProxyCore(
            async (group, method) => {
                rpcCalls.push(`${group}.${method}`)
                return { ok: true }
            },
            { core: ['createEntry'] }
        )
        const coreNs = coreProxy['core']
        expect(typeof coreNs === 'function' || typeof coreNs === 'object').toBe(true)
        if ((typeof coreNs === 'function' || typeof coreNs === 'object') && coreNs !== null) {
            const createFn = Reflect.get(coreNs, 'createEntry')
            expect(typeof createFn).toBe('function')
            if (typeof createFn === 'function') {
                await createFn({ content: 'hello' })
            }
        }
        expect(rpcCalls).toEqual(['core.createEntry'])

        // B-M2: deepCamelToSnake leaves opaque metadata untouched
        const sample = { content: 'hi', context: { nestedKey: 1 } }
        expect(deepCamelToSnake(sample)).toBe(sample)

        // B-M3 & B-M4: large script (>16KB) hashes cleanly into isValidJsScript and healer skips non-aliased clean JS
        const longClean = `const x = ${'1 + '.repeat(4500)}0;\n`
        expect(longClean.length).toBeGreaterThan(16 * 1024)
        expect(isValidJsScript(longClean)).toBe(true)
        expect(isValidJsScript(longClean)).toBe(true)
        const healedClean = healCodeModeScriptWithMeta(longClean)
        expect(healedClean.synthesized).toBe(false)
        expect(healedClean.code).toBe(longClean)

        // B-L1: buildSandboxGlobals >2KB bareGlobalCode identifier set predicate works cleanly
        const longCode = `const padding = "${'a'.repeat(2100)}"; const out = await createEntry({ content: padding }); return out;`
        const mjMock = {
            core: {
                createEntry: async () => ({ id: 1 }),
                getRecentEntries: async () => [],
            },
        }
        const globals = buildSandboxGlobals({
            mjApi: mjMock,
            shimMj: mjMock,
            safeFsShim: createSafeFsShim({}),
            frozenContext: Object.freeze({}),
            executeCodeFn: async () => ({}),
            updateMemoryFn: async () => ({}),
            bareGlobalCode: longCode,
        })
        expect(typeof globals['createEntry']).toBe('function')
        expect(globals['getRecentEntries']).toBeUndefined()
    })

    it('C-H1..C-L3: registry TTL cache, URI fast-paths, summary healer, project-name cache, and Prometheus Map formatting', () => {
        const dir = makeTempDir('mj-p134-cfg')
        const cfgPath = path.join(dir, 'mj.config.json')
        invalidateRegistryFileCache(cfgPath)
        expect(readCachedConfigObject(cfgPath)).toBeUndefined()

        writeProjectRegistryFile(cfgPath, { projectRegistry: { alpha: { path: dir } } })
        const first = readCachedConfigObject(cfgPath)
        const second = readCachedConfigObject(cfgPath)
        expect(first).toBeDefined()
        expect(second).toBe(first)

        // C-M1: safe URI bypasses percent-decoding regex canonicalization cleanly
        expect(normalizeAuditResourceUri('memory://briefing/test-repo')).toBe(
            'memory://briefing/test-repo'
        )
        expect(normalizeAuditResourceUri('memory://repo%2Dmap/test%2Erepo')).toBe(
            'memory://repo-map/test.repo'
        )

        // C-M2: healSessionSummaryContent normalizes heading synonyms in one pass
        const rawSummary = '## Done\nDid work\n### Remaining\nWait\n## Next Steps\nGo\n# Git Commits\nabc'
        const healedSummary = healSessionSummaryContent(rawSummary)
        expect(healedSummary).toContain('## Accomplished')
        expect(healedSummary).toContain('## Unfinished / Blocked')
        expect(healedSummary).toContain('## Context for Next Session')
        expect(healedSummary).toContain('## Commits')

        // C-M4: injectProjectNames marks WeakSet so isProjectNamesInjected short-circuits cleanly
        const payload = {
            entries: [{ id: 1, project_number: 1 }],
            _meta: { untouched: true },
        }
        injectProjectNames(payload, { alpha: { project_number: 1 } })
        expect(isProjectNamesInjected(payload)).toBe(true)

        // C-L3: formatPrometheusMetrics emits direct Map totals without intermediate POJOs
        const acc = new MetricsAccumulator()
        acc.record({
            toolName: 'create_entry',
            durationMs: 12,
            inputTokens: 100,
            outputTokens: 50,
            isError: false,
        })
        acc.recordResourceRead('memory://briefing', false)
        const prom = formatPrometheusMetrics(acc, acc.getSystemMetrics())
        expect(prom).toContain('mcp_tool_calls_total 1')
        expect(prom).toContain('mcp_tool_calls_by_name_total{tool="create_entry"} 1')
        expect(prom).toContain('mcp_resource_reads_total{resource="memory://briefing"} 1')
    })

    it('D-H1..D-L3: fencing fast-paths, async repo-map static cache, benchmark tsconfig, and prompt revision', async () => {
        expect(sliceUntrustedInline('clean summary text', 64)).toContain('clean summary text')
        expect(escapeCell('plain text')).toBe('plain text')
        expect(escapeCell('a|b\\c\nd')).toBe('a\\|b\\\\c d')

        const repoDir = makeTempDir('mj-p134-repomap')
        fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true })
        fs.writeFileSync(
            path.join(repoDir, 'AGENT_README.md'),
            '<!-- BEGIN: REPO_TREE -->\n```\n├── src/ # Source tree\n```\n<!-- END: REPO_TREE -->\n'
        )
        fs.writeFileSync(path.join(repoDir, 'src', 'app.ts'), '// [INTENT]: Entrypoint module\n')

        const rootMap = await generateRepoMapMarkdown({
            workspaceId: 'repo-p134',
            repoPath: repoDir,
            options: {
                subpath: undefined,
                depth: 2,
                maxEntries: 50,
                includeGit: false,
                includeAnchors: false,
            },
            anchors: null,
        })
        expect(rootMap).toContain('Source tree')

        const subMap = await generateRepoMapMarkdown({
            workspaceId: 'repo-p134',
            repoPath: repoDir,
            options: {
                subpath: 'src',
                depth: 1,
                maxEntries: 50,
                includeGit: false,
                includeAnchors: false,
            },
            anchors: null,
        })
        expect(subMap).toContain('Entrypoint module')

        const benchTsconfig = path.resolve(process.cwd(), 'tsconfig.bench.json')
        expect(fs.existsSync(benchTsconfig)).toBe(true)

        expect(AUDIT_PROMPT_REVISION).toBe('2026-12-04-audit-pass134')
        const promptDir = makeTempDir('mj-p134-prompt')
        const promptDb = new DatabaseAdapter(path.join(promptDir, 'prompt.db'), {
            projectRegistry: {},
        })
        await promptDb.initialize()
        try {
            const def = getPerformanceAuditPromptDefinition()
            const rendered = await Promise.resolve(def.handler({ target: 'src' }, promptDb))
            const text = rendered.messages[0]?.content.text ?? ''
            expect(text).toContain('Prompt revision: 2026-12-04-audit-pass134')
            expect(text).toContain('tsconfig.bench.json')
            expect(text).toContain('exhaustiveTrigramMiss')
        } finally {
            promptDb.close()
        }
    })
})
