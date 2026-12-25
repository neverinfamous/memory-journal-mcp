/**
 * Shared serialized byte-size and nesting-depth bounds for Code Mode payloads and RPC arguments.
 * Uses active-ancestor DAG tracking so shared references count on every expansion and
 * rejects structures exceeding `MAX_ESTIMATE_DEPTH` without falling back to `JSON.stringify`.
 */

import * as utilTypes from 'node:util/types'

export const MAX_ESTIMATE_DEPTH = 64
const MAX_SERIALIZED_BIGINT_ABS = 1n << 4096n

function checkBigIntBound(val: unknown, limitBytes: number): SerializedByteBoundsResult {
    try {
        const prim = typeof val === 'bigint' ? val : BigInt.prototype.valueOf.call(val)
        return prim > MAX_SERIALIZED_BIGINT_ABS || prim < -MAX_SERIALIZED_BIGINT_ABS
            ? { lowerBytes: limitBytes + 1, exactBytes: null }
            : { lowerBytes: 0, exactBytes: null }
    } catch {
        return { lowerBytes: limitBytes + 1, exactBytes: null }
    }
}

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
const regExpSourceDesc = Object.getOwnPropertyDescriptor(RegExp.prototype, 'source')
const arrayBufferByteLengthDesc = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength')
const sharedArrayBufferByteLengthDesc =
    typeof SharedArrayBuffer !== 'undefined'
        ? Object.getOwnPropertyDescriptor(SharedArrayBuffer.prototype, 'byteLength')
        : undefined
const CANONICAL_INDEX_RE = /^(?:0|[1-9]\d*)$/
const ERROR_HANDLED_KEYS = new Set(['message', 'stack', 'cause', 'errors'])

// [BOUNDARY] Cached intrinsic prototype getters block spoofed .byteLength/.buffer properties on untrusted payloads, and Math.max(viewLen, backingLen) stops small views over large backing buffers from bypassing limitBytes.
function readIntrinsicBufferBytes(val: object): number | null {
    const readBufSize = (buf: unknown): number | null => {
        if (buf === null || typeof buf !== 'object') return null
        if (arrayBufferByteLengthDesc?.get !== undefined) {
            try {
                const n: unknown = arrayBufferByteLengthDesc.get.call(buf)
                if (typeof n === 'number' && Number.isFinite(n) && n >= 0) return n
            } catch {
                // Try SharedArrayBuffer descriptor
            }
        }
        if (sharedArrayBufferByteLengthDesc?.get !== undefined) {
            try {
                const n: unknown = sharedArrayBufferByteLengthDesc.get.call(buf)
                if (typeof n === 'number' && Number.isFinite(n) && n >= 0) return n
            } catch {
                // Not a SharedArrayBuffer
            }
        }
        return null
    }
    if (ArrayBuffer.isView(val)) {
        if (utilTypes.isTypedArray(val) && typedArrayByteLengthDesc?.get !== undefined) {
            const n: unknown = typedArrayByteLengthDesc.get.call(val)
            const viewLen = typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : null
            const backingLen =
                typedArrayBufferDesc?.get !== undefined
                    ? readBufSize(typedArrayBufferDesc.get.call(val))
                    : null
            if (viewLen === null && backingLen === null) return null
            return Math.max(viewLen ?? 0, backingLen ?? 0)
        }
        if (utilTypes.isDataView(val) && dataViewByteLengthDesc?.get !== undefined) {
            const n: unknown = dataViewByteLengthDesc.get.call(val)
            const viewLen = typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : null
            const backingLen =
                dataViewBufferDesc?.get !== undefined
                    ? readBufSize(dataViewBufferDesc.get.call(val))
                    : null
            if (viewLen === null && backingLen === null) return null
            return Math.max(viewLen ?? 0, backingLen ?? 0)
        }
        return null
    }
    if (utilTypes.isAnyArrayBuffer(val)) return readBufSize(val)
    return null
}

export interface SerializedElementBudget {
    count: number
    max: number
}

export interface SerializedByteBoundsResult {
    lowerBytes: number
    exactBytes: number | null
    circular?: boolean
    overDepth?: boolean
    overElements?: boolean
}

function consumeElementBudget(budget: SerializedElementBudget | undefined): boolean {
    if (budget === undefined || !Number.isFinite(budget.max) || budget.max <= 0) return false
    budget.count++
    return budget.count > budget.max
}

function consumeElementBudgetDelta(
    budget: SerializedElementBudget | undefined,
    delta: number
): boolean {
    if (budget === undefined || !Number.isFinite(budget.max) || budget.max <= 0 || delta <= 0) {
        return false
    }
    budget.count += delta
    return budget.count > budget.max
}

interface ExpandoBoundsResult {
    lowerBytes: number
    hasKeys: boolean
    abort?: SerializedByteBoundsResult
}

function estimateSingleExpandoKey(
    val: object,
    k: string,
    limitBytes: number,
    seen: Set<unknown>,
    depth: number,
    elementBudget: SerializedElementBudget | undefined,
    acc: { lowerBytes: number; hasKeys: boolean }
): SerializedByteBoundsResult | null {
    const v: unknown = Reflect.get(val, k)
    if (v === undefined) {
        if (consumeElementBudget(elementBudget)) {
            return { lowerBytes: 0, exactBytes: null, overElements: true }
        }
        return null
    }
    acc.hasKeys = true
    const sub = estimateSerializedByteBounds(v, limitBytes, seen, depth + 1, elementBudget)
    if (sub.circular === true || sub.overDepth === true || sub.overElements === true) return sub
    acc.lowerBytes += utf8ByteLengthFast(k) + 3 + sub.lowerBytes
    if (acc.lowerBytes > limitBytes) {
        seen.delete(val)
        return { lowerBytes: acc.lowerBytes, exactBytes: null }
    }
    return null
}

function estimateExpandoOwnKeys(
    val: object,
    limitBytes: number,
    seen: Set<unknown>,
    depth: number,
    elementBudget?: SerializedElementBudget,
    skipKeys?: ReadonlySet<string>,
    skipArrayIndicesBelow?: number
): ExpandoBoundsResult {
    const acc = { lowerBytes: 0, hasKeys: false }
    if (skipArrayIndicesBelow !== undefined) {
        for (const k in val) {
            if (!Object.hasOwn(val, k)) continue
            const c0 = k.charCodeAt(0)
            if (c0 >= 48 && c0 <= 57 && CANONICAL_INDEX_RE.test(k) && Number(k) < skipArrayIndicesBelow) {
                continue
            }
            const abort = estimateSingleExpandoKey(val, k, limitBytes, seen, depth, elementBudget, acc)
            if (abort !== null) return { lowerBytes: acc.lowerBytes, hasKeys: acc.hasKeys, abort }
        }
        return acc
    }
    for (const k in val) {
        if (!Object.hasOwn(val, k) || skipKeys?.has(k) === true) continue
        const abort = estimateSingleExpandoKey(val, k, limitBytes, seen, depth, elementBudget, acc)
        if (abort !== null) return { lowerBytes: acc.lowerBytes, hasKeys: acc.hasKeys, abort }
    }
    return acc
}

function estimateErrorByteBounds(
    val: object,
    limitBytes: number,
    seen: Set<unknown>,
    depth: number,
    elementBudget?: SerializedElementBudget
): SerializedByteBoundsResult {
    let errLower = 2
    for (const field of ['message', 'stack'] as const) {
        const s: unknown = Reflect.get(val, field)
        if (typeof s === 'string') errLower += Buffer.byteLength(s, 'utf-8') + field.length + 4
    }
    if (errLower > limitBytes) {
        seen.delete(val)
        return { lowerBytes: errLower, exactBytes: null }
    }
    for (const extraField of ['cause', 'errors'] as const) {
        const extra: unknown = Reflect.get(val, extraField)
        if (extra !== undefined) {
            const sub = estimateSerializedByteBounds(extra, limitBytes, seen, depth + 1, elementBudget)
            if (sub.circular === true || sub.overDepth === true || sub.overElements === true) return sub
            errLower += sub.lowerBytes
            if (errLower > limitBytes) {
                seen.delete(val)
                return { lowerBytes: errLower, exactBytes: null }
            }
        }
    }
    const expando = estimateExpandoOwnKeys(val, limitBytes, seen, depth, elementBudget, ERROR_HANDLED_KEYS)
    if (expando.abort !== undefined) return expando.abort
    seen.delete(val)
    return { lowerBytes: errLower + expando.lowerBytes, exactBytes: null }
}

function estimateCollectionByteBounds(
    val: object,
    limitBytes: number,
    seen: Set<unknown>,
    depth: number,
    elementBudget?: SerializedElementBudget
): SerializedByteBoundsResult | null {
    if (utilTypes.isBigIntObject(val)) {
        seen.delete(val)
        return checkBigIntBound(val, limitBytes)
    }
    if (utilTypes.isStringObject(val)) {
        const prim = String.prototype.valueOf.call(val)
        if (consumeElementBudgetDelta(elementBudget, prim.length)) {
            seen.delete(val)
            return { lowerBytes: 0, exactBytes: null, overElements: true }
        }
        const rawBytes = Buffer.byteLength(prim, 'utf-8')
        if (rawBytes + 2 > limitBytes) {
            seen.delete(val)
            return { lowerBytes: rawBytes + 2, exactBytes: null }
        }
        const expando = estimateExpandoOwnKeys(val, limitBytes, seen, depth, elementBudget, undefined, prim.length)
        if (expando.abort !== undefined) return expando.abort
        const totalLower = rawBytes + 2 + expando.lowerBytes
        seen.delete(val)
        return {
            lowerBytes: totalLower,
            exactBytes: totalLower > limitBytes || expando.hasKeys ? null : rawBytes * 6 + 2,
        }
    }
    if (utilTypes.isRegExp(val)) {
        const expando = estimateExpandoOwnKeys(val, limitBytes, seen, depth, elementBudget)
        if (expando.abort !== undefined) return expando.abort
        const src: unknown = regExpSourceDesc?.get?.call(val)
        seen.delete(val)
        const baseLower = typeof src === 'string' ? Buffer.byteLength(src, 'utf-8') + 2 : 2
        return {
            lowerBytes: baseLower + expando.lowerBytes,
            exactBytes: null,
        }
    }
    if (utilTypes.isMap(val)) {
        let mapLower = 2
        for (const [k, v] of Map.prototype.entries.call(val)) {
            const subK = estimateSerializedByteBounds(k, limitBytes, seen, depth + 1, elementBudget)
            if (subK.circular === true || subK.overDepth === true || subK.overElements === true) return subK
            const subV = estimateSerializedByteBounds(v, limitBytes, seen, depth + 1, elementBudget)
            if (subV.circular === true || subV.overDepth === true || subV.overElements === true) return subV
            mapLower += Math.max(1, subK.lowerBytes + subV.lowerBytes)
            if (mapLower > limitBytes) {
                seen.delete(val)
                return { lowerBytes: mapLower, exactBytes: null }
            }
        }
        const expando = estimateExpandoOwnKeys(val, limitBytes, seen, depth, elementBudget)
        if (expando.abort !== undefined) return expando.abort
        seen.delete(val)
        return { lowerBytes: mapLower + expando.lowerBytes, exactBytes: null }
    }
    if (utilTypes.isSet(val)) {
        let setLower = 2
        for (const item of Set.prototype.values.call(val)) {
            const sub = estimateSerializedByteBounds(item, limitBytes, seen, depth + 1, elementBudget)
            if (sub.circular === true || sub.overDepth === true || sub.overElements === true) return sub
            setLower += Math.max(1, sub.lowerBytes)
            if (setLower > limitBytes) {
                seen.delete(val)
                return { lowerBytes: setLower, exactBytes: null }
            }
        }
        const expando = estimateExpandoOwnKeys(val, limitBytes, seen, depth, elementBudget)
        if (expando.abort !== undefined) return expando.abort
        seen.delete(val)
        return { lowerBytes: setLower + expando.lowerBytes, exactBytes: null }
    }
    return null
}

function utf8ByteLengthFast(str: string): number {
    const len = str.length
    if (len === 0) return 0
    for (let i = 0; i < len; i++) {
        if (str.charCodeAt(i) > 0x7f) {
            return Buffer.byteLength(str, 'utf-8')
        }
    }
    return len
}

function estimateArrayOrObjectByteBounds(
    val: object,
    limitBytes: number,
    seen: Set<unknown>,
    depth: number,
    elementBudget?: SerializedElementBudget
): SerializedByteBoundsResult {
    let lowerBytes = 2
    let exactUpper: number | null = 2
    if (Array.isArray(val)) {
        for (let i = 0; i < val.length; i++) {
            const sub = estimateSerializedByteBounds(val[i], limitBytes, seen, depth + 1, elementBudget)
            if (sub.circular === true || sub.overDepth === true || sub.overElements === true) return sub
            lowerBytes += sub.lowerBytes + (i > 0 ? 1 : 0)
            if (lowerBytes > limitBytes) {
                seen.delete(val)
                return { lowerBytes, exactBytes: null }
            }
            exactUpper =
                exactUpper !== null && sub.exactBytes !== null ? exactUpper + sub.exactBytes + 1 : null
        }
        const expando = estimateExpandoOwnKeys(val, limitBytes, seen, depth, elementBudget, undefined, val.length)
        if (expando.abort !== undefined) return expando.abort
        if (expando.hasKeys) {
            lowerBytes += expando.lowerBytes
            exactUpper = null
        }
    } else {
        let first = true
        for (const k in val) {
            if (!Object.hasOwn(val, k)) continue
            const v: unknown = Reflect.get(val, k)
            if (v === undefined) {
                if (consumeElementBudget(elementBudget)) {
                    return { lowerBytes: 0, exactBytes: null, overElements: true }
                }
                continue
            }
            const rawKeyBytes = utf8ByteLengthFast(k)
            const keyBytes = rawKeyBytes + 3
            const sub = estimateSerializedByteBounds(v, limitBytes, seen, depth + 1, elementBudget)
            if (sub.circular === true || sub.overDepth === true || sub.overElements === true) return sub
            lowerBytes += keyBytes + sub.lowerBytes + (first ? 0 : 1)
            first = false
            if (lowerBytes > limitBytes) {
                seen.delete(val)
                return { lowerBytes, exactBytes: null }
            }
            exactUpper =
                exactUpper !== null && sub.exactBytes !== null
                    ? exactUpper + rawKeyBytes * 6 + 3 + sub.exactBytes + 1
                    : null
        }
    }
    seen.delete(val)
    return { lowerBytes, exactBytes: exactUpper }
}

export function estimateSerializedByteBounds(
    val: unknown,
    limitBytes: number,
    seen: Set<unknown>,
    depth = 0,
    elementBudget?: SerializedElementBudget
): SerializedByteBoundsResult {
    if (consumeElementBudget(elementBudget)) {
        return { lowerBytes: 0, exactBytes: null, overElements: true }
    }
    if (val === null || val === undefined) return { lowerBytes: 4, exactBytes: 4 }
    if (typeof val === 'string') {
        if (val.length + 2 > limitBytes) {
            return { lowerBytes: val.length + 2, exactBytes: null }
        }
        const rawBytes = utf8ByteLengthFast(val)
        return { lowerBytes: rawBytes + 2, exactBytes: rawBytes > limitBytes ? null : rawBytes * 6 + 2 }
    }
    if (typeof val === 'number' || typeof val === 'boolean') return { lowerBytes: 1, exactBytes: 24 }
    if (typeof val === 'bigint') return checkBigIntBound(val, limitBytes)
    if (typeof val !== 'object') return { lowerBytes: 0, exactBytes: 0 }
    if (depth > MAX_ESTIMATE_DEPTH) {
        return { lowerBytes: limitBytes + 1, exactBytes: null, overDepth: true }
    }
    // [INVARIANT] Active-ancestor tracking (deleted on return) counts DAG-shared refs on every path so exponential expansion cannot bypass limitBytes.
    if (seen.has(val)) return { lowerBytes: 0, exactBytes: null, circular: true }
    seen.add(val)

    if ('toJSON' in val && typeof Reflect.get(val, 'toJSON') === 'function') {
        seen.delete(val)
        return { lowerBytes: 0, exactBytes: null }
    }

    if (Array.isArray(val)) {
        return estimateArrayOrObjectByteBounds(val, limitBytes, seen, depth, elementBudget)
    }

    const bufferBytes = readIntrinsicBufferBytes(val)
    if (bufferBytes !== null) {
        let typedLen: number | undefined
        if (utilTypes.isTypedArray(val) && typedArrayLengthDesc?.get !== undefined) {
            const rawLen: unknown = typedArrayLengthDesc.get.call(val)
            if (typeof rawLen === 'number' && Number.isFinite(rawLen) && rawLen >= 0) {
                typedLen = rawLen
            }
        }
        if (consumeElementBudgetDelta(elementBudget, Math.max(bufferBytes, typedLen ?? 0))) {
            seen.delete(val)
            return { lowerBytes: 0, exactBytes: null, overElements: true }
        }
        const baseLower = Math.max(2, bufferBytes)
        if (baseLower > limitBytes) {
            seen.delete(val)
            return { lowerBytes: baseLower, exactBytes: null }
        }
        const expando = estimateExpandoOwnKeys(val, limitBytes, seen, depth, elementBudget, undefined, typedLen)
        if (expando.abort !== undefined) return expando.abort
        seen.delete(val)
        const totalLower = baseLower + expando.lowerBytes
        return {
            lowerBytes: totalLower,
            exactBytes:
                typedLen !== undefined || totalLower > limitBytes || expando.hasKeys
                    ? null
                    : bufferBytes * 4 + 2,
        }
    }

    const collectionBounds = estimateCollectionByteBounds(val, limitBytes, seen, depth, elementBudget)
    if (collectionBounds !== null) return collectionBounds

    if (Error.isError(val)) {
        return estimateErrorByteBounds(val, limitBytes, seen, depth, elementBudget)
    }

    return estimateArrayOrObjectByteBounds(val, limitBytes, seen, depth, elementBudget)
}

export function checkSerializedByteLimit(
    val: unknown,
    limitBytes: number,
    errorMsg: string,
    elementLimit?: { maxElements: number; errorMsg: string; budget?: SerializedElementBudget }
): string | null {
    try {
        if (typeof val === 'string') {
            if (val.length > limitBytes) return errorMsg
            const rawBytes = Buffer.byteLength(val, 'utf-8')
            if (rawBytes > limitBytes) return errorMsg
            return rawBytes * 6 + 2 <= limitBytes || Buffer.byteLength(JSON.stringify(val), 'utf-8') <= limitBytes ? null : errorMsg
        }
        if (
            elementLimit !== undefined &&
            Number.isFinite(elementLimit.maxElements) &&
            elementLimit.maxElements <= 0
        ) {
            return elementLimit.errorMsg
        }
        const elementBudget: SerializedElementBudget | undefined =
            elementLimit?.budget ??
            (elementLimit !== undefined &&
            Number.isFinite(elementLimit.maxElements) &&
            elementLimit.maxElements > 0
                ? { count: 0, max: elementLimit.maxElements }
                : undefined)
        const bounds = estimateSerializedByteBounds(val, limitBytes, new Set(), 0, elementBudget)
        if (bounds.overElements === true && elementLimit !== undefined) {
            return elementLimit.errorMsg
        }
        if (bounds.circular === true) {
            return 'Security validation failed: Invalid non-serializable payload object'
        }
        if (bounds.overDepth === true) {
            return `Security validation failed: Payload exceeds maximum nesting depth of ${String(MAX_ESTIMATE_DEPTH)}`
        }
        if (bounds.lowerBytes > limitBytes) {
            return errorMsg
        }
        if (bounds.exactBytes !== null && bounds.exactBytes <= limitBytes) {
            return null
        }
        const serialized = JSON.stringify(val)
        if (typeof serialized === 'string' && Buffer.byteLength(serialized, 'utf-8') > limitBytes) {
            return errorMsg
        }
        return null
    } catch {
        return 'Security validation failed: Invalid non-serializable payload object'
    }
}
