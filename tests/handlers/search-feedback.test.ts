import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { getRequiredScope } from '../../src/auth/scope-map.js'
import { SCOPES } from '../../src/auth/scopes.js'
import { convertKeysToSnakeCase } from '../../src/codemode/api/key-normalizer.js'
import { applyArgInterceptions } from '../../src/codemode/param-normalizer.js'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import {
    isFilterEffectivelyReadOnly,
    isToolVisibleForFilter,
    parseToolFilter,
} from '../../src/filtering/tool-filter.js'
import { callTool as _callTool, getTools } from '../../src/handlers/tools/index.js'
import { deepCamelToSnake as ingressDeepCamelToSnake } from '../../src/server/mcp-server/tool-registration/call-arg-snake.js'
import type { ToolContext, ToolHandlerConfig } from '../../src/types/index.js'

const TEST_MAINTENANCE_MANAGER = {
    withActiveJob: <T>(fn: () => Promise<T>): Promise<T> => fn(),
    acquireMaintenanceLock: async (): Promise<void> => {},
    releaseMaintenanceLock: (): void => {},
}

function invokeContextTool(
    name: string,
    args: Record<string, unknown>,
    ctx: ToolContext
): Promise<unknown> {
    const mergedConfig: ToolHandlerConfig = {
        ...(ctx.config ?? {}),
        runtime: {
            ...(ctx.config?.runtime ?? {}),
            maintenanceManager: TEST_MAINTENANCE_MANAGER,
        } as NonNullable<ToolHandlerConfig['runtime']>,
    }
    return _callTool(
        name,
        args,
        ctx.db,
        ctx.vectorManager,
        ctx.github,
        mergedConfig,
        undefined,
        ctx.teamDb,
        ctx.teamVectorManager
    )
}

describe('record_search_feedback, query_id & 3-Surface Observability', () => {
    let tempDir: string
    let db: DatabaseAdapter
    let teamDb: DatabaseAdapter
    let context: ToolContext

    beforeEach(async () => {
        tempDir = path.join(os.tmpdir(), `mj-search-fb-${randomUUID()}`)
        fs.mkdirSync(tempDir, { recursive: true })
        db = new DatabaseAdapter(path.join(tempDir, 'personal.db'), {
            projectRegistry: {
                'test-ws': { path: tempDir, project_number: 999 },
            },
        })
        teamDb = new DatabaseAdapter(path.join(tempDir, 'team.db'), {
            projectRegistry: {
                'test-ws': { path: tempDir, project_number: 999 },
            },
        })
        await db.initialize()
        await teamDb.initialize()
        context = {
            db,
            teamDb,
            config: {
                teamDefaultRole: 'admin',
                projectRegistry: Object.freeze({
                    'test-ws': Object.freeze({ path: tempDir, project_number: 999 }),
                }),
            },
        }
    })

    afterEach(() => {
        try {
            db.close()
            teamDb.close()
        } catch {
            // Best-effort teardown.
        }
        fs.rmSync(tempDir, { recursive: true, force: true })
    })

    it('emits deterministic 16-hex query_id on search_entries and semantic_search text queries (omitting on entry_id-only)', async () => {
        const created = db.createEntry({
            content: 'Deterministic recall feedback anchor entry',
            workspaceId: 'test-ws',
            projectNumber: 999,
        })

        const s1 = (await invokeContextTool('search_entries', {
            query: '  Deterministic   RECALL  ',
            workspace_id: 'test-ws',
            project_number: 999,
        }, context)) as Record<string, unknown>
        const s2 = (await invokeContextTool('search_entries', {
            query: 'deterministic recall',
            workspace_id: 'test-ws',
            project_number: 999,
        }, context)) as Record<string, unknown>

        expect(s1['success']).toBe(true)
        expect(typeof s1['query_id']).toBe('string')
        expect(s1['query_id']).toMatch(/^[a-f0-9]{16}$/)
        expect(s1['query_id']).toBe(s2['query_id'])

        // Mock minimal vectorManager to verify semantic_search text vs entry_id-only query_id handling
        const semContext: ToolContext = {
            ...context,
            vectorManager: {
                search: () => Promise.resolve([{ entryId: created.id, score: 0.91, entry: created }]),
                searchByEntryId: () => Promise.resolve([]),
                getStats: () => ({ itemCount: 1, dimensions: 384, modelName: 'mock' }),
            } as unknown as NonNullable<ToolContext['vectorManager']>,
        }

        const semText = (await invokeContextTool(
            'semantic_search',
            { query: 'recall feedback', workspace_id: 'test-ws', project_number: 999 },
            semContext
        )) as Record<string, unknown>
        expect(semText['success']).toBe(true)
        expect(semText['query_id']).toMatch(/^[a-f0-9]{16}$/)

        const semById = (await invokeContextTool(
            'semantic_search',
            { entry_id: created.id, workspace_id: 'test-ws', project_number: 999 },
            semContext
        )) as Record<string, unknown>
        expect(semById['success']).toBe(true)
        expect(semById['query_id']).toBeUndefined()
    })

    it('records feedback, heals single entry_id, surfaces 3 observability fields, and resets cleanly', async () => {
        const entry = db.createEntry({
            content: 'High-signal architectural invariant',
            workspaceId: 'test-ws',
            projectNumber: 999,
        })

        // Single-ID convenience alias `entry_id` + all-digit 16-char query_id
        const allDigitQueryId = '1234567890123456'
        const fbRes = (await invokeContextTool(
            'record_search_feedback',
            {
                entry_id: entry.id,
                useful: true,
                query_id: allDigitQueryId,
                reason: 'Directly answered design constraint',
                workspace_id: 'test-ws',
                project_number: 999,
            },
            context
        )) as Record<string, unknown>

        expect(fbRes['success']).toBe(true)
        expect(fbRes['action']).toBe('recorded')
        expect(fbRes['recorded_count']).toBe(1)
        expect(fbRes['query_id']).toBe(allDigitQueryId)

        // Surface 1 & 2: get_entry_by_id exposes importanceBreakdown.feedbackModifier & feedback detail
        const detail = (await invokeContextTool(
            'get_entry_by_id',
            { entry_id: entry.id, workspace_id: 'test-ws', project_number: 999 },
            context
        )) as Record<string, unknown>
        expect(detail['success']).toBe(true)
        const breakdown = detail['importanceBreakdown'] as Record<string, unknown>
        expect(breakdown['feedbackModifier']).toBe(1.04)
        const feedback = detail['feedback'] as Record<string, unknown>
        expect(feedback['usefulCount']).toBe(1)
        expect(feedback['notUsefulCount']).toBe(0)
        expect(feedback['netScore']).toBe(1)
        expect(feedback['lastQueryId']).toBe(allDigitQueryId)

        // Surface 3: get_statistics exposes feedbackSummary
        const stats = (await invokeContextTool(
            'get_statistics',
            { workspace_id: 'test-ws', project_number: 999 },
            context
        )) as Record<string, unknown>
        expect(stats['success']).toBe(true)
        expect(stats['feedbackSummary']).toEqual({
            ratedEntries: 1,
            totalUseful: 1,
            totalNotUseful: 0,
            netPositiveEntries: 1,
            netNegativeEntries: 0,
        })

        // Explicit reset
        const resetRes = (await invokeContextTool(
            'record_search_feedback',
            { entry_ids: [entry.id], reset: true, workspace_id: 'test-ws', project_number: 999 },
            context
        )) as Record<string, unknown>
        expect(resetRes['success']).toBe(true)
        expect(resetRes['action']).toBe('reset')
        expect(resetRes['reset_count']).toBe(1)

        const postReset = (await invokeContextTool(
            'get_entry_by_id',
            { entry_id: entry.id, workspace_id: 'test-ws', project_number: 999 },
            context
        )) as Record<string, unknown>
        expect(postReset['feedback']).toBeUndefined()
    })

    it('fails closed on XOR conflicts, cross-store team source, alias conflicts, wildcard scope, and network CWD fallback', async () => {
        const personalEntry = db.createEntry({
            content: 'Personal entry #1',
            workspaceId: 'test-ws',
            projectNumber: 999,
        })
        // Advance team DB IDs so teamEntry has an ID absent from personal DB
        teamDb.createEntry({ content: 'Team seed 1', workspaceId: 'test-ws', projectNumber: 999 })
        const teamOnly = teamDb.createEntry({
            content: 'Team only entry #2',
            workspaceId: 'test-ws',
            projectNumber: 999,
        })

        // 1. XOR conflict: both useful and reset: true
        const xorErr = (await invokeContextTool(
            'record_search_feedback',
            {
                entry_ids: [personalEntry.id],
                useful: true,
                reset: true,
                workspace_id: 'test-ws',
                project_number: 999,
            },
            context
        )) as Record<string, unknown>
        expect(xorErr['success']).toBe(false)
        expect(xorErr['code']).toBe('VALIDATION_ERROR')

        // 2. source: 'team' fails closed without mutating same-ID personalEntry
        const teamSrcErr = (await invokeContextTool(
            'record_search_feedback',
            {
                entry_ids: [personalEntry.id],
                useful: false,
                source: 'TEAM',
                workspace_id: 'test-ws',
                project_number: 999,
            },
            context
        )) as Record<string, unknown>
        expect(teamSrcErr['success']).toBe(false)
        expect(teamSrcErr['code']).toBe('VALIDATION_ERROR')
        expect(db.getEntryFeedback(personalEntry.id, 'test-ws')).toBeNull()

        // 3. Missing Personal ID that exists in Team DB gives actionable source: 'team' hint
        const probeErr = (await invokeContextTool(
            'record_search_feedback',
            {
                entry_ids: [teamOnly.id],
                useful: true,
                workspace_id: 'test-ws',
                project_number: 999,
            },
            context
        )) as Record<string, unknown>
        expect(probeErr['success']).toBe(false)
        expect(probeErr['code']).toBe('RESOURCE_NOT_FOUND')
        expect(String(probeErr['suggestion'])).toContain('Team DB')

        // 4. Conflicting { entry_id, entry_ids }, { entry_ids, entryIds }, and { query_id, queryId } fail closed
        const snakeConflict = ingressDeepCamelToSnake({
            entry_ids: [1],
            entryIds: [2],
            useful: true,
        })
        const conflictRes = (await invokeContextTool(
            'record_search_feedback',
            snakeConflict,
            context
        )) as Record<string, unknown>
        expect(conflictRes['success']).toBe(false)
        expect(conflictRes['code']).toBe('VALIDATION_ERROR')

        // Identical { entry_ids: [1], entryIds: [1] } deduplicates cleanly
        const snakeSame = ingressDeepCamelToSnake({
            entry_ids: [personalEntry.id],
            entryIds: [personalEntry.id],
            useful: true,
            workspace_id: 'test-ws',
            project_number: 999,
        })
        const sameRes = (await invokeContextTool(
            'record_search_feedback',
            snakeSame,
            context
        )) as Record<string, unknown>
        expect(sameRes['success']).toBe(true)

        // 5. Wildcard workspace_id: '*' fails closed
        const wildErr = (await invokeContextTool(
            'record_search_feedback',
            { entry_ids: [personalEntry.id], useful: true, workspace_id: '*' },
            context
        )) as Record<string, unknown>
        expect(wildErr['success']).toBe(false)
        expect(wildErr['code']).toBe('VALIDATION_ERROR')

        // 6. networkTransport: true suppresses process.cwd() registry fallback
        const netContext: ToolContext = {
            db,
            config: {
                projectRegistry: Object.freeze({
                    'test-ws': Object.freeze({ path: process.cwd(), project_number: 999 }),
                }),
                allowedIoRoots: [],
                runtime: { networkTransport: true } as NonNullable<ToolContext['config']>['runtime'],
            },
        }
        const netRes = (await invokeContextTool(
            'record_search_feedback',
            { entry_ids: [personalEntry.id], useful: true },
            netContext
        )) as Record<string, unknown>
        // Falls back to 'default' (not CWD 'test-ws'), so entry in 'test-ws' is not found
        expect(netRes['success']).toBe(false)
        expect(netRes['code']).toBe('RESOURCE_NOT_FOUND')
    })

    it('enforces SCOPES.WRITE across all OAuth aliases, readonly tool-filter exclusion, and Code Mode normalizer safety', () => {
        expect(getRequiredScope('record_search_feedback')).toBe(SCOPES.WRITE)
        expect(getRequiredScope('mj.search.recordSearchFeedback')).toBe(SCOPES.WRITE)
        expect(getRequiredScope('mj.search.feedback')).toBe(SCOPES.WRITE)
        expect(getRequiredScope('mj.search.rateSearch')).toBe(SCOPES.WRITE)
        expect(getRequiredScope('mj.core.recordSearchFeedback')).toBe(SCOPES.WRITE)
        expect(getRequiredScope('mj_core_record_search_feedback')).toBe(SCOPES.WRITE)

        const readonlyFilter = parseToolFilter('readonly')
        expect(isFilterEffectivelyReadOnly(readonlyFilter)).toBe(true)
        expect(isToolVisibleForFilter('record_search_feedback', false, 'readonly')).toBe(false)
        expect(isToolVisibleForFilter('search_entries', true, 'readonly')).toBe(true)
        expect(parseToolFilter('-write').enabledTools.has('record_search_feedback')).toBe(false)
        expect(parseToolFilter('-write').enabledTools.has('search_entries')).toBe(true)

        const toolDef = getTools(context).find((t) => t.name === 'record_search_feedback')
        expect(toolDef?.annotations.readOnlyHint).toBe(false)
        expect(toolDef?.annotations.openWorldHint).toBe(false)

        // Code Mode normalizers preserve all-digit query_id string and do NOT rewrite feedback keys into `query`
        const cmNormalized = convertKeysToSnakeCase(
            {
                entryIds: ['1', '2'],
                useful: true,
                queryId: '1234567890123456',
                reason: 'Exact symbol hit',
            },
            'recordSearchFeedback'
        )
        expect(cmNormalized['entry_ids']).toEqual([1, 2])
        expect(cmNormalized['query_id']).toBe('1234567890123456')
        expect(cmNormalized['query']).toBeUndefined()

        const intercepted = applyArgInterceptions('recordSearchFeedback', [
            { entry_ids: [1], useful: false, query_id: '1234567890123456' },
        ])
        expect('args' in intercepted).toBe(true)
    })
})
