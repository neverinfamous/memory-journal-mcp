import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { Database } from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import {
    buildAnchorSeedCte,
    matchesAnchorPath,
    normalizeSearchAnchorPath,
} from '../../src/database/sqlite-adapter/entries/search/filter-clauses.js'
import { normalizeAnchorFilePath } from '../../src/database/sqlite-adapter/repo-map-anchors.js'
import { convertKeysToSnakeCase } from '../../src/codemode/api/param-normalizer.js'
import { applyArgInterceptions } from '../../src/codemode/param-normalizer.js'
import { createGetConfigInterceptor } from '../../src/codemode/proxy-helpers.js'
import { createShimReadResourceHandler } from '../../src/codemode/worker/mj-shim-db-domains.js'
import {
    isFilterEffectivelyReadOnly,
    parseToolFilter,
} from '../../src/filtering/tool-filter.js'
import { DEFAULT_BRIEFING_CONFIG } from '../../src/handlers/resources/shared.js'
import { getCoreTools as getAdminCoreTools } from '../../src/handlers/tools/admin/core-tools.js'
import { UpdateEntrySchema } from '../../src/handlers/tools/admin/schemas/crud-batch-schemas.js'
import { updateConfigurationSchema } from '../../src/handlers/tools/admin/update_configuration.js'
import { deepCamelToSnake as dispatchDeepCamelToSnake } from '../../src/handlers/tools/codemode/dispatch-key-normalizer.js'
import { CreateEntrySchema } from '../../src/handlers/tools/core/schemas.js'
import { evaluateAnchorStaleness } from '../../src/handlers/tools/git-staleness.js'
import { assertNoConflictingGitTargets } from '../../src/handlers/tools/git-workdir.js'
import { callTool } from '../../src/handlers/tools/index.js'
import { getTeamAdminBatchTools } from '../../src/handlers/tools/team/admin-tools/batch.js'
import { getTeamAdminCrudTools } from '../../src/handlers/tools/team/admin-tools/crud.js'
import { healIncomingToolCallParams } from '../../src/server/mcp-server/tool-registration/call-arg-normalizer.js'
import { deepCamelToSnake as mcpDeepCamelToSnake } from '../../src/server/mcp-server/tool-registration/call-arg-snake.js'
import { ValidationError } from '../../src/types/errors.js'
import type { ToolContext } from '../../src/types/index.js'
import { ConfigManager } from '../../src/utils/config-manager.js'
import { ServerRuntime } from '../../src/utils/maintenance-lock.js'
import { requestContextStorage } from '../../src/utils/request-context.js'
import { isRecord } from '../../src/utils/type-guards.js'
import { VectorSearchManager } from '../../src/vector/vector-search-manager/index.js'

class TestableDatabaseAdapter extends DatabaseAdapter {
    getNative(): Database {
        return this.connection.getNativeDb()
    }
}

describe('Session Briefing Audit Round 8 Regressions', () => {
    let db: TestableDatabaseAdapter
    let teamDb: TestableDatabaseAdapter
    let tmpDir: string

    beforeEach(async () => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `mj-r8-${crypto.randomUUID()}-`))
        db = new TestableDatabaseAdapter(':memory:')
        teamDb = new TestableDatabaseAdapter(':memory:')
        await db.initialize()
        await teamDb.initialize()
        teamDb.applyTeamSchema()
    })

    afterEach(() => {
        vi.restoreAllMocks()
        teamDb.close()
        db.close()
        fs.rmSync(tmpDir, { recursive: true, force: true })
    })

    it('P1-A1: preserves CLI/env and in-memory toolFilter/scope/registry overrides across unrelated config.json reloads and parses string defaultProjectNumber', () => {
        const repoA = path.join(tmpDir, 'repo-a')
        const repoB = path.join(tmpDir, 'repo-b')
        fs.mkdirSync(repoA, { recursive: true })
        fs.mkdirSync(repoB, { recursive: true })
        const cfgFile = path.join(tmpDir, 'mj-config.json')
        const fileReg = { 'repo-a': { path: repoA, project_number: 1 } }
        const cliReg = {
            'repo-a': { path: repoA, project_number: 1 },
            'repo-b': { path: repoB, project_number: 2 },
        }

        fs.writeFileSync(
            cfgFile,
            JSON.stringify({
                toolFilter: 'full',
                defaultWorkspaceId: 'repo-a',
                defaultProjectNumber: '1',
                projectRegistry: fileReg,
                briefingEntries: 4,
            }),
            'utf8'
        )

        const mgr = new ConfigManager(
            {
                rawToolFilter: 'codemode,+readonly',
                toolFilterConfig: null,
                briefingConfig: {
                    ...DEFAULT_BRIEFING_CONFIG,
                    defaultWorkspaceId: 'repo-b',
                    defaultProjectNumber: 2,
                    projectRegistry: cliReg,
                    entryCount: 4,
                },
            },
            cfgFile,
            {
                rawToolFilter: 'codemode,+readonly',
                defaultWorkspaceId: 'repo-b',
                defaultProjectNumber: 2,
                projectRegistry: cliReg,
            }
        )
        try {
            // Unrelated briefingEntries edit must NOT clobber CLI/env toolFilter (+readonly), workspace, project, or registry
            fs.writeFileSync(
                cfgFile,
                JSON.stringify({
                    toolFilter: 'full',
                    defaultWorkspaceId: 'repo-a',
                    defaultProjectNumber: '1',
                    projectRegistry: fileReg,
                    briefingEntries: 7,
                }),
                'utf8'
            )
            Reflect.apply(Reflect.get(mgr, 'reloadFromFile'), mgr, [])
            expect(mgr.getConfig().rawToolFilter).toBe('codemode,+readonly')
            expect(mgr.getConfig().briefingConfig.defaultWorkspaceId).toBe('repo-b')
            expect(mgr.getConfig().briefingConfig.defaultProjectNumber).toBe(2)
            expect(mgr.getConfig().briefingConfig.projectRegistry).toEqual(cliReg)
            expect(mgr.getConfig().briefingConfig.entryCount).toBe(7)

            // Explicit file edit to toolFilter + canonical string defaultProjectNumber="p2" promotes them cleanly
            fs.writeFileSync(
                cfgFile,
                JSON.stringify({
                    toolFilter: 'starter',
                    defaultWorkspaceId: 'repo-b',
                    defaultProjectNumber: 'p2',
                    projectRegistry: cliReg,
                    briefingEntries: 7,
                }),
                'utf8'
            )
            Reflect.apply(Reflect.get(mgr, 'reloadFromFile'), mgr, [])
            expect(mgr.getConfig().rawToolFilter).toBe('starter')
            expect(mgr.getConfig().briefingConfig.defaultWorkspaceId).toBe('repo-b')
            expect(mgr.getConfig().briefingConfig.defaultProjectNumber).toBe(2)
        } finally {
            mgr.close()
        }

        // Also guard partial/raw-undefined ToolFilterConfig in isFilterEffectivelyReadOnly
        const fakeFilter = parseToolFilter('codemode')
        Reflect.set(fakeFilter, 'raw', undefined)
        expect(() => isFilterEffectivelyReadOnly(fakeFilter)).not.toThrow()
    })

    it('P1-A2 & P2-A3: fails closed on project_id/projectId conflicts across MCP/Code Mode normalizers and ignores metadata/context noise bags on update_configuration', () => {
        // 1. MCP call-arg-snake + healIncomingToolCallParams preserves project_id / projectId conflicts
        const mcpTopConflict = mcpDeepCamelToSnake({ project_id: 1, projectId: 2 })
        expect(isRecord(mcpTopConflict) && mcpTopConflict['project_id']).toBe(1)
        expect(isRecord(mcpTopConflict) && mcpTopConflict['projectId']).toBe(2)

        const healedNestedConflict = healIncomingToolCallParams(
            {
                name: 'update_configuration',
                arguments: {
                    project_number: 5,
                    config: { project_id: 1, projectId: 2 },
                },
            },
            { dbPath: ':memory:' },
            DEFAULT_BRIEFING_CONFIG
        )
        expect(isRecord(healedNestedConflict) && healedNestedConflict['isError']).toBe(true)

        // 2. Code Mode key-normalizer & dispatch-key-normalizer preserve project_id / projectId conflicts in both orders
        for (const payload of [
            { project_id: 1, projectId: 2 },
            { projectId: 2, project_id: 1 },
        ]) {
            const cmNorm = convertKeysToSnakeCase(payload, 'update_configuration')
            expect(Object.keys(cmNorm).length).toBe(2)

            const dispNorm = dispatchDeepCamelToSnake(payload)
            expect(isRecord(dispNorm) && Object.keys(dispNorm).length).toBe(2)
        }

        // 3. update_configuration ignores metadata/context noise bags without hoisting scope or failing .strict()
        const interceptedMeta = applyArgInterceptions('update_configuration', [
            {
                tool_filter: 'starter',
                metadata: { workspace_id: 'foreign-ws', project_number: 99, reason: 'audit' },
            },
        ])
        expect('args' in interceptedMeta).toBe(true)
        const parsedMeta = updateConfigurationSchema.parse(
            'args' in interceptedMeta ? interceptedMeta.args[0] : undefined
        )
        expect(parsedMeta.tool_filter).toBe('starter')
        expect(parsedMeta.workspace_id).toBeUndefined()
        expect(parsedMeta.project_number).toBeUndefined()

        const parsedDirectCtx = updateConfigurationSchema.parse({
            briefing_entries: 5,
            context: { traceId: 'abc' },
        })
        expect(parsedDirectCtx.briefing_entries).toBe(5)
    })

    it('P1-B1, P2-B1 & P2-B2: handles :line-range anchors across staleness/repo-map/search, rejects residual : / UNC / Win32 devices, and preserves unregistered git target case', async () => {
        // 1. P1-B1: line-range anchors resolve to real file on disk in evaluateAnchorStaleness & normalizeAnchorFilePath
        const srcDir = path.join(tmpDir, 'src')
        fs.mkdirSync(srcDir, { recursive: true })
        const realFile = path.join(srcDir, 'core.ts')
        fs.writeFileSync(realFile, 'export const x = 1\n', 'utf8')

        expect(normalizeAnchorFilePath('src/core.ts:42-58')).toBe('src/core.ts')
        expect(normalizeAnchorFilePath('src/core.ts:L42-L58#x')).toBe('src/core.ts')
        expect(normalizeAnchorFilePath('//server/share/core.ts')).toBeNull()
        expect(normalizeAnchorFilePath('\\\\server\\share\\core.ts')).toBeNull()
        expect(normalizeAnchorFilePath('C:/dir/core.ts')).toBeNull()
        expect(normalizeAnchorFilePath('C:core.ts')).toBeNull()
        expect(normalizeAnchorFilePath('src/core.ts::$DATA')).toBeNull()
        expect(normalizeAnchorFilePath('src/CON.ts')).toBeNull()

        const seeded = db.createEntry({
            content: 'Line-range anchored decision',
            workspaceId: 'ws-b',
            projectNumber: 5,
            anchors: [
                { anchorPath: 'src/core.ts:42-58', anchorType: 'line', status: 'pending' },
                { anchorPath: 'src/core.ts:L10-L20', anchorType: 'line', status: 'valid' },
                { anchorPath: 'C:core.ts', anchorType: 'file', status: 'valid' },
                { anchorPath: 'src/core.ts::$DATA', anchorType: 'file', status: 'valid' },
            ],
        })
        const storedAnchors = db.getAnchorsByEntryId(seeded.id, 'ws-b')
        const rangeAnchor = storedAnchors.find((a) => a.anchorPath === 'src/core.ts:42-58')
        const lRangeAnchor = storedAnchors.find((a) => a.anchorPath === 'src/core.ts:L10-L20')
        const driveAnchor = storedAnchors.find((a) => a.anchorPath === 'C:core.ts')
        const adsAnchor = storedAnchors.find((a) => a.anchorPath === 'src/core.ts::$DATA')
        expect(rangeAnchor).toBeDefined()
        expect(lRangeAnchor).toBeDefined()
        expect(driveAnchor).toBeDefined()
        expect(adsAnchor).toBeDefined()

        if (rangeAnchor && lRangeAnchor && driveAnchor && adsAnchor) {
            const r1 = await evaluateAnchorStaleness(
                db,
                rangeAnchor,
                seeded.timestamp,
                tmpDir,
                () => Promise.resolve(0),
                'ws-b'
            )
            expect(r1.isDeleted).toBe(false)
            expect(r1.newStatus).toBe('valid')

            const r2 = await evaluateAnchorStaleness(
                db,
                lRangeAnchor,
                seeded.timestamp,
                tmpDir,
                () => Promise.resolve(2),
                'ws-b'
            )
            expect(r2.isDeleted).toBe(false)
            expect(r2.newStatus).toBe('stale')

            const rDrive = await evaluateAnchorStaleness(
                db,
                driveAnchor,
                seeded.timestamp,
                tmpDir,
                () => Promise.resolve(0),
                'ws-b'
            )
            expect(rDrive.newStatus).toBe('unresolvable')

            const rAds = await evaluateAnchorStaleness(
                db,
                adsAnchor,
                seeded.timestamp,
                tmpDir,
                () => Promise.resolve(0),
                'ws-b'
            )
            expect(rAds.newStatus).toBe('unresolvable')
        }

        // 2. P2-B1: search_entries anchor_path matches :line / :line-range anchors and exact file:line filters
        expect(normalizeSearchAnchorPath('src/core.ts:42')).toBe('src/core.ts:42')
        expect(normalizeSearchAnchorPath('src/core.ts:L10-L20')).toBe('src/core.ts:L10-L20')
        expect(() => normalizeSearchAnchorPath('C:core.ts')).toThrow(ValidationError)
        expect(() => normalizeSearchAnchorPath('src/core.ts::$DATA')).toThrow(ValidationError)
        expect(matchesAnchorPath('src/core.ts:42-58', 'src/core.ts')).toBe(true)
        expect(matchesAnchorPath('src/core.ts:42-58', 'src/core.ts:42-58')).toBe(true)
        expect(matchesAnchorPath('src/core.ts:99', 'src/core.ts:42-58')).toBe(false)

        const byBareFile = db.searchEntries('', {
            workspaceId: 'ws-b',
            anchorPath: 'src/core.ts',
        })
        expect(byBareFile.entries.map((e) => e.id)).toContain(seeded.id)

        const byExactLineRange = db.searchEntries('', {
            workspaceId: 'ws-b',
            anchorPath: 'src/core.ts:42-58',
        })
        expect(byExactLineRange.entries.map((e) => e.id)).toContain(seeded.id)

        // Verify post-ANALYZE query plan uses COVERING INDEX idx_entry_anchors_path_entry on all 4 UNION ALL branches
        db.pragma('optimize')
        db.getNative().exec('ANALYZE')
        const seedCte = buildAnchorSeedCte('src/core.ts')
        const planRows = db
            .getNative()
            .prepare<unknown[], { detail: string }>(
                `EXPLAIN QUERY PLAN WITH ${seedCte.cteSql} SELECT entry_id FROM anchor_hits`
            )
            .all(...seedCte.params)
        const seekMatches = planRows.filter((r) =>
            r.detail.includes('SEARCH entry_anchors USING COVERING INDEX idx_entry_anchors_path_entry')
        )
        expect(seekMatches).toHaveLength(4)
        expect(planRows.some((r) => r.detail.includes('SCAN entry_anchors'))).toBe(false)

        // 3. P2-B2: assertNoConflictingGitTargets rejects case-distinct unregistered workspaces while folding registered keys
        const registry = { 'memory-journal-mcp': { path: tmpDir, project_number: 5 } }
        expect(() =>
            assertNoConflictingGitTargets({ workspace_id: 'TenantA', workspaceId: 'tenanta' }, registry)
        ).toThrow(ValidationError)
        expect(() =>
            assertNoConflictingGitTargets({ repo: 'TenantA', repo_name: 'tenanta' }, registry)
        ).toThrow(ValidationError)
        expect(() =>
            assertNoConflictingGitTargets({ workspace_id: 'TenantA', repo: 'tenanta' }, registry)
        ).toThrow(ValidationError)
        expect(() =>
            assertNoConflictingGitTargets(
                { workspace_id: 'memory-journal-mcp', repo: 'Memory-Journal-MCP' },
                registry
            )
        ).not.toThrow()
    })

    it('P1-D1, P1-D2, P1-D3 & P2-D4: supports anchors on team update/batch_update, enforces whitespace/tag/partial-Commits parity, honors agentHealing=false on update_entry, and uses canonical hints', async () => {
        // 1. P1-D1: team_update_entry and team_batch_update_entries persist anchors and trigger vector re-indexing
        const prevAuthor = process.env['TEAM_AUTHOR']
        process.env['TEAM_AUTHOR'] = 'alice'
        try {
            const teamSeeded = teamDb.createEntry({
                content: 'Shared architecture entry',
                entryType: 'technical_achievement',
                workspaceId: 'ws-team-r8',
                projectNumber: 5,
            })
            teamDb.getNative().prepare('UPDATE memory_journal SET author = ? WHERE id = ?').run('alice', teamSeeded.id)

            const teamVecMgr = new VectorSearchManager(teamDb)
            const addTeamEntrySpy = vi.spyOn(teamVecMgr, 'addEntry').mockResolvedValue()
            const addTeamEntriesSpy = vi.spyOn(teamVecMgr, 'addEntries').mockResolvedValue()

            const teamCtx: ToolContext = {
                db,
                teamDb,
                teamVectorManager: teamVecMgr,
                config: {
                    projectRegistry: { 'ws-team-r8': { path: tmpDir, project_number: 5 } },
                },
            }

            const teamUpdateTool = getTeamAdminCrudTools(teamCtx).find(
                (t) => t.name === 'team_update_entry'
            )
            const singleRes = await Promise.resolve(
                teamUpdateTool?.handler({
                    entry_id: teamSeeded.id,
                    workspace_id: 'ws-team-r8',
                    project_number: 5,
                    expected_version: teamSeeded.version,
                    anchors: [{ anchor_path: 'src/team/single.ts', anchor_type: 'file', status: 'valid' }],
                })
            )
            expect(isRecord(singleRes) && singleRes['success']).toBe(true)
            expect(teamDb.getAnchorsByEntryId(teamSeeded.id, 'ws-team-r8')).toEqual([
                expect.objectContaining({ anchorPath: 'src/team/single.ts', status: 'valid' }),
            ])
            expect(addTeamEntrySpy).toHaveBeenCalledTimes(1)

            const teamBatchUpdateTool = getTeamAdminBatchTools(teamCtx).find(
                (t) => t.name === 'team_batch_update_entries'
            )
            const batchRes = await Promise.resolve(
                teamBatchUpdateTool?.handler({
                    workspace_id: 'ws-team-r8',
                    project_number: 5,
                    updates: [
                        {
                            entry_id: teamSeeded.id,
                            anchors: [{ anchor_path: 'src/team/batch.ts', anchor_type: 'file', status: 'stale' }],
                        },
                    ],
                })
            )
            expect(isRecord(batchRes) && batchRes['success']).toBe(true)
            expect(isRecord(batchRes) && batchRes['indexStatuses']).toEqual(['success'])
            expect(teamDb.getAnchorsByEntryId(teamSeeded.id, 'ws-team-r8')).toEqual([
                expect.objectContaining({ anchorPath: 'src/team/batch.ts', status: 'stale' }),
            ])
            expect(addTeamEntrySpy.mock.calls.length + addTeamEntriesSpy.mock.calls.length).toBe(2)
        } finally {
            if (prevAuthor === undefined) delete process.env['TEAM_AUTHOR']
            else process.env['TEAM_AUTHOR'] = prevAuthor
        }

        // 2. P1-D2: CreateEntrySchema & UpdateEntrySchema reject whitespace content, invalid tags, and partial ## Commits
        expect(() => CreateEntrySchema.parse({ content: '   \n\t  ' })).toThrow()
        expect(() => UpdateEntrySchema.parse({ entry_id: 1, content: '   ' })).toThrow()
        expect(() => UpdateEntrySchema.parse({ entry_id: 1, tags: [''] })).toThrow()
        expect(() => UpdateEntrySchema.parse({ entry_id: 1, tags: ['bad\u0001tag'] })).toThrow()
        expect(() =>
            UpdateEntrySchema.parse({ entry_id: 1, content: '## Commits\n- abc1234 only' })
        ).toThrow(/Do not send partial updates/)

        // 3. P1-D3: executeUpdateEntry respects agentHealing: false and does not mutate frozen caller params
        const pEntry = db.createEntry({
            content: 'Personal entry for significance test',
            workspaceId: 'ws-p-r8',
            projectNumber: 5,
        })
        const adminCtx: ToolContext = {
            db,
            config: { projectRegistry: { 'ws-p-r8': { path: tmpDir, project_number: 5 } } },
        }
        const updateTool = getAdminCoreTools(adminCtx).find((t) => t.name === 'update_entry')

        const noHealSig = await requestContextStorage.run({ agentHealing: false }, () =>
            Promise.resolve(
                updateTool?.handler({
                    entry_id: pEntry.id,
                    workspace_id: 'ws-p-r8',
                    significance_type: 'important',
                })
            )
        )
        expect(isRecord(noHealSig) && noHealSig['success']).toBe(false)
        expect(isRecord(noHealSig) && noHealSig['code']).toBe('VALIDATION_ERROR')

        const frozenParams = Object.freeze({
            entry_id: pEntry.id,
            workspace_id: 'ws-p-r8',
            significance_type: 'important',
        })
        const healedFrozen = await Promise.resolve(updateTool?.handler(frozenParams))
        expect(isRecord(healedFrozen) && healedFrozen['success']).toBe(true)
        expect(frozenParams.significance_type).toBe('important')

        // 4. P2-D4: canonical mj.admin.listProjects() / mj.analytics.getStatistics() and {+repo} hints
        const cfgErr = await createGetConfigInterceptor()()
        expect(isRecord(cfgErr) && String(cfgErr['error'])).toContain('mj.admin.listProjects()')
        expect(isRecord(cfgErr) && String(cfgErr['error'])).not.toContain('mj.core.listProjects()')

        const shimErr = await createShimReadResourceHandler()('memory://agent-context')
        expect(isRecord(shimErr) && String(shimErr['suggestion'] ?? shimErr['error'])).toContain(
            'mj.analytics.getStatistics() or mj.admin.listProjects()'
        )

        const runtime = new ServerRuntime()
        const missingProjCreate = await callTool(
            'create_entry',
            { content: 'Missing project check', workspace_id: 'unregistered-ws' },
            db,
            undefined,
            undefined,
            { runtime }
        )
        expect(isRecord(missingProjCreate) && String(missingProjCreate['suggestion'])).toContain(
            'memory://agent-context/{+repo}'
        )
        expect(isRecord(missingProjCreate) && String(missingProjCreate['suggestion'])).not.toContain(
            '<repo-name>'
        )
    })
})
