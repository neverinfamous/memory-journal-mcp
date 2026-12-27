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
import { parseToolFilter } from '../../src/filtering/tool-filter.js'
import { MaintenanceManager } from '../../src/utils/maintenance-lock.js'
import {
    evaluateManagerFormatUpgrade,
    schedulePostBootFormatUpgrade,
} from '../../src/server/mcp-server/vector-format-upgrade.js'
import type { ToolContext } from '../../src/types/index.js'
import type { ResourceContext } from '../../src/handlers/resources/shared.js'

const DIMS = 8

class StubVectorManager extends VectorSearchManager {
    public embedGate: Promise<void> | null = null
    public lastRebuildOpts: unknown = null

    constructor(db: DatabaseAdapter) {
        super(db, { modelName: 'stub/test-embedder' })
    }

    public override async generateEmbedding(text: string): Promise<Float32Array> {
        if (this.embedGate !== null) {
            await this.embedGate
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
            const prevExitCode = process.exitCode
            try {
                rebuildSpy.mockClear()
                process.exitCode = undefined
                await rebuildIndexAction({ db: dbPath, workspace: '*', json: true }, makeCmd())
                expect(exitSpy).not.toHaveBeenCalled()
                expect(process.exitCode).toBe(1)
                expect(rebuildSpy).not.toHaveBeenCalled()

                // Conflicting --all-workspaces + concrete --workspace must fail closed
                exitSpy.mockClear()
                process.exitCode = undefined
                await rebuildIndexAction(
                    { db: dbPath, allWorkspaces: true, workspace: 'ws-a', json: true },
                    makeCmd()
                )
                expect(exitSpy).not.toHaveBeenCalled()
                expect(process.exitCode).toBe(1)
                expect(rebuildSpy).not.toHaveBeenCalled()
            } finally {
                process.exitCode = prevExitCode
            }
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
            let releaseEmbed!: () => void
            vm.embedGate = new Promise<void>((resolve) => {
                releaseEmbed = resolve
            })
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

            releaseEmbed()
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

    it('M1: fails closed on MAINTENANCE_MODE for background rebuild and clears progress on sync wrapJob throw', async () => {
        const { db, vm } = await createStaleDb()
        const { db: teamDb, vm: teamVm } = await createStaleDb()
        try {
            const maintenanceManager = new MaintenanceManager()
            await maintenanceManager.acquireMaintenanceLock()

            const ctx = {
                db,
                vectorManager: vm,
                teamDb,
                teamVectorManager: teamVm,
                config: { runtime: { maintenanceManager } },
            } as unknown as ToolContext

            const rebuildTool = getAdminTools(ctx).find((t) => t.name === 'rebuild_vector_index')
            const teamRebuildTool = getTeamVectorTools(ctx).find(
                (t) => t.name === 'team_rebuild_vector_index'
            )

            const personalRes = (await rebuildTool!.handler({
                workspace_id: '*',
                background: true,
                session_id: 'sess-m1',
            })) as Record<string, unknown>
            expect(personalRes['success']).toBe(false)
            expect(personalRes['code']).toBe('MAINTENANCE_MODE')
            expect(vm.isRebuildInProgress()).toBe(false)

            const teamRes = (await teamRebuildTool!.handler({
                workspace_id: '*',
                background: true,
            })) as Record<string, unknown>
            expect(teamRes['success']).toBe(false)
            expect(teamRes['code']).toBe('MAINTENANCE_MODE')
            expect(teamVm.isRebuildInProgress()).toBe(false)

            maintenanceManager.releaseMaintenanceLock()

            // Synchronous wrapJob throw must reset rebuildProgress instead of leaking phantom state
            expect(() =>
                vm.startBackgroundRebuild({ workspaceId: '*' }, () => {
                    throw new Error('sync wrapper boom')
                })
            ).toThrow('sync wrapper boom')
            expect(vm.getRebuildProgress()).toBeNull()
            expect(vm.isRebuildInProgress()).toBe(false)
        } finally {
            await vm.dispose()
            await teamVm.dispose()
            db.close()
            teamDb.close()
        }
    })

    it('M2: emits dual personal+team commands for scope=both, respects tool filter, and enforces Team RBAC in briefing', async () => {
        const { db, vm } = await createStaleDb()
        const { db: teamDb, vm: teamVm } = await createStaleDb()
        try {
            const baseBriefingConfig = {
                includeTeam: false,
                entryCount: 1,
                summaryCount: 0,
                commitCount: 0,
                insights: false,
                graph: false,
            }

            // Both personal and team stale -> both commands included
            const bothRes = await briefingResource.handler('memory://briefing', {
                db,
                vectorManager: vm,
                teamDb,
                teamVectorManager: teamVm,
                briefingConfig: baseBriefingConfig,
            } as unknown as ResourceContext)
            const bothText = String(bothRes.data)
            expect(bothText).toContain('personal + team')
            expect(bothText).toContain('rebuild_vector_index')
            expect(bothText).toContain('team_rebuild_vector_index')
            expect(bothText).toContain('admin rebuild-index --all-workspaces')
            expect(bothText).toContain('admin rebuild-index --team --all-workspaces')

            // Filtered preset excluding admin rebuild_vector_index -> CLI fallback only
            const starterRes = await briefingResource.handler('memory://briefing', {
                db,
                vectorManager: vm,
                filterConfig: parseToolFilter('starter'),
                briefingConfig: baseBriefingConfig,
            } as unknown as ResourceContext)
            const starterText = String(starterRes.data)
            expect(starterText).toContain('Vector Maintenance')
            expect(starterText).not.toContain('rebuild_vector_index')
            expect(starterText).toContain('admin rebuild-index --all-workspaces')

            // Active Team RBAC denying caller -> team count/notice hidden, personal only
            teamDb.addTeamMember('other-admin', 'admin', 'system')
            const rbacRes = await briefingResource.handler('memory://briefing', {
                db,
                vectorManager: vm,
                teamDb,
                teamVectorManager: teamVm,
                runtime: { teamDefaultRole: 'denied' },
                briefingConfig: baseBriefingConfig,
            } as unknown as ResourceContext)
            const rbacText = String(rbacRes.data)
            expect(rbacText).toContain('(personal, 2 vectors)')
            expect(rbacText).not.toContain('team_rebuild_vector_index')
            expect(rbacText).not.toContain('--team')
        } finally {
            await vm.dispose()
            await teamVm.dispose()
            db.close()
            teamDb.close()
        }
    })

    it('M3 & M4: honors early cancel() + rejecting afterInit cleanly and aborts batchDelayMs immediately on dispose()', async () => {
        const { db, vm } = await createStaleDb()
        try {
            const bgSpy = vi.spyOn(vm, 'startBackgroundRebuild')

            // Early cancel() before afterInit settles (without external isCancelled) + rejecting promise
            vi.useFakeTimers()
            try {
                let rejectInit!: (err: Error) => void
                const rejectingInit = new Promise<void>((_resolve, reject) => {
                    rejectInit = reject
                })
                const cancel = schedulePostBootFormatUpgrade(rejectingInit, {
                    primaryVectorManager: vm,
                    autoUpgradeVectors: true,
                    isCancelled: () => false,
                    delayMs: 10,
                    smallCorpusMaxEntries: 10,
                })
                cancel()
                rejectInit(new Error('init failed'))
                await vi.advanceTimersByTimeAsync(50)
                expect(bgSpy).not.toHaveBeenCalled()
            } finally {
                vi.useRealTimers()
            }
            bgSpy.mockRestore()

            // M4: dispose() wakes and aborts a 1000ms batchDelayMs immediately without blocking
            let firstBatchStartedResolve!: () => void
            const firstBatchStarted = new Promise<void>((resolve) => {
                firstBatchStartedResolve = resolve
            })
            const origEmbed = vm.generateEmbedding.bind(vm)
            vi.spyOn(vm, 'generateEmbedding').mockImplementation(async (text: string) => {
                const vec = await origEmbed(text)
                firstBatchStartedResolve()
                return vec
            })
            const startMs = Date.now()
            vm.startBackgroundRebuild({ workspaceId: '*', batchSize: 1, batchDelayMs: 1_000 })
            await firstBatchStarted
            await vm.dispose(2_000)
            expect(Date.now() - startMs).toBeLessThan(600)
            expect(vm.isRebuildInProgress()).toBe(false)
        } finally {
            await vm.dispose().catch(() => undefined)
            db.close()
        }
    })
})
