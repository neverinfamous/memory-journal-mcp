import { describe, expect, it } from 'vitest'
import { ERROR_CATEGORIES } from '../../src/types/error-types.js'
import { handleUnknownTool } from '../../src/server/mcp-server/tool-registration/call-unknown-fallback.js'
import { verifyBatchWildcardMoveProjects } from '../../src/handlers/tools/codemode/dispatch-batch-scope.js'
import { verifyWildcardUpdateSourceProject } from '../../src/handlers/tools/codemode/dispatch-batch-wildcard.js'
import { validateAndWrapNestedCode } from '../../src/codemode/worker/script-and-metadata-cache.js'
import { requestContextStorage } from '../../src/utils/request-context.js'
import type { ServerContext, ServerOptions } from '../../src/server/mcp-server/types.js'
import type { ToolContext, ToolDefinition } from '../../src/types/index.js'

const HEALING_BANNER = '🛠️ AUTONOMOUS HEALING: '

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function makeFakeDb(projectNumber: number): ToolContext['db'] {
    return {
        getEntryById: (id: number) => ({
            id,
            workspaceId: 'other-ws',
            projectNumber,
            content: 'x',
        }),
        getEntriesByIds: (ids: number[]) =>
            new Map(
                ids.map((id) => [
                    id,
                    { id, workspaceId: 'other-ws', projectNumber, content: 'x' },
                ])
            ),
    } as unknown as ToolContext['db']
}

function makeMinimalServerContext(): ServerContext {
    return {
        configManager: {
            getConfig: () => ({
                toolFilterConfig: null,
                briefingConfig: undefined,
                codemodeInternalFullAccess: false,
            }),
        },
        db: {} as ServerContext['db'],
        vectorManager: undefined,
        github: undefined,
        runtime: undefined,
        allowedIoRoots: [],
    } as unknown as ServerContext
}

describe('dynamic-audit pass3 regressions', () => {
    it('returns canonical error category "validation" for TOOL_NOT_FOUND', async () => {
        const res = await handleUnknownTool(
            'nonexistent_tool_xyz',
            {},
            false,
            [],
            makeMinimalServerContext(),
            { transport: 'stdio' } as ServerOptions,
            [],
            new Set<string>(),
            {}
        )
        expect(isRecord(res)).toBe(true)
        if (!isRecord(res)) return
        expect(res['isError']).toBe(true)
        const payload = res['structuredContent']
        expect(isRecord(payload)).toBe(true)
        if (!isRecord(payload)) return
        expect(payload['success']).toBe(false)
        expect(payload['code']).toBe('TOOL_NOT_FOUND')
        expect(payload['category']).toBe('validation')
        expect(ERROR_CATEGORIES).toContain(payload['category'])
        expect(payload['recoverable']).toBe(false)
    })

    it('gates AUTONOMOUS HEALING banner on agentHealingEnabled in verifyBatchWildcardMoveProjects', () => {
        const baseCtx = {
            projectId: 5,
            workspaceId: '*',
            explicitProject: true,
            rpcPinnedProject: true,
            isDefaultWorkspaceName: (v: unknown) => v === 'default',
            coerceProjectNumberField: () => undefined,
            sessionContext: { db: makeFakeDb(99) } as ToolContext,
        }
        const items = [{ entry_id: 1, workspace_id: '*', target_workspace_id: 'dest-ws' }]

        const disabled = verifyBatchWildcardMoveProjects('updates', items, '*', {
            ...baseCtx,
            agentHealingEnabled: false,
        })
        expect(disabled?.errorResult['code']).toBe('RESOURCE_NOT_FOUND')
        expect(String(disabled?.errorResult['suggestion'])).not.toContain(HEALING_BANNER)

        const enabled = verifyBatchWildcardMoveProjects('updates', items, '*', {
            ...baseCtx,
            agentHealingEnabled: true,
        })
        expect(enabled?.errorResult['code']).toBe('RESOURCE_NOT_FOUND')
        expect(String(enabled?.errorResult['suggestion'])).toContain(HEALING_BANNER)
    })

    it('gates AUTONOMOUS HEALING banner on config and requestContext agentHealing in verifyWildcardUpdateSourceProject', () => {
        const tool = { name: 'update_entry' } as ToolDefinition
        const params = { entry_id: 1, workspace_id: '*', target_workspace_id: 'dest-ws' }
        const disabledByConfig = verifyWildcardUpdateSourceProject(
            tool,
            params,
            true,
            { db: makeFakeDb(99), config: { agentHealing: false } } as ToolContext,
            '*',
            5,
            (v: unknown) => v === 'default',
            true,
            true
        )
        expect(disabledByConfig?.['code']).toBe('RESOURCE_NOT_FOUND')
        expect(String(disabledByConfig?.['suggestion'])).not.toContain(HEALING_BANNER)

        const disabledByAls = requestContextStorage.run({ agentHealing: false }, () =>
            verifyWildcardUpdateSourceProject(
                tool,
                params,
                true,
                { db: makeFakeDb(99), config: { agentHealing: true } } as ToolContext,
                '*',
                5,
                (v: unknown) => v === 'default',
                true,
                true
            )
        )
        expect(disabledByAls?.['code']).toBe('RESOURCE_NOT_FOUND')
        expect(String(disabledByAls?.['suggestion'])).not.toContain(HEALING_BANNER)

        const enabled = verifyWildcardUpdateSourceProject(
            tool,
            params,
            true,
            { db: makeFakeDb(99), config: { agentHealing: true } } as ToolContext,
            '*',
            5,
            (v: unknown) => v === 'default',
            true,
            true
        )
        expect(enabled?.['code']).toBe('RESOURCE_NOT_FOUND')
        expect(String(enabled?.['suggestion'])).toContain(HEALING_BANNER)
    })

    it('gates AUTONOMOUS HEALING banner and LRU cache key on healingEnabled in validateAndWrapNestedCode', () => {
        const blocked = "require('fs')"

        const healed = validateAndWrapNestedCode(blocked, false, true)
        expect(healed.ok).toBe(false)
        if (healed.ok) return
        expect(healed.errorResult['code']).toBe('SECURITY_VIOLATION')
        expect(healed.errorResult['category']).toBe('validation')
        expect(healed.errorResult['recoverable']).toBe(false)
        expect(String(healed.errorResult['error'])).toContain(HEALING_BANNER)

        const unhealed = validateAndWrapNestedCode(blocked, false, false)
        expect(unhealed.ok).toBe(false)
        if (unhealed.ok) return
        expect(unhealed.errorResult['code']).toBe('SECURITY_VIOLATION')
        expect(unhealed.errorResult['category']).toBe('validation')
        expect(unhealed.errorResult['recoverable']).toBe(false)
        expect(String(unhealed.errorResult['error'])).not.toContain(HEALING_BANNER)

        const healedAgain = validateAndWrapNestedCode(blocked, false, true)
        expect(healedAgain.ok).toBe(false)
        if (healedAgain.ok) return
        expect(healedAgain.errorResult['code']).toBe('SECURITY_VIOLATION')
        expect(String(healedAgain.errorResult['error'])).toContain(HEALING_BANNER)
    })
})
