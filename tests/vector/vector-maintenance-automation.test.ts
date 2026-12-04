/**
 * Regression & integration tests for automated vector maintenance & SQLite hygiene:
 * - Post-VACUUM WAL truncation inside `optimizeDatabase`
 * - CLI `admin rebuild-index --all-workspaces` unscoped upgrade + fail-closed conflict checks
 * - Async `background: true` + single-flight `rebuildProgress` on `rebuild_vector_index` & team parity
 * - Post-boot format-upgrade policy (`evaluateManagerFormatUpgrade` & `schedulePostBootFormatUpgrade`)
 * - Transient surfacing in `memory://health` (personal + team) and `memory://briefing`
 */

import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { Command } from 'commander'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { VectorSearchManager } from '../../src/vector/vector-search-manager/index.js'
import { rebuildIndexAction } from '../../src/cli/commands/admin.js'
import { getAdminTools } from '../../src/handlers/tools/admin/index.js'
import { getMiscSearchTools } from '../../src/handlers/tools/search/misc-tools.js'
import { getTeamVectorTools } from '../../src/handlers/tools/team/vector-tools.js'
import { healthResource } from '../../src/handlers/resources/core/health.js'
import { briefingResource } from '../../src/handlers/resources/core/briefing/index.js'
import {
    evaluateManagerFormatUpgrade,
    schedulePostBootFormatUpgrade,
} from '../../src/server/mcp-server/vector-format-upgrade.js'
import type { ToolContext } from '../../src/types/index.js'
import type { ResourceContext } from '../../src/handlers/resources/shared.js'

const DIMS = 8

class StubVectorManager extends VectorSearchManager {
    public delayEmbedMs = 0
    public lastRebuildOpts: unknown = null

    constructor(db: DatabaseAdapter) {
        super(db, { modelName: 'stub/test-embedder' })
    }

    public override async generateEmbedding(text: string): Promise<Float32Array> {
        if (this.delayEmbedMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, this.delayEmbedMs))
        }
        const vec = new Float32Array(DIMS)
        for (let i = 0; i < text.length; i++) {
            vec[i % DIMS] = (vec[i % DIMS] ?? 0) + (text.charCodeAt(i) % 17)
        }
        let norm = 0
        for (let i = 0; i < DIMS; i++) norm += (vec[i] ?? 0) * (vec[i] ?? 0)
        norm = Math.sqrt(norm) || 1
        for (let i = 0; i < DIMS; i++) vec[i] = (vec[i] ?? 0) / norm
        return vec
    }
}

async function createStaleDb(dbPath = ':memory:'): Promise<{
    db: DatabaseAdapter
    vm: StubVectorManager
}> {
    const db = new DatabaseAdapter(dbPath)
    await db.initialize()
    const vm = new StubVectorManager(db)
    await vm.initialize()

    const e1 = db.createEntry({ content: 'Alpha architecture note', workspaceId: 'ws-a' })
    const e2 = db.createEntry({ content: 'Beta deployment checklist', workspaceId: 'ws-b' })
    await vm.addEntry(e1)
    await vm.addEntry(e2)
    // Simulate legacy v1 embedding format metadata
    db.setVectorMetadata('embedding_format_version', '1')
    return { db, vm }
}

describe('Vector maintenance automation & SQLite hygiene', () => {
    afterEach(() => {
        vi.restoreAllMocks()
    })

    it('truncates WAL to 0 bytes immediately after VACUUM in optimizeDatabase', async () => {
        const tmpDir = path.join(os.tmpdir(), `mj-opt-wal-${crypto.randomUUID()}`)
        fs.mkdirSync(tmpDir, { recursive: true })
        const dbPath = path.join(tmpDir, 'test.db')
        const db = new DatabaseAdapter(dbPath)
        try {
            await db.initialize()
            for (let i = 0; i < 40; i++) {
                db.createEntry({
                    content: `Payload ${String(i)} ${'x'.repeat(2000)}`,
                    workspaceId: 'ws-opt',
                })
            }
            const res = db.optimizeDatabase({ vacuum: 'always' })
            expect(res.integrityOk).toBe(true)
            expect(res.foreignKeysOk).toBe(true)
            expect(res.vacuumed).toBe(true)
            expect(res.walCheckpointed).toBe(true)
            expect(res.walBusy).toBe(0)

            const walPath = `${dbPath}-wal`
            const walSize = fs.existsSync(walPath) ? fs.statSync(walPath).size : 0
            expect(walSize).toBe(0)
        } finally {
            db.close()
            fs.rmSync(tmpDir, { recursive: true, force: true })
        }
    })

    it('supports CLI admin rebuild-index --all-workspaces and fails closed on conflicts or bare wildcard', async () => {
        const origKey = process.env['DB_ENCRYPTION_KEY']
        const origMjKey = process.env['MJ_DB_ENCRYPTION_KEY']
        process.env['DB_ENCRYPTION_KEY'] = ''
        process.env['MJ_DB_ENCRYPTION_KEY'] = ''

        const tmpDir = path.join(os.tmpdir(), `mj-cli-rebuild-${crypto.randomUUID()}`)
        fs.mkdirSync(tmpDir, { recursive: true })
        const dbPath = path.join(tmpDir, 'cli.db')

        try {
            const initDb = new DatabaseAdapter(dbPath)
            await initDb.initialize()
            initDb.createEntry({ content: 'Workspace A note', workspaceId: 'ws-a' })
            initDb.close()

            const rebuildSpy = vi
                .spyOn(VectorSearchManager.prototype, 'rebuildIndex')
                .mockResolvedValue({ success: true, indexed: 1, failed: 0, firstError: null })
            const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
            vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
            vi.spyOn(process.stdout, 'write').mockImplementation(() => true)

            const makeCmd = (): Command =>
                ({
                    name: () => 'rebuild-index',
                    optsWithGlobals: () => ({ db: dbPath }),
                    getOptionValueSource: () => undefined,
                }) as unknown as Command

            await rebuildIndexAction({ db: dbPath, allWorkspaces: true, json: true }, makeCmd())
            expect(exitSpy).not.toHaveBeenCalled()
            expect(rebuildSpy).toHaveBeenCalledWith(undefined, { workspaceId: '*' })

            // Bare --workspace * without --all-workspaces must fail closed
            rebuildSpy.mockClear()
            await rebuildIndexAction({ db: dbPath, workspace: '*', json: true }, makeCmd())
            expect(exitSpy).toHaveBeenCalledWith(1)
            expect(rebuildSpy).not.toHaveBeenCalled()

            // Conflicting --all-workspaces + concrete --workspace must fail closed
            exitSpy.mockClear()
            await rebuildIndexAction(
                { db: dbPath, allWorkspaces: true, workspace: 'ws-a', json: true },
                makeCmd()
            )
            expect(exitSpy).toHaveBeenCalledWith(1)
            expect(rebuildSpy).not.toHaveBeenCalled()
        } finally {
            if (origKey === undefined) delete process.env['DB_ENCRYPTION_KEY']
            else process.env['DB_ENCRYPTION_KEY'] = origKey
            if (origMjKey === undefined) delete process.env['MJ_DB_ENCRYPTION_KEY']
            else process.env['MJ_DB_ENCRYPTION_KEY'] = origMjKey
            fs.rmSync(tmpDir, { recursive: true, force: true })
        }
    })

    it('supports background: true single-flight rebuild and live progress on personal & team tools', async () => {
        const { db, vm } = await createStaleDb()
        const { db: teamDb, vm: teamVm } = await createStaleDb()
        try {
            vm.delayEmbedMs = 15
            const ctx = {
                db,
                vectorManager: vm,
                teamDb,
                teamVectorManager: teamVm,
                config: {},
            } as unknown as ToolContext

            const rebuildTool = getAdminTools(ctx).find((t) => t.name === 'rebuild_vector_index')
            const statsTool = getMiscSearchTools(ctx).find((t) => t.name === 'get_vector_index_stats')
            const teamRebuildTool = getTeamVectorTools(ctx).find(
                (t) => t.name === 'team_rebuild_vector_index'
            )
            const teamStatsTool = getTeamVectorTools(ctx).find(
                (t) => t.name === 'team_get_vector_index_stats'
            )

            expect(rebuildTool).toBeDefined()
            expect(statsTool).toBeDefined()
            expect(teamRebuildTool).toBeDefined()
            expect(teamStatsTool).toBeDefined()

            const first = (await rebuildTool!.handler({
                workspace_id: '*',
                background: true,
            })) as Record<string, unknown>
            expect(first['success']).toBe(true)
            expect(first['started']).toBe(true)
            expect(first['alreadyRunning']).toBe(false)
            expect(first['totalEntries']).toBe(2)
            expect(first['rebuildInProgress']).toBe(true)

            const second = (await rebuildTool!.handler({
                workspace_id: '*',
                background: true,
            })) as Record<string, unknown>
            expect(second['success']).toBe(true)
            expect(second['started']).toBe(false)
            expect(second['alreadyRunning']).toBe(true)

            // Wait for background rebuild to finish cleanly via bounded poll
            await vi.waitFor(
                () => {
                    const st = statsTool!.handler({}) as Record<string, unknown>
                    expect(st['rebuildInProgress']).toBe(false)
                    expect(st['formatVersionStale']).toBe(false)
                },
                { timeout: 5_000, interval: 20 }
            )

            // Team parity check
            const teamFirst = (await teamRebuildTool!.handler({
                workspace_id: '*',
                background: true,
            })) as Record<string, unknown>
            expect(teamFirst['success']).toBe(true)
            expect(teamFirst['started']).toBe(true)
            await vi.waitFor(
                () => {
                    const st = teamStatsTool!.handler({}) as Record<string, unknown>
                    expect(st['rebuildInProgress']).toBe(false)
                    expect(st['formatVersionStale']).toBe(false)
                },
                { timeout: 5_000, interval: 20 }
            )
        } finally {
            await vm.dispose()
            await teamVm.dispose()
            db.close()
            teamDb.close()
        }
    })

    it('applies post-boot format-upgrade policy: small auto, large advised unless --auto-upgrade-vectors', async () => {
        const { db, vm } = await createStaleDb()
        try {
            const bgSpy = vi.spyOn(vm, 'startBackgroundRebuild').mockReturnValue({
                started: true,
                alreadyRunning: false,
                totalEntries: 2,
                progress: null,
            })

            // Small corpus (2 <= 10) -> starts with batchDelayMs: 0
            expect(
                evaluateManagerFormatUpgrade(vm, 'personal', {
                    autoUpgradeVectors: false,
                    smallCorpusMaxEntries: 10,
                    isCancelled: () => false,
                })
            ).toBe('started')
            expect(bgSpy).toHaveBeenCalledWith(
                { workspaceId: '*', allowFormatUpgrade: true, batchDelayMs: 0 },
                undefined
            )

            // Large corpus (2 > 1) without opt-in -> advised only
            bgSpy.mockClear()
            expect(
                evaluateManagerFormatUpgrade(vm, 'personal', {
                    autoUpgradeVectors: false,
                    smallCorpusMaxEntries: 1,
                    isCancelled: () => false,
                })
            ).toBe('advised')
            expect(bgSpy).not.toHaveBeenCalled()

            // Large corpus with autoUpgradeVectors: true -> starts throttled
            expect(
                evaluateManagerFormatUpgrade(vm, 'personal', {
                    autoUpgradeVectors: true,
                    smallCorpusMaxEntries: 1,
                    isCancelled: () => false,
                })
            ).toBe('started')
            expect(bgSpy).toHaveBeenCalledWith(
                { workspaceId: '*', allowFormatUpgrade: true, batchDelayMs: 50 },
                undefined
            )

            // Timer cleanup cancels scheduled upgrade before firing
            bgSpy.mockClear()
            const cancel = schedulePostBootFormatUpgrade(Promise.resolve(), {
                primaryVectorManager: vm,
                autoUpgradeVectors: true,
                isCancelled: () => false,
                delayMs: 50,
                smallCorpusMaxEntries: 10,
            })
            await Promise.resolve()
            cancel()
            expect(bgSpy).not.toHaveBeenCalled()
        } finally {
            await vm.dispose()
            db.close()
        }
    })

    it('surfaces stale status in memory://health and transiently in memory://briefing until upgraded', async () => {
        const { db, vm } = await createStaleDb()
        const { db: teamDb, vm: teamVm } = await createStaleDb()
        try {
            const resCtx = {
                db,
                vectorManager: vm,
                teamDb,
                teamVectorManager: teamVm,
                briefingConfig: {
                    includeTeam: false,
                    entryCount: 1,
                    summaryCount: 0,
                    commitCount: 0,
                    insights: false,
                    graph: false,
                },
            } as unknown as ResourceContext

            // Health exposes formatVersionStale & rebuildInProgress for personal + team
            const healthRes = await healthResource.handler('memory://health', resCtx)
            const healthData = healthRes.data as {
                vectorIndex: { formatVersionStale: boolean; rebuildInProgress: boolean }
                teamDatabase: {
                    vectorIndex: { formatVersionStale: boolean; rebuildInProgress: boolean }
                }
            }
            expect(healthData.vectorIndex.formatVersionStale).toBe(true)
            expect(healthData.vectorIndex.rebuildInProgress).toBe(false)
            expect(healthData.teamDatabase.vectorIndex.formatVersionStale).toBe(true)

            // Briefing shows transient 1-line notice while stale
            const staleBriefing = await briefingResource.handler('memory://briefing', resCtx)
            expect(String(staleBriefing.data)).toContain('Vector Maintenance')
            expect(String(staleBriefing.data)).toContain('--all-workspaces')

            // Briefing suppresses notice while rebuild is already in progress
            vi.spyOn(vm, 'isRebuildInProgress').mockReturnValue(true)
            vi.spyOn(teamVm, 'isRebuildInProgress').mockReturnValue(true)
            const runningBriefing = await briefingResource.handler('memory://briefing', resCtx)
            expect(String(runningBriefing.data)).not.toContain('Vector Maintenance')
            vi.restoreAllMocks()

            // Once upgraded to v2, notice disappears permanently from briefing and health flips false
            await vm.rebuildIndex(undefined, { workspaceId: '*' })
            await teamVm.rebuildIndex(undefined, { workspaceId: '*' })

            const cleanBriefing = await briefingResource.handler('memory://briefing', resCtx)
            expect(String(cleanBriefing.data)).not.toContain('Vector Maintenance')

            const cleanHealth = (await healthResource.handler('memory://health', resCtx)).data as {
                vectorIndex: { formatVersionStale: boolean }
                teamDatabase: { vectorIndex: { formatVersionStale: boolean } }
            }
            expect(cleanHealth.vectorIndex.formatVersionStale).toBe(false)
            expect(cleanHealth.teamDatabase.vectorIndex.formatVersionStale).toBe(false)
        } finally {
            await vm.dispose()
            await teamVm.dispose()
            db.close()
            teamDb.close()
        }
    })
})
