/**
 * Dynamic-audit regression invariants for `--no-agent-healing` parity
 * and canonical ErrorCategory values across Code Mode worker helpers.
 */
import { describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import type { MessagePort } from 'node:worker_threads'
import { validateSandboxCode } from '../../src/codemode/security.js'
import { buildWorkerApiProxyCore } from '../../src/codemode/worker/worker-api-proxy-core.js'
import {
    createExecutionRpcBridge,
    MAX_CONCURRENT_RPC_CALLS,
} from '../../src/codemode/worker/execution-rpc-bridge.js'
import { createSandboxProcessObject } from '../../src/codemode/worker/sandbox-process-shims.js'
import { healAnchorsField } from '../../src/handlers/tools/schemas/hallucination-healer-anchors.js'
import { convertKeysToSnakeCase } from '../../src/codemode/api/key-normalizer.js'
import { isCleanCanonicalGenericRecord } from '../../src/codemode/normalizers/generic-interceptions-fastpath.js'
import { createHostRpcMessageHandler } from '../../src/codemode/worker-rpc-handler.js'
import type { RpcRequest } from '../../src/codemode/types.js'
import type { ErrorCategory } from '../../src/types/error-types.js'

const VALID_ERROR_CATEGORIES: ReadonlySet<ErrorCategory> = new Set([
    'validation',
    'connection',
    'query',
    'permission',
    'configuration',
    'resource',
    'authentication',
    'authorization',
    'internal',
    'conflict',
])

class FakeMessagePort extends EventEmitter {
    postMessage = vi.fn()
    close = vi.fn()
}

describe('dynamic-audit --no-agent-healing & canonical ErrorCategory parity', () => {
    it('returns unwrapped promises and results when healingEnabled is false', async () => {
        const rawPayload = { success: true, entry: { id: 1, title: 'Raw' } }
        const rpcCall = vi.fn().mockResolvedValue(rawPayload)
        const api = buildWorkerApiProxyCore(
            rpcCall,
            { core: ['getEntryById'] },
            undefined,
            false,
            {},
            false,
            false
        )
        const core = api['core'] as Record<string, (...args: unknown[]) => Promise<unknown>>
        const pending = core['getEntryById']?.({ entry_id: 1 })
        expect(pending).toBeInstanceOf(Promise)
        // Without wrapPromise, accessing an unknown property on the promise yields undefined rather than throwing a healing error.
        expect((pending as unknown as Record<string, unknown>)['nonExistentMethod']).toBeUndefined()
        const resolved = await pending
        expect(resolved).toBe(rawPayload)
        // Without wrapResult, alias properties are not synthesized.
        expect((resolved as Record<string, unknown>)['entries']).toBeUndefined()
    })

    it('uses canonical internal ErrorCategory for RPC execution errors', async () => {
        const api = buildWorkerApiProxyCore(
            vi.fn().mockRejectedValue(new Error('boom')),
            { core: ['getEntryById'] },
            undefined,
            false,
            {},
            false,
            false
        )
        const core = api['core'] as Record<string, (...args: unknown[]) => Promise<Record<string, unknown>>>
        const res = await core['getEntryById']?.({ entry_id: 1 })
        expect(res?.['success']).toBe(false)
        expect(res?.['code']).toBe('EXECUTION_ERROR')
        expect(res?.['category']).toBe('internal')
        expect(VALID_ERROR_CATEGORIES.has(res?.['category'] as ErrorCategory)).toBe(true)
    })

    it('omits AUTONOMOUS HEALING banner on MAX_CONCURRENT_RPC_CALLS overflow when healingEnabled is false', async () => {
        const portNoHeal = new FakeMessagePort()
        const bridgeNoHeal = createExecutionRpcBridge(
            portNoHeal as unknown as MessagePort,
            undefined,
            false
        )
        const pendingNoHeal: Promise<unknown>[] = []
        try {
            for (let i = 0; i < MAX_CONCURRENT_RPC_CALLS; i++) {
                pendingNoHeal.push(bridgeNoHeal.rpcCall('core', 'getRecentEntries', [{}]))
            }
            await expect(bridgeNoHeal.rpcCall('core', 'getRecentEntries', [{}])).rejects.toThrow(
                /^Too many concurrent RPC calls:/
            )
        } finally {
            bridgeNoHeal.closeBridge('cleanup')
            await Promise.allSettled(pendingNoHeal)
        }

        const portHeal = new FakeMessagePort()
        const bridgeHeal = createExecutionRpcBridge(
            portHeal as unknown as MessagePort,
            undefined,
            true
        )
        const pendingHeal: Promise<unknown>[] = []
        try {
            for (let i = 0; i < MAX_CONCURRENT_RPC_CALLS; i++) {
                pendingHeal.push(bridgeHeal.rpcCall('core', 'getRecentEntries', [{}]))
            }
            await expect(bridgeHeal.rpcCall('core', 'getRecentEntries', [{}])).rejects.toThrow(
                /AUTONOMOUS HEALING:/
            )
        } finally {
            bridgeHeal.closeBridge('cleanup')
            await Promise.allSettled(pendingHeal)
        }
    })

    it('omits AUTONOMOUS HEALING banner and isolates cache across healingEnabled toggles in validateSandboxCode', () => {
        const blockedCode = 'const r = require("fs"); return r;'
        const healed = validateSandboxCode(blockedCode, undefined, true)
        const unhealed = validateSandboxCode(blockedCode, undefined, false)
        const healedAgain = validateSandboxCode(blockedCode, undefined, true)

        expect(healed.valid).toBe(false)
        expect(healed.errors.some((e) => e.includes('AUTONOMOUS HEALING:'))).toBe(true)

        expect(unhealed.valid).toBe(false)
        expect(unhealed.errors.some((e) => e.includes('AUTONOMOUS HEALING:'))).toBe(false)
        expect(unhealed.errors.some((e) => e.startsWith('Code contains blocked pattern:'))).toBe(true)

        expect(healedAgain.errors.some((e) => e.includes('AUTONOMOUS HEALING:'))).toBe(true)
    })

    it('returns structured ErrorResponse fields from FROZEN_SANDBOX_PROCESS_OBJECT.exit', () => {
        const proc = createSandboxProcessObject()
        const exitFn = proc['exit'] as (code?: number) => Record<string, unknown>
        expect(exitFn(2)).toEqual({
            success: false,
            exited: false,
            exitCode: 2,
            error: 'process.exit is disabled in the sandbox',
            code: 'PERMISSION_DENIED',
            category: 'permission',
            recoverable: false,
        })
    })

    it('expands pure grouped code_files/codeFiles/files anchors while failing closed on mixed keys', () => {
        const objCodeFiles: Record<string, unknown> = {
            anchors: { code_files: ['src/a.ts', 'src/b.ts'] },
        }
        expect(healAnchorsField(objCodeFiles)).toBe(true)
        expect(objCodeFiles['anchors']).toEqual([
            { anchor_path: 'src/a.ts', anchor_type: 'file', status: 'pending' },
            { anchor_path: 'src/b.ts', anchor_type: 'file', status: 'pending' },
        ])

        const objCodeFilesCamel: Record<string, unknown> = {
            anchors: { codeFiles: ['src/a.ts'] },
        }
        expect(healAnchorsField(objCodeFilesCamel)).toBe(true)
        expect(objCodeFilesCamel['anchors']).toEqual([
            { anchor_path: 'src/a.ts', anchor_type: 'file', status: 'pending' },
        ])

        const arrGrouped: Record<string, unknown> = {
            anchors: [{ code_files: ['src/a.ts', 'src/b.ts'] }, { files: ['src/c.ts'] }],
        }
        expect(healAnchorsField(arrGrouped)).toBe(true)
        expect(arrGrouped['anchors']).toEqual([
            { anchor_path: 'src/a.ts', anchor_type: 'file', status: 'pending' },
            { anchor_path: 'src/b.ts', anchor_type: 'file', status: 'pending' },
            { anchor_path: 'src/c.ts', anchor_type: 'file', status: 'pending' },
        ])

        const mixedObj: Record<string, unknown> = {
            anchors: { code_files: ['src/a.ts'], unexpected: true },
        }
        expect(healAnchorsField(mixedObj)).toBe(true)
        expect(mixedObj['anchors']).toEqual([{ code_files: ['src/a.ts'], unexpected: true }])

        const mixedArr: Record<string, unknown> = {
            anchors: [{ code_files: ['src/a.ts'], unexpected: true }],
        }
        expect(healAnchorsField(mixedArr)).toBe(false)
        expect(mixedArr['anchors']).toEqual([{ code_files: ['src/a.ts'], unexpected: true }])
    })

    it('routes all-snake_case anchor and file_anchors off fast paths into anchor healing', () => {
        vi.stubEnv('MCP_WORKSPACE_ID', '')
        try {
            const controlPayload: Record<string, unknown> = { content: 'Test entry' }
            expect(isCleanCanonicalGenericRecord(controlPayload, 'create_entry')).toBe(true)
            for (const aliasKey of ['anchor', 'file_anchors'] as const) {
                const payload: Record<string, unknown> = {
                    content: 'Test entry',
                    [aliasKey]: [{ code_files: ['src/a.ts'] }],
                }
                expect(isCleanCanonicalGenericRecord(payload, 'update_entry')).toBe(false)
                expect(isCleanCanonicalGenericRecord(payload, 'create_entry')).toBe(false)
                for (const methodName of ['create_entry', 'update_entry'] as const) {
                    const normalized = convertKeysToSnakeCase(payload, methodName)
                    expect(normalized[aliasKey]).toBeUndefined()
                    expect(normalized['anchors']).toEqual([
                        { anchor_path: 'src/a.ts', anchor_type: 'file', status: 'pending' },
                    ])
                }
            }
        } finally {
            vi.unstubAllEnvs()
        }
    })

    it('gates host MAX_CONCURRENT_RPC_CALLS AUTONOMOUS HEALING banner on interceptArgs === true', async () => {
        const makeOverflowTest = async (interceptArgs?: boolean): Promise<string> => {
            const resolvers: Array<() => void> = []
            let completed = 0
            let resolveAll: (() => void) | undefined
            const allDrained = new Promise<void>((resolve) => {
                resolveAll = resolve
            })
            const apiBindings = {
                core: {
                    slowOp: () =>
                        new Promise<{ ok: boolean }>((resolve) => {
                            resolvers.push(() => resolve({ ok: true }))
                        }),
                },
            }
            const hostPort = new FakeMessagePort()
            hostPort.postMessage.mockImplementation(() => {
                completed++
                if (completed >= MAX_CONCURRENT_RPC_CALLS + 1) resolveAll?.()
            })
            const handler = createHostRpcMessageHandler(
                apiBindings,
                hostPort as unknown as MessagePort,
                { core: ['slowOp'] },
                undefined,
                interceptArgs === undefined ? undefined : { interceptArgs }
            )
            for (let i = 1; i <= MAX_CONCURRENT_RPC_CALLS + 1; i++) {
                handler({ id: i, group: 'core', method: 'slowOp', args: [] } satisfies RpcRequest)
            }
            const overflowCall = hostPort.postMessage.mock.calls.find(
                (call) => (call[0] as { id?: number })?.id === MAX_CONCURRENT_RPC_CALLS + 1
            )
            const errorMsg = (overflowCall?.[0] as { result?: { error?: string } })?.result?.error ?? ''
            for (const r of resolvers) r()
            await allDrained
            return errorMsg
        }

        const unhealedError = await makeOverflowTest(false)
        expect(unhealedError).toMatch(/^Too many concurrent RPC calls:/)
        expect(unhealedError).not.toContain('AUTONOMOUS HEALING:')

        const omittedError = await makeOverflowTest(undefined)
        expect(omittedError).toMatch(/^Too many concurrent RPC calls:/)
        expect(omittedError).not.toContain('AUTONOMOUS HEALING:')

        const explicitHealedError = await makeOverflowTest(true)
        expect(explicitHealedError).toContain('AUTONOMOUS HEALING:')
    })
})
