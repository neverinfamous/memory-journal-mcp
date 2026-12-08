/**
 * Worker-side MessagePort RPC bridge for `worker-script.ts`.
 * Worker-thread safe (no host DB, config-file, or external npm imports).
 */

import type { MessagePort } from 'node:worker_threads'
import type { RpcRequest, RpcResponse } from '../types.js'
import { unwrapResultProxy } from '../worker-result-proxy.js'
import type { ExecutionLifecycleState } from './sandbox-globals.js'
import { createScopedRpcCall } from './nested-exec-runner.js'

export const MAX_CONCURRENT_RPC_CALLS = 32
const MAX_UNWRAP_DEPTH = 64
const MAX_UNWRAP_ELEMENTS = 25_000

interface UnwrapBudget {
    count: number
}

function consumeUnwrapBudget(budget: UnwrapBudget, delta: number): void {
    if (delta > MAX_UNWRAP_ELEMENTS || budget.count + delta > MAX_UNWRAP_ELEMENTS) {
        throw new RangeError('RPC argument exceeds maximum element limit')
    }
    budget.count += delta
}

function isPassthroughObject(val: object): boolean {
    if (ArrayBuffer.isView(val)) return true
    const tag = Object.prototype.toString.call(val)
    return (
        tag === '[object Date]' ||
        tag === '[object RegExp]' ||
        tag === '[object ArrayBuffer]' ||
        tag === '[object DataView]' ||
        tag === '[object Error]' ||
        tag === '[object Map]' ||
        tag === '[object Set]'
    )
}

function deepUnwrapResultProxies(
    val: unknown,
    seen = new WeakMap<object, unknown>(),
    depth = 0,
    budget: UnwrapBudget = { count: 0 }
): unknown {
    if (val === null || typeof val !== 'object') return val
    const unwrapped = unwrapResultProxy(val)
    if (unwrapped === null || typeof unwrapped !== 'object') return unwrapped
    if (depth > MAX_UNWRAP_DEPTH || isPassthroughObject(unwrapped)) return unwrapped

    const existing = seen.get(unwrapped)
    if (existing !== undefined) return existing

    if (Array.isArray(unwrapped)) {
        const arr: unknown[] = unwrapped
        consumeUnwrapBudget(budget, arr.length)
        const out: unknown[] = new Array<unknown>(arr.length)
        seen.set(unwrapped, out)
        let changed = unwrapped !== val
        for (let i = 0; i < arr.length; i++) {
            const item = arr[i]
            const next = deepUnwrapResultProxies(item, seen, depth + 1, budget)
            if (next !== item) changed = true
            out[i] = next
        }
        return changed ? out : unwrapped
    }

    const keys = Object.keys(unwrapped)
    consumeUnwrapBudget(budget, keys.length)
    const out: Record<string, unknown> = {}
    seen.set(unwrapped, out)
    let changed = unwrapped !== val
    for (const k of keys) {
        const propVal: unknown = Reflect.get(unwrapped, k)
        const next = deepUnwrapResultProxies(propVal, seen, depth + 1, budget)
        if (next !== propVal) changed = true
        Object.defineProperty(out, k, {
            value: next,
            enumerable: true,
            writable: true,
            configurable: true,
        })
    }
    return changed ? out : unwrapped
}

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
                const unwrapBudget: UnwrapBudget = { count: 0 }
                const safePayload: Omit<RpcRequest, 'id'> =
                    payload.args.length > 0
                        ? {
                              ...payload,
                              args: payload.args.map((arg) =>
                                  deepUnwrapResultProxies(
                                      arg,
                                      new WeakMap<object, unknown>(),
                                      0,
                                      unwrapBudget
                                  )
                              ),
                          }
                        : payload
                port.postMessage({ id, ...safePayload })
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
