/**
 * Worker Result Compactor — compacts oversized structured payloads and enforces
 * the serialized egress byte boundary to prevent OOM and hard payload failures.
 */

import { types as utilTypes } from 'node:util'
import type { SandboxResult } from '../types.js'
import { unwrapResultProxy } from '../worker-result-proxy.js'
import { isCallable } from './result-proxy-aliases.js'
import { isCrossRealmError, safeFormatSandboxError } from './script-and-metadata-cache.js'
import { readIntrinsicBinaryByteLength, unboxPrimitiveSafely } from './rpc-bridge-intrinsics.js'

const MAX_COMPACTION_DEPTH = 6
const MAX_COMPACTION_NODES = 2_000
const COMPACTED_ARRAY_MAX_ITEMS = 20
const COMPACTED_ARRAY_TRIGGER_LENGTH = 25
const COMPACTED_OBJECT_MAX_KEYS = 100
const TRUNCATED_STRING_THRESHOLD_CHARS = 400
const TRUNCATED_STRING_PREVIEW_CHARS = 300
const MAX_EGRESS_BIGINT_ABS = 1n << 4096n

function formatBoundedBigInt(value: bigint): string {
    if (value > MAX_EGRESS_BIGINT_ABS || value < -MAX_EGRESS_BIGINT_ABS) {
        throw new Error('EgressLimitExceeded:bigint')
    }
    return value.toString()
}

function formatErrorMessageSafe(msg: unknown): string {
    if (typeof msg === 'string') return msg
    if (typeof msg === 'bigint') {
        return msg > MAX_EGRESS_BIGINT_ABS || msg < -MAX_EGRESS_BIGINT_ABS
            ? '[BigInt exceeds egress limit]'
            : msg.toString()
    }
    if (typeof msg === 'object' && msg !== null && utilTypes.isBigIntObject(msg)) {
        try {
            const prim = BigInt.prototype.valueOf.call(msg)
            return prim > MAX_EGRESS_BIGINT_ABS || prim < -MAX_EGRESS_BIGINT_ABS
                ? '[BigInt exceeds egress limit]'
                : prim.toString()
        } catch {
            return '[Unserializable]'
        }
    }
    return String(msg)
}

class CompactionBudgetExceeded extends Error {
    constructor() {
        super('Compaction node budget exceeded')
        this.name = 'CompactionBudgetExceeded'
    }
}

interface CompactionBudget {
    remaining: number
    remainingBytes: number
}

function consumeCompactionBudget(budget: CompactionBudget, count = 1): void {
    budget.remaining -= count
    if (budget.remaining < 0) {
        throw new CompactionBudgetExceeded()
    }
}

function consumeCompactionKeyBytes(budget: CompactionBudget, key: string): void {
    budget.remainingBytes -= Buffer.byteLength(key, 'utf8') + 3
    if (budget.remainingBytes < 0) {
        throw new CompactionBudgetExceeded()
    }
}

function compactOversizedArray(
    arr: unknown[],
    limitBytes: number,
    depth: number,
    seen: WeakSet<object>,
    budget: CompactionBudget
): unknown[] {
    const maxItems = arr.length > COMPACTED_ARRAY_TRIGGER_LENGTH ? COMPACTED_ARRAY_MAX_ITEMS : arr.length
    const compactedArr: unknown[] = []
    for (let i = 0; i < maxItems; i++) {
        const item: unknown = arr[i]
        if (typeof item === 'string' && item.length > TRUNCATED_STRING_THRESHOLD_CHARS) {
            consumeCompactionBudget(budget)
            compactedArr.push(
                `${item.slice(0, TRUNCATED_STRING_PREVIEW_CHARS)}... [truncated by Code Mode result size guardrail]`
            )
        } else {
            compactedArr.push(compactOversizedResult(item, limitBytes, depth + 1, seen, budget))
        }
    }
    if (arr.length > maxItems) {
        compactedArr.push({
            _truncated: true,
            omitted_items_count: arr.length - maxItems,
            message: `⚠️ Array truncated from ${String(arr.length)} to ${String(maxItems)} items to fit within ${String(Math.round(limitBytes / 1024))}KB egress boundary. Pass 'max_result_size' parameter in mj_execute_code to retrieve full data.`,
        })
    }
    return compactedArr
}

function compactOversizedObject(
    val: object,
    limitBytes: number,
    depth: number,
    seen: WeakSet<object>,
    budget: CompactionBudget
): Record<string, unknown> {
    const compactedObj: Record<string, unknown> = {}
    const keys = Object.keys(val)
    const maxKeys = keys.length > COMPACTED_OBJECT_MAX_KEYS ? COMPACTED_OBJECT_MAX_KEYS : keys.length
    for (let i = 0; i < maxKeys; i++) {
        const k = keys[i]
        if (k === undefined) continue
        if (k === '__proto__' || k === 'constructor' || k === 'prototype' || k === 'toJSON') continue
        consumeCompactionKeyBytes(budget, k)
        const v: unknown = Reflect.get(val, k)
        if (typeof v === 'function') continue
        if (typeof v === 'string' && v.length > TRUNCATED_STRING_THRESHOLD_CHARS) {
            consumeCompactionBudget(budget)
            compactedObj[k] =
                `${v.slice(0, TRUNCATED_STRING_PREVIEW_CHARS)}... [truncated by Code Mode result size guardrail]`
        } else if (typeof v === 'bigint') {
            consumeCompactionBudget(budget)
            compactedObj[k] = formatBoundedBigInt(v)
        } else if (typeof v === 'object' && v !== null) {
            compactedObj[k] = compactOversizedResult(v, limitBytes, depth + 1, seen, budget)
        } else {
            consumeCompactionBudget(budget)
            compactedObj[k] = v
        }
    }
    if (keys.length > maxKeys) {
        compactedObj['_omitted_keys_count'] = keys.length - maxKeys
    }
    if (depth === 0) {
        compactedObj['_compaction_notice'] =
            `⚠️ Result payload was automatically compacted because serialized payload exceeded the ${String(Math.round(limitBytes / 1024))}KB boundary. Pass 'max_result_size' in mj_execute_code (e.g. max_result_size: ${String(limitBytes * 2)}) to retrieve full contents without truncation.`
    }
    return compactedObj
}

/**
 * Automatically compacts oversized structured result payloads (objects and collections)
 * so that queries returning large datasets (e.g. 50 entries with markdown content)
 * do not fail outright when exceeding the egress limit.
 *
 * Primitive strings and numbers are deliberately left uncompacted so that raw
 * string contract tests reject properly with structured aggregation guidance.
 */
export function compactOversizedResult(
    rawVal: unknown,
    limitBytes: number,
    depth = 0,
    seen = new WeakSet(),
    budget: CompactionBudget = { remaining: MAX_COMPACTION_NODES, remainingBytes: limitBytes }
): unknown {
    consumeCompactionBudget(budget)
    const val = unwrapResultProxy(rawVal)
    if (typeof val === 'bigint') return formatBoundedBigInt(val)
    if (val === null || val === undefined || typeof val !== 'object') return val
    if (depth > MAX_COMPACTION_DEPTH) return '[MaxDepthExceeded]'
    if (seen.has(val)) return '[Circular]'
    seen.add(val)

    try {
        const toJsonFn: unknown = Reflect.get(val, 'toJSON')
        if (isCallable(toJsonFn)) {
            const converted = toJsonFn.call(val)
            if (converted !== val) {
                return compactOversizedResult(converted, limitBytes, depth + 1, seen, budget)
            }
        }
        if (Array.isArray(val)) {
            return compactOversizedArray(val, limitBytes, depth, seen, budget)
        }
        if (isCrossRealmError(val)) {
            const errObj: Record<string, unknown> = {
                name: typeof val.name === 'string' ? val.name : 'Error',
                message: formatErrorMessageSafe(val.message),
            }
            // [INVARIANT] Reserve 2 slots for pre-seeded `name` and `message` so `_omitted_keys_count` matches total dropped keys.
            const maxExtraErrKeys = Math.max(0, COMPACTED_OBJECT_MAX_KEYS - 2)
            const errKeys = Object.keys(val)
            let copied = 0
            let omitted = 0
            for (const k of errKeys) {
                if (k === '__proto__' || k === 'constructor' || k === 'prototype' || k === 'toJSON') continue
                if (k === 'name' || k === 'message') continue
                const errProp: unknown = Reflect.get(val, k)
                if (typeof errProp === 'function') continue
                if (copied >= maxExtraErrKeys) {
                    omitted++
                    continue
                }
                errObj[k] = errProp
                copied++
            }
            const compacted = compactOversizedObject(errObj, limitBytes, depth, seen, budget)
            if (omitted > 0 && typeof compacted === 'object' && compacted !== null) {
                Reflect.set(compacted, '_omitted_keys_count', omitted)
            }
            return compacted
        }
        if (ArrayBuffer.isView(val) || utilTypes.isAnyArrayBuffer(val)) {
            const byteLen = readIntrinsicBinaryByteLength(val)
            return `[BinaryData(${byteLen !== null ? String(byteLen) : 'unknown'} bytes) truncated by Code Mode result size guardrail]`
        }
        const boxed = unboxPrimitiveSafely(val)
        if (boxed !== undefined) {
            if (boxed.isSymbol) return undefined
            const prim = boxed.prim
            if (typeof prim === 'string' && prim.length > TRUNCATED_STRING_THRESHOLD_CHARS) {
                return `${prim.slice(0, TRUNCATED_STRING_PREVIEW_CHARS)}... [truncated by Code Mode result size guardrail]`
            }
            return typeof prim === 'bigint' ? formatBoundedBigInt(prim) : prim
        }
        return compactOversizedObject(val, limitBytes, depth, seen, budget)
    } finally {
        seen.delete(val)
    }
}

/**
 * Attempts to replace an oversized object result with a compacted copy that fits the limit.
 * Returns true when the result was compacted successfully.
 */
function tryCompactIntoResult(result: SandboxResult, egressLimit: number): boolean {
    if (result.result === null || typeof result.result !== 'object') return false
    try {
        const compacted = compactOversizedResult(result.result, egressLimit)
        if (compacted === undefined) return false
        const compactedJson = JSON.stringify(compacted)
        const compactedBytes = Buffer.byteLength(compactedJson, 'utf8')
        if (compactedBytes > egressLimit) return false
        result.result = JSON.parse(compactedJson) as unknown
        result.success = true
        delete result.error
        return true
    } catch {
        return false
    }
}

function syncReplacerAncestors(
    holder: unknown,
    ancestors: object[],
    ancestorSet: Set<object>
): void {
    const unwrapped = unwrapResultProxy(holder)
    if (unwrapped === null || typeof unwrapped !== 'object') {
        ancestors.length = 0
        ancestorSet.clear()
        return
    }
    const holderIdx = ancestors.lastIndexOf(unwrapped)
    if (holderIdx === -1) {
        ancestors.length = 0
        ancestorSet.clear()
        return
    }
    while (ancestors.length > holderIdx + 1) {
        const popped = ancestors.pop()
        if (popped !== undefined) ancestorSet.delete(popped)
    }
}

function buildReplacerErrorClone(
    value: Error,
    state: { bytes: number },
    egressLimit: number
): Record<string, unknown> {
    const errName = typeof value.name === 'string' ? value.name : 'Error'
    const errMsg = formatErrorMessageSafe(value.message)
    state.bytes += errName.length + errMsg.length + 24
    if (state.bytes > egressLimit) throw new Error(`EgressLimitExceeded:${String(state.bytes)}`)
    const plainErr: Record<string, unknown> = { name: errName, message: errMsg }
    for (const k of Object.keys(value)) {
        if (k === '__proto__' || k === 'constructor' || k === 'prototype' || k === 'toJSON') continue
        state.bytes += k.length + 3
        if (state.bytes > egressLimit) throw new Error(`EgressLimitExceeded:${String(state.bytes)}`)
        const errProp: unknown = Reflect.get(value, k)
        if (typeof errProp === 'function') continue
        plainErr[k] = errProp
    }
    return plainErr
}

function createEgressReplacer(
    egressLimit: number
): (this: unknown, _key: string, rawValue: unknown) => unknown {
    const state = { bytes: 0 }
    const ancestors: object[] = []
    const ancestorSet = new Set<object>()

    return function (this: unknown, _key: string, rawValue: unknown): unknown {
        if (_key.length > 0) {
            state.bytes += _key.length + 3
            if (state.bytes > egressLimit) throw new Error(`EgressLimitExceeded:${String(state.bytes)}`)
        }
        const value = unwrapResultProxy(rawValue)
        if (typeof value === 'object' && value !== null) {
            syncReplacerAncestors(this, ancestors, ancestorSet)
            if (ancestorSet.has(value)) {
                state.bytes += 12
                if (state.bytes > egressLimit) throw new Error(`EgressLimitExceeded:${String(state.bytes)}`)
                return '[Circular]'
            }
            const isArr = Array.isArray(value)
            const boxed = isArr ? undefined : unboxPrimitiveSafely(value)
            if (boxed !== undefined) {
                if (boxed.isSymbol) return undefined
                const prim = boxed.prim
                if (typeof prim === 'string') {
                    state.bytes += prim.length + 2
                    if (state.bytes > egressLimit) throw new Error(`EgressLimitExceeded:${String(state.bytes)}`)
                    return prim
                }
                if (typeof prim === 'bigint') {
                    const str = formatBoundedBigInt(prim)
                    state.bytes += str.length + 2
                    if (state.bytes > egressLimit) throw new Error(`EgressLimitExceeded:${String(state.bytes)}`)
                    return str
                }
                state.bytes += 8
                if (state.bytes > egressLimit) throw new Error(`EgressLimitExceeded:${String(state.bytes)}`)
                return prim
            }
            if (!isArr && isCrossRealmError(value)) {
                const plainErr = buildReplacerErrorClone(value, state, egressLimit)
                ancestors.push(value, plainErr)
                ancestorSet.add(value)
                ancestorSet.add(plainErr)
                return plainErr
            }
            ancestors.push(value)
            ancestorSet.add(value)
            state.bytes += 5
            if (state.bytes > egressLimit) throw new Error(`EgressLimitExceeded:${String(state.bytes)}`)
            return value
        }
        if (typeof value === 'string') {
            // Fast UTF-16 code unit lower-bound in replacer; exact UTF-8 byte length is checked once on resultJson
            state.bytes += value.length + 2
        } else if (typeof value === 'bigint') {
            const str = formatBoundedBigInt(value)
            state.bytes += str.length + 2
            if (state.bytes > egressLimit) throw new Error(`EgressLimitExceeded:${String(state.bytes)}`)
            return str
        } else {
            state.bytes += typeof value === 'number' || typeof value === 'boolean' ? 8 : 5
        }
        if (state.bytes > egressLimit) throw new Error(`EgressLimitExceeded:${String(state.bytes)}`)
        return value
    }
}

function handleEgressSerializationFailure(
    err: unknown,
    result: SandboxResult,
    egressLimit: number,
    healingEnabled = true
): void {
    const prefix = healingEnabled ? '🛠️ AUTONOMOUS HEALING: ' : ''
    if (err instanceof Error && err.message.startsWith('EgressLimitExceeded:')) {
        const actualBytesStr = err.message.split(':')[1]
        if (actualBytesStr === 'bigint') {
            if (!tryCompactIntoResult(result, egressLimit)) {
                result.success = false
                result.error = `${prefix}Output limit exceeded: Result contains a BigInt exceeding the maximum allowed magnitude (4096 bits). Convert or truncate BigInt values before returning.`
                result.result = undefined
            }
            return
        }
        const parsedActualBytes =
            actualBytesStr !== undefined ? Number(actualBytesStr) : egressLimit + 1
        const actualBytes = Number.isFinite(parsedActualBytes) ? parsedActualBytes : egressLimit + 1
        const actualKb = (actualBytes / 1024).toFixed(1)

        if (!tryCompactIntoResult(result, egressLimit)) {
            result.success = false
            result.error = `${prefix}Output limit exceeded: Result serialization exceeded the ${String(Math.round(egressLimit / 1024))}KB boundary (Actual size: >${actualKb}KB). Please aggregate or filter your results to reduce the payload size, or pass 'max_result_size' parameter (in bytes) to accommodate larger payloads.`
            result.result = undefined
        }
        return
    }
    result.success = false
    const safeMsg = safeFormatSandboxError(err).message
    const fullError = `Result could not be serialized or exceeded memory limits: ${safeMsg}`
    result.error =
        fullError.length > MAX_EGRESS_ERROR_CHARS
            ? `${fullError.slice(0, MAX_EGRESS_ERROR_CHARS)}...[truncated]`
            : fullError
    result.result = undefined
}

const MAX_EGRESS_ERROR_CHARS = 16_384

/**
 * Enforces the egress byte limit during JSON serialization and applies
 * `compactOversizedResult` fallback when an object/array exceeds the boundary.
 */
export function serializeAndEnforceEgress(
    result: SandboxResult,
    maxResultSize?: number,
    healingEnabled = true
): void {
    if (!result.success) {
        if (typeof result.error === 'string' && result.error.length > MAX_EGRESS_ERROR_CHARS) {
            result.error = `${result.error.slice(0, MAX_EGRESS_ERROR_CHARS)}...[truncated]`
        }
        if (typeof result.stack === 'string' && result.stack.length > MAX_EGRESS_ERROR_CHARS) {
            result.stack = `${result.stack.slice(0, MAX_EGRESS_ERROR_CHARS)}...[truncated]`
        }
        return
    }

    const egressLimit = maxResultSize ?? 100 * 1024
    const rootValue = unwrapResultProxy(result.result)

    if (egressLimit >= 32) {
        if (rootValue === null || rootValue === undefined || typeof rootValue === 'boolean') {
            return
        }
        if (typeof rootValue === 'number') {
            result.result = Number.isFinite(rootValue) ? rootValue : null
            return
        }
        if (typeof rootValue === 'string') {
            if (rootValue.length * 6 + 2 <= egressLimit) return
            if (rootValue.length + 2 > egressLimit) {
                handleEgressSerializationFailure(
                    new Error(`EgressLimitExceeded:${String(rootValue.length + 2)}`),
                    result,
                    egressLimit,
                    healingEnabled
                )
                return
            }
            const byteLength = Buffer.byteLength(JSON.stringify(rootValue), 'utf8')
            if (byteLength > egressLimit) {
                handleEgressSerializationFailure(
                    new Error(`EgressLimitExceeded:${String(byteLength)}`),
                    result,
                    egressLimit,
                    healingEnabled
                )
            }
            return
        }
    }

    try {
        const resultJson = JSON.stringify(rootValue, createEgressReplacer(egressLimit))
        if (resultJson !== undefined) {
            const byteLength = Buffer.byteLength(resultJson, 'utf8')
            if (byteLength > egressLimit) {
                throw new Error(`EgressLimitExceeded:${String(byteLength)}`)
            }
            // [BOUNDARY] Always round-trip through JSON.parse so VM objects with custom
            // toJSON(), stateful getters, or ArrayBuffer/Map values cannot smuggle unmeasured
            // multi-MB payloads over parentPort.postMessage structured clone.
            result.result = JSON.parse(resultJson) as unknown
        } else {
            result.result = undefined
        }
    } catch (err) {
        handleEgressSerializationFailure(err, result, egressLimit, healingEnabled)
    }
}
