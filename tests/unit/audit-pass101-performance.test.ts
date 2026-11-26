import { describe, it, expect, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as crypto from 'node:crypto'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { WorkerSandboxPool } from '../../src/codemode/worker-sandbox-pool.js'
import {
    createChildProcessShims,
    createFetchShim,
    createSandboxProcessObject,
} from '../../src/codemode/worker/sandbox-process-shims.js'
import { computeSuggestedLinks } from '../../src/handlers/tools/core/link-suggestions.js'
import { resolveAndApplyCreateLinks } from '../../src/handlers/tools/core/create-entry-helpers.js'
import { applyArgInterceptions } from '../../src/handlers/tools/arg-interceptions.js'
import { matchRegistryByTagsOrContent } from '../../src/utils/workspace-registry-match.js'
import { registerResources, type ResourceDefinition } from '../../src/server/registration.js'
import { LatencyTracker } from '../../src/observability/latency-tracker.js'
import { InsightsManager } from '../../src/github/github-integration/insights.js'
import type { GitHubClient } from '../../src/github/github-integration/client.js'
import { AUDIT_PROMPT_REVISION } from '../../src/handlers/prompts/adversarial-audit-factory.js'
import { getPerformanceAuditPromptDefinition } from '../../src/handlers/prompts/adversarial-performance.js'
import type { IDatabaseAdapter } from '../../src/database/core/interfaces.js'
import type { ToolContext } from '../../src/types/index.js'
import type { McpServer } from '@modelcontextprotocol/server'

function removeTempDb(dbPath: string): void {
    for (const suffix of ['', '-wal', '-shm']) {
        try {
            fs.rmSync(`${dbPath}${suffix}`, { force: true })
        } catch {
            // ignore cleanup errors
        }
    }
}

describe('Pass 101 Adversarial Performance Remediations', () => {
    it('B-H1, B-H2, B-M1 & B-M2: pre-warms single-use hardened contexts, selects live workers, resets createdAt, drains wait queue, and hoists stateless shims', async () => {
        expect(createChildProcessShims()).toBe(createChildProcessShims())
        expect(createFetchShim()).toBe(createFetchShim())
        expect(createSandboxProcessObject()).toBe(createSandboxProcessObject())

        const pool = new WorkerSandboxPool({}, { minInstances: 2, maxInstances: 2 })
        try {
            const r1 = await pool.execute('try { Object.prototype.leak101 = true; } catch {} return ({}).leak101 ?? "clean"', {})
            expect(r1.success).toBe(true)
            expect(r1.result).toBe('clean')

            const r2 = await pool.execute('return ({}).leak101 ?? "clean"', {})
            expect(r2.success).toBe(true)
            expect(r2.result).toBe('clean')

            // Dispose slot 0 and ensure pool prefers live slot 1 ahead of respawning slot 0,
            // and resets createdAt when a disposed slot respawns.
            const internalPool = (pool as unknown as { pool: Array<{ isDisposed: boolean; createdAt: number; dispose: () => void }> }).pool
            const slot0 = internalPool[0]
            if (!slot0) throw new Error('Expected pool slot 0')
            slot0.createdAt = Date.now() - 600_000
            slot0.dispose()
            expect(slot0.isDisposed).toBe(true)

            const burst = await Promise.all([
                pool.execute('return 10', {}),
                pool.execute('return 20', {}),
                pool.execute('return 30', {}),
            ])
            expect(burst.every((b) => b.success)).toBe(true)
            expect(burst.map((b) => b.result)).toEqual([10, 20, 30])
            expect(Date.now() - slot0.createdAt).toBeLessThan(30_000)
        } finally {
            pool.dispose()
        }
    })

    it('D-H1: skips anchor CTE when hasAnchors is false and skips semantic KNN when deterministic hits exist', async () => {
        const getEntriesSharingAnchors = vi.fn(() => [])
        const getEntriesBySession = vi.fn(() => [
            {
                id: 1,
                entryType: 'technical_note' as const,
                content: 'Previous session entry',
                timestamp: new Date().toISOString(),
                isPersonal: true,
                significanceType: null,
                autoContext: null,
                deletedAt: null,
                isArchived: false,
                tags: [],
                version: 1,
                projectNumber: 5,
            },
        ])
        const searchByEntryId = vi.fn(async () => [])
        const fakeDb = { getEntriesBySession, getEntriesSharingAnchors } as unknown as IDatabaseAdapter
        const baseEntry = {
            id: 2,
            entryType: 'technical_note' as const,
            content: 'New entry',
            timestamp: new Date().toISOString(),
            isPersonal: true,
            significanceType: null,
            autoContext: null,
            deletedAt: null,
            isArchived: false,
            tags: [],
            version: 1,
            projectNumber: 5,
        }

        const suggestions = await computeSuggestedLinks({
            db: fakeDb,
            vectorManager: { searchByEntryId } as unknown as ToolContext['vectorManager'],
            entry: baseEntry,
            workspaceId: 'memory-journal-mcp',
            projectNumber: 5,
            sessionId: 'sess-101',
            hasAnchors: false,
            skipSemanticWhenDeterministicFound: true,
        })
        expect(suggestions.length).toBe(1)
        expect(getEntriesSharingAnchors).not.toHaveBeenCalled()
        expect(searchByEntryId).not.toHaveBeenCalled()
    })

    it('D-H2: resolveAndApplyCreateLinks skips semantic KNN when auto_link links deterministic hits', async () => {
        const getEntriesSharingAnchors = vi.fn(() => [])
        const getEntriesBySession = vi.fn(() => [
            {
                id: 1,
                entryType: 'technical_note' as const,
                content: 'Previous session entry',
                timestamp: new Date().toISOString(),
                isPersonal: true,
                significanceType: null,
                autoContext: null,
                deletedAt: null,
                isArchived: false,
                tags: [],
                version: 1,
                projectNumber: 5,
            },
        ])
        const linkEntries = vi.fn()
        const searchByEntryId = vi.fn(async () => [])
        const fakeDb = {
            getEntriesBySession,
            getEntriesSharingAnchors,
            linkEntries,
        } as unknown as IDatabaseAdapter
        const baseEntry = {
            id: 2,
            entryType: 'technical_note' as const,
            content: 'New entry',
            timestamp: new Date().toISOString(),
            isPersonal: true,
            significanceType: null,
            autoContext: null,
            deletedAt: null,
            isArchived: false,
            tags: [],
            version: 1,
            projectNumber: 5,
        }
        const warnings: string[] = []
        const resLinks = await resolveAndApplyCreateLinks({
            context: {
                db: fakeDb,
                vectorManager: { searchByEntryId } as unknown as ToolContext['vectorManager'],
            } as unknown as ToolContext,
            createdEntry: baseEntry,
            input: {
                content: 'New entry',
                entry_type: 'technical_note',
                is_personal: true,
                session_id: 'sess-101',
                auto_link: true,
                share_with_team: false,
                auto_index: false,
            },
            wsId: 'memory-journal-mcp',
            projectNumber: 5,
            hasAnchors: false,
            relationshipWarnings: warnings,
        })
        expect(resLinks).toEqual([])
        expect(getEntriesSharingAnchors).not.toHaveBeenCalled()
        expect(searchByEntryId).not.toHaveBeenCalled()
        expect(linkEntries).toHaveBeenCalledTimes(1)
    })

    it('A-L1 & A-L2: constructs created JournalEntry in memory without post-insert read-back and caches journal optional columns once', async () => {
        const tmpDb = path.join(os.tmpdir(), `mj-pass101-al1-${crypto.randomUUID()}.db`)
        const db = new DatabaseAdapter(tmpDb, { projectRegistry: {} })
        try {
            await db.initialize()
            const created = db.createEntry({
                content: 'In-memory return verification',
                entryType: 'technical_note',
                workspaceId: 'default',
                projectNumber: 1,
                tags: ['TagA', 'taga', 'TagB'],
                impactScore: 0.7,
                trustScore: 0.9,
                validationStatus: 'passed',
            })
            const fetched = db.getEntryById(created.id, 'default')
            expect(fetched).not.toBeNull()
            expect(created.id).toBe(fetched?.id)
            expect(created.workspaceId).toBe(fetched?.workspaceId)
            expect(created.projectNumber).toBe(fetched?.projectNumber)
            expect(created.version).toBe(1)
            expect(created.deletedAt).toBeNull()
            expect(new Set(created.tags)).toEqual(new Set(fetched?.tags))
        } finally {
            db.close()
            removeTempDb(tmpDb)
        }
    })

    it('C-M1, C-M2, D-M2, C-L1, C-L2 & AP1–AP4: pre-checks alias substrings, memoizes resource meta, negative-caches getRepoStats, short-circuits equal latency, and bumps revision', async () => {
        const matched = matchRegistryByTagsOrContent(
            { content: 'working on sqlite-mcp query cache' },
            { 'db-mcp': { project_number: 2 }, 'memory-journal-mcp': { project_number: 5 } }
        )
        expect(matched?.workspaceId).toBe('db-mcp')

        const registerResource = vi.fn()
        const fakeServer = { registerResource, server: {} } as unknown as McpServer
        const resDef: ResourceDefinition = {
            uri: 'memory://health',
            name: 'health',
            description: 'Health status',
            annotations: { priority: 0.8, autoRead: false },
        }
        registerResources(fakeServer, [resDef], async () => ({ contents: [] }))
        registerResources(fakeServer, [resDef], async () => ({ contents: [] }))
        const meta1 = registerResource.mock.calls[0]?.[2]
        const meta2 = registerResource.mock.calls[1]?.[2]
        expect(meta1).toBe(meta2)

        const tracker = new LatencyTracker(3)
        tracker.record('tool', 5)
        tracker.record('tool', 5)
        tracker.record('tool', 5)
        tracker.record('tool', 5)
        expect(tracker.getPercentile('tool', 0.99)).toBe(5)

        const stripped = applyArgInterceptions('get_recent_entries', [{ _alias_derived_workspace: true, limit: 5 }])
        expect('args' in stripped && stripped.args[0]).toEqual({ limit: 5 })

        const cache = new Map<string, unknown>()
        const getRepo = vi.fn(async () =>
            Promise.reject(Object.assign(new Error('Not Found'), { status: 404 }))
        )
        const insights = new InsightsManager({
            octokit: { repos: { get: getRepo } },
            getCachedWithTtl: (k: string) => (cache.has(k) ? cache.get(k) : undefined),
            setCache: (k: string, v: unknown) => {
                cache.set(k, v)
            },
        } as unknown as GitHubClient)
        expect(await insights.getRepoStats('o', 'r')).toBeNull()
        expect(await insights.getRepoStats('o', 'r')).toBeNull()
        expect(getRepo).toHaveBeenCalledTimes(1)

        expect(AUDIT_PROMPT_REVISION).toBe('2026-11-26-audit-pass108')
        const promptText =
            getPerformanceAuditPromptDefinition().handler(
                { target: 'memory-journal-mcp' },
                { searchByDateRange: () => ({ entries: [] }) } as unknown as IDatabaseAdapter
            ).messages[0]?.content.text ?? ''
        expect(promptText).toContain('USING COVERING INDEX')
        expect(promptText).toContain('hasAnchors: false')
        expect(promptText).toContain('off-critical-path 1-slot single-use pre-warming')
        expect(promptText).toContain('wal_autocheckpoint')
    })
})
