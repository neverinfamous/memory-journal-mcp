import { describe, it, expect, vi } from 'vitest'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/database-adapter.js'
import { getCodeModeTools } from '../../src/handlers/tools/codemode/handler.js'
import { closeUninitializedSession } from '../../src/transports/http/server/session-creator.js'
import { formatHandlerError } from '../../src/utils/error-helpers.js'
import { ServerRuntime } from '../../src/utils/maintenance-lock.js'

describe('Dynamic Audit Pass 2 Regression Coverage', () => {
    it('P2-C-H1: closeUninitializedSession closes failed HTTP initialize servers even when sessionId is pre-assigned', async () => {
        const closeMock = vi.fn().mockResolvedValue(undefined)
        const server = { close: closeMock }
        const preAssignedTransport = { sessionId: 'pre-assigned-session-id' }

        closeUninitializedSession(server, preAssignedTransport, { statusCode: 200 })
        expect(closeMock).not.toHaveBeenCalled()

        closeUninitializedSession(server, preAssignedTransport, { statusCode: 403 })
        expect(closeMock).toHaveBeenCalledTimes(1)

        closeUninitializedSession(server, preAssignedTransport, { statusCode: 200 }, true)
        expect(closeMock).toHaveBeenCalledTimes(2)

        closeUninitializedSession(server, { sessionId: undefined }, { statusCode: 200 })
        expect(closeMock).toHaveBeenCalledTimes(3)
        await Promise.resolve()
    })

    it('P2-B-H1: allows cross-project wildcard batch/single moves when project_number is inferred from defaults, while enforcing explicit project_number', async () => {
        const db = new DatabaseAdapter(':memory:')
        await db.initialize()
        try {
            const created = db.createEntry({
                content: 'Cross-project entry',
                workspaceId: 'proj-alpha',
                projectNumber: 14,
            })

            const projectRegistry = {
                'memory-journal-mcp': { project_number: 5, path: process.cwd() },
                'proj-alpha': { project_number: 14 },
                'proj-beta': { project_number: 22 },
            }

            const execTool = getCodeModeTools({
                db,
                config: {
                    codemodeEnabled: true,
                    runtime: new ServerRuntime(),
                    defaultWorkspaceId: 'memory-journal-mcp',
                    defaultProjectNumber: 5,
                    projectRegistry,
                },
            }).find((t) => t.name === 'mj_execute_code')
            expect(execTool).toBeDefined()

            const pinnedRes = (await execTool?.handler({
                project_number: 5,
                code: `return await mj.admin.batchUpdateEntries({
                    workspace_id: '*',
                    updates: [{ entry_id: ${String(created.id)}, target_workspace_id: 'proj-beta' }]
                });`,
            })) as { success: boolean; result?: Record<string, unknown> }
            expect(pinnedRes.success).toBe(true)
            expect(pinnedRes.result).toMatchObject({
                success: false,
                code: 'RESOURCE_NOT_FOUND',
            })
            expect(String(pinnedRes.result?.['suggestion'] ?? '')).toContain('AUTONOMOUS HEALING:')

            const batchRes = (await execTool?.handler({
                code: `return await mj.admin.batchUpdateEntries({
                    workspace_id: '*',
                    updates: [{ entry_id: ${String(created.id)}, target_workspace_id: 'proj-beta' }]
                });`,
            })) as { success: boolean; result?: { success?: boolean; updated?: unknown[] } }
            expect(batchRes.success).toBe(true)
            expect(batchRes.result?.success).toBe(true)
            expect(batchRes.result?.updated).toHaveLength(1)

            const afterBatch = db.getEntryById(created.id, '*')
            expect(afterBatch?.workspaceId).toBe('proj-beta')

            const singleRes = (await execTool?.handler({
                code: `return await mj.admin.updateEntry({
                    entry_id: ${String(created.id)},
                    workspace_id: '*',
                    target_workspace_id: 'proj-alpha'
                });`,
            })) as { success: boolean; result?: { success?: boolean; entry?: { workspaceId?: string } } }
            expect(singleRes.success).toBe(true)
            expect(singleRes.result?.success).toBe(true)
            expect(singleRes.result?.entry?.workspaceId).toBe('proj-alpha')
        } finally {
            db.close()
        }
    })

    it('P2-B-H2: honors agentHealing=false inside Code Mode worker sandbox (no METHOD_ALIASES or shimMj aliases)', async () => {
        const db = new DatabaseAdapter(':memory:')
        await db.initialize()
        try {
            const noHealTool = getCodeModeTools({
                db,
                config: {
                    codemodeEnabled: true,
                    agentHealing: false,
                    runtime: new ServerRuntime(),
                },
            }).find((t) => t.name === 'mj_execute_code')

            const resNoHeal = (await noHealTool?.handler({
                code: `return { hasAddEntry: typeof mj.addEntry, hasStatsAlias: 'stats' in mj.analytics && typeof mj.analytics.stats };`,
            })) as { success: boolean; result?: { hasAddEntry?: string; hasStatsAlias?: unknown } }
            expect(resNoHeal.success).toBe(true)
            expect(resNoHeal.result?.hasAddEntry).toBe('undefined')
            expect(resNoHeal.result?.hasStatsAlias).toBe(false)
            const aliasCallNoHeal = (await noHealTool?.handler({
                code: `return await mj.analytics.stats({});`,
            })) as { success: boolean; error?: string; result?: { success?: boolean; error?: string } }
            expect(aliasCallNoHeal.success).toBe(false)
            expect(String(aliasCallNoHeal.error ?? '')).toMatch(/not a function/i)

            const healTool = getCodeModeTools({
                db,
                config: {
                    codemodeEnabled: true,
                    agentHealing: true,
                    runtime: new ServerRuntime(),
                },
            }).find((t) => t.name === 'mj_execute_code')
            const aliasCallHeal = (await healTool?.handler({
                code: `return await mj.analytics.stats({});`,
            })) as { success: boolean; result?: { success?: boolean; totalEntries?: number } }
            expect(aliasCallHeal.success).toBe(true)
            expect(typeof aliasCallHeal.result?.totalEntries).toBe('number')
        } finally {
            db.close()
        }
    })

    it('P2-B-M1: surfaces inner AUTONOMOUS HEALING message in AggregateError response', () => {
        const agg = new AggregateError(
            [new Error('🛠️ AUTONOMOUS HEALING: Pass target_workspace_id or workspace_id: "*"')],
            'Batch update failed'
        )
        const formatted = formatHandlerError(agg)
        expect(formatted.code).toBe('AGGREGATE_ERROR')
        expect(formatted.recoverable).toBe(true)
        expect(formatted.suggestion).toContain('AUTONOMOUS HEALING:')
        expect(formatted.error).toContain('AUTONOMOUS HEALING:')
    })
})
