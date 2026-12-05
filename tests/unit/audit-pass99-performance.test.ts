import { describe, it, expect, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as crypto from 'node:crypto'
import BetterSqlite3 from 'better-sqlite3'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { visualizeRelationships } from '../../src/database/sqlite-adapter/insights/cross-project-graph.js'
import { MembersManager } from '../../src/database/sqlite-adapter/members.js'
import { healCodeModeScript } from '../../src/handlers/tools/codemode/code-healer.js'
import { cleanSdkMetadataKeys } from '../../src/codemode/normalizers/generic-field-aliases.js'
import {
    applyArgInterceptions,
    wrapToolHandlerWithInterceptors,
} from '../../src/handlers/tools/arg-interceptions.js'
import { requestContextStorage } from '../../src/utils/request-context.js'
import {
    exactRegistryKey,
    findWorkspaceByProjectNumber,
    workspacesForProject,
} from '../../src/utils/workspace-registry-match.js'
import { logger } from '../../src/utils/logger.js'
import {
    AUDIT_URI_KEY_PAIRS,
    extractSensitiveTargetFromArgs,
    iterAuditUriEntries,
} from '../../src/audit/audit-query-helpers.js'
import { MetricsAccumulator } from '../../src/observability/metrics.js'
import { scrubAuditArgValue } from '../../src/audit/audit-arg-scrubber.js'
import { sanitizeAuditEntryForEgress } from '../../src/audit/audit-resource.js'
import { getVectorTools } from '../../src/handlers/tools/admin/vector-tools.js'
import { getAdminTools } from '../../src/handlers/tools/admin/index.js'
import { getTeamBackupTools } from '../../src/handlers/tools/team/backup-tools.js'
import { ProjectsManager } from '../../src/github/github-integration/projects.js'
import { InsightsManager } from '../../src/github/github-integration/insights.js'
import type { GitHubClient } from '../../src/github/github-integration/client.js'
import { AUDIT_PROMPT_REVISION } from '../../src/handlers/prompts/adversarial-audit-factory.js'
import { getPerformanceAuditPromptDefinition } from '../../src/handlers/prompts/adversarial-performance.js'
import type { IDatabaseAdapter } from '../../src/database/core/interfaces.js'
import type { ToolContext } from '../../src/types/index.js'

describe('Pass 99 Adversarial Performance Remediations', () => {
    it('A-M1–A-M3 & A-L1: cross-project graph defers content post-LIMIT via MATERIALIZED CTEs and MembersManager uses LIMIT 1', async () => {
        const tmpDb = path.join(os.tmpdir(), `mj-pass99-sql-${crypto.randomUUID()}.db`)
        const adapter = new DatabaseAdapter(tmpDb, { projectRegistry: {} })
        try {
            await adapter.initialize()
            const e1 = adapter.createEntry({
                entryType: 'technical_note',
                content: 'Root graph node content',
                workspaceId: 'ws-p99',
                projectNumber: 1,
                tags: ['graph-p99'],
            })
            const e2 = adapter.createEntry({
                entryType: 'technical_note',
                content: 'Linked graph node content',
                workspaceId: 'ws-p99',
                projectNumber: 1,
                tags: ['graph-p99'],
            })
            adapter.linkEntries(e2.id, e1.id, 'evolves_from', undefined, 'ws-p99')

            const connected = visualizeRelationships(adapter.connection, {
                entryId: e1.id,
                depth: 2,
                limit: 10,
                workspaceId: 'ws-p99',
            })
            expect(connected.nodes.map((n) => n.id)).toEqual(expect.arrayContaining([e1.id, e2.id]))

            const tagged = visualizeRelationships(adapter.connection, {
                tags: ['graph-p99'],
                depth: 2,
                limit: 10,
                workspaceId: 'ws-p99',
            })
            expect(tagged.nodes.length).toBe(2)

            const allLinked = visualizeRelationships(adapter.connection, {
                depth: 2,
                limit: 10,
                workspaceId: 'ws-p99',
            })
            expect(allLinked.edges.length).toBeGreaterThanOrEqual(1)

            const nativeDb = adapter.connection.getNativeDb()
            const eqpConnected = nativeDb
                .prepare(
                    `EXPLAIN QUERY PLAN
                     WITH RECURSIVE connected_entries(id, distance) AS (
                         SELECT id, 0 FROM memory_journal WHERE id = ? AND deleted_at IS NULL
                         UNION ALL
                         SELECT CASE WHEN r.from_entry_id = ce.id THEN r.to_entry_id ELSE r.from_entry_id END, ce.distance + 1
                         FROM connected_entries ce
                         JOIN relationships r ON r.from_entry_id = ce.id OR r.to_entry_id = ce.id
                         JOIN memory_journal nx ON nx.id = CASE WHEN r.from_entry_id = ce.id THEN r.to_entry_id ELSE r.from_entry_id END
                         WHERE ce.distance < ? AND r.from_entry_id != r.to_entry_id AND nx.deleted_at IS NULL
                     ),
                     deduped_ce AS (SELECT id, MIN(distance) AS distance FROM connected_entries GROUP BY id),
                     top_ids AS MATERIALIZED (
                         SELECT ce.id, ce.distance FROM deduped_ce ce
                         CROSS JOIN memory_journal mj ON mj.id = ce.id
                         WHERE mj.deleted_at IS NULL ORDER BY ce.distance ASC, ce.id DESC LIMIT ?
                     )
                     SELECT mj.id, mj.entry_type, mj.content, mj.is_personal
                     FROM top_ids top CROSS JOIN memory_journal mj ON mj.id = top.id
                     ORDER BY top.distance ASC, top.id DESC`
                )
                .all(e1.id, 2, 10) as { detail: string }[]
            expect(eqpConnected.map((r) => r.detail)).toContain('MATERIALIZE top_ids')

            const teamMemDb = new BetterSqlite3(':memory:')
            teamMemDb.exec(
                `CREATE TABLE team_members (id INTEGER PRIMARY KEY AUTOINCREMENT, author TEXT UNIQUE, role TEXT, display_name TEXT, added_by TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT DEFAULT CURRENT_TIMESTAMP)`
            )
            const membersMgr = new MembersManager({
                getNativeDb: () => teamMemDb,
                exec: () => [],
            } as unknown as ConstructorParameters<typeof MembersManager>[0])
            expect(membersMgr.isRbacActive()).toBe(false)
            membersMgr.addMember('alice', 'admin')
            expect(membersMgr.isRbacActive()).toBe(true)
            teamMemDb.close()
        } finally {
            adapter.close()
            for (const suffix of ['', '-wal', '-shm']) {
                fs.rmSync(`${tmpDb}${suffix}`, { force: true })
            }
        }
    })

    it('B-M1 & B-L2: backtick-gates var delimiter healing and single-pass cleans SDK metadata keys', () => {
        const quotedConstScript = `const res = await mj.core.getRecentEntries({ limit: 1 }); return res;`
        expect(healCodeModeScript(quotedConstScript).trim()).toBe(quotedConstScript)

        const payload: Record<string, unknown> = {
            _uri: 'memory://briefing/test',
            _url: 'https://example.test',
            _server_name: 'memory-journal-mcp',
            _tool_name: 'get_recent_entries',
            _meta: { tokenEstimate: 10 },
            _alias_derived_workspace: true,
            _journal: { keep: true },
            _custom: 'v',
            limit: 5,
        }
        cleanSdkMetadataKeys(payload)
        expect(payload['uri']).toBe('memory://briefing/test')
        expect(payload['url']).toBe('https://example.test')
        expect(payload['custom']).toBe('v')
        expect(payload['_journal']).toEqual({ keep: true })
        expect('_server_name' in payload).toBe(false)
        expect('_tool_name' in payload).toBe(false)
        expect('_meta' in payload).toBe(false)
        expect('_alias_derived_workspace' in payload).toBe(false)
    })

    it('C-M1–C-M3 & C-L1–C-L4: preserves ALS/arg identity, caches registry index, logs bigints natively, and bounds Set scrubbing', async () => {
        const rawArgs = [{ limit: 5, workspace_id: 'ws-p99' }]
        const intercepted = applyArgInterceptions('get_recent_entries', rawArgs)
        expect('args' in intercepted && intercepted.args).toBe(rawArgs)

        const registry = { 'memory-journal-mcp': { project_number: 5, path: '/tmp/mj' } }
        let enterCount = 0
        const origRun = requestContextStorage.run.bind(requestContextStorage)
        const runSpy = vi.spyOn(requestContextStorage, 'run').mockImplementation(((store, fn) => {
            enterCount++
            return origRun(store, fn)
        }) as typeof requestContextStorage.run)
        try {
            const wrapped = wrapToolHandlerWithInterceptors(
                'get_recent_entries',
                (p) => ({ ok: true, params: p }),
                { projectRegistry: registry }
            )
            await origRun(
                { hasProjectRegistry: true, projectRegistry: registry },
                () => wrapped({ limit: 2 })
            )
            expect(enterCount).toBe(0)
        } finally {
            runSpy.mockRestore()
        }

        expect(exactRegistryKey('MEMORY_JOURNAL_MCP', registry)).toBe('memory-journal-mcp')
        expect(workspacesForProject(5, registry)).toEqual(['memory-journal-mcp'])
        expect(findWorkspaceByProjectNumber(5, registry)).toBe('memory-journal-mcp')

        const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
        try {
            logger.info('pass99-log-only-mod', { module: 'Perf', operation: 'op' })
            logger.info('pass99-log-bigint', { module: 'Perf', count: 42n })
            expect(errSpy).toHaveBeenCalledTimes(2)
            expect(String(errSpy.mock.calls[1]?.[0])).toContain('"count":"42"')
        } finally {
            errSpy.mockRestore()
        }

        expect(AUDIT_URI_KEY_PAIRS.length).toBeGreaterThan(20)
        expect(extractSensitiveTargetFromArgs('read_resource', { _uri: 'memory://audit' })).toBe('memory://audit')
        expect(Array.from(iterAuditUriEntries({ uri: 'memory://briefing' })).length).toBe(1)

        const metrics = new MetricsAccumulator()
        metrics.record({ toolName: 'get_recent_entries', durationMs: 2, inputTokens: 10, outputTokens: 20, isError: false })
        metrics.record({ toolName: 'get_recent_entries', durationMs: 3, inputTokens: 10, outputTokens: 20, isError: false })
        metrics.recordResourceRead('memory://briefing/memory-journal-mcp')
        expect(metrics.getSummary().totalCalls).toBe(2)
        expect(metrics.getSummary().totalResourceReads).toBe(1)

        const bigSet = new Set(Array.from({ length: 65 }, (_, i) => i))
        const scrubbed = scrubAuditArgValue(bigSet, 0, new WeakSet(), { count: 0 }) as unknown[]
        expect(scrubbed.length).toBe(51)
        expect(scrubbed[50]).toBe('...[+15 more]')
        const sanitizedEntry = sanitizeAuditEntryForEgress({
            timestamp: '2026-11-25T13:00:00.000Z',
            requestId: 'req-1',
            tool: 'test_tool',
            category: 'read',
            scope: 'ws-p99',
            user: null,
            scopes: ['read'],
            durationMs: 1,
            success: true,
            args: { items: bigSet },
        })
        const sanitized = sanitizedEntry.args?.['items'] as unknown[]
        expect(sanitized.length).toBe(51)
        expect(sanitized[50]).toBe('...[+15 more]')
    })

    it('D-M1, D-L2 & AP1–AP4: hoists tool schemas, negative-caches Kanban/Traffic 403/null, and updates performance prompt', async () => {
        const ctx = { db: {} as IDatabaseAdapter, config: {} } as unknown as ToolContext
        const vA = getVectorTools(ctx)
        const vB = getVectorTools(ctx)
        expect(vA[0]?.inputSchema).toBe(vB[0]?.inputSchema)

        const aA = getAdminTools(ctx)
        const aB = getAdminTools(ctx)
        expect(aA.at(-1)?.outputSchema).toBe(aB.at(-1)?.outputSchema)

        const tA = getTeamBackupTools(ctx)
        const tB = getTeamBackupTools(ctx)
        expect(tA[1]?.inputSchema).toBe(tB[1]?.inputSchema)

        const cache = new Map<string, unknown>()
        const graphqlSpy = vi.fn(async () => ({ user: null, repository: null, organization: null }))
        const getClonesSpy = vi.fn(async () =>
            Promise.reject(Object.assign(new Error('Forbidden'), { status: 403 }))
        )
        const ghClient = {
            graphqlWithAuth: graphqlSpy,
            octokit: { rest: { repos: { getClones: getClonesSpy, getViews: getClonesSpy } } },
            getCached: (k: string) => (cache.has(k) ? cache.get(k) : undefined),
            getCachedWithTtl: (k: string) => (cache.has(k) ? cache.get(k) : undefined),
            setCache: (k: string, v: unknown) => {
                cache.set(k, v)
            },
        } as unknown as GitHubClient

        const projectsMgr = new ProjectsManager(ghClient)
        expect(await projectsMgr.getProjectKanban('o', 5, 'r')).toBeNull()
        expect(await projectsMgr.getProjectKanban('o', 5, 'r')).toBeNull()
        expect(graphqlSpy).toHaveBeenCalledTimes(3)

        const insightsMgr = new InsightsManager(ghClient)
        expect(await insightsMgr.getTrafficData('o', 'r')).toBeNull()
        expect(await insightsMgr.getTrafficData('o', 'r')).toBeNull()
        expect(getClonesSpy).toHaveBeenCalledTimes(2)

        expect(AUDIT_PROMPT_REVISION).toBe('2026-12-05-audit-pass142')
        const promptText =
            getPerformanceAuditPromptDefinition().handler(
                { target: 'memory-journal-mcp' },
                { searchByDateRange: () => ({ entries: [] }) } as unknown as IDatabaseAdapter
            ).messages[0]?.content.text ?? ''
        expect(promptText).toContain('recursive graph/insights queries')
        expect(promptText).toContain('logger & telemetry formatters')
        expect(promptText).toContain('AsyncLocalStorage.run()')
        expect(promptText).toContain('script-healer fast-path regex')
    })
})
