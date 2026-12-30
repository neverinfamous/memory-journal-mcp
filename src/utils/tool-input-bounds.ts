/**
 * Tool input element-count bounds helpers shared across server registration and
 * direct tool dispatchers without creating module cycles.
 */

import * as utilTypes from 'node:util/types'

/**
 * Default maximum number of array elements and object properties allowed across a
 * single tool input payload before Zod validation runs.
 */
export const DEFAULT_MAX_TOOL_INPUT_ELEMENTS = 25_000

/**
 * Resolves the configured `maxToolInputElements` option into the value passed to `McpServer`.
 * - `undefined`, `NaN`, or negative number -> `DEFAULT_MAX_TOOL_INPUT_ELEMENTS` (25,000)
 * - `0` or `Infinity` -> `Infinity` (disables the element limit check)
 * - positive number -> passed through as-is
 */
export function resolveEffectiveMaxToolInputElements(configured: number | undefined): number {
    if (configured === undefined || Number.isNaN(configured) || configured < 0) {
        return DEFAULT_MAX_TOOL_INPUT_ELEMENTS
    }
    return configured === 0 || configured === Infinity ? Infinity : configured
}

const POP_ANCESTOR = Symbol('popAncestor')
const CANONICAL_INDEX_RE = /^(?:0|[1-9]\d{0,9})$/

// [BOUNDARY] Cache intrinsic prototype descriptors at module load and pair with node:util/types brand checks to defeat spoofed getters.
const mapSizeDesc = Object.getOwnPropertyDescriptor(Map.prototype, 'size')
const setSizeDesc = Object.getOwnPropertyDescriptor(Set.prototype, 'size')
const typedArrayProto: unknown = Object.getPrototypeOf(Uint8Array.prototype)
const typedArrayLengthDesc =
    typedArrayProto !== null && typeof typedArrayProto === 'object'
        ? Object.getOwnPropertyDescriptor(typedArrayProto, 'length')
        : undefined
const typedArrayByteLengthDesc =
    typedArrayProto !== null && typeof typedArrayProto === 'object'
        ? Object.getOwnPropertyDescriptor(typedArrayProto, 'byteLength')
        : undefined
const typedArrayBufferDesc =
    typedArrayProto !== null && typeof typedArrayProto === 'object'
        ? Object.getOwnPropertyDescriptor(typedArrayProto, 'buffer')
        : undefined
const dataViewBufferDesc = Object.getOwnPropertyDescriptor(DataView.prototype, 'buffer')
const byteLengthDescriptors = [
    Object.getOwnPropertyDescriptor(DataView.prototype, 'byteLength'),
    Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength'),
    typeof SharedArrayBuffer !== 'undefined'
        ? Object.getOwnPropertyDescriptor(SharedArrayBuffer.prototype, 'byteLength')
        : undefined,
] as const

function readBufferByteLengthFromDescriptors(buf: unknown): number {
    if (buf === null || typeof buf !== 'object') return 0
    for (let i = 1; i < byteLengthDescriptors.length; i++) {
        const desc = byteLengthDescriptors[i]
        if (desc === undefined) continue
        try {
            const len: unknown = desc.get?.call(buf)
            if (typeof len === 'number') return safeNonNegativeInt(len)
        } catch {
            // Try next buffer intrinsic
        }
    }
    return 0
}

function tryReadTypedArrayLength(cur: object): number | null {
    if (!ArrayBuffer.isView(cur) || !utilTypes.isTypedArray(cur) || typedArrayLengthDesc === undefined) return null
    try {
        const len: unknown = typedArrayLengthDesc.get?.call(cur)
        const byteLen: unknown = typedArrayByteLengthDesc?.get?.call(cur)
        const buf: unknown = typedArrayBufferDesc?.get?.call(cur)
        const backingByteLen = readBufferByteLengthFromDescriptors(buf)
        return typeof len === 'number'
            ? Math.max(
                  safeNonNegativeInt(len),
                  typeof byteLen === 'number' ? safeNonNegativeInt(byteLen) : 0,
                  backingByteLen
              )
            : null
    } catch {
        return null
    }
}

function safeNonNegativeInt(value: unknown): number {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0
    return Math.trunc(value)
}

function tryReadBoxedStringLength(cur: object): number | null {
    if (!utilTypes.isStringObject(cur)) return null
    try {
        const primitive = String.prototype.valueOf.call(cur)
        return typeof primitive === 'string' ? primitive.length : null
    } catch {
        return null
    }
}

function tryReadByteBufferLength(cur: object): number | null {
    const isDv = ArrayBuffer.isView(cur) && utilTypes.isDataView(cur)
    if (!isDv && !utilTypes.isAnyArrayBuffer(cur)) return null
    let backingByteLen = 0
    if (isDv && dataViewBufferDesc?.get !== undefined) {
        try {
            backingByteLen = readBufferByteLengthFromDescriptors(dataViewBufferDesc.get.call(cur))
        } catch {
            backingByteLen = 0
        }
    }
    for (const desc of byteLengthDescriptors) {
        if (desc === undefined) continue
        try {
            const len: unknown = desc.get?.call(cur)
            if (typeof len === 'number') return Math.max(safeNonNegativeInt(len), backingByteLen)
        } catch {
            // Internal slot mismatch; try next byte-backed intrinsic
        }
    }
    return null
}

function tryReadAuthenticMap(cur: object): { size: number; entries: IterableIterator<[unknown, unknown]> } | null {
    if (!utilTypes.isMap(cur) || mapSizeDesc === undefined) return null
    try {
        const rawSize: unknown = mapSizeDesc.get?.call(cur)
        if (typeof rawSize !== 'number') return null
        return { size: safeNonNegativeInt(rawSize), entries: Map.prototype.entries.call(cur) }
    } catch {
        return null
    }
}

function tryReadAuthenticSet(cur: object): { size: number; values: IterableIterator<unknown> } | null {
    if (!utilTypes.isSet(cur) || setSizeDesc === undefined) return null
    try {
        const rawSize: unknown = setSizeDesc.get?.call(cur)
        if (typeof rawSize !== 'number') return null
        return { size: safeNonNegativeInt(rawSize), values: Set.prototype.values.call(cur) }
    } catch {
        return null
    }
}

function pushOwnObjectKeys(
    cur: object,
    stack: unknown[],
    remaining: number,
    skipArrayIndicesBelow?: number
): number {
    if (skipArrayIndicesBelow === undefined) {
        let extraCount = 0
        for (const key in cur) {
            if (!Object.hasOwn(cur, key)) continue
            extraCount++
            if (extraCount > remaining) return extraCount
            const val: unknown = Reflect.get(cur, key)
            if (val !== null && typeof val === 'object') stack.push(val)
        }
        return extraCount
    }
    const keys = Object.keys(cur)
    let extraCount = 0
    // [INVARIANT] ES2015+ OrdinaryOwnPropertyKeys orders array indices (< 2^32 - 1) before
    // expando keys; scanning backwards exits in O(1) on dense JSON arrays without regex-testing every index.
    for (let i = keys.length - 1; i >= 0; i--) {
        const key = keys[i]
        if (key === undefined) continue
        if (CANONICAL_INDEX_RE.test(key) && Number(key) < skipArrayIndicesBelow) break
        extraCount++
        if (extraCount > remaining) return extraCount
        const val: unknown = Reflect.get(cur, key)
        if (val !== null && typeof val === 'object') stack.push(val)
    }
    return extraCount
}

interface InputBoundsTraversalState {
    count: number
    root: object
    ancestors: object[] | undefined
    active: WeakSet<object> | undefined
}

// [INVARIANT] Fails closed on deeply nested inputs exceeding 64 levels.
const MAX_TOOL_INPUT_DEPTH = 64

function pushObjectChildren(
    cur: object,
    stack: unknown[],
    state: InputBoundsTraversalState
): boolean {
    if (cur === state.root) return false
    state.active ??= new WeakSet([state.root])
    state.ancestors ??= []
    if (state.ancestors.length >= MAX_TOOL_INPUT_DEPTH) return true
    state.active.add(cur)
    state.ancestors.push(cur)
    stack.push(POP_ANCESTOR)
    return false
}

function visitNativeErrorNode(
    cur: object,
    maxElements: number,
    state: InputBoundsTraversalState,
    stack: unknown[]
): boolean {
    const msg: unknown = Reflect.get(cur, 'message')
    const stk: unknown = Reflect.get(cur, 'stack')
    // [INVARIANT] Fail closed immediately on Error.message / Error.stack > 65_536 chars regardless of caller maxElements.
    const msgCost = typeof msg === 'string' && msg.length > 65_536 ? maxElements + 1 : 0
    const stkCost = typeof stk === 'string' && stk.length > 65_536 ? maxElements + 1 : 0
    state.count += 1 + msgCost + stkCost
    if (state.count > maxElements) return true
    if (pushObjectChildren(cur, stack, state)) return true
    const cause: unknown = Reflect.get(cur, 'cause')
    if (cause !== null && typeof cause === 'object') stack.push(cause)
    const aggErrors: unknown = Reflect.get(cur, 'errors')
    if (aggErrors !== null && typeof aggErrors === 'object') stack.push(aggErrors)
    state.count += pushOwnObjectKeys(cur, stack, maxElements - state.count)
    return state.count > maxElements
}

function visitInputContainerNode(
    cur: object,
    maxElements: number,
    state: InputBoundsTraversalState,
    stack: unknown[]
): boolean {
    if (Array.isArray(cur)) {
        const arrLen = safeNonNegativeInt(cur.length)
        state.count += 1 + arrLen
        if (state.count > maxElements) return true
        if (pushObjectChildren(cur, stack, state)) return true
        state.count += pushOwnObjectKeys(cur, stack, maxElements - state.count, arrLen)
        if (state.count > maxElements) return true
        const arr = cur as readonly unknown[]
        for (let i = 0; i < arrLen; i++) {
            if (!Object.hasOwn(arr, i)) continue
            const item = arr[i]
            if (item !== null && typeof item === 'object') stack.push(item)
        }
        return false
    }
    const boxedStrLen = tryReadBoxedStringLength(cur)
    if (boxedStrLen !== null) {
        state.count += 1 + boxedStrLen
        if (state.count > maxElements) return true
        if (pushObjectChildren(cur, stack, state)) return true
        state.count += pushOwnObjectKeys(cur, stack, maxElements - state.count, boxedStrLen)
        return state.count > maxElements
    }
    const typedLen = tryReadTypedArrayLength(cur)
    if (typedLen !== null) {
        state.count += 1 + typedLen
        if (state.count > maxElements) return true
        if (pushObjectChildren(cur, stack, state)) return true
        state.count += pushOwnObjectKeys(cur, stack, maxElements - state.count, typedLen)
        return state.count > maxElements
    }
    const byteLen = tryReadByteBufferLength(cur)
    if (byteLen !== null) {
        state.count += 1 + byteLen
        if (state.count > maxElements) return true
        if (pushObjectChildren(cur, stack, state)) return true
        state.count += pushOwnObjectKeys(cur, stack, maxElements - state.count)
        return state.count > maxElements
    }
    const mapData = tryReadAuthenticMap(cur)
    if (mapData !== null) {
        state.count += 1 + mapData.size * 2
        if (state.count > maxElements) return true
        if (pushObjectChildren(cur, stack, state)) return true
        state.count += pushOwnObjectKeys(cur, stack, maxElements - state.count)
        if (state.count > maxElements) return true
        for (const [k, v] of mapData.entries) {
            if (k !== null && typeof k === 'object') stack.push(k)
            if (v !== null && typeof v === 'object') stack.push(v)
        }
        return false
    }
    const setData = tryReadAuthenticSet(cur)
    if (setData !== null) {
        state.count += 1 + setData.size
        if (state.count > maxElements) return true
        if (pushObjectChildren(cur, stack, state)) return true
        state.count += pushOwnObjectKeys(cur, stack, maxElements - state.count)
        if (state.count > maxElements) return true
        for (const item of setData.values) {
            if (item !== null && typeof item === 'object') stack.push(item)
        }
        return false
    }
    if (Error.isError(cur)) return visitNativeErrorNode(cur, maxElements, state, stack)
    if (pushObjectChildren(cur, stack, state)) return true
    state.count += 1
    if (state.count > maxElements) return true
    state.count += pushOwnObjectKeys(cur, stack, maxElements - state.count)
    return state.count > maxElements
}

const VALIDATED_TOOL_INPUT_MAX = new WeakMap<object, number>()

/**
 * Record that a host-side object graph was already verified within `maxElements`.
 */
export function markValidatedToolInput(value: unknown, maxElements: number): void {
    if (value !== null && typeof value === 'object') {
        VALIDATED_TOOL_INPUT_MAX.set(value, maxElements)
    }
}

/**
 * Return the element budget already verified for `value`, if any.
 */
export function getValidatedToolInputMax(value: unknown): number | undefined {
    if (value === null || typeof value !== 'object') return undefined
    return VALIDATED_TOOL_INPUT_MAX.get(value)
}

/** Verify normalized params did not expand nested collections beyond already-validated input bounds. */
export function canReuseInputBoundsMark(
    rawArg: unknown,
    normalized: Record<string, unknown>,
    maxAddedKeys = 4
): boolean {
    if (normalized === rawArg) return true
    if (rawArg === null || typeof rawArg !== 'object' || Array.isArray(rawArg)) {
        return Object.keys(normalized).length === 0
    }
    const rawKeyCount = Object.keys(rawArg).length
    const nextKeyCount = Object.keys(normalized).length
    if (nextKeyCount > rawKeyCount + maxAddedKeys || (rawKeyCount > 100 && nextKeyCount > rawKeyCount)) {
        return false
    }
    for (const key in normalized) {
        if (!Object.hasOwn(normalized, key)) continue
        const val = normalized[key]
        if (val !== null && typeof val === 'object') {
            if (!Object.hasOwn(rawArg, key) || Reflect.get(rawArg, key) !== val) return false
        }
    }
    return true
}

/**
 * Counts input elements iteratively (cycle-safe via active-ancestor tracking so shared
 * DAG references count on every expansion, plus O(1) internal-slot brand-checked
 * TypedArray/ArrayBuffer/Map/Set/String/Array expando bounds) and aborts above `maxElements`.
 */
export function exceedsMaxToolInputElements(value: unknown, maxElements: number): boolean {
    if (maxElements === Infinity) return false
    const effectiveMax =
        !Number.isFinite(maxElements) || maxElements < 0
            ? DEFAULT_MAX_TOOL_INPUT_ELEMENTS
            : maxElements
    if (value === null || typeof value !== 'object') return effectiveMax < 1
    const stack: unknown[] = [value]
    const state: InputBoundsTraversalState = {
        count: 0,
        root: value,
        ancestors: undefined,
        active: undefined,
    }

    while (stack.length > 0) {
        const cur = stack.pop()
        if (cur === POP_ANCESTOR) {
            const exited = state.ancestors?.pop()
            if (exited !== undefined) state.active?.delete(exited)
            continue
        }
        if (cur === null || typeof cur !== 'object') {
            state.count++
            if (state.count > effectiveMax) return true
            continue
        }
        if (state.active?.has(cur)) continue
        if (visitInputContainerNode(cur, effectiveMax, state, stack)) {
            return true
        }
        if (cur === state.root && stack.length > 0 && state.active === undefined) {
            state.active = new WeakSet([state.root])
        }
    }
    return false
}
