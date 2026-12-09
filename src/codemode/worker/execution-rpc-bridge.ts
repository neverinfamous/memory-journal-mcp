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
const MAX_RPC_STRING_CHARS = 5_242_880
const MAX_ERROR_STR_CHARS = 65_536
const MAX_RPC_BIGINT_ABS = 1n << 4096n
const regExpSourceDesc = Object.getOwnPropertyDescriptor(RegExp.prototype, 'source')

const typedArrayProto: unknown = Object.getPrototypeOf(Uint8Array.prototype)
const typedArrayLengthDesc =
    typeof typedArrayProto === 'object' && typedArrayProto !== null
        ? Object.getOwnPropertyDescriptor(typedArrayProto, 'length')
        : undefined
const typedArrayByteLengthDesc =
    typeof typedArrayProto === 'object' && typedArrayProto !== null
        ? Object.getOwnPropertyDescriptor(typedArrayProto, 'byteLength')
        : undefined
const typedArrayBufferDesc =
    typeof typedArrayProto === 'object' && typedArrayProto !== null
        ? Object.getOwnPropertyDescriptor(typedArrayProto, 'buffer')
        : undefined
const dataViewByteLengthDesc = Object.getOwnPropertyDescriptor(DataView.prototype, 'byteLength')
const dataViewBufferDesc = Object.getOwnPropertyDescriptor(DataView.prototype, 'buffer')
const arrayBufferByteLengthDesc = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength')
const sharedArrayBufferByteLengthDesc =
    typeof SharedArrayBuffer !== 'undefined'
        ? Object.getOwnPropertyDescriptor(SharedArrayBuffer.prototype, 'byteLength')
        : undefined
const mapSizeDesc = Object.getOwnPropertyDescriptor(Map.prototype, 'size')
const setSizeDesc = Object.getOwnPropertyDescriptor(Set.prototype, 'size')

interface UnwrapBudget {
    count: number
    stringChars: number
}

function consumeUnwrapBudget(budget: UnwrapBudget, delta: number): void {
    if (
        !Number.isFinite(delta) ||
        delta < 0 ||
        delta > MAX_UNWRAP_ELEMENTS ||
        budget.count + delta > MAX_UNWRAP_ELEMENTS
    ) {
        throw new RangeError('RPC argument exceeds maximum element limit')
    }
    budget.count += delta
}

function consumeStringBudget(budget: UnwrapBudget, len: number): void {
    if (
        !Number.isFinite(len) ||
        len < 0 ||
        len > MAX_RPC_STRING_CHARS ||
        budget.stringChars + len > MAX_RPC_STRING_CHARS
    ) {
        throw new RangeError('RPC string argument exceeds maximum serialized size')
    }
    budget.stringChars += len
}

function assertSafeBigInt(val: bigint): void {
    if (val > MAX_RPC_BIGINT_ABS || val < -MAX_RPC_BIGINT_ABS) {
        throw new RangeError('RPC BigInt argument exceeds maximum magnitude')
    }
}

function readIntrinsicSlotNumber(
    target: object,
    desc: PropertyDescriptor | undefined,
    fallbackDesc?: PropertyDescriptor
): number {
    for (const d of [desc, fallbackDesc]) {
        if (d?.get === undefined) continue
        try {
            const val: unknown = d.get.call(target)
            if (typeof val === 'number' && Number.isFinite(val) && val >= 0) return val
        } catch {
            // Try fallback intrinsic slot descriptor
        }
    }
    throw new RangeError('RPC argument contains invalid intrinsic container slot')
}

function readIntrinsicBackingByteLength(
    target: object,
    bufferDesc: PropertyDescriptor | undefined
): number {
    if (bufferDesc?.get === undefined) {
        throw new RangeError('RPC argument contains unreadable buffer slot')
    }
    const buf: unknown = bufferDesc.get.call(target)
    if (buf === null || typeof buf !== 'object') {
        throw new RangeError('RPC argument contains invalid backing buffer')
    }
    return readIntrinsicSlotNumber(buf, arrayBufferByteLengthDesc, sharedArrayBufferByteLengthDesc)
}

function tryBudgetPassthroughLeaf(val: object, budget: UnwrapBudget): boolean {
    if (utilTypes.isDate(val)) {
        consumeUnwrapBudget(budget, 1)
        return true
    }
    if (utilTypes.isRegExp(val)) {
        const src: unknown = regExpSourceDesc?.get?.call(val)
        if (typeof src !== 'string') {
            throw new RangeError('RPC RegExp contains invalid source')
        }
        consumeStringBudget(budget, src.length)
        consumeUnwrapBudget(budget, 1)
        return true
    }
    if (utilTypes.isTypedArray(val)) {
        const len = readIntrinsicSlotNumber(val, typedArrayLengthDesc)
        const byteLen = readIntrinsicSlotNumber(val, typedArrayByteLengthDesc)
        const backingLen = readIntrinsicBackingByteLength(val, typedArrayBufferDesc)
        consumeUnwrapBudget(budget, Math.max(len, byteLen, backingLen))
        return true
    }
    if (utilTypes.isDataView(val)) {
        const byteLen = readIntrinsicSlotNumber(val, dataViewByteLengthDesc)
        const backingLen = readIntrinsicBackingByteLength(val, dataViewBufferDesc)
        consumeUnwrapBudget(budget, Math.max(byteLen, backingLen))
        return true
    }
    if (utilTypes.isAnyArrayBuffer(val)) {
        const byteLen = readIntrinsicSlotNumber(
            val,
            arrayBufferByteLengthDesc,
            sharedArrayBufferByteLengthDesc
        )
        consumeUnwrapBudget(budget, byteLen)
        return true
    }
    return false
}

function unwrapMapContainer(
    val: Map<unknown, unknown>,
    seen: WeakMap<object, unknown>,
    depth: number,
    budget: UnwrapBudget
): Map<unknown, unknown> {
    const size = readIntrinsicSlotNumber(val, mapSizeDesc)
    consumeUnwrapBudget(budget, 1 + size * 2)
    const out = new Map<unknown, unknown>()
    seen.set(val, out)
    const pairs = Array.from(Map.prototype.entries.call(val))
    if (pairs.length > size) {
        throw new RangeError('RPC Map mutated during unwrap')
    }
    for (const [k, v] of pairs) {
        out.set(
            deepUnwrapResultProxies(k, seen, depth + 1, budget),
            deepUnwrapResultProxies(v, seen, depth + 1, budget)
        )
    }
    return out
}

function unwrapSetContainer(
    val: Set<unknown>,
    seen: WeakMap<object, unknown>,
    depth: number,
    budget: UnwrapBudget
): Set<unknown> {
    const size = readIntrinsicSlotNumber(val, setSizeDesc)
    consumeUnwrapBudget(budget, 1 + size)
    const out = new Set<unknown>()
    seen.set(val, out)
    const items = Array.from(Set.prototype.values.call(val))
    if (items.length > size) {
        throw new RangeError('RPC Set mutated during unwrap')
    }
    for (const item of items) {
        out.add(deepUnwrapResultProxies(item, seen, depth + 1, budget))
    }
    return out
}

function tryUnboxBoxedPrimitive(
    val: object,
    budget: UnwrapBudget
): { unboxed: string | number | boolean | bigint } | null {
    if (utilTypes.isStringObject(val)) {
        const prim = String.prototype.valueOf.call(val)
        consumeStringBudget(budget, prim.length)
        consumeUnwrapBudget(budget, 1 + prim.length)
        return { unboxed: prim }
    }
    if (utilTypes.isNumberObject(val)) {
        consumeUnwrapBudget(budget, 1)
        return { unboxed: Number.prototype.valueOf.call(val) }
    }
    if (utilTypes.isBooleanObject(val)) {
        consumeUnwrapBudget(budget, 1)
        return { unboxed: Boolean.prototype.valueOf.call(val) }
    }
    if (utilTypes.isBigIntObject(val)) {
        const prim = BigInt.prototype.valueOf.call(val)
        assertSafeBigInt(prim)
        consumeUnwrapBudget(budget, 1)
        return { unboxed: prim }
    }
    return null
}

function budgetAndRecurseError(
    val: object,
    seen: WeakMap<object, unknown>,
    depth: number,
    budget: UnwrapBudget
): Error {
    const keys = Object.keys(val)
    consumeUnwrapBudget(budget, 1 + keys.length)
    const rawName: unknown = Reflect.get(val, 'name')
    const rawMsg: unknown = Reflect.get(val, 'message')
    const rawStack: unknown = Reflect.get(val, 'stack')
    for (const [field, s] of [
        ['name', rawName],
        ['message', rawMsg],
        ['stack', rawStack],
    ] as const) {
        if (typeof s === 'string') {
            if (s.length > MAX_ERROR_STR_CHARS) {
                throw new RangeError(`RPC Error.${field} exceeds maximum length`)
            }
            consumeStringBudget(budget, s.length)
        }
    }
    const clonedErr = new Error(typeof rawMsg === 'string' ? rawMsg : '')
    if (typeof rawName === 'string') clonedErr.name = rawName
    if (typeof rawStack === 'string') clonedErr.stack = rawStack
    seen.set(val, clonedErr)

    const cause: unknown = Reflect.get(val, 'cause')
    if (cause !== undefined) {
        Object.defineProperty(clonedErr, 'cause', {
            value: deepUnwrapResultProxies(cause, seen, depth + 1, budget),
            enumerable: false,
            writable: true,
            configurable: true,
        })
    }
    const aggErrors: unknown = Reflect.get(val, 'errors')
    if (aggErrors !== undefined) {
        Object.defineProperty(clonedErr, 'errors', {
            value: deepUnwrapResultProxies(aggErrors, seen, depth + 1, budget),
            enumerable: false,
            writable: true,
            configurable: true,
        })
    }
    for (const k of keys) {
        if (k === 'name' || k === 'message' || k === 'stack') continue
        consumeStringBudget(budget, k.length)
        const nextVal = deepUnwrapResultProxies(Reflect.get(val, k), seen, depth + 1, budget)
        Object.defineProperty(clonedErr, k, {
            value: nextVal,
            enumerable: true,
            writable: true,
            configurable: true,
        })
    }
    return clonedErr
}

function unwrapArrayContainer(
    arr: unknown[],
    seen: WeakMap<object, unknown>,
    depth: number,
    budget: UnwrapBudget
): unknown[] {
    const len = arr.length
    consumeUnwrapBudget(budget, len)
    const out = new Array<unknown>(len)
    seen.set(arr, out)
    for (let i = 0; i < len; i++) {
        out[i] = deepUnwrapResultProxies(arr[i], seen, depth + 1, budget)
    }
    return out
}

function unwrapPlainObject(
    unwrapped: object,
    seen: WeakMap<object, unknown>,
    depth: number,
    budget: UnwrapBudget
): Record<string, unknown> {
    const keys = Object.keys(unwrapped)
    consumeUnwrapBudget(budget, keys.length)
    const out: Record<string, unknown> = {}
    seen.set(unwrapped, out)
    for (const k of keys) {
        consumeStringBudget(budget, k.length)
        const next = deepUnwrapResultProxies(Reflect.get(unwrapped, k), seen, depth + 1, budget)
        if (k === '__proto__') {
            Object.defineProperty(out, k, {
                value: next,
                enumerable: true,
                writable: true,
                configurable: true,
            })
        } else {
            out[k] = next
        }
    }
    return out
}

function deepUnwrapResultProxies(
    val: unknown,
    seen: WeakMap<object, unknown>,
    depth = 0,
    budget: UnwrapBudget = { count: 0, stringChars: 0 }
): unknown {
    if (typeof val === 'string') {
        consumeStringBudget(budget, val.length)
        return val
    }
    if (typeof val === 'bigint') {
        assertSafeBigInt(val)
        return val
    }
    if (val === null || typeof val !== 'object') return val
    const unwrapped = unwrapResultProxy(val)
    if (typeof unwrapped === 'string') {
        consumeStringBudget(budget, unwrapped.length)
        return unwrapped
    }
    if (typeof unwrapped === 'bigint') {
        assertSafeBigInt(unwrapped)
        return unwrapped
    }
    if (unwrapped === null || typeof unwrapped !== 'object') return unwrapped
    if (depth > MAX_UNWRAP_DEPTH) {
        throw new RangeError('RPC argument exceeds maximum nesting depth')
    }

    const existing = seen.get(unwrapped)
    if (existing !== undefined) return existing

    if (Array.isArray(unwrapped)) {
        return unwrapArrayContainer(unwrapped as unknown[], seen, depth, budget)
    }

    const unboxed = tryUnboxBoxedPrimitive(unwrapped, budget)
    if (unboxed !== null) return unboxed.unboxed
    if (tryBudgetPassthroughLeaf(unwrapped, budget)) return unwrapped
    if (utilTypes.isMap(unwrapped)) {
        return unwrapMapContainer(unwrapped, seen, depth, budget)
    }
    if (utilTypes.isSet(unwrapped)) {
        return unwrapSetContainer(unwrapped, seen, depth, budget)
    }
    if (utilTypes.isNativeError(unwrapped)) {
        return budgetAndRecurseError(unwrapped, seen, depth, budget)
    }
    return unwrapPlainObject(unwrapped, seen, depth, budget)
}

export interface ExecutionRpcBridge {
    sendRpcRequest: (payload: Omit<RpcRequest, 'id'>) => Promise<unknown>
    rpcCall: (group: string, method: string, args: unknown[]) => Promise<unknown>
    closeBridge: (reason: string) => void
}

function unwrapRpcPayloadArgs(payload: Omit<RpcRequest, 'id'>): Omit<RpcRequest, 'id'> {
    if (payload.args.length === 0) return payload
    const unwrapBudget: UnwrapBudget = { count: 0, stringChars: 0 }
    let seen: WeakMap<object, unknown> | undefined
    return {
        ...payload,
        args: payload.args.map((arg) => {
            if (typeof arg === 'string') {
                consumeStringBudget(unwrapBudget, arg.length)
                return arg
            }
            if (typeof arg === 'bigint') {
                assertSafeBigInt(arg)
                return arg
            }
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
