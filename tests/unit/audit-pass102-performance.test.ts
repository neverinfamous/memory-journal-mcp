import { describe, it, expect, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as crypto from 'node:crypto'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { getTeamCollaborationMetrics } from '../../src/database/sqlite-adapter/insights/team-collaboration.js'
import { resolveWorkerMetadata } from '../../src/codemode/worker/script-and-metadata-cache.js'
import { deepFreezeContextClone } from '../../src/codemode/worker/result-proxy-aliases.js'
import { WorkerSandboxPool } from '../../src/codemode/worker-sandbox-pool.js'
import { toSnakeCaseKey } from '../../src/codemode/api/key-normalizer.js'
import { deepCamelToSnake } from '../../src/handlers/tools/codemode/dispatch-key-normalizer.js'
import { applyArgInterceptions } from '../../src/handlers/tools/arg-interceptions.js'
import { markUntrustedContent } from '../../src/utils/security-utils.js'
import { assertSafeDirectoryPath } from '../../src/utils/path-safety.js'
import { appendRegularFileNoFollow } from '../../src/audit/audit-file-helpers.js'
import { parseToolFilter } from '../../src/filtering/tool-filter.js'
import { applyCreateWorkspaceScope } from '../../src/server/mcp-server/tool-registration/call-arg-normalizer.js'
import { ServerRuntime } from '../../src/utils/maintenance-lock.js'
import { callTool } from '../../src/handlers/tools/index.js'
import { GitHubIntegration } from '../../src/github/github-integration/index.js'
import { RepositoryManager } from '../../src/github/github-integration/repository.js'
import type { GitHubClient } from '../../src/github/github-integration/client.js'
import { AUDIT_PROMPT_REVISION } from '../../src/handlers/prompts/adversarial-audit-factory.js'
import { getPerformanceAuditPromptDefinition } from '../../src/handlers/prompts/adversarial-performance.js'
import type { IDatabaseAdapter } from '../../src/database/core/interfaces.js'
import type { BriefingConfig } from '../../src/handlers/resources/shared.js'

function removeTempDb(dbPath: string): void {
    for (const suffix of ['', '-wal', '-shm']) {
        try {
            fs.rmSync(`${dbPath}${suffix}`, { force: true })
        } catch {
            // ignore cleanup errors
        }
    }
}

describe('Pass 102 Adversarial Performance Remediations', () => {
    it('M1, M2, L1 & L2: skips createEntries read-back, skips nested savepoint in linkEntries, cleans orphan tags via EXISTS, and groups months via SUBSTR', async () => {
        const tmpDb = path.join(os.tmpdir(), `mj-pass102-db-${crypto.randomUUID()}.db`)
        const db = new DatabaseAdapter(tmpDb, { projectRegistry: {} })
        try {
            await db.initialize()
            const nativeDb = db.connection.getNativeDb()
            const prepareSpy = vi.spyOn(nativeDb, 'prepare')
            const { created, errors } = db.createEntries([
                { content: 'Batch entry 1', tags: ['alpha', 'Beta'], workspaceId: 'default', projectNumber: 1 },
                { content: 'Batch entry 2', tags: ['gamma'], workspaceId: 'default', projectNumber: 1 },
            ])
            expect(errors).toEqual([])
            expect(created).toHaveLength(2)
            expect(created[0]?.tags).toEqual(['alpha', 'beta'])
            const readBackSelects = prepareSpy.mock.calls.filter((c) =>
                String(c[0]).includes('FROM memory_journal WHERE id IN')
            )
            expect(readBackSelects).toHaveLength(0)
            prepareSpy.mockRestore()

            const txSpy = vi.spyOn(nativeDb, 'transaction')
            db.executeInTransaction(() => {
                db.linkEntries(created[0]!.id, created[1]!.id, 'evolves_from')
            })
            expect(txSpy).toHaveBeenCalledTimes(1)
            txSpy.mockRestore()

            // L1: orphan cleanup in mergeTags using NOT EXISTS
            nativeDb.prepare('INSERT OR IGNORE INTO tags (name, usage_count) VALUES (?, 0)').run('src_tag_102')
            nativeDb.prepare('INSERT OR IGNORE INTO tags (name, usage_count) VALUES (?, 0)').run('dst_tag_102')
            const srcTag = nativeDb.prepare<unknown[], { id: number }>('SELECT id FROM tags WHERE name = ?').get('src_tag_102')!
            const dstTag = nativeDb.prepare<unknown[], { id: number }>('SELECT id FROM tags WHERE name = ?').get('dst_tag_102')!
            nativeDb.prepare('INSERT INTO entry_tags (entry_id, tag_id) VALUES (?, ?)').run(created[0]!.id, srcTag.id)
            nativeDb.exec('PRAGMA foreign_keys = OFF')
            nativeDb.prepare('INSERT INTO entry_tags (entry_id, tag_id) VALUES (?, ?)').run(999999, srcTag.id)
            nativeDb.prepare('INSERT INTO entry_tags (entry_id, tag_id) VALUES (?, ?)').run(999998, dstTag.id)
            nativeDb.exec('PRAGMA foreign_keys = ON')
            db.mergeTags('src_tag_102', 'dst_tag_102')
            const orphanCount = nativeDb
                .prepare<unknown[], { cnt: number }>('SELECT COUNT(*) as cnt FROM entry_tags WHERE entry_id IN (999998, 999999)')
                .get()!
            expect(orphanCount.cnt).toBe(0)

            // L2: month grouping in team collaboration metrics
            nativeDb.exec('ALTER TABLE memory_journal ADD COLUMN author TEXT')
            const collab = getTeamCollaborationMetrics(db.connection, {
                period: 'month',
                limit: 10,
                workspaceId: 'default',
            })
            expect(collab.totalEntries).toBe(2)
            expect(collab.authorActivity[0]?.period).toMatch(/^\d{4}-\d{2}$/)
        } finally {
            db.close()
            removeTempDb(tmpDb)
        }
    })

    it('L3, L4, L5, L6 & L7: caches frozen projectRegistry once, skips Reflect.deleteProperty on contextObj, shares toSnakeCaseKey cache, and guards batch sentinel deletes', async () => {
        const regMeta = resolveWorkerMetadata({
            methodList: { core: ['getRecentEntries'] },
            projectRegistry: { 'memory-journal-mcp': { path: '.', project_number: 5 } },
        })
        const warmMeta = resolveWorkerMetadata({})
        expect(warmMeta.projectRegistry).toBe(regMeta.projectRegistry)
        expect(Object.isFrozen(regMeta.projectRegistry)).toBe(true)
        expect(Object.isFrozen(regMeta.projectRegistry?.['memory-journal-mcp'])).toBe(true)

        const rawCtx: Record<string, unknown> = {
            keep: 'value',
            __mj_workspace_id: 'memory-journal-mcp',
            __mj_project_number: 5,
            __mj_project_registry: { 'memory-journal-mcp': { path: '.', project_number: 5 } },
        }
        const frozenCtx = deepFreezeContextClone(rawCtx)
        expect(frozenCtx['keep']).toBe('value')
        expect(Object.hasOwn(frozenCtx, '__mj_workspace_id')).toBe(false)
        expect(Object.hasOwn(frozenCtx, '__mj_project_number')).toBe(false)
        expect(Object.hasOwn(frozenCtx, '__mj_project_registry')).toBe(false)
        expect(Object.hasOwn(rawCtx, '__mj_workspace_id')).toBe(true)

        const pool = new WorkerSandboxPool({ 'memory-journal-mcp': { path: '.', project_number: 5 } }, { minInstances: 1, maxInstances: 1 })
        try {
            const res = await pool.execute(
                'return { val: context.visible, hasWs: "__mj_workspace_id" in context }',
                {},
                undefined,
                undefined,
                { visible: 42, __mj_workspace_id: 'memory-journal-mcp', __mj_project_number: 5 },
                undefined,
                undefined,
                { pinnedWorkspace: 'memory-journal-mcp', pinnedProject: 5 }
            )
            expect(res.success).toBe(true)
            expect(res.result).toEqual({ val: 42, hasWs: false })
        } finally {
            pool.dispose()
        }

        expect(toSnakeCaseKey('autoContext')).toBe('auto_context')
        expect(deepCamelToSnake({ autoContext: 'x', customCamelKey: 1 })).toEqual({
            auto_context: 'x',
            custom_camel_key: 1,
        })

        const batchHealed = applyArgInterceptions('batch_create_entries', [
            {
                entries: [
                    { content: 'a', _alias_derived_workspace: true },
                    { content: 'b' },
                ],
            },
        ])
        expect('args' in batchHealed).toBe(true)
    })

    it('L8, L9, L10, L11, L12, L13, L14 & AP1–AP4: hoists control-char regex, optimizes path-safety/chmod/scope/filter/team_create_entry/github cache, and bumps revision', async () => {
        const sanitized = markUntrustedContent('ok\tline1\n\u0007\u001b[31m\u2028line2')
        expect(sanitized).toContain('ok\tline1\n[31mline2')
        expect(sanitized).not.toContain('\u0007')
        expect(sanitized).not.toContain('\u2028')

        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mj-pass102-fs-'))
        try {
            const subDir = path.join(tmpDir, 'safe-sub')
            fs.mkdirSync(subDir, { recursive: true })
            expect(() => assertSafeDirectoryPath(subDir, [tmpDir])).not.toThrow()
            expect(() => assertSafeDirectoryPath(path.join(tmpDir, 'CON'), [tmpDir])).toThrow()
            expect(() =>
                assertSafeDirectoryPath(`${tmpDir}${path.sep}sub${path.sep}..${path.sep}..${path.sep}x`, [tmpDir])
            ).toThrow()

            const logFile = path.join(tmpDir, 'audit.log')
            await appendRegularFileNoFollow(logFile, 'hello\n')
            expect(fs.readFileSync(logFile, 'utf8')).toBe('hello\n')
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true })
        }

        const runtime = new ServerRuntime()
        const reg = { 'memory-journal-mcp': { path: '.', project_number: 5 } }
        const liveBriefing = {
            defaultWorkspaceId: 'memory-journal-mcp',
            defaultProjectNumber: 5,
            projectRegistry: reg,
        } as unknown as BriefingConfig
        const explicitArgs: Record<string, unknown> = { workspace_id: 'explicit-ws', content: 'hi' }
        applyCreateWorkspaceScope(
            { name: 'create_entry', arguments: explicitArgs },
            { runtime, briefingConfig: liveBriefing, projectRegistry: reg, defaultWorkspaceId: 'memory-journal-mcp', defaultProjectNumber: 5 },
            liveBriefing,
            runtime
        )
        expect(explicitArgs['workspace_id']).toBe('explicit-ws')

        const filterCfg = parseToolFilter('+write,+unknown_tool_pass102')
        expect(filterCfg.enabledTools.has('create_entry')).toBe(true)
        expect(filterCfg.enabledTools.has('unknown_tool_pass102')).toBe(true)

        // L13: team_create_entry passes hasAnchors: false when no anchors
        const pPath = path.join(os.tmpdir(), `mj-pass102-p-${crypto.randomUUID()}.db`)
        const tPath = path.join(os.tmpdir(), `mj-pass102-t-${crypto.randomUUID()}.db`)
        const pDb = new DatabaseAdapter(pPath, { projectRegistry: reg })
        const tDb = new DatabaseAdapter(tPath, { projectRegistry: reg })
        const prevAuthor = process.env['TEAM_AUTHOR']
        process.env['TEAM_AUTHOR'] = 'alice'
        try {
            await pDb.initialize()
            await tDb.initialize()
            const anchorSpy = vi.spyOn(tDb, 'getEntriesSharingAnchors')
            const res = (await callTool(
                'team_create_entry',
                {
                    content: 'Team entry without anchors',
                    workspace_id: 'memory-journal-mcp',
                    project_number: 5,
                    auto_link: true,
                },
                pDb,
                undefined,
                undefined,
                { runtime, projectRegistry: reg },
                undefined,
                tDb
            )) as { success: boolean }
            expect(res.success).toBe(true)
            expect(anchorSpy).not.toHaveBeenCalled()
        } finally {
            if (prevAuthor === undefined) delete process.env['TEAM_AUTHOR']
            else process.env['TEAM_AUTHOR'] = prevAuthor
            pDb.close()
            tDb.close()
            removeTempDb(pPath)
            removeTempDb(tPath)
        }

        // L14: getRepoContext checks cache before getRepoInfo, and getRepoInfo negative-caches errors
        const branchFn = vi.fn().mockRejectedValue(new Error('not a git repo'))
        const cache = new Map<string, unknown>()
        const fakeClient = {
            git: { branch: branchFn, getRemotes: vi.fn() },
            getCached: (k: string) => cache.get(k),
            setCache: (k: string, v: unknown) => cache.set(k, v),
        } as unknown as GitHubClient
        const repoMgr = new RepositoryManager(fakeClient)
        await repoMgr.getRepoInfo()
        await repoMgr.getRepoInfo()
        expect(branchFn).toHaveBeenCalledTimes(1)

        const gh = new GitHubIntegration('.')
        const ghClient = (gh as unknown as { client: GitHubClient; repositoryManager: RepositoryManager })
        const cachedCtx = {
            repoName: 'memory-journal-mcp',
            branch: 'main',
            commit: null,
            remoteUrl: 'https://github.com/o/r',
            projects: [],
            issues: [],
            milestones: [],
            pullRequests: [],
            workflowRuns: [],
        }
        ghClient.client.setCache('context:repo:o/r', cachedCtx)
        const getRepoInfoSpy = vi.spyOn(ghClient.repositoryManager, 'getRepoInfo')
        const ctxRes = await gh.getRepoContext(undefined, { owner: 'o', repo: 'r' })
        expect(ctxRes).toBe(cachedCtx)
        expect(getRepoInfoSpy).not.toHaveBeenCalled()

        // AP1-AP4
        expect(AUDIT_PROMPT_REVISION).toBe('2026-12-04-audit-pass140')
        const promptText =
            getPerformanceAuditPromptDefinition().handler(
                { target: 'memory-journal-mcp' },
                { searchByDateRange: () => ({ entries: [] }) } as unknown as IDatabaseAdapter
            ).messages[0]?.content.text ?? ''
        expect(promptText).toContain('discard already-hydrated objects')
        expect(promptText).toContain('projectRegistry')
        expect(promptText).toContain('chmod(0o600)')
    })
})
