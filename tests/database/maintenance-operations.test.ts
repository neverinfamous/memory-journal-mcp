import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as crypto from 'node:crypto'
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { MaintenanceOperations } from '../../src/database/sqlite-adapter/maintenance-operations.js'
import { VectorOperations } from '../../src/database/sqlite-adapter/vector-operations.js'
import { getTools, callTool } from '../../src/handlers/tools/index.js'
import { getLifecycleTools } from '../../src/handlers/tools/admin/lifecycle-tools.js'
import { ServerRuntime } from '../../src/utils/maintenance-lock.js'
import { runCheckEntryStaleness } from '../../src/handlers/tools/git-staleness.js'
import { convertKeysToSnakeCase } from '../../src/codemode/api/key-normalizer.js'

function getNative(adapter: DatabaseAdapter) {
    return (
        adapter as unknown as {
            connection: {
                getNativeDb: () => {
                    prepare: (sql: string) => { run: (...args: unknown[]) => void; get: () => unknown }
                    exec: (sql: string) => void
                }
            }
        }
    ).connection.getNativeDb()
}

describe('Physical SQLite Maintenance & Optimization', () => {
    let tempDir: string
    let dbPath: string
    let db: DatabaseAdapter
    let prevDbKey: string | undefined
    let prevMjKey: string | undefined

    beforeEach(async () => {
        prevDbKey = process.env['DB_ENCRYPTION_KEY']
        prevMjKey = process.env['MJ_DB_ENCRYPTION_KEY']
        process.env['DB_ENCRYPTION_KEY'] = ''
        process.env['MJ_DB_ENCRYPTION_KEY'] = ''

        tempDir = path.join(os.tmpdir(), `mj-maint-test-${crypto.randomUUID()}`)
        fs.mkdirSync(tempDir, { recursive: true })
        dbPath = path.join(tempDir, 'test.db')
        db = new DatabaseAdapter(dbPath)
        await db.initialize()
    })

    afterEach(() => {
        try {
            db.close()
        } catch {
            // already closed
        }
        fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
        if (prevDbKey !== undefined) process.env['DB_ENCRYPTION_KEY'] = prevDbKey
        else delete process.env['DB_ENCRYPTION_KEY']
        if (prevMjKey !== undefined) process.env['MJ_DB_ENCRYPTION_KEY'] = prevMjKey
        else delete process.env['MJ_DB_ENCRYPTION_KEY']
    })

    it('prunes dead zero-usage tags, reconciles usage_count, compacts FTS5, checkpoints WAL, and runs conditional VACUUM', () => {
        db.createEntry({
            content: 'Active entry with canonical tag',
            tags: ['active-tag'],
            workspaceId: 'memory-journal-mcp',
            projectNumber: 5,
        })

        getNative(db).prepare("INSERT INTO tags (name, usage_count) VALUES ('obsolete-tag', 0)").run()
        getNative(db).prepare("UPDATE tags SET usage_count = 99 WHERE name = 'active-tag'").run()

        const dry = db.optimizeDatabase({ dryRun: true, vacuum: 'never' })
        expect(dry.integrityOk).toBe(true)
        expect(dry.foreignKeysOk).toBe(true)
        expect(dry.deadTagsPruned).toBe(1)
        expect(dry.vacuumSkippedReason).toBe('disabled')
        expect(dry.dryRun).toBe(true)

        const live = db.optimizeDatabase({ vacuum: 'always' })
        expect(live.integrityOk).toBe(true)
        expect(live.foreignKeysOk).toBe(true)
        expect(live.deadTagsPruned).toBe(1)
        expect(live.tagCountsReconciled).toBe(1)
        expect(live.ftsOptimized).toBe(true)
        expect(live.plannerOptimized).toBe(true)
        expect(live.walCheckpointed).toBe(true)
        expect(live.walBusy).toBe(0)
        expect(live.vacuumed).toBe(true)
        expect(live.freelistCountAfter).toBe(0)
        expect(live.sizeBytesAfter).toBeGreaterThan(0)

        const tagsAfter = db.listTags('memory-journal-mcp', 5)
        expect(tagsAfter.map((t) => ({ name: t.name, usageCount: t.usageCount }))).toEqual([
            { name: 'active-tag', usageCount: 1 },
        ])
    })

    it('skips VACUUM below auto freelist threshold and when free disk space is < 2x database size', () => {
        db.createEntry({
            content: 'Sample entry for freelist threshold test',
            workspaceId: 'memory-journal-mcp',
            projectNumber: 5,
        })

        const autoSkip = db.optimizeDatabase({ vacuum: 'auto', freelistThreshold: 0.99 })
        expect(autoSkip.vacuumed).toBe(false)
        expect(autoSkip.vacuumSkippedReason).toBe('below_freelist_threshold')

        const conn = (db as unknown as { connection: ConstructorParameters<typeof VectorOperations>[0] })
            .connection
        const maint = new MaintenanceOperations(conn, new VectorOperations(conn), () => 1)
        const lowDisk = maint.optimizeDatabase({ vacuum: 'always' })
        expect(lowDisk.vacuumed).toBe(false)
        expect(lowDisk.vacuumSkippedReason).toBe('insufficient_disk_space')
    })

    it('fails closed on foreign key violations without mutating tags or running VACUUM', () => {
        db.createEntry({
            content: 'Tagged entry',
            tags: ['keep-me', 'unused-tag'],
            workspaceId: 'memory-journal-mcp',
            projectNumber: 5,
        })
        getNative(db).exec("PRAGMA foreign_keys = OFF; DELETE FROM tags WHERE name = 'keep-me'; PRAGMA foreign_keys = ON;")

        const res = db.optimizeDatabase({ vacuum: 'always' })
        expect(res.foreignKeysOk).toBe(false)
        expect(res.foreignKeyViolations).toBeGreaterThan(0)
        expect(res.vacuumed).toBe(false)
        expect(res.vacuumSkippedReason).toBe('integrity_or_fk_check_failed')
        expect(res.deadTagsPruned).toBe(0)
    })

    it('executes optimize_database and run_auto_prune across personal and team targets via tool handlers', async () => {
        const teamDbPath = path.join(tempDir, 'team.db')
        const teamDb = new DatabaseAdapter(teamDbPath)
        await teamDb.initialize()
        teamDb.applyTeamSchema()

        try {
            const pEntry = db.createEntry({
                content: 'Personal ephemeral note',
                tags: ['temp-p'],
                impactScore: 0.1,
                trustScore: 0.1,
                validationStatus: 'none',
                workspaceId: 'memory-journal-mcp',
                projectNumber: 5,
            })
            const tEntry = teamDb.createEntry({
                content: 'Team ephemeral note',
                tags: ['temp-t'],
                impactScore: 0.1,
                trustScore: 0.1,
                validationStatus: 'none',
                workspaceId: 'memory-journal-mcp',
                projectNumber: 5,
            })

            const oldDate = '2026-01-01T00:00:00.000Z'
            getNative(db)
                .prepare('UPDATE memory_journal SET timestamp = ? WHERE id = ?')
                .run(oldDate, pEntry.id)
            getNative(teamDb)
                .prepare('UPDATE memory_journal SET timestamp = ? WHERE id = ?')
                .run(oldDate, tEntry.id)

            const registered = getTools(db, null, undefined, undefined, undefined, teamDb)
            expect(registered.some((t) => t.name === 'optimize_database')).toBe(true)

            const tools = getLifecycleTools({ db, teamDb, progress: null })
            const pruneTool = tools.find((t) => t.name === 'run_auto_prune')
            const optTool = tools.find((t) => t.name === 'optimize_database')
            expect(pruneTool).toBeDefined()
            expect(optTool).toBeDefined()

            const pruneRes = (await pruneTool!.handler({
                target: 'both',
                prune_older_than_days: 5,
                importance_threshold: 0.8,
                workspace_id: '*',
            })) as Record<string, unknown>

            expect(pruneRes['success']).toBe(true)
            expect(pruneRes['prunedCount']).toBe(1)
            expect(
                (pruneRes['teamResult'] as { prunedCount?: number } | undefined)?.prunedCount
            ).toBe(1)

            const optRes = (await optTool!.handler({
                target: 'both',
                vacuum: 'always',
            })) as {
                success?: boolean
                target?: string
                personal?: { integrityOk: boolean; vacuumed: boolean }
                team?: { integrityOk: boolean; vacuumed: boolean }
            }

            expect(optRes.success).toBe(true)
            expect(optRes.target).toBe('both')
            expect(optRes.personal?.integrityOk).toBe(true)
            expect(optRes.personal?.vacuumed).toBe(true)
            expect(optRes.team?.integrityOk).toBe(true)
            expect(optRes.team?.vacuumed).toBe(true)
        } finally {
            teamDb.close()
        }
    })

    it('skips invalidated anchors by default in check_entry_staleness unless include_invalidated is true', async () => {
        fs.mkdirSync(path.join(tempDir, 'src'), { recursive: true })
        fs.writeFileSync(path.join(tempDir, 'src', 'exists.ts'), 'export const x = 1\n')

        const entry = db.createEntry({
            content: 'Entry with one valid and one invalidated anchor',
            workspaceId: 'test-ws',
            projectNumber: 1,
            anchors: [
                { anchorPath: 'src/exists.ts', anchorType: 'file', status: 'valid' },
                { anchorPath: 'src/deleted.ts', anchorType: 'file', status: 'invalidated' },
            ],
        })

        const cfg = {
            projectRegistry: {
                'test-ws': { path: tempDir, project_number: 1 },
            },
        }
        const countCommits = async (): Promise<number> => 0

        const defaultRes = (await runCheckEntryStaleness(
            { entry_id: entry.id, workspace_id: 'test-ws', project_number: 1 },
            { db, progress: null, config: cfg },
            countCommits
        )) as { results?: { path: string }[] }
        expect(defaultRes.results?.map((r) => r.path)).toEqual(['src/exists.ts'])

        const fullRes = (await runCheckEntryStaleness(
            {
                entry_id: entry.id,
                workspace_id: 'test-ws',
                project_number: 1,
                include_invalidated: true,
            },
            { db, progress: null, config: cfg },
            countCommits
        )) as { results?: { path: string }[] }
        expect(fullRes.results?.map((r) => r.path).sort()).toEqual([
            'src/deleted.ts',
            'src/exists.ts',
        ])
    })

    it('heals previously invalidated anchors back to valid when include_invalidated is true and file exists with 0 commits', async () => {
        fs.mkdirSync(path.join(tempDir, 'src'), { recursive: true })
        fs.writeFileSync(path.join(tempDir, 'src', 'restored.ts'), 'export const ok = true\n')

        const entry = db.createEntry({
            content: 'Entry with restored anchor',
            workspaceId: 'test-ws',
            projectNumber: 1,
            anchors: [
                { anchorPath: 'src/restored.ts', anchorType: 'file', status: 'invalidated' },
            ],
        })

        const cfg = {
            projectRegistry: {
                'test-ws': { path: tempDir, project_number: 1 },
            },
        }
        const countCommits = async (): Promise<number> => 0

        const res = (await runCheckEntryStaleness(
            {
                entry_id: entry.id,
                workspace_id: 'test-ws',
                project_number: 1,
                include_invalidated: true,
            },
            { db, progress: null, config: cfg },
            countCommits
        )) as { results?: { path: string; oldStatus: string; newStatus: string }[] }

        expect(res.results).toEqual([
            expect.objectContaining({
                path: 'src/restored.ts',
                oldStatus: 'invalidated',
                newStatus: 'valid',
            }),
        ])
        expect(db.getAnchorsByEntryId(entry.id, 'test-ws')[0]?.status).toBe('valid')
    })

    it('preserves target parameter in Code Mode normalization for optimizeDatabase and runAutoPrune while keeping mergeTags alias', () => {
        expect(convertKeysToSnakeCase({ target: 'both', dryRun: true }, 'optimizeDatabase')).toEqual({
            target: 'both',
            dry_run: true,
        })
        expect(convertKeysToSnakeCase({ target: 'team', dryRun: true }, 'runAutoPrune')).toEqual({
            target: 'team',
            dry_run: true,
        })
        expect(convertKeysToSnakeCase({ source: 'old-tag', target: 'new-tag' }, 'mergeTags')).toEqual({
            source_tag: 'old-tag',
            target_tag: 'new-tag',
        })
    })

    it('returns CONFIGURATION_ERROR for target: "team" without teamDb, skips team on target: "both", defaults {} cleanly, and rejects vacuum: "invalid"', async () => {
        const runtime = new ServerRuntime()
        const teamMissing = (await callTool(
            'optimize_database',
            { target: 'team' },
            db,
            undefined,
            undefined,
            { runtime }
        )) as { success: boolean; code?: string }
        expect(teamMissing.success).toBe(false)
        expect(teamMissing.code).toBe('CONFIGURATION_ERROR')

        const bothMissingTeam = (await callTool(
            'optimize_database',
            { target: 'both', dry_run: true },
            db,
            undefined,
            undefined,
            { runtime }
        )) as { success: boolean; target?: string; teamSkippedReason?: string; dryRun?: boolean }
        expect(bothMissingTeam.success).toBe(true)
        expect(bothMissingTeam.target).toBe('both')
        expect(bothMissingTeam.teamSkippedReason).toBe('team_db_not_configured')
        expect(bothMissingTeam.dryRun).toBe(true)

        const defaultsRes = (await callTool(
            'optimize_database',
            {},
            db,
            undefined,
            undefined,
            { runtime }
        )) as { success: boolean; target?: string; dryRun?: boolean; integrityOk?: boolean; foreignKeysOk?: boolean }
        expect(defaultsRes.success).toBe(true)
        expect(defaultsRes.target).toBe('personal')
        expect(defaultsRes.dryRun).toBe(false)
        expect(defaultsRes.integrityOk).toBe(true)
        expect(defaultsRes.foreignKeysOk).toBe(true)

        const badVacuum = (await callTool(
            'optimize_database',
            { vacuum: 'invalid' },
            db,
            undefined,
            undefined,
            { runtime }
        )) as { success: boolean; code?: string }
        expect(badVacuum.success).toBe(false)
        expect(badVacuum.code).toBe('VALIDATION_ERROR')
    })
})
