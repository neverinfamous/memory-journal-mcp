/**
 * Worker-side MessagePort RPC bridge for `worker-script.ts`.
 * Worker-thread safe (no host DB, config-file, or external npm imports).
 */

import type { MessagePort } from 'node:worker_threads'
import type { RpcRequest, RpcResponse } from '../types.js'
import type { ExecutionLifecycleState } from './sandbox-globals.js'
import { createScopedRpcCall } from './nested-exec-runner.js'

export const MAX_CONCURRENT_RPC_CALLS = 32

export interface ExecutionRpcBridge {
    sendRpcRequest: (payload: Omit<RpcRequest, 'id'>) => Promise<unknown>
    rpcCall: (group: string, method: string, args: unknown[]) => Promise<unknown>
    closeBridge: (reason: string) => void
}

export function createExecutionRpcBridge(
    port: MessagePort,
    executionLifecycle?: ExecutionLifecycleState
): ExecutionRpcBridge {
    let closed = false
    let rpcIdCounter = 0
    const pendingRpcRequests = new Map<
        number,
        { resolve: (value: unknown) => void; reject: (reason: Error) => void }
    >()

    const rejectAll = (message: string): void => {
        for (const pending of pendingRpcRequests.values()) {
            pending.reject(new Error(message))
        }
        pendingRpcRequests.clear()
    }

    port.on('message', (response: RpcResponse) => {
        const pending = pendingRpcRequests.get(response.id)
        if (pending !== undefined) {
            pendingRpcRequests.delete(response.id)
            if (response.error !== undefined) pending.reject(new Error(response.error))
            else pending.resolve(response.result)
        }
    })

    const sendRpcRequest = (payload: Omit<RpcRequest, 'id'>): Promise<unknown> =>
        new Promise((resolve, reject) => {
            if (closed || executionLifecycle?.ended === true) {
                // [INVARIANT] Flag postCloseActivity so worker-script marks RESULT fatal and WorkerSandbox evicts tainted workers.
                if (executionLifecycle !== undefined) {
                    executionLifecycle.postCloseActivity = true
                }
                reject(new Error('Sandbox execution has already ended'))
                return
            }
            if (pendingRpcRequests.size >= MAX_CONCURRENT_RPC_CALLS) {
                reject(
                    new Error(
                        `Too many concurrent RPC calls: exceeds maximum of ${String(MAX_CONCURRENT_RPC_CALLS)} in-flight requests`
                    )
                )
                return
            }
            const id = ++rpcIdCounter
            pendingRpcRequests.set(id, { resolve, reject })
            try {
                port.postMessage({ id, ...payload })
            } catch (err: unknown) {
                pendingRpcRequests.delete(id)
                reject(err instanceof Error ? err : new Error(String(err)))
            }
        })

    return {
        sendRpcRequest,
        rpcCall: createScopedRpcCall(sendRpcRequest),
        closeBridge: (reason: string): void => {
            if (closed) return
            closed = true
            rejectAll(reason)
            port.close()
        },
    }
}
