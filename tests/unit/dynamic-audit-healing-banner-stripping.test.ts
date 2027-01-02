/**
 * Regression tests for `--no-agent-healing` banner stripping across
 * `stripHealingBannerFromErrorObject`, `createSecureDispatcher` (manual `{ success: false }`
 * returns), and `attachCallToolInterceptor` (normal return & thrown error `catch` path).
 */
import { describe, expect, it } from 'vitest'
import { stripHealingBannerFromErrorObject } from '../../src/utils/error-helpers.js'
import { callTool } from '../../src/handlers/tools/index.js'
import { createSecureDispatcher } from '../../src/handlers/tools/codemode/secure-dispatcher.js'
import { attachCallToolInterceptor } from '../../src/server/mcp-server/tool-registration/call-interceptor.js'
import { ValidationError } from '../../src/types/errors.js'
import type { IDatabaseAdapter } from '../../src/database/core/interfaces.js'
import type { ToolContext, ToolDefinition, ToolHandlerConfig } from '../../src/types/index.js'
import type { ServerContext, ServerOptions } from '../../src/server/mcp-server/types.js'

const BANNER = '🛠️ AUTONOMOUS HEALING: '

function makeServerContext(): ServerContext {
    return {
        runtime: {},
        allowedIoRoots: [],
        configManager: { getConfig: () => ({ briefingConfig: {} }) },
    } as unknown as ServerContext
}

describe('stripHealingBannerFromErrorObject', () => {
    it('returns the original value when healing is enabled, non-record, or succeeded', () => {
        const failure = { success: false, error: `${BANNER}bad input` }
        expect(stripHealingBannerFromErrorObject(failure, true)).toBe(failure)

        const ok = { success: true, error: `${BANNER}not an error` }
        expect(stripHealingBannerFromErrorObject(ok, false)).toBe(ok)

        const noBanner = { success: false, error: 'plain error', suggestion: 'plain hint' }
        expect(stripHealingBannerFromErrorObject(noBanner, false)).toBe(noBanner)

        expect(stripHealingBannerFromErrorObject(null, false)).toBeNull()
        expect(stripHealingBannerFromErrorObject(undefined, false)).toBeUndefined()
        expect(stripHealingBannerFromErrorObject('raw string', false)).toBe('raw string')
    })

    it('strips banner from error, suggestion, and aggregated_errors into null-proto clones without mutating input', () => {
        const input: Record<string, unknown> = {
            success: false,
            error: `${BANNER}top error`,
            suggestion: `${BANNER}use valid arg`,
            aggregated_errors: [
                { id: 1, message: `${BANNER}item error` },
                { id: 2, message: 'clean item error' },
                'non-object item',
                { id: 3, message: 42 },
            ],
        }
        Object.defineProperty(input, '__proto__', { value: { polluted: true }, enumerable: true })

        const result = stripHealingBannerFromErrorObject(input, false) as Record<string, unknown>
        expect(result).not.toBe(input)
        expect(Object.getPrototypeOf(result)).toBeNull()
        expect(Object.hasOwn(result, '__proto__')).toBe(false)
        expect(result['error']).toBe('top error')
        expect(result['suggestion']).toBe('use valid arg')
        const outAgg = result['aggregated_errors'] as unknown[]
        expect((outAgg[0] as Record<string, unknown>)['message']).toBe('item error')
        expect(Object.getPrototypeOf(outAgg[0])).toBeNull()
        expect(outAgg[1]).toBe((input['aggregated_errors'] as unknown[])[1])
        expect(outAgg[2]).toBe('non-object item')
        expect(outAgg[3]).toBe((input['aggregated_errors'] as unknown[])[3])
        expect(input['error']).toBe(`${BANNER}top error`)
    })
})

describe('createSecureDispatcher --no-agent-healing manual failure stripping', () => {
    it('strips AUTONOMOUS HEALING banners from raw { success: false } tool handler returns', async () => {
        const fakeTool = {
            name: 'get_project',
            description: 'fake tool',
            group: 'core',
            inputSchema: { parse: (v: unknown) => v },
            handler: () => ({
                success: false,
                error: `${BANNER}missing project`,
                suggestion: `${BANNER}pass project_number`,
                aggregated_errors: [{ message: `${BANNER}sub-failure` }],
            }),
        } as unknown as ToolDefinition

        const dispatcher = createSecureDispatcher({
            tools: [fakeTool],
            sessionContext: {
                config: { agentHealing: false },
            } as unknown as ToolContext,
            projectId: undefined,
            workspaceId: undefined,
            autoVersion: false,
            dryRun: false,
        })

        const out = (await dispatcher('get_project', {})) as Record<string, unknown>
        expect(out['success']).toBe(false)
        expect(out['error']).toBe('missing project')
        expect(out['suggestion']).toBe('pass project_number')
        expect(out['aggregated_errors']).toEqual([{ message: 'sub-failure' }])
    })
})

describe('attachCallToolInterceptor --no-agent-healing stripping', () => {
    it('strips AUTONOMOUS HEALING banner from errors thrown into handleInterceptedCallError', async () => {
        const handlers = new Map<string, (request: unknown, extra: unknown) => Promise<unknown>>()
        handlers.set('tools/call', () =>
            Promise.reject(new ValidationError(`${BANNER}thrown validation error`))
        )
        const config: ToolHandlerConfig = { agentHealing: false }
        attachCallToolInterceptor(
            handlers,
            makeServerContext(),
            { agentHealing: false } as unknown as ServerOptions,
            [],
            [],
            new Set(['get_recent_entries']),
            config
        )

        const wrapped = handlers.get('tools/call')!
        const res = (await wrapped(
            { method: 'tools/call', params: { name: 'get_recent_entries', arguments: {} } },
            {}
        )) as {
            structuredContent?: Record<string, unknown>
            content?: Array<{ type: string; text: string }>
        }
        expect(res.structuredContent?.['success']).toBe(false)
        expect(String(res.structuredContent?.['error'] ?? '')).toContain('thrown validation error')
        expect(String(res.structuredContent?.['error'] ?? '')).not.toContain(BANNER)
        expect(res.content?.[0]?.text ?? '').toContain('thrown validation error')
        expect(res.content?.[0]?.text ?? '').not.toContain(BANNER)
    })

    it('strips text-only content banners without structuredContent when agentHealing is false and preserves when true', async () => {
        const makeResult = (): { content: Array<{ type: string; text: string }> } => ({
            content: [{ type: 'text', text: `${BANNER}text-only failure` }],
        })

        const disabledHandlers = new Map<string, (request: unknown, extra: unknown) => Promise<unknown>>()
        disabledHandlers.set('tools/call', () => Promise.resolve(makeResult()))
        attachCallToolInterceptor(
            disabledHandlers,
            makeServerContext(),
            { agentHealing: false } as unknown as ServerOptions,
            [],
            [],
            new Set(['get_recent_entries']),
            { agentHealing: false }
        )
        const disabledRes = (await disabledHandlers.get('tools/call')!(
            { method: 'tools/call', params: { name: 'get_recent_entries', arguments: {} } },
            {}
        )) as { content: Array<{ type: string; text: string }> }
        expect(disabledRes.content[0]?.text).toBe('text-only failure')

        const enabledHandlers = new Map<string, (request: unknown, extra: unknown) => Promise<unknown>>()
        enabledHandlers.set('tools/call', () => Promise.resolve(makeResult()))
        attachCallToolInterceptor(
            enabledHandlers,
            makeServerContext(),
            { agentHealing: true } as unknown as ServerOptions,
            [],
            [],
            new Set(['get_recent_entries']),
            { agentHealing: true }
        )
        const enabledRes = (await enabledHandlers.get('tools/call')!(
            { method: 'tools/call', params: { name: 'get_recent_entries', arguments: {} } },
            {}
        )) as { content: Array<{ type: string; text: string }> }
        expect(enabledRes.content[0]?.text).toBe(`${BANNER}text-only failure`)
    })
})

describe('callTool --no-agent-healing manual failure stripping', () => {
    it('strips AUTONOMOUS HEALING banner from programmatic callTool() failure when agentHealing is false and preserves it when true', async () => {
        const fakeDb = {} as unknown as IDatabaseAdapter
        const makeRuntime = (): NonNullable<ToolHandlerConfig['runtime']> =>
            ({
                maintenanceManager: {
                    withActiveJob: <T>(fn: () => Promise<T>): Promise<T> => fn(),
                },
            }) as unknown as NonNullable<ToolHandlerConfig['runtime']>

        const projectRegistry = { alpha: { path: '.', project_number: 1 } }

        const disabledRes = (await callTool(
            'get_project',
            { name: 'alpha', project_number: 2 },
            fakeDb,
            undefined,
            undefined,
            { agentHealing: false, runtime: makeRuntime(), projectRegistry }
        )) as Record<string, unknown>
        expect(disabledRes['success']).toBe(false)
        expect(String(disabledRes['error'] ?? '')).toContain("Project 'alpha' uses project_number 1, not 2.")
        expect(String(disabledRes['error'] ?? '')).not.toContain(BANNER)

        const enabledRes = (await callTool(
            'get_project',
            { name: 'alpha', project_number: 2 },
            fakeDb,
            undefined,
            undefined,
            { agentHealing: true, runtime: makeRuntime(), projectRegistry }
        )) as Record<string, unknown>
        expect(enabledRes['success']).toBe(false)
        expect(String(enabledRes['error'] ?? '')).toContain(
            `${BANNER}Project 'alpha' uses project_number 1, not 2.`
        )
    })
})
