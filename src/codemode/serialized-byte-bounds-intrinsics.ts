/**
 * Intrinsic prototype descriptor readers and primitive helpers for Code Mode serialized byte bounds.
 * Extracted from `serialized-byte-bounds.ts` to keep both modules well below the 500-line ceiling.
 */

import * as utilTypes from 'node:util/types'

export const MAX_SERIALIZED_BIGINT_ABS = 1n << 4096n

export interface SerializedByteBoundsResult {
    lowerBytes: number
    exactBytes: number | null
    circular?: boolean
    overDepth?: boolean
    overElements?: boolean
}

export function checkBigIntBound(val: unknown, limitBytes: number): SerializedByteBoundsResult {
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
export const typedArrayLengthDesc =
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
export const regExpSourceDesc = Object.getOwnPropertyDescriptor(RegExp.prototype, 'source')
const arrayBufferByteLengthDesc = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength')
const sharedArrayBufferByteLengthDesc =
    typeof SharedArrayBuffer !== 'undefined'
        ? Object.getOwnPropertyDescriptor(SharedArrayBuffer.prototype, 'byteLength')
        : undefined

// [BOUNDARY] Cached intrinsic prototype getters block spoofed .byteLength/.buffer properties on untrusted payloads,
// and Math.max(viewLen, backingLen) stops small views over large backing buffers from bypassing limitBytes.
export function readIntrinsicBufferBytes(val: object): number | null {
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

export function utf8ByteLengthFast(str: string): number {
    const len = str.length
    if (len === 0) return 0
    for (let i = 0; i < len; i++) {
        if (str.charCodeAt(i) > 0x7f) {
            return Buffer.byteLength(str, 'utf-8')
        }
    }
    return len
}
