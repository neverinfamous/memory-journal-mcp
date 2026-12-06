/**
 * Pass 152 Security Audit Regression Tests (M1 & L1).
 *
 * Covers:
 * - M1a: Worker-side `createExecutionRpcBridge` concurrency cap (`MAX_CONCURRENT_RPC_CALLS = 32`).
 * - M1b: Host-side `createHostRpcMessageHandler` concurrency cap (`MAX_CONCURRENT_RPC_CALLS = 32`).
 * - M1c: Host-side `handleRpcRequest` serialized byte cap (`MAX_RPC_ARGS_BYTES = 5 MiB`).
 * - M1d: Live `WorkerSandbox` end-to-end oversized RPC argument rejection.
 * - L1: `healCodeModeScript` non-JSON cache isolation across `activeProjectRegistry` scopes.
 */

import { MessageChannel } from 'node:worker_threads'
import { describe, expect, it } from 'vitest'
import { createExecutionRpcBridge, MAX_CONCURRENT_RPC_CALLS } from '../../src/codemode/worker/execution-rpc-bridge.js'
import {
    createHostRpcMessageHandler,
    handleRpcRequest,
    MAX_CONCURRENT_RPC_CALLS as HOST_MAX_CONCURRENT_RPC_CALLS,
    MAX_RPC_ARGS_BYTES,
} from '../../src/codemode/worker-rpc-handler.js'
import { WorkerSandbox } from '../../src/codemode/worker-sandbox.js'
import type { RpcRequest, RpcResponse } from '../../src/codemode/types.js'
import { healCodeModeScript, healCodeModeScriptWithMeta } from '../../src/handlers/tools/codemode/code-healer.js'
import {
    captureActiveProjectRegistryState,
    restoreActiveProjectRegistryState,
    setActiveProjectRegistry,
} from '../../src/codemode/normalizers/project-alias-helpers.js'

function getResultError(val: unknown): string | undefined {
    return typeof val === 'object' && val !== null && 'error' in val && typeof val.error === 'string'
        ? val.error
        : undefined
}

function createDeferred(): { promise: Promise<unknown>; resolve: (val: unknown) => void } {
    let resolveFn: (val: unknown) => void = () => {}
    const promise = new Promise<unknown>((resolve) => {
        resolveFn = resolve
    })
    return { promise, resolve: resolveFn }
}

describe('Pass 152 Security Audit — RPC Concurrency, Byte Bounds & Healer Cache', () => {
    it('M1a: rejects worker-side RPC calls exceeding MAX_CONCURRENT_RPC_CALLS', async () => {
        const { port1: hostPort, port2: workerPort } = new MessageChannel()
        const bridge = createExecutionRpcBridge(workerPort)
        const pending: Promise<unknown>[] = []
        try {
            for (let i = 0; i < MAX_CONCURRENT_RPC_CALLS; i++) {
                const p = bridge.sendRpcRequest({ group: 'core', method: 'getRecentEntries', args: [{}] })
                p.catch(() => {})
                pending.push(p)
            }
            await expect(
                bridge.sendRpcRequest({ group: 'core', method: 'getRecentEntries', args: [{}] })
            ).rejects.toThrow(/Too many concurrent RPC calls/i)
        } finally {
            bridge.closeBridge('test cleanup')
            hostPort.close()
            await Promise.allSettled(pending)
        }
    })

    it('M1b: rejects host-side concurrent RPCs over limit and recovers once drained', async () => {
        const { port1: hostPort, port2: workerPort } = new MessageChannel()
        const deferreds: Array<{ promise: Promise<unknown>; resolve: (val: unknown) => void }> = []
        const apiBindings = {
            core: {
                getRecentEntries: (): Promise<unknown> => {
                    const d = createDeferred()
                    deferreds.push(d)
                    return d.promise
                },
            },
        }
        const methodList = { core: ['getRecentEntries'] }
        const handler = createHostRpcMessageHandler(apiBindings, hostPort, methodList)
        const responses = new Map<number, RpcResponse>()
        const waiters = new Map<number, (res: RpcResponse) => void>()

        workerPort.on('message', (res: RpcResponse) => {
            responses.set(res.id, res)
            const w = waiters.get(res.id)
            if (w !== undefined) {
                waiters.delete(res.id)
                w(res)
            }
        })

        const waitForResponse = (id: number): Promise<RpcResponse> => {
            const existing = responses.get(id)
            if (existing !== undefined) return Promise.resolve(existing)
            return new Promise((resolve) => {
                waiters.set(id, resolve)
            })
        }

        try {
            for (let i = 1; i <= HOST_MAX_CONCURRENT_RPC_CALLS; i++) {
                const req: RpcRequest = { id: i, group: 'core', method: 'getRecentEntries', args: [{}] }
                handler(req)
            }
            const overflowId = HOST_MAX_CONCURRENT_RPC_CALLS + 1
            handler({ id: overflowId, group: 'core', method: 'getRecentEntries', args: [{}] })
            const overflowRes = await waitForResponse(overflowId)
            expect(overflowRes.result).toMatchObject({
                success: false,
                code: 'VALIDATION_ERROR',
            })
            expect(getResultError(overflowRes.result)).toMatch(/Too many concurrent RPC calls/i)

            for (const d of deferreds) {
                d.resolve({ success: true })
            }
            await Promise.all(
                Array.from({ length: HOST_MAX_CONCURRENT_RPC_CALLS }, (_, idx) =>
                    waitForResponse(idx + 1)
                )
            )

            const recoveryId = HOST_MAX_CONCURRENT_RPC_CALLS + 2
            handler({ id: recoveryId, group: 'core', method: 'getRecentEntries', args: [{}] })
            expect(deferreds.length).toBe(HOST_MAX_CONCURRENT_RPC_CALLS + 1)
            deferreds[deferreds.length - 1]?.resolve({ success: true, recovered: true })
            const recoveryRes = await waitForResponse(recoveryId)
            expect(recoveryRes.result).toEqual({ success: true, recovered: true })
        } finally {
            hostPort.close()
            workerPort.close()
        }
    })

    it('M1c: rejects oversized single-string RPC arguments before invoking host bindings', async () => {
        const { port1: hostPort, port2: workerPort } = new MessageChannel()
        let invoked = false
        const apiBindings = {
            core: {
                createEntry: (): { success: boolean } => {
                    invoked = true
                    return { success: true }
                },
            },
        }
        const received = new Promise<RpcResponse>((resolve) => {
            workerPort.once('message', (res: RpcResponse) => resolve(res))
        })
        try {
            const oversized = 'a'.repeat(MAX_RPC_ARGS_BYTES + 64)
            await handleRpcRequest(
                { id: 1, group: 'core', method: 'createEntry', args: [{ content: oversized }] },
                apiBindings,
                hostPort,
                { core: ['createEntry'] }
            )
            const res = await received
            expect(invoked).toBe(false)
            expect(res.result).toMatchObject({
                success: false,
                code: 'VALIDATION_ERROR',
            })
            expect(getResultError(res.result)).toMatch(/exceeds maximum serialized size/i)
        } finally {
            hostPort.close()
            workerPort.close()
        }
    })

    it('M1d: WorkerSandbox rejects oversized RPC string payload end-to-end', async () => {
        const sandbox = new WorkerSandbox({ timeoutMs: 10_000, memoryLimitMb: 128 })
        let invoked = false
        const apiBindings = {
            core: {
                createEntry: (): { success: boolean } => {
                    invoked = true
                    return { success: true }
                },
            },
        }
        try {
            const res = await sandbox.execute(
                `const big = 'a'.repeat(${String(MAX_RPC_ARGS_BYTES + 64)});
                return await mj.core.createEntry({ content: big });`,
                apiBindings
            )
            expect(invoked).toBe(false)
            expect(res.success).toBe(true)
            expect(res.result).toMatchObject({
                success: false,
                code: 'VALIDATION_ERROR',
            })
            expect(getResultError(res.result)).toMatch(/exceeds maximum serialized size/i)
        } finally {
            sandbox.dispose()
        }
    })

    it('L1: healCodeModeScript does not cache JSON payloads across activeProjectRegistry scopes', () => {
        const snapshot = captureActiveProjectRegistryState()
        try {
            const jsonPayload = '{"content":"hello world","repo":"demo"}'
            setActiveProjectRegistry({
                demo: {
                    path: '/tmp/demo',
                    project_number: 11,
                },
            })
            const first = healCodeModeScriptWithMeta(jsonPayload)
            expect(first.jsonRecovered).toBe(true)
            expect(first.code).toContain('"workspace_id":"demo"')

            setActiveProjectRegistry({
                DEMO: {
                    path: '/tmp/demo',
                    project_number: 22,
                },
            })
            const second = healCodeModeScript(jsonPayload)
            expect(second).toContain('"workspace_id":"DEMO"')
            expect(second).not.toContain('"workspace_id":"demo"')

            const jsPayload = 'return await mj.core.getRecentEntries({ limit: 1 })'
            const jsMeta = healCodeModeScriptWithMeta(jsPayload)
            expect(jsMeta.jsonRecovered).toBe(false)
        } finally {
            restoreActiveProjectRegistryState(snapshot)
        }
    })
})
