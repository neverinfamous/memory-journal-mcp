/**
 * Shared serialized byte-size and nesting-depth bounds for Code Mode payloads and RPC arguments.
 * Uses active-ancestor DAG tracking so shared references count on every expansion and
 * rejects structures exceeding `MAX_ESTIMATE_DEPTH` without falling back to `JSON.stringify`.
 */

import * as utilTypes from 'node:util/types'

export const MAX_ESTIMATE_DEPTH = 64

const typedArrayProto: unknown = Object.getPrototypeOf(Uint8Array.prototype)
const typedArrayBufferDesc =
    typeof typedArrayProto === 'object' && typedArrayProto !== null
        ? Object.getOwnPropertyDescriptor(typedArrayProto, 'buffer')
        : undefined
const dataViewBufferDesc = Object.getOwnPropertyDescriptor(DataView.prototype, 'buffer')
const regExpSourceDesc = Object.getOwnPropertyDescriptor(RegExp.prototype, 'source')
const arrayBufferByteLengthDesc = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength')
const sharedArrayBufferByteLengthDesc =
    typeof SharedArrayBuffer !== 'undefined'
        ? Object.getOwnPropertyDescriptor(SharedArrayBuffer.prototype, 'byteLength')
        : undefined

function readIntrinsicBufferBytes(val: object): number | null {
    const readBufSize = (buf: unknown): number | null => {
        if (buf === null || typeof buf !== 'object') return null
        for (const desc of [arrayBufferByteLengthDesc, sharedArrayBufferByteLengthDesc]) {
            if (desc?.get === undefined) continue
            try {
                const n: unknown = desc.get.call(buf)
                if (typeof n === 'number' && Number.isFinite(n) && n >= 0) return n
            } catch {
                // Try next descriptor
            }
        }
        return null
    }
    if (utilTypes.isAnyArrayBuffer(val)) return readBufSize(val)
    if (utilTypes.isTypedArray(val) && typedArrayBufferDesc?.get !== undefined) {
        return readBufSize(typedArrayBufferDesc.get.call(val))
    }
    if (utilTypes.isDataView(val) && dataViewBufferDesc?.get !== undefined) {
        return readBufSize(dataViewBufferDesc.get.call(val))
    }
    return null
}

function estimateErrorByteBounds(
    val: object,
    limitBytes: number,
    seen: Set<unknown>,
    depth: number
): { lowerBytes: number; exactBytes: number | null; circular?: boolean; overDepth?: boolean } {
    let errLower = 2
    for (const field of ['message', 'stack'] as const) {
        const s: unknown = Reflect.get(val, field)
        if (typeof s === 'string') errLower += Buffer.byteLength(s, 'utf-8') + field.length + 4
    }
    for (const extraField of ['cause', 'errors'] as const) {
        const extra: unknown = Reflect.get(val, extraField)
        if (extra !== undefined) {
            const sub = estimateSerializedByteBounds(extra, limitBytes, seen, depth + 1)
            if (sub.circular === true || sub.overDepth === true) return sub
            errLower += sub.lowerBytes
        }
    }
    seen.delete(val)
    return { lowerBytes: errLower, exactBytes: null }
}

function estimateCollectionByteBounds(
    val: object,
    limitBytes: number,
    seen: Set<unknown>,
    depth: number
): { lowerBytes: number; exactBytes: number | null; circular?: boolean; overDepth?: boolean } | null {
    if (utilTypes.isStringObject(val)) {
        const prim = String.prototype.valueOf.call(val)
        const rawBytes = Buffer.byteLength(prim, 'utf-8')
        seen.delete(val)
        return { lowerBytes: rawBytes + 2, exactBytes: rawBytes > limitBytes ? null : rawBytes * 6 + 2 }
    }
    if (utilTypes.isRegExp(val)) {
        const src: unknown = regExpSourceDesc?.get?.call(val)
        seen.delete(val)
        return {
            lowerBytes: typeof src === 'string' ? Buffer.byteLength(src, 'utf-8') + 2 : 2,
            exactBytes: null,
        }
    }
    if (utilTypes.isMap(val)) {
        let mapLower = 2
        for (const [k, v] of Map.prototype.entries.call(val)) {
            const subK = estimateSerializedByteBounds(k, limitBytes, seen, depth + 1)
            if (subK.circular === true || subK.overDepth === true) return subK
            const subV = estimateSerializedByteBounds(v, limitBytes, seen, depth + 1)
            if (subV.circular === true || subV.overDepth === true) return subV
            mapLower += subK.lowerBytes + subV.lowerBytes
            if (mapLower > limitBytes) {
                seen.delete(val)
                return { lowerBytes: mapLower, exactBytes: null }
            }
        }
        seen.delete(val)
        return { lowerBytes: mapLower, exactBytes: null }
    }
    if (utilTypes.isSet(val)) {
        let setLower = 2
        for (const item of Set.prototype.values.call(val)) {
            const sub = estimateSerializedByteBounds(item, limitBytes, seen, depth + 1)
            if (sub.circular === true || sub.overDepth === true) return sub
            setLower += sub.lowerBytes
            if (setLower > limitBytes) {
                seen.delete(val)
                return { lowerBytes: setLower, exactBytes: null }
            }
        }
        seen.delete(val)
        return { lowerBytes: setLower, exactBytes: null }
    }
    return null
}

export function estimateSerializedByteBounds(
    val: unknown,
    limitBytes: number,
    seen: Set<unknown>,
    depth = 0
): { lowerBytes: number; exactBytes: number | null; circular?: boolean; overDepth?: boolean } {
    if (val === null || val === undefined) return { lowerBytes: 4, exactBytes: 4 }
    if (typeof val === 'string') {
        const rawBytes = Buffer.byteLength(val, 'utf-8')
        return { lowerBytes: rawBytes + 2, exactBytes: rawBytes > limitBytes ? null : rawBytes * 6 + 2 }
    }
    if (typeof val === 'number' || typeof val === 'boolean') return { lowerBytes: 1, exactBytes: 24 }
    if (typeof val === 'bigint') return { lowerBytes: 0, exactBytes: null }
    if (typeof val !== 'object') return { lowerBytes: 0, exactBytes: 0 }
    if (depth > MAX_ESTIMATE_DEPTH) {
        return { lowerBytes: limitBytes + 1, exactBytes: null, overDepth: true }
    }
    if (seen.has(val)) return { lowerBytes: 0, exactBytes: null, circular: true }
    seen.add(val)

    if ('toJSON' in val && typeof Reflect.get(val, 'toJSON') === 'function') {
        seen.delete(val)
        return { lowerBytes: 0, exactBytes: null }
    }

    const bufferBytes = readIntrinsicBufferBytes(val)
    if (bufferBytes !== null) {
        seen.delete(val)
        return bufferBytes > limitBytes
            ? { lowerBytes: bufferBytes, exactBytes: null }
            : { lowerBytes: 2, exactBytes: bufferBytes * 4 + 2 }
    }

    const collectionBounds = estimateCollectionByteBounds(val, limitBytes, seen, depth)
    if (collectionBounds !== null) return collectionBounds

    if (utilTypes.isNativeError(val)) {
        return estimateErrorByteBounds(val, limitBytes, seen, depth)
    }

    let lowerBytes = 2
    let exactUpper: number | null = 2
    if (Array.isArray(val)) {
        for (let i = 0; i < val.length; i++) {
            const sub = estimateSerializedByteBounds(val[i], limitBytes, seen, depth + 1)
            if (sub.circular === true || sub.overDepth === true) return sub
            lowerBytes += sub.lowerBytes + (i > 0 ? 1 : 0)
            if (lowerBytes > limitBytes) {
                seen.delete(val)
                return { lowerBytes, exactBytes: null }
            }
            exactUpper =
                exactUpper !== null && sub.exactBytes !== null ? exactUpper + sub.exactBytes + 1 : null
        }
    } else {
        let first = true
        for (const k in val) {
            if (!Object.hasOwn(val, k)) continue
            const v: unknown = Reflect.get(val, k)
            if (v === undefined) continue
            const rawKeyBytes = Buffer.byteLength(k, 'utf-8')
            const keyBytes = rawKeyBytes + 3
            const sub = estimateSerializedByteBounds(v, limitBytes, seen, depth + 1)
            if (sub.circular === true || sub.overDepth === true) return sub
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

export function checkSerializedByteLimit(val: unknown, limitBytes: number, errorMsg: string): string | null {
    try {
        if (typeof val === 'string') {
            return Buffer.byteLength(val, 'utf-8') > limitBytes ? errorMsg : null
        }
        const bounds = estimateSerializedByteBounds(val, limitBytes, new Set())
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
