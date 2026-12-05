import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Database } from 'better-sqlite3'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { queryRepoMapAnchors } from '../../src/database/sqlite-adapter/repo-map-anchors.js'
import { convertKeysToSnakeCase, normalizeParams } from '../../src/codemode/api/param-normalizer.js'
import { applyDomainToolInterceptions } from '../../src/codemode/normalizers/domain-tool-interceptions.js'
import { applyArgInterceptions } from '../../src/codemode/param-normalizer.js'
import { createShimReadResourceHandler } from '../../src/codemode/worker/mj-shim-db-domains.js'
import { getBatchTools } from '../../src/handlers/tools/admin/batch-tools.js'
import { executeBatchUpdateEntries } from '../../src/handlers/tools/admin/batch-update-helpers.js'
import { updateConfigurationSchema } from '../../src/handlers/tools/admin/update_configuration.js'
import { getCodeModeTools } from '../../src/handlers/tools/codemode/index.js'
import { deepCamelToSnake as dispatchDeepCamelToSnake } from '../../src/handlers/tools/codemode/dispatch-key-normalizer.js'
import { ExecuteCodeSchema, ExecuteCodeSchemaMcp } from '../../src/handlers/tools/codemode/schemas.js'
import { disposeCodemodeResources } from '../../src/handlers/tools/codemode/singleton-state.js'
import { collectAndValidateCodeModeControlFlags } from '../../src/handlers/tools/codemode/session-alias-conflicts.js'
import {
    assertNoStalenessAliasConflicts,
    CheckEntryStalenessParseSchema,
} from '../../src/handlers/tools/git-schemas.js'
import { runCheckEntryStaleness } from '../../src/handlers/tools/git-staleness.js'
import { callTool } from '../../src/handlers/tools/index.js'
import { ValidationError } from '../../src/types/errors.js'
import type { ToolContext } from '../../src/types/index.js'
import { ServerRuntime } from '../../src/utils/maintenance-lock.js'
import { requestContextStorage } from '../../src/utils/request-context.js'
import { isRecord } from '../../src/utils/type-guards.js'
import { VectorSearchManager } from '../../src/vector/vector-search-manager/index.js'

class TestableDatabaseAdapter extends DatabaseAdapter {
    getNative(): Database {
        return this.connection.getNativeDb()
    }
}

describe('Session Briefing Audit Round 7 Regressions', () => {
    let db: TestableDatabaseAdapter

    beforeEach(async () => {
        db = new TestableDatabaseAdapter(':memory:')
        await db.initialize()
    })

    afterEach(async () => {
        vi.restoreAllMocks()
        await disposeCodemodeResources()
        db.close()
    })

    it('P1-A1: normalizes nested config workspace/project_id aliases and preserves intra-layer conflicts under top-level overrides', () => {
        // 1. Nested-only config with workspace + project_id aliases normalizes cleanly
        const nestedOnly = applyDomainToolInterceptions('update_configuration', [
            { config: { workspace: 'my-repo', project_id: 5, briefing_entries: 6 } },
        ])
        expect('args' in nestedOnly).toBe(true)
        const parsedNestedOnly = updateConfigurationSchema.parse(
            'args' in nestedOnly ? nestedOnly.args[0] : undefined
        )
        expect(parsedNestedOnly.workspace_id).toBe('my-repo')
        expect(parsedNestedOnly.project_number).toBe(5)
        expect(parsedNestedOnly.briefing_entries).toBe(6)

        // Direct schema parse without interception also normalizes nested workspace/project_id
        const directNested = updateConfigurationSchema.parse({
            config: { workspace: 'direct-repo', projectId: '#7' },
        })
        expect(directNested.workspace_id).toBe('direct-repo')
        expect(directNested.project_number).toBe(7)

        // 2. Top-level scope wins cleanly over non-conflicting nested workspace/project_id
        const topWins = applyDomainToolInterceptions('update_configuration', [
            {
                workspace_id: 'top-repo',
                project_number: 11,
                config: { workspace: 'nested-repo', project_id: 99, briefing_commits: 3 },
            },
        ])
        expect('args' in topWins).toBe(true)
        const parsedTopWins = updateConfigurationSchema.parse(
            'args' in topWins ? topWins.args[0] : undefined
        )
        expect(parsedTopWins.workspace_id).toBe('top-repo')
        expect(parsedTopWins.project_number).toBe(11)
        expect(parsedTopWins.briefing_commits).toBe(3)

        // 3. Intra-layer conflicts inside nested `config` fail closed even when top-level overrides exist
        const nestedWsConflictWithTop = applyArgInterceptions('update_configuration', [
            {
                workspace_id: 'top-repo',
                config: { workspace_id: 'repo-a', workspaceId: 'repo-b' },
            },
        ])
        expect('error' in nestedWsConflictWithTop).toBe(true)

        const nestedProjConflictWithTop = applyArgInterceptions('update_configuration', [
            {
                project_number: 5,
                config: { project_id: 1, projectId: 2 },
            },
        ])
        expect('error' in nestedProjConflictWithTop).toBe(true)

        expect(() =>
            updateConfigurationSchema.parse({
                workspace_id: 'top-repo',
                config: { workspace_id: 'repo-a', workspaceId: 'repo-b' },
            })
        ).toThrow()

        expect(() =>
            updateConfigurationSchema.parse({
                tool_filter: 'full',
                config: { tool_filter: 'starter', filter: 'codemode' },
            })
        ).toThrow()
    })

    it('P1-B1: excludes invalidated and unresolvable anchors from queryRepoMapAnchors counts, ancestor rollups, and row cap via covering index', () => {
        const liveEntry = db.createEntry({
            content: 'Live architecture note',
            workspaceId: 'ws-r7',
            projectNumber: 5,
            anchors: [
                { anchorPath: 'src/live/keep.ts', anchorType: 'file', status: 'valid' },
                { anchorPath: 'src/live/stale-file.ts', anchorType: 'file', status: 'stale' },
            ],
        })
        const deadEntry = db.createEntry({
            content: 'Deleted module note',
            workspaceId: 'ws-r7',
            projectNumber: 5,
            anchors: [
                { anchorPath: 'src/dead/gone.ts', anchorType: 'file', status: 'invalidated' },
                { anchorPath: 'src/live/missing-sym.ts#OldFn', anchorType: 'symbol', status: 'unresolvable' },
            ],
        })
        expect(deadEntry.id).toBeGreaterThan(liveEntry.id)

        // Even with limit = 2, newer invalidated/unresolvable anchors must not consume the row cap
        const summary = queryRepoMapAnchors(db.getNative(), 'ws-r7', 5, 2)
        expect(db.getRepoMapAnchors('ws-r7', 5, 2)).toEqual(summary)
        expect(summary.totalActive).toBe(1)
        expect(summary.totalStale).toBe(1)
        expect(summary.distinctPaths).toBe(2)
        expect(summary.byPath.has('src/dead/gone.ts')).toBe(false)
        expect(summary.byPath.has('src/dead')).toBe(false)
        expect(summary.byPath.has('src/live/missing-sym.ts')).toBe(false)
        expect(summary.byPath.get('src/live')?.activeCount).toBe(1)
        expect(summary.byPath.get('src/live')?.staleCount).toBe(1)
        expect(summary.byPath.get('src/live')?.recentIds).toEqual([liveEntry.id])

        // Verify SQLite query plan uses covering index idx_entry_anchors_entry_status_path with zero TEMP B-TREE
        const planRows = db
            .getNative()
            .prepare<unknown[], { detail: string }>(
                `EXPLAIN QUERY PLAN
                 SELECT ea.anchor_path AS anchor_path,
                        ea.entry_id AS entry_id,
                        ea.status AS status
                 FROM memory_journal m
                 CROSS JOIN entry_anchors ea ON ea.entry_id = m.id
                   AND ea.status NOT IN ('invalidated', 'unresolvable')
                 WHERE m.deleted_at IS NULL AND m.is_archived = 0 AND m.workspace_id = ? AND m.project_number = ?
                 ORDER BY m.timestamp DESC, m.id DESC
                 LIMIT ?`
            )
            .all('ws-r7', 5, 500)
        const details = planRows.map((r) => r.detail).join('\n')
        expect(details).toContain('COVERING INDEX idx_entry_anchors_entry_status_path')
        expect(details).not.toContain('TEMP B-TREE')
    })

    it('P2-B2: enforces case-sensitive equality for unregistered workspaces in staleness interceptions and check_entry_staleness while folding registered keys', async () => {
        const registry = {
            'memory-journal-mcp': { path: process.cwd(), project_number: 5 },
        }

        const parsedUnregisteredConflict = CheckEntryStalenessParseSchema.parse({
            workspace_id: 'TenantA',
            workspaceId: 'tenanta',
        })
        expect(() => assertNoStalenessAliasConflicts(parsedUnregisteredConflict, registry)).toThrow(
            ValidationError
        )

        const parsedRegisteredMatch = CheckEntryStalenessParseSchema.parse({
            workspace_id: 'memory-journal-mcp',
            workspaceId: 'Memory-Journal-MCP',
        })
        expect(() => assertNoStalenessAliasConflicts(parsedRegisteredMatch, registry)).not.toThrow()

        const stalenessRes = await runCheckEntryStaleness(
            { workspace_id: 'TenantA', workspaceId: 'tenanta' },
            { db, config: { projectRegistry: registry } },
            () => Promise.resolve(0)
        )
        expect(isRecord(stalenessRes) && stalenessRes['success']).toBe(false)
        expect(isRecord(stalenessRes) && stalenessRes['code']).toBe('VALIDATION_ERROR')

        // Unregistered repo + workspace_id differing in case stays intact so strict schema rejects it
        const interceptedConflict = applyDomainToolInterceptions('check_entry_staleness', [
            { workspace_id: 'TenantA', repo: 'tenanta' },
        ])
        expect('args' in interceptedConflict).toBe(true)
        const conflictArg = 'args' in interceptedConflict ? interceptedConflict.args[0] : undefined
        expect(isRecord(conflictArg) && conflictArg['repo']).toBe('tenanta')
        expect(() => CheckEntryStalenessParseSchema.parse(conflictArg)).toThrow()

        const multiRepoAliasConflict = applyDomainToolInterceptions('check_entry_staleness', [
            { repo: 'TenantA', repo_name: 'tenanta' },
        ])
        expect('error' in multiRepoAliasConflict).toBe(true)
    })

    it('P1-C1: honors 11..64-char and leading-underscore dry_run aliases on ExecuteCodeSchema and mj_execute_code without false-positive conflict errors', async () => {
        const runtime = new ServerRuntime()
        const registry = {
            'memory-journal-mcp': { path: process.cwd(), project_number: 5 },
        }
        const entryCountBefore = db.getActiveEntryCount('memory-journal-mcp', 5)

        for (const aliasKey of ['d_r_y_r_u_n', '_dry_run', '_dryRun', `dry_run${'_'.repeat(57)}`]) {
            expect(aliasKey.length).toBeLessThanOrEqual(64)
            const rawPayload: Record<string, unknown> = {
                workspace_id: 'memory-journal-mcp',
                project_number: 5,
                code: 'return await mj.core.createEntry({ content: "Dry run check", entry_type: "personal_reflection", impact_score: 0.2, trust_score: 0.9, validation_status: "passed" })',
                [aliasKey]: true,
            }
            const parsed = ExecuteCodeSchema.parse(rawPayload)
            expect(parsed.dry_run).toBe(true)
            const flags = collectAndValidateCodeModeControlFlags(parsed, rawPayload)
            expect(flags.isDryRun).toBe(true)
        }

        // End-to-end mj_execute_code with 11-char `d_r_y_r_u_n: true` (agentHealing: true)
        const healedRes = await callTool(
            'mj_execute_code',
            {
                workspace_id: 'memory-journal-mcp',
                project_number: 5,
                code: 'return await mj.core.createEntry({ content: "Should stay simulated", entry_type: "personal_reflection", impact_score: 0.2, trust_score: 0.9, validation_status: "passed" })',
                d_r_y_r_u_n: true,
            },
            db,
            undefined,
            undefined,
            { codemodeEnabled: true, projectRegistry: registry, runtime }
        )
        expect(isRecord(healedRes) && healedRes['success']).toBe(true)
        expect(db.getActiveEntryCount('memory-journal-mcp', 5)).toBe(entryCountBefore)

        // Direct Code Mode handler with agentHealing: false and `_dry_run: true`
        const codeTool = getCodeModeTools({
            db,
            config: { codemodeEnabled: true, projectRegistry: registry, agentHealing: false, runtime },
        })[0]
        const noHealRes = await requestContextStorage.run({ agentHealing: false }, () =>
            Promise.resolve(
                codeTool?.handler({
                    workspace_id: 'memory-journal-mcp',
                    project_number: 5,
                    code: 'return await mj.core.createEntry({ content: "No-heal dry run", entry_type: "personal_reflection", impact_score: 0.2, trust_score: 0.9, validation_status: "passed" })',
                    _dry_run: true,
                })
            )
        )
        expect(isRecord(noHealRes) && noHealRes['success']).toBe(true)
        expect(db.getActiveEntryCount('memory-journal-mcp', 5)).toBe(entryCountBefore)
    })

    it('P1-C2: preserves conflicting/non-boolean dry_run and readonly aliases across inner Code Mode normalizers and fails closed before mutating DB', async () => {
        // 1. Unit-level normalizer checks
        for (const conflictPayload of [
            { dry_run: false, dryRun: true },
            { dryRun: true, dry_run: false },
            { dry_run: false, d_r_y_r_u_n: true },
            { dry_run: false, dryRun: 'invalid' },
        ]) {
            const snake = convertKeysToSnakeCase(conflictPayload, 'runAutoPrune')
            expect(snake['dry_run']).toBeDefined()
            expect(snake['dryRun']).toBeDefined()

            const dispatched = dispatchDeepCamelToSnake(conflictPayload)
            expect(isRecord(dispatched) && dispatched['dry_run']).toBeDefined()
            expect(isRecord(dispatched) && dispatched['dryRun']).toBeDefined()
        }

        const nestedFilterConflict = convertKeysToSnakeCase(
            { dry_run: false, filter: { dryRun: true } },
            'runAutoPrune'
        )
        expect(nestedFilterConflict['dry_run']).toBe(false)
        expect(nestedFilterConflict['dryRun']).toBe(true)

        const multiArgConflict = normalizeParams('importMarkdown', [
            { source_dir: '/tmp/docs', dry_run: false },
            { dryRun: true },
        ])
        expect(isRecord(multiArgConflict) && multiArgConflict['dry_run']).toBe(false)
        expect(isRecord(multiArgConflict) && multiArgConflict['dryRun']).toBe(true)

        const readonlyConflict = convertKeysToSnakeCase({ readonly: false, readOnly: true })
        expect(readonlyConflict['readonly']).toBe(false)
        expect(readonlyConflict['read_only']).toBe(true)

        // 2. End-to-end Code Mode execution: conflicting dry_run + dryRun / _dry_run on runAutoPrune & optimizeDatabase MUST fail closed
        const runtime = new ServerRuntime()
        const registry = {
            'memory-journal-mcp': { path: process.cwd(), project_number: 5 },
        }
        const pruneConflictExec = await callTool(
            'mj_execute_code',
            {
                workspace_id: 'memory-journal-mcp',
                project_number: 5,
                code: `
                    const a = await mj.admin.runAutoPrune({ dry_run: false, dryRun: true });
                    const b = await mj.admin.runAutoPrune({ dryRun: true, dry_run: false });
                    const c = await mj.admin.runAutoPrune({ dry_run: false, _dry_run: true });
                    const d = await mj.admin.optimizeDatabase({ dry_run: false, dryRun: true, vacuum: 'never' });
                    return { a, b, c, d };
                `,
            },
            db,
            undefined,
            undefined,
            { codemodeEnabled: true, projectRegistry: registry, runtime }
        )
        expect(isRecord(pruneConflictExec) && pruneConflictExec['success']).toBe(true)
        const innerResults = isRecord(pruneConflictExec) ? pruneConflictExec['result'] : undefined
        expect(isRecord(innerResults)).toBe(true)
        if (isRecord(innerResults)) {
            for (const key of ['a', 'b', 'c', 'd']) {
                const item = innerResults[key]
                expect(isRecord(item) && item['success']).toBe(false)
                expect(isRecord(item) && item['code']).toBe('VALIDATION_ERROR')
            }
        }
    })

    it('P1-D1 & P2-D2: persists item anchors and triggers vector re-indexing in batch_update_entries, and aligns optional project_number / {+repo} descriptions', async () => {
        const seeded = db.createEntry({
            content: 'Entry awaiting anchor attachment',
            entryType: 'technical_achievement',
            workspaceId: 'ws-batch-r7',
            projectNumber: 5,
            anchors: [{ anchorPath: 'src/old.ts', anchorType: 'file', status: 'valid' }],
        })

        const vecMgr = new VectorSearchManager(db)
        const addEntrySpy = vi.spyOn(vecMgr, 'addEntry').mockResolvedValue()
        const addEntriesSpy = vi.spyOn(vecMgr, 'addEntries').mockResolvedValue()

        const ctx: ToolContext = {
            db,
            vectorManager: vecMgr,
            config: {
                projectRegistry: {
                    'ws-batch-r7': { path: process.cwd(), project_number: 5 },
                },
            },
        }

        // Anchors-only batch update persists new anchors and triggers vector re-indexing
        const batchRes = await executeBatchUpdateEntries(
            {
                workspace_id: 'ws-batch-r7',
                updates: [
                    {
                        entry_id: seeded.id,
                        expected_version: seeded.version,
                        anchors: [
                            {
                                anchor_path: 'src/handlers/tools/admin/batch-update-helpers.ts',
                                anchor_type: 'file',
                                status: 'valid',
                            },
                        ],
                    },
                ],
            },
            ctx
        )
        expect(batchRes['success']).toBe(true)
        expect(batchRes['indexStatuses']).toEqual(['success'])
        expect(addEntrySpy.mock.calls.length + addEntriesSpy.mock.calls.length).toBe(1)

        const anchors = db.getAnchorsByEntryId(seeded.id, 'ws-batch-r7')
        expect(anchors).toEqual([
            expect.objectContaining({
                anchorPath: 'src/handlers/tools/admin/batch-update-helpers.ts',
                anchorType: 'file',
                status: 'valid',
            }),
        ])

        // Verify batch_update_entries description no longer claims project_number is REQUIRED and uses {+repo}
        const batchUpdateTool = getBatchTools(ctx).find((t) => t.name === 'batch_update_entries')
        expect(batchUpdateTool?.description).toContain('project_number is optional')
        expect(batchUpdateTool?.description).toContain('memory://agent-context/{+repo}')
        expect(batchUpdateTool?.description).not.toContain('REQUIRED: You MUST include project_number')
        expect(batchUpdateTool?.description).not.toContain('<repo>')

        // Verify ExecuteCodeSchemaMcp and shim resource hint also use RFC 6570 {+repo}
        expect(ExecuteCodeSchemaMcp.shape.project_number.description).toContain(
            'memory://agent-context/{+repo}'
        )
        const shimHandler = createShimReadResourceHandler()
        const shimRes = await shimHandler('memory://agent-id')
        expect(isRecord(shimRes) && String(shimRes['suggestion'] ?? shimRes['error'] ?? '')).toContain(
            'memory://agent-context/{+repo}'
        )
    })
})
