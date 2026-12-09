/**
 * Worker-side MessagePort RPC bridge for `worker-script.ts`.
 * Worker-thread safe (no host DB, config-file, or external npm imports).
 */

import type { MessagePort } from 'node:worker_threads'
import { types as utilTypes } from 'node:util'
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

function checkAndBudgetPassthroughObject(val: object, budget: UnwrapBudget): boolean {
    if (utilTypes.isDate(val) || utilTypes.isRegExp(val)) {
        consumeUnwrapBudget(budget, 1)
        return true
    }
    if (utilTypes.isTypedArray(val)) {
        consumeUnwrapBudget(budget, Math.max(val.length, val.byteLength))
        return true
    }
    if (utilTypes.isAnyArrayBuffer(val) || utilTypes.isDataView(val)) {
        consumeUnwrapBudget(budget, val.byteLength)
        return true
    }
    if (utilTypes.isMap(val)) {
        consumeUnwrapBudget(budget, val.size * 2)
        return true
    }
    if (utilTypes.isSet(val)) {
        consumeUnwrapBudget(budget, val.size)
        return true
    }
    if (utilTypes.isNativeError(val)) {
        consumeUnwrapBudget(budget, Object.keys(val).length + 1)
        return true
    }
    return false
}

function deepUnwrapResultProxies(
    val: unknown,
    seen: WeakMap<object, unknown>,
    depth = 0,
    budget: UnwrapBudget = { count: 0 }
): unknown {
    if (val === null || typeof val !== 'object') return val
    const unwrapped = unwrapResultProxy(val)
    if (unwrapped === null || typeof unwrapped !== 'object') return unwrapped
    if (depth > MAX_UNWRAP_DEPTH) {
        throw new RangeError('RPC argument exceeds maximum nesting depth')
    }

    const existing = seen.get(unwrapped)
    if (existing !== undefined) return existing

    if (Array.isArray(unwrapped)) {
        const arr: unknown[] = unwrapped
        consumeUnwrapBudget(budget, arr.length)
        seen.set(unwrapped, unwrapped)
        let out: unknown[] | undefined = unwrapped !== val ? new Array<unknown>(arr.length) : undefined
        if (out !== undefined) seen.set(unwrapped, out)
        for (let i = 0; i < arr.length; i++) {
            const item = arr[i]
            const next = deepUnwrapResultProxies(item, seen, depth + 1, budget)
            if (out === undefined && next !== item) {
                out = arr.slice(0, i)
                out.length = arr.length
                seen.set(unwrapped, out)
            }
            if (out !== undefined) out[i] = next
        }
        return out ?? unwrapped
    }

    if (checkAndBudgetPassthroughObject(unwrapped, budget)) return unwrapped

    const keys = Object.keys(unwrapped)
    consumeUnwrapBudget(budget, keys.length)
    seen.set(unwrapped, unwrapped)
    let out: Record<string, unknown> | undefined = unwrapped !== val ? {} : undefined
    if (out !== undefined) seen.set(unwrapped, out)
    for (let i = 0; i < keys.length; i++) {
        const k = keys[i]
        if (k === undefined) continue
        const propVal: unknown = Reflect.get(unwrapped, k)
        const next = deepUnwrapResultProxies(propVal, seen, depth + 1, budget)
        if (out === undefined && next !== propVal) {
            out = {}
            for (let j = 0; j < i; j++) {
                const prevKey = keys[j]
                if (prevKey === undefined) continue
                const prevVal: unknown = Reflect.get(unwrapped, prevKey)
                if (prevKey === '__proto__') {
                    Object.defineProperty(out, prevKey, { value: prevVal, enumerable: true, writable: true, configurable: true })
                } else {
                    out[prevKey] = prevVal
                }
            }
            seen.set(unwrapped, out)
        }
        if (out !== undefined) {
            if (k === '__proto__') {
                Object.defineProperty(out, k, { value: next, enumerable: true, writable: true, configurable: true })
            } else {
                out[k] = next
            }
        }
    }
    return out ?? unwrapped
}

export interface ExecutionRpcBridge {
    sendRpcRequest: (payload: Omit<RpcRequest, 'id'>) => Promise<unknown>
    rpcCall: (group: string, method: string, args: unknown[]) => Promise<unknown>
    closeBridge: (reason: string) => void
}

function unwrapRpcPayloadArgs(payload: Omit<RpcRequest, 'id'>): Omit<RpcRequest, 'id'> {
    if (payload.args.length === 0) return payload
    const unwrapBudget: UnwrapBudget = { count: 0 }
    let seen: WeakMap<object, unknown> | undefined
    return {
        ...payload,
        args: payload.args.map((arg) => {
            if (arg === null || typeof arg !== 'object') return arg
            seen ??= new WeakMap<object, unknown>()
            return deepUnwrapResultProxies(arg, seen, 0, unwrapBudget)
        }),
    }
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
                        `🛠️ AUTONOMOUS HEALING: Too many concurrent RPC calls: exceeds maximum of ${String(MAX_CONCURRENT_RPC_CALLS)} in-flight requests. Chunk Promise.all batches to <= 16 concurrent mj.* calls (or iterate sequentially).`
                    )
                )
                return
            }
            const id = ++rpcIdCounter
            pendingRpcRequests.set(id, { resolve, reject })
            try {
                port.postMessage({ id, ...unwrapRpcPayloadArgs(payload) })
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
