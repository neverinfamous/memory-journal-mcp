import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { convertKeysToSnakeCase, normalizeParams } from '../../src/codemode/api/param-normalizer.js'
import { applyArgInterceptions } from '../../src/codemode/param-normalizer.js'
import { createAppendInterceptor } from '../../src/codemode/worker/mj-shim-domains.js'
import { getLoadBriefingPromptDefinitions } from '../../src/handlers/prompts/load-briefing.js'
import { DEFAULT_BRIEFING_CONFIG, readResource } from '../../src/handlers/resources/index.js'
import { getBatchTools } from '../../src/handlers/tools/admin/batch-tools.js'
import { updateConfigurationSchema } from '../../src/handlers/tools/admin/update_configuration.js'
import { deepCamelToSnake as dispatchDeepCamelToSnake } from '../../src/handlers/tools/codemode/dispatch-key-normalizer.js'
import { collectAndValidateCodeModeControlFlags } from '../../src/handlers/tools/codemode/session-alias-conflicts.js'
import { deepCamelToSnake as mcpDeepCamelToSnake } from '../../src/server/mcp-server/tool-registration/call-arg-snake.js'
import { notifyMutationSubscribers } from '../../src/server/mcp-server/tool-registration/register-tools-helpers.js'
import { ValidationError } from '../../src/types/errors.js'
import { ServerRuntime } from '../../src/utils/maintenance-lock.js'
import { getActiveSessionProject } from '../../src/utils/workspace-resolver.js'
import { isRecord } from '../../src/utils/type-guards.js'

describe('Session Briefing Audit Round 6 Regressions', () => {
    let db: DatabaseAdapter
    let teamDb: DatabaseAdapter

    beforeEach(async () => {
        db = new DatabaseAdapter(':memory:')
        teamDb = new DatabaseAdapter(':memory:')
        await db.initialize()
        await teamDb.initialize()
        teamDb.applyTeamSchema()
    })

    afterEach(() => {
        vi.restoreAllMocks()
        teamDb.close()
        db.close()
    })

    it('P0-1: preserves >64-char over-padded control flags across cleanSdkMetadataKeys, nested entry/append/positional bags, and keeps 63..64-char camelCase aliases valid', () => {
        const over65Readonly = `${'_'.repeat(57)}readonly`
        const over65TestDb = `${'_'.repeat(56)}use_test_db`
        const valid64CamelReadonly = `readOnly${'_'.repeat(56)}`
        const valid63CamelTestDb = `useTestDb${'_'.repeat(54)}`
        expect(valid64CamelReadonly).toHaveLength(64)
        expect(valid63CamelTestDb).toHaveLength(63)

        // 1A: full applyArgInterceptions (cleanSdkMetadataKeys) leaves >64-char key intact
        const interceptedExec = applyArgInterceptions('mj_execute_code', [
            { code: 'return 1;', [over65Readonly]: true },
        ])
        expect('args' in interceptedExec).toBe(true)
        const execObj = 'args' in interceptedExec ? interceptedExec.args[0] : undefined
        expect(isRecord(execObj) && execObj['readonly']).toBeUndefined()
        expect(() =>
            collectAndValidateCodeModeControlFlags({ code: 'return 1;' }, execObj)
        ).toThrow(ValidationError)

        // 1B: unwrapNestedEntryObject preserves >64-char use_test_db on outer record
        const interceptedCreate = applyArgInterceptions('create_entry', [
            { entry: { content: 'hello', [over65TestDb]: true } },
        ])
        expect('args' in interceptedCreate).toBe(true)
        const createObj = 'args' in interceptedCreate ? interceptedCreate.args[0] : undefined
        expect(isRecord(createObj) && createObj['use_test_db']).toBeUndefined()
        expect(isRecord(createObj) && createObj[over65TestDb]).toBe(true)

        // 1C: normalizeParams (unwrapNestedRecord + assignDefined) preserves >64-char use_test_db
        const posNormalized = normalizeParams('getEntryById', [
            1,
            { [over65TestDb]: true },
        ])
        expect(isRecord(posNormalized) && posNormalized['use_test_db']).toBeUndefined()
        expect(isRecord(posNormalized) && posNormalized[over65TestDb]).toBe(true)

        // 1D: mj.append preserves >64-char use_test_db for downstream fail-closed rejection
        let capturedAppendPayload: unknown
        const appendFn = createAppendInterceptor({
            core: {
                createEntry: (payload: unknown): unknown => {
                    capturedAppendPayload = payload
                    return { success: true }
                },
            },
        })
        appendFn?.(['note'], 'body', { [over65TestDb]: true })
        expect(isRecord(capturedAppendPayload) && capturedAppendPayload['use_test_db']).toBeUndefined()
        expect(isRecord(capturedAppendPayload) && capturedAppendPayload[over65TestDb]).toBe(true)

        // 1E: MCP & Code Mode snake_case normalizers do not inflate valid 63..64-char camelCase aliases past 64 chars
        const mcpNorm = mcpDeepCamelToSnake({
            code: 'return 1;',
            [valid64CamelReadonly]: true,
            [valid63CamelTestDb]: true,
        })
        expect(isRecord(mcpNorm) && mcpNorm['readonly']).toBe(true)
        expect(isRecord(mcpNorm) && mcpNorm['use_test_db']).toBe(true)

        const cmNorm = convertKeysToSnakeCase({
            [valid64CamelReadonly]: true,
            [valid63CamelTestDb]: true,
        })
        expect(cmNorm['readonly']).toBe(true)
        expect(cmNorm['use_test_db']).toBe(true)
    })

    it('P1-1 & P1-2: enforces per-layer top-level-wins config unwrap across cross-spellings and fails closed on conflicting projectNumber/workspaceId in Code Mode', () => {
        const crossPr = updateConfigurationSchema.parse({
            briefing_pr_count: 5,
            config: { briefing_prs: 2 },
        })
        expect(crossPr.briefing_prs).toBe(5)

        const crossCamelTop = updateConfigurationSchema.parse({
            briefingEntries: 9,
            filter: 'starter',
            workspaceId: 'repo-top',
            config: {
                briefing_entries: 2,
                tool_filter: 'codemode',
                workspace_id: 'repo-nested',
            },
        })
        expect(crossCamelTop.briefing_entries).toBe(9)
        expect(crossCamelTop.tool_filter).toBe('starter')
        expect(crossCamelTop.workspace_id).toBe('repo-top')

        const projConflict = applyArgInterceptions('update_configuration', [
            { projectNumber: 1, project_number: 2 },
        ])
        expect('error' in projConflict).toBe(true)

        const nestedWsConflict = applyArgInterceptions('update_configuration', [
            { config: { workspace_id: 'repo-a', workspaceId: 'repo-b' } },
        ])
        expect('error' in nestedWsConflict).toBe(true)

        const cmScopeConflict = convertKeysToSnakeCase(
            { workspace_id: 'repo-a', workspaceId: 'repo-b', project_number: 1, projectNumber: 2 },
            'update_configuration'
        )
        expect(cmScopeConflict['workspaceId']).toBe('repo-b')
        expect(cmScopeConflict['projectNumber']).toBe(2)

        const dispatchConflict = dispatchDeepCamelToSnake({
            workspace_id: 'repo-a',
            workspaceId: 'repo-b',
            project_number: 1,
            projectNumber: 2,
        })
        expect(isRecord(dispatchConflict) && dispatchConflict['workspaceId']).toBe('repo-b')
        expect(isRecord(dispatchConflict) && dispatchConflict['projectNumber']).toBe(2)
    })

    it('P1-3 & P1-5: keeps Graph orphan ratio <= 100% on shared workspaces and isolates memory://recent and memory://significant by projectNumber', async () => {
        const p10Entry = db.createEntry({
            content: 'Project 10 linked decision',
            entryType: 'project_decision',
            significanceType: 'decision',
            workspaceId: 'shared-ws',
            projectNumber: 10,
            impactScore: 0.9,
            trustScore: 0.9,
            validationStatus: 'passed',
        })
        const p10Peer = db.createEntry({
            content: 'Project 10 peer note',
            entryType: 'technical_note',
            workspaceId: 'shared-ws',
            projectNumber: 10,
        })
        db.linkEntries(p10Entry.id, p10Peer.id, 'references')

        for (let i = 0; i < 6; i++) {
            db.createEntry({
                content: `Project 20 unlinked note ${String(i)}`,
                entryType: 'project_decision',
                significanceType: 'decision',
                workspaceId: 'shared-ws',
                projectNumber: 20,
            })
        }

        const briefingRes = await readResource(
            'memory://briefing',
            db,
            undefined,
            null,
            null,
            undefined,
            {
                ...DEFAULT_BRIEFING_CONFIG,
                defaultWorkspaceId: 'shared-ws',
                defaultProjectNumber: 10,
                graphPivots: false,
            }
        )
        const briefingText = String(briefingRes.data)
        // 6 orphans out of 8 total entries in shared-ws = 75%, never >100% (6/2 = 300%)
        expect(briefingText).toContain('75% of entries are orphaned')
        expect(briefingText).not.toMatch(/\b[1-9]\d{2,}% of entries are orphaned/)

        const recentRes = await readResource(
            'memory://recent',
            db,
            undefined,
            null,
            null,
            undefined,
            {
                ...DEFAULT_BRIEFING_CONFIG,
                defaultWorkspaceId: 'shared-ws',
                defaultProjectNumber: 10,
            }
        )
        const recentEntries =
            isRecord(recentRes.data) && Array.isArray(recentRes.data['entries'])
                ? recentRes.data['entries']
                : []
        expect(recentEntries).toHaveLength(2)

        const sigRes = await readResource(
            'memory://significant',
            db,
            undefined,
            null,
            null,
            undefined,
            {
                ...DEFAULT_BRIEFING_CONFIG,
                defaultWorkspaceId: 'shared-ws',
                defaultProjectNumber: 10,
            }
        )
        const sigEntries =
            isRecord(sigRes.data) && Array.isArray(sigRes.data['entries'])
                ? sigRes.data['entries']
                : []
        expect(sigEntries).toHaveLength(1)
    })

    it('P1-4 & P2-1: populates sharedWithTeamCount on batch_create_entries, suppresses skipped/dryRun team notifications, and preserves owned defaultProjectNumber in load-briefing', async () => {
        const runtime = new ServerRuntime()
        runtime.teamDefaultRole = 'member'

        const batchCreate = getBatchTools({
            db,
            teamDb,
            progress: null,
            config: {
                runtime,
                defaultWorkspaceId: 'ws-batch',
                defaultProjectNumber: 5,
            },
        }).find((t) => t.name === 'batch_create_entries')

        const batchRes = await batchCreate?.handler({
            workspace_id: 'ws-batch',
            project_number: 5,
            entries: [
                {
                    content: 'Shared via alias',
                    entry_type: 'technical_note',
                    share_team: true,
                    impact_score: 0.7,
                    trust_score: 0.8,
                    validation_status: 'passed',
                },
            ],
        })
        expect(isRecord(batchRes) && batchRes['sharedWithTeamCount']).toBe(1)

        const notified: string[] = []
        const mockSubMgr = {
            notifyResourceUpdated: (uri: string): Promise<void> => {
                notified.push(uri)
                return Promise.resolve()
            },
        }
        notifyMutationSubscribers('batch_create_entries', { entries: [{}] }, batchRes, mockSubMgr)
        expect(notified).toContain('memory://team/recent')

        notified.length = 0
        notifyMutationSubscribers(
            'create_entry',
            { share_with_team: true },
            { success: true, sharedWithTeam: false },
            mockSubMgr
        )
        expect(notified).not.toContain('memory://team/recent')

        notified.length = 0
        notifyMutationSubscribers(
            'optimize_database',
            { target: 'both' },
            { success: true, dryRun: true },
            mockSubMgr
        )
        expect(notified).toEqual([])

        const promptDef = getLoadBriefingPromptDefinitions()[0]
        const promptBriefingCfg = {
            ...DEFAULT_BRIEFING_CONFIG,
            defaultWorkspaceId: 'docs-repo',
            defaultProjectNumber: 42,
            projectRegistry: {
                'docs-repo': { path: '/tmp/docs-repo' },
            },
        }
        const listRes = await promptDef?.handler(
            {},
            db,
            teamDb,
            undefined,
            promptBriefingCfg,
            runtime
        )
        expect(listRes?.messages[0]?.content.text).toContain('docs-repo (#42)')

        await promptDef?.handler(
            { projects: 'docs-repo' },
            db,
            teamDb,
            undefined,
            promptBriefingCfg,
            runtime
        )
        expect(getActiveSessionProject(runtime)).toEqual({
            workspaceId: 'docs-repo',
            projectNumber: 42,
        })
    })
})
