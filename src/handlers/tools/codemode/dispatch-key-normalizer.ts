/**
 * Recursive camelCase -> snake_case parameter normalization for Code Mode dispatch.
 */

import { shouldPreserveConflictingCamelAlias } from '../../../codemode/api/key-normalizer-link-keys.js'
import { isRecord } from '../../../codemode/normalizers/shared-utils.js'
import { toSnakeCaseKey } from '../../../codemode/api/key-normalizer.js'
import { preserveControlFlagAlias } from '../../../codemode/api/key-normalizer-postprocess.js'
import { classifyControlFlagAlias } from '../../../utils/use-test-db-key.js'

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

// [INVARIANT] CamelCase scope keys must never bypass snake_case normalization at depth === 0 via acceptsKey(k) so downstream scope/RPC-bounds checks see canonical keys.
const CANONICAL_SNAKE_SCOPE_KEYS = new Set([
    'workspaceId',
    'projectNumber',
    'projectId',
    'targetWorkspaceId',
    'targetProjectNumber',
    'crossWorkspaceOnly',
    'repoName',
    'entryId',
    'entryIds',
    'fromEntryId',
    'toEntryId',
])

// [INVARIANT] Nested keys inside opaque fields bypass recursive snake_casing to preserve caller payload maps (top-level keys still normalize; conflicts preserved at depth <= 2, recursion capped at depth > 12).
const OPAQUE_VALUE_KEYS = new Set([
    'context',
    'prompt',
    'auto_context',
    'autoContext',
    'audit_matchers',
    'auditMatchers',
])

function sameShallowArrayOrValue(a: unknown, b: unknown): boolean {
    if (Object.is(a, b)) return true
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) {
        if (!Object.is(a[i], b[i])) return false
    }
    return true
}

function hasDefinedKey(obj: Record<string, unknown>, keys: readonly string[]): boolean {
    return keys.some((key) => Object.hasOwn(obj, key) && obj[key] !== undefined)
}

function isCanonicalNestedValue(
    val: unknown,
    depth: number,
    seen: Set<object> | undefined,
    nonCanonical?: WeakSet<object>,
    canonical?: WeakSet<object>
): boolean {
    if (val === null || typeof val !== 'object') return true
    if (depth > 0 && canonical?.has(val) === true) return true
    if (nonCanonical?.has(val) === true || depth > 12 || seen?.has(val) === true) return false
    if (!Array.isArray(val)) {
        return isRecord(val)
            ? isCanonicalRecordValue(val, depth, undefined, seen, nonCanonical, canonical)
            : false
    }
    const activeSeen = seen ?? new Set<object>()
    activeSeen.add(val)
    let ok = true
    try {
        for (const item of val as unknown[]) {
            if (!isCanonicalNestedValue(item, depth + 1, activeSeen, nonCanonical, canonical)) {
                ok = false
                return false
            }
        }
        return true
    } finally {
        activeSeen.delete(val)
        if (ok) {
            if (depth > 0) canonical?.add(val)
        } else {
            nonCanonical?.add(val)
        }
    }
}

interface CanonicalMemoHolder {
    nonCanonical?: WeakSet<object>
    canonical?: WeakSet<object>
}

function isCanonicalRecordValue(
    obj: Record<string, unknown>,
    depth: number,
    acceptsKey: ((key: string) => boolean) | undefined,
    seen: Set<object> | undefined,
    nonCanonical?: WeakSet<object>,
    canonical?: WeakSet<object>,
    holder?: CanonicalMemoHolder
): boolean {
    if (depth > 0 && canonical?.has(obj) === true) return true
    if (nonCanonical?.has(obj) === true || depth > 12 || seen?.has(obj) === true) return false
    let hasNonOpaqueNested = false
    for (const k in obj) {
        if (!Object.hasOwn(obj, k)) continue
        if (FORBIDDEN_KEYS.has(k)) {
            nonCanonical?.add(obj)
            return false
        }
        const flagInfo = classifyControlFlagAlias(k)
        if (
            flagInfo !== 'none' &&
            (flagInfo === 'overpadded' || k !== flagInfo.canonical || obj[k] === undefined)
        ) {
            nonCanonical?.add(obj)
            return false
        }
        const snakeKey = toSnakeCaseKey(k)
        if (snakeKey !== k) {
            nonCanonical?.add(obj)
            return false
        }
        if (depth === 0 && (snakeKey === 'id' || snakeKey === 'ids') && !(acceptsKey?.(snakeKey) ?? false)) {
            nonCanonical?.add(obj)
            return false
        }
        if (!OPAQUE_VALUE_KEYS.has(k)) {
            const v = obj[k]
            if (typeof v === 'object' && v !== null) hasNonOpaqueNested = true
        }
    }
    if (!hasNonOpaqueNested) {
        if (depth > 0) canonical?.add(obj)
        return true
    }
    const activeSeen = seen ?? new Set()
    const activeNonCanonical = nonCanonical ?? holder?.nonCanonical ?? new WeakSet()
    const activeCanonical = canonical ?? holder?.canonical ?? new WeakSet()
    if (holder !== undefined) {
        holder.nonCanonical = activeNonCanonical
        holder.canonical = activeCanonical
    }
    activeSeen.add(obj)
    let ok = true
    try {
        for (const k in obj) {
            if (!Object.hasOwn(obj, k) || OPAQUE_VALUE_KEYS.has(k)) continue
            const v = obj[k]
            if (typeof v === 'object' && v !== null) {
                if (!isCanonicalNestedValue(v, depth + 1, activeSeen, activeNonCanonical, activeCanonical)) {
                    ok = false
                    return false
                }
            }
        }
        return true
    } finally {
        activeSeen.delete(obj)
        if (ok) {
            if (depth > 0) activeCanonical.add(obj)
        } else {
            activeNonCanonical.add(obj)
        }
    }
}

function deepCamelToSnakeArray(
    arr: unknown[],
    depth: number,
    memo?: WeakMap<object, unknown>,
    nonCanonical?: WeakSet<object>,
    canonical?: WeakSet<object>
): unknown {
    if (depth > 0 && canonical?.has(arr) === true) return arr
    if (memo?.has(arr)) return memo.get(arr)
    const nc = nonCanonical ?? new WeakSet()
    const canon = canonical ?? new WeakSet()
    if (!nc.has(arr) && isCanonicalNestedValue(arr, depth, undefined, nc, canon)) return arr
    const activeMemo = memo ?? new WeakMap<object, unknown>()
    const mapped: unknown[] = []
    activeMemo.set(arr, mapped)
    for (const item of arr) {
        mapped.push(
            typeof item === 'object' && item !== null
                ? deepCamelToSnake(item, depth + 1, undefined, activeMemo, nc, canon)
                : item
        )
    }
    return mapped
}

function handleDispatchSpecialKey(
    obj: Record<string, unknown>,
    newObj: Record<string, unknown>,
    k: string,
    v: unknown,
    depth: number,
    acceptsKey: ((key: string) => boolean) | undefined,
    recurse: (val: unknown) => unknown
): boolean {
    if (OPAQUE_VALUE_KEYS.has(k)) {
        const opaqueKey = toSnakeCaseKey(k)
        const hasObjCanonical = Object.hasOwn(obj, opaqueKey) && obj[opaqueKey] !== undefined
        const hasNewCanonical = Object.hasOwn(newObj, opaqueKey) && newObj[opaqueKey] !== undefined
        if (
            k !== opaqueKey &&
            depth <= 2 &&
            v !== undefined &&
            ((hasObjCanonical && !Object.is(obj[opaqueKey], v)) ||
                (hasNewCanonical && !Object.is(newObj[opaqueKey], v)))
        ) {
            if (!FORBIDDEN_KEYS.has(k)) newObj[k] = v
            return true
        }
        const shouldWrite =
            k === opaqueKey
                ? v !== undefined || !Object.hasOwn(newObj, opaqueKey)
                : !hasObjCanonical && !hasNewCanonical
        if (!FORBIDDEN_KEYS.has(opaqueKey) && shouldWrite) newObj[opaqueKey] = v
        return true
    }
    const rawFlag = classifyControlFlagAlias(k)
    if (rawFlag === 'overpadded') {
        if (v !== undefined) newObj[k] = v
        return true
    }
    if (rawFlag !== 'none') {
        preserveControlFlagAlias(newObj, rawFlag, v)
        return true
    }
    if (depth === 0 && !CANONICAL_SNAKE_SCOPE_KEYS.has(k) && (acceptsKey?.(k) ?? false)) {
        if (v === undefined && Object.hasOwn(newObj, k) && newObj[k] !== undefined) return true
        newObj[k] = recurse(v)
        return true
    }
    return false
}

function preserveDispatchConflictingAlias(
    obj: Record<string, unknown>,
    newObj: Record<string, unknown>,
    k: string,
    snakeKey: string,
    v: unknown,
    depth: number,
    recurse: (val: unknown) => unknown
): boolean {
    if (k === snakeKey) return false
    if (depth <= 2) {
        const decision = shouldPreserveConflictingCamelAlias(k, snakeKey, v, obj, newObj)
        if (decision === 'keep-camel') {
            newObj[k] = recurse(v)
            return true
        }
        return decision === 'skip-camel'
    }
    return Object.hasOwn(obj, snakeKey) && obj[snakeKey] !== undefined
}

function handleIdAliasKey(
    obj: Record<string, unknown>,
    newObj: Record<string, unknown>,
    k: string,
    snakeKey: string,
    v: unknown,
    canAlias: (alias: string) => boolean,
    recurse: (val: unknown) => unknown
): boolean {
    if (snakeKey === 'id' && !hasDefinedKey(obj, ['entry_id', 'entryId']) && canAlias('id')) {
        if (v === undefined && Object.hasOwn(newObj, 'entry_id') && newObj['entry_id'] !== undefined) {
            return true
        }
        const nextVal = recurse(v)
        if (
            v !== undefined &&
            Object.hasOwn(newObj, 'entry_id') &&
            newObj['entry_id'] !== undefined &&
            !Object.is(newObj['entry_id'], nextVal)
        ) {
            newObj[k] = nextVal
            return true
        }
        newObj['entry_id'] = nextVal
        return true
    }
    if (snakeKey === 'ids' && !hasDefinedKey(obj, ['entry_ids', 'entryIds']) && canAlias('ids')) {
        if (v === undefined && Object.hasOwn(newObj, 'entry_ids') && newObj['entry_ids'] !== undefined) {
            return true
        }
        const vSnake = recurse(v)
        const nextIds = Array.isArray(vSnake) ? vSnake : [vSnake]
        if (
            v !== undefined &&
            Object.hasOwn(newObj, 'entry_ids') &&
            newObj['entry_ids'] !== undefined &&
            !sameShallowArrayOrValue(newObj['entry_ids'], nextIds)
        ) {
            newObj[k] = nextIds
            return true
        }
        newObj['entry_ids'] = nextIds
        return true
    }
    return false
}

/**
 * Recursively converts camelCase keys to snake_case.
 * [INVARIANT] `id -> entry_id` / `ids -> entry_ids` aliasing applies only to top-level keys
 * and never when the target schema itself accepts `id`/`ids`, so nested
 * payloads (anchors, relationships, auto_context) keep their own `id` fields intact.
 */
export function deepCamelToSnake(
    obj: unknown,
    depth = 0,
    acceptsKey?: (key: string) => boolean,
    memo?: WeakMap<object, unknown>,
    nonCanonical?: WeakSet<object>,
    canonical?: WeakSet<object>
): unknown {
    if (depth > 12) return obj
    if (Array.isArray(obj)) return deepCamelToSnakeArray(obj, depth, memo, nonCanonical, canonical)
    if (!isRecord(obj)) return obj
    if (depth > 0 && canonical?.has(obj) === true) return obj
    if (memo?.has(obj)) return memo.get(obj)
    const needHolder = depth > 0 && (nonCanonical === undefined || canonical === undefined)
    const holder: CanonicalMemoHolder | undefined = needHolder ? {} : undefined
    if (
        nonCanonical?.has(obj) !== true &&
        isCanonicalRecordValue(obj, depth, acceptsKey, undefined, nonCanonical, canonical, holder)
    ) {
        return obj
    }

    let activeMemo = memo
    const nc = nonCanonical ?? holder?.nonCanonical ?? (depth > 0 ? new WeakSet() : undefined)
    const canon = canonical ?? holder?.canonical ?? (depth > 0 ? new WeakSet() : undefined)
    const newObj: Record<string, unknown> = {}
    if (activeMemo !== undefined) activeMemo.set(obj, newObj)
    const canAlias = (alias: string): boolean => depth === 0 && !(acceptsKey?.(alias) ?? false)
    const recurse = (val: unknown): unknown => {
        if (typeof val !== 'object' || val === null) return val
        if (activeMemo === undefined) {
            activeMemo = new WeakMap<object, unknown>()
            activeMemo.set(obj, newObj)
        }
        return deepCamelToSnake(val, depth + 1, undefined, activeMemo, nc, canon)
    }

    for (const k in obj) {
        if (!Object.hasOwn(obj, k)) continue
        const v = obj[k]
        if (FORBIDDEN_KEYS.has(k)) continue
        if (handleDispatchSpecialKey(obj, newObj, k, v, depth, acceptsKey, recurse)) continue
        const snakeKey = toSnakeCaseKey(k)
        if (FORBIDDEN_KEYS.has(snakeKey)) continue
        if (handleIdAliasKey(obj, newObj, k, snakeKey, v, canAlias, recurse)) continue
        if (preserveDispatchConflictingAlias(obj, newObj, k, snakeKey, v, depth, recurse)) continue
        if (v === undefined && Object.hasOwn(newObj, snakeKey) && newObj[snakeKey] !== undefined) {
            continue
        }
        newObj[snakeKey] = recurse(v)
    }
    return newObj
}
