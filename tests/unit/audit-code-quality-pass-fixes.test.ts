import { execFileSync } from 'node:child_process'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { resolveStagedAuditTrustInProcess } from '../../src/cli/commands/audit-trust.js'
import { WorkerSandboxPool } from '../../src/codemode/worker-sandbox-pool.js'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/database-adapter.js'
import { isSynthesizedMutatingCode } from '../../src/handlers/tools/codemode/session-alias-conflicts.js'
import {
    runStartupAutoPrune,
    seedInitialDigest,
} from '../../src/server/mcp-server/initialization-helpers.js'
import { ServerRuntime } from '../../src/utils/maintenance-lock.js'
import { resolveEmbeddingCacheDir } from '../../src/vector/vector-search-manager/model-cache.js'
import { evaluateGitAuditTrust } from '../../src/handlers/tools/audit-trust-scoring.js'

describe('Code-quality audit pass regression tests', () => {
    it('flags record_audit_run as mutating during read-only synthesis checks', () => {
        expect(isSynthesizedMutatingCode('return await mj.git.recordAuditRun({})')).toBe(true)
        expect(isSynthesizedMutatingCode('return await mj.git.record_audit_run({})')).toBe(true)
        expect(isSynthesizedMutatingCode('return await mj.git.getAuditTrust({})')).toBe(false)
    })

    it('returns disposed error without executing when WorkerSandboxPool is disposed while waiting', async () => {
        const pool = new WorkerSandboxPool({ maxInstances: 1, minInstances: 0 })
        let resolveFirst: (() => void) | undefined
        const firstGate = new Promise<void>((resolve) => {
            resolveFirst = resolve
        })
        let busy = false
        let disposed = false
        const executeSpy = vi.fn(async () => {
            busy = true
            try {
                await firstGate
                return {
                    success: true,
                    result: 'ok',
                    metrics: { wallTimeMs: 0, cpuTimeMs: 0, memoryUsedMb: 0 },
                }
            } finally {
                busy = false
            }
        })
        const fakeSandbox = {
            get isBusy(): boolean {
                return busy
            },
            get isDisposed(): boolean {
                return disposed
            },
            execute: executeSpy,
            dispose: vi.fn(() => {
                disposed = true
            }),
        }
        // Inject a single fake sandbox so we can trigger deterministic waiter wake + dispose race.
        ;(pool as unknown as { pool: unknown[] }).pool = [fakeSandbox]

        const firstPromise = pool.execute('1+1', {})
        const waiterPromise = pool.execute('2+2', {})

        // Dispose while the waiter is queued; release first so waiter resolves against disposed pool.
        pool.dispose()
        if (resolveFirst !== undefined) resolveFirst()

        const [firstRes, waiterRes] = await Promise.all([firstPromise, waiterPromise])
        expect(firstRes.success).toBe(true)
        expect(waiterRes.success).toBe(false)
        expect(waiterRes.error).toContain('disposed')
        expect(executeSpy).toHaveBeenCalledTimes(1)
    })

    it('suppresses process.cwd() fallback in runStartupAutoPrune and seedInitialDigest when networkTransport is true', async () => {
        const tmpDir = path.join(os.tmpdir(), `mj-cq-startup-${crypto.randomUUID()}`)
        fs.mkdirSync(tmpDir, { recursive: true })
        const db = new DatabaseAdapter(path.join(tmpDir, 'test.db'))
        await db.initialize()
        try {
            const runtime = new ServerRuntime()
            runtime.networkTransport = true
            const registry = {
                'cwd-repo': { path: process.cwd(), project_number: 42 },
            }
            seedInitialDigest(
                db,
                {
                    dbPath: path.join(tmpDir, 'test.db'),
                    projectRegistry: registry,
                },
                runtime
            )
            // Must NOT resolve to 'cwd-repo' when networkTransport === true.
            expect(db.getLatestAnalyticsSnapshot('digest', 'cwd-repo')).toBeNull()

            // Auto-prune with networkTransport === true should not pick 'cwd-repo' from CWD.
            const getEntriesSpy = vi.spyOn(db, 'getRecentEntries')
            await runStartupAutoPrune(
                db,
                {
                    dbPath: path.join(tmpDir, 'test.db'),
                    pruneOlderThanDays: 30,
                    pruneDryRun: true,
                    projectRegistry: registry,
                },
                { projectRegistry: registry, runtime }
            )
            // When CWD is suppressed, workspace stays 'default' rather than 'cwd-repo'.
            expect(getEntriesSpy).not.toHaveBeenCalledWith(
                expect.anything(),
                'cwd-repo',
                expect.anything()
            )
        } finally {
            db.close()
            fs.rmSync(tmpDir, { recursive: true, force: true })
        }
    })

    it('resolves projectNumber, rejects mismatched workspaceId+projectNumber, and fails closed on invalid explicit configPath in audit-trust probe', async () => {
        const tmpDir = path.join(os.tmpdir(), `mj-cq-audit-trust-${crypto.randomUUID()}`)
        const dbPath = path.join(tmpDir, 'journal.db')
        const configPath = path.join(tmpDir, 'memory-journal.config.json')
        const unregisteredCwd = path.join(tmpDir, 'unregistered')
        fs.mkdirSync(unregisteredCwd, { recursive: true })
        execFileSync('git', ['init'], { cwd: unregisteredCwd, windowsHide: true })
        execFileSync('git', ['config', 'user.name', 'Test'], { cwd: unregisteredCwd, windowsHide: true })
        execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: unregisteredCwd, windowsHide: true })
        fs.writeFileSync(path.join(unregisteredCwd, 'README.md'), '# Test\n', 'utf-8')
        execFileSync('git', ['add', 'README.md'], { cwd: unregisteredCwd, windowsHide: true })
        execFileSync('git', ['commit', '-m', 'init'], { cwd: unregisteredCwd, windowsHide: true })
        const headSha = execFileSync('git', ['rev-parse', 'HEAD'], {
            cwd: unregisteredCwd,
            encoding: 'utf-8',
            windowsHide: true,
        }).trim()

        const db = new DatabaseAdapter(dbPath)
        await db.initialize()
        db.recordAuditRun({
            workspaceId: 'proj-alpha',
            projectNumber: 77,
            auditKind: 'security',
            tier: 'core',
            scopePaths: ['*'],
            headSha,
            passCount: 2,
            outcome: 'findings_open',
            openCounts: { critical: 1, high: 0, moderate: 0, low: 0 },
        })
        db.close()

        fs.writeFileSync(
            configPath,
            JSON.stringify({
                db: dbPath,
                projectRegistry: {
                    'proj-alpha': { path: path.join(tmpDir, 'alpha'), project_number: 77 },
                    'proj-beta': { path: path.join(tmpDir, 'beta'), project_number: 88 },
                },
            }),
            'utf-8'
        )

        try {
            // Unregistered CWD with explicit projectNumber resolves unique workspace 'proj-alpha' (critical blocker => 0.00).
            const resolvedByProject = await resolveStagedAuditTrustInProcess({
                cwd: unregisteredCwd,
                projectNumber: 77,
                configPath,
            })
            expect(resolvedByProject.criticalBlocker).toBe(true)
            expect(resolvedByProject.trustScore).toBe(0)

            // Mismatched (workspaceId, projectNumber) fails closed to fallback.
            const mismatched = await resolveStagedAuditTrustInProcess({
                cwd: unregisteredCwd,
                workspaceId: 'proj-alpha',
                projectNumber: 88,
                configPath,
            })
            expect(mismatched.mode).toBe('fallback')
            expect(mismatched.trustScore).toBe(0.25)

            // Broken explicit configPath fails closed to fallback instead of consulting DB_PATH/defaultDbPath.
            const badConfig = await resolveStagedAuditTrustInProcess({
                cwd: unregisteredCwd,
                configPath: path.join(tmpDir, 'does-not-exist.json'),
            })
            expect(badConfig.mode).toBe('fallback')
            expect(badConfig.trustScore).toBe(0.25)
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true })
        }
    })

    it('returns empty results on invalid projectNumber in getStatistics and getCrossProjectInsights', async () => {
        const tmpDir = path.join(os.tmpdir(), `mj-cq-stats-${crypto.randomUUID()}`)
        fs.mkdirSync(tmpDir, { recursive: true })
        const db = new DatabaseAdapter(path.join(tmpDir, 'stats.db'))
        await db.initialize()
        try {
            db.createEntry({ content: 'hello world', workspaceId: 'ws', projectNumber: 5 })
            for (const bad of [0, -1, 1.5, Number.NaN]) {
                const stats = db.getStatistics('week', undefined, undefined, true, 'ws', bad)
                expect(stats['totalEntries']).toBe(0)
                expect(stats['projectBreakdown']).toEqual([])
                const insights = db.getCrossProjectInsights({
                    minEntries: 1,
                    inactiveThresholdDays: 30,
                    workspaceId: 'ws',
                    projectNumber: bad,
                })
                expect(insights.projects).toEqual([])
                expect(insights.inactiveProjects).toEqual([])
            }
        } finally {
            db.close()
            fs.rmSync(tmpDir, { recursive: true, force: true })
        }
    })

    it('returns absolute homedir fallback for resolveEmbeddingCacheDir when dbPath is unset or :memory:', () => {
        const prev = process.env['EMBEDDING_CACHE_DIR']
        delete process.env['EMBEDDING_CACHE_DIR']
        try {
            const expected = path.join(os.homedir(), '.cache', 'huggingface')
            expect(resolveEmbeddingCacheDir(undefined)).toBe(expected)
            expect(resolveEmbeddingCacheDir(':memory:')).toBe(expected)
            expect(resolveEmbeddingCacheDir('file::memory:?cache=shared')).toBe(expected)
        } finally {
            if (prev !== undefined) process.env['EMBEDDING_CACHE_DIR'] = prev
        }
    })

    it('counts edits under src/handlers/resources/repo-map/ as domain touches for repo-map-audit freshness', () => {
        const oldSha = '1'.repeat(40)
        const headSha = '2'.repeat(40)
        const evalRes = evaluateGitAuditTrust({
            runs: [
                {
                    id: 1,
                    workspaceId: 'memory-journal-mcp',
                    projectNumber: 5,
                    auditKind: 'repo-map-audit',
                    tier: 'supplementary',
                    scopePaths: ['*'],
                    headSha: oldSha,
                    passCount: 2,
                    outcome: 'converged',
                    openCounts: { critical: 0, high: 0, moderate: 0, low: 0 },
                    fixedCounts: null,
                    entryId: null,
                    auditedAt: '2026-12-01T00:00:00.000Z',
                },
            ],
            configuredProfile: ['repo-map-audit'],
            snapshot: {
                headSha,
                commits: [
                    {
                        sha: headSha,
                        subject: 'feat(repo-map): update index',
                        nonSemantic: false,
                        files: [{ file: 'src/handlers/resources/repo-map/index.ts' }],
                        isFilesTruncated: false,
                    },
                    {
                        sha: oldSha,
                        subject: 'chore: baseline',
                        nonSemantic: false,
                        files: [],
                        isFilesTruncated: false,
                    },
                ],
                headTreeFiles: new Set(['src/handlers/resources/repo-map/index.ts']),
                treeBySha: new Map([
                    [oldSha, new Set(['src/handlers/resources/repo-map/index.ts'])],
                    [headSha, new Set(['src/handlers/resources/repo-map/index.ts'])],
                ]),
            },
        })
        expect(evalRes.byAuditKind['repo-map-audit']?.commits_since).toBe(1)
    })
})
