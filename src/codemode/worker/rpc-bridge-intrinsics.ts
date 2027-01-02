/**
 * Cached intrinsic prototype descriptors and slot readers for `execution-rpc-bridge.ts`, `nested-exec-snapshot-helpers.ts`, and `result-compactor.ts`.
 * Worker-thread safe (zero host DB, config-file, or external npm imports).
 */

import * as utilTypes from 'node:util/types'

const typedArrayProto: unknown = Object.getPrototypeOf(Uint8Array.prototype)
export const typedArrayLengthDesc =
    typeof typedArrayProto === 'object' && typedArrayProto !== null
        ? Object.getOwnPropertyDescriptor(typedArrayProto, 'length')
        : undefined
export const typedArrayByteLengthDesc =
    typeof typedArrayProto === 'object' && typedArrayProto !== null
        ? Object.getOwnPropertyDescriptor(typedArrayProto, 'byteLength')
        : undefined
export const typedArrayBufferDesc =
    typeof typedArrayProto === 'object' && typedArrayProto !== null
        ? Object.getOwnPropertyDescriptor(typedArrayProto, 'buffer')
        : undefined
export const dataViewByteLengthDesc = Object.getOwnPropertyDescriptor(DataView.prototype, 'byteLength')
export const dataViewBufferDesc = Object.getOwnPropertyDescriptor(DataView.prototype, 'buffer')
export const arrayBufferByteLengthDesc = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength')
export const sharedArrayBufferByteLengthDesc =
    typeof SharedArrayBuffer !== 'undefined'
        ? Object.getOwnPropertyDescriptor(SharedArrayBuffer.prototype, 'byteLength')
        : undefined
export const mapSizeDesc = Object.getOwnPropertyDescriptor(Map.prototype, 'size')
export const setSizeDesc = Object.getOwnPropertyDescriptor(Set.prototype, 'size')
export const regExpSourceDesc = Object.getOwnPropertyDescriptor(RegExp.prototype, 'source')

// [BOUNDARY] Cached intrinsic prototype getters prevent spoofed getters on untrusted VM objects from bypassing RPC size/budget checks.
export function readIntrinsicSlotNumber(
    target: object,
    desc: PropertyDescriptor | undefined,
    fallbackDesc?: PropertyDescriptor
): number {
    if (desc?.get !== undefined) {
        try {
            const val: unknown = desc.get.call(target)
            if (typeof val === 'number' && Number.isFinite(val) && val >= 0) return val
        } catch {
            // Try fallback intrinsic slot descriptor
        }
    }
    if (fallbackDesc?.get !== undefined) {
        try {
            const val: unknown = fallbackDesc.get.call(target)
            if (typeof val === 'number' && Number.isFinite(val) && val >= 0) return val
        } catch {
            // Fallback failed
        }
    }
    throw new RangeError('RPC argument contains invalid intrinsic container slot')
}

export function readIntrinsicBackingByteLength(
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

/** Unboxes boxed primitives via intrinsic slot accessors without invoking subclass `valueOf()` overrides. */
export function unboxPrimitiveSafely(
    val: object
): { isSymbol: true } | { isSymbol: false; prim: string | number | boolean | bigint } | undefined {
    if (!utilTypes.isBoxedPrimitive(val)) return undefined
    if (utilTypes.isStringObject(val)) return { isSymbol: false, prim: String.prototype.valueOf.call(val) }
    if (utilTypes.isNumberObject(val)) return { isSymbol: false, prim: Number.prototype.valueOf.call(val) }
    if (utilTypes.isBooleanObject(val)) return { isSymbol: false, prim: Boolean.prototype.valueOf.call(val) }
    if (utilTypes.isBigIntObject(val)) return { isSymbol: false, prim: BigInt.prototype.valueOf.call(val) }
    if (utilTypes.isSymbolObject(val)) return { isSymbol: true }
    return undefined
}

/** Reads intrinsic byteLength from a TypedArray, DataView, ArrayBuffer, or SharedArrayBuffer without triggering spoofed getters. */
export function readIntrinsicBinaryByteLength(val: object): number | null {
    try {
        if (utilTypes.isTypedArray(val)) return readIntrinsicSlotNumber(val, typedArrayByteLengthDesc)
        if (utilTypes.isDataView(val)) return readIntrinsicSlotNumber(val, dataViewByteLengthDesc)
        if (utilTypes.isAnyArrayBuffer(val)) {
            return readIntrinsicSlotNumber(val, arrayBufferByteLengthDesc, sharedArrayBufferByteLengthDesc)
        }
    } catch {
        return null
    }
    return null
}
