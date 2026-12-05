/**
 * Recursive camelCase -> snake_case parameter normalization for Code Mode dispatch,
 * extracted from `dispatch-scope.ts` (Appendix A).
 */

import { isRecord } from '../../../codemode/normalizers/shared-utils.js'
import { toSnakeCaseKey } from '../../../codemode/api/key-normalizer.js'

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

const CANONICAL_SNAKE_SCOPE_KEYS = new Set([
    'workspaceId',
    'projectNumber',
    'projectId',
    'targetWorkspaceId',
    'repoName',
    'entryId',
    'entryIds',
    'fromEntryId',
    'toEntryId',
])

const OPAQUE_VALUE_KEYS = new Set(['context', 'prompt', 'auto_context', 'autoContext'])

function hasDefinedKey(obj: Record<string, unknown>, keys: readonly string[]): boolean {
    return keys.some((key) => Object.hasOwn(obj, key) && obj[key] !== undefined)
}

function hasNestedObject(obj: Record<string, unknown>): boolean {
    for (const key in obj) {
        if (!Object.hasOwn(obj, key)) continue
        const v = obj[key]
        if (typeof v === 'object' && v !== null) return true
    }
    return false
}

function isCanonicalNestedValue(
    val: unknown,
    depth: number,
    seen: Set<object>
): boolean {
    if (val === null || typeof val !== 'object') return true
    if (depth > 12 || seen.has(val)) return false
    seen.add(val)
    try {
        if (Array.isArray(val)) {
            for (const item of val as unknown[]) {
                if (!isCanonicalNestedValue(item, depth + 1, seen)) return false
            }
            return true
        }
        if (!isRecord(val)) return false
        return isCanonicalRecordValue(val, depth, undefined, seen)
    } finally {
        seen.delete(val)
    }
}

function isCanonicalRecordValue(
    obj: Record<string, unknown>,
    depth: number,
    acceptsKey: ((key: string) => boolean) | undefined,
    seen: Set<object>
): boolean {
    if (depth > 12) return false
    for (const k in obj) {
        if (!Object.hasOwn(obj, k)) continue
        if (FORBIDDEN_KEYS.has(k)) return false
        const snakeKey = toSnakeCaseKey(k)
        if (snakeKey !== k) return false
        if (OPAQUE_VALUE_KEYS.has(k)) continue
        if (depth === 0 && (snakeKey === 'id' || snakeKey === 'ids') && !(acceptsKey?.(snakeKey) ?? false)) {
            return false
        }
        const v = obj[k]
        if (typeof v === 'object' && v !== null) {
            seen.add(obj)
            const nestedOk = isCanonicalNestedValue(v, depth + 1, seen)
            seen.delete(obj)
            if (!nestedOk) return false
        }
    }
    return true
}

function deepCamelToSnakeArray(
    arr: unknown[],
    depth: number,
    memo?: WeakMap<object, unknown>
): unknown {
    if (memo?.has(arr)) return memo.get(arr)
    if (isCanonicalNestedValue(arr, depth, new Set<object>())) return arr
    const activeMemo = memo ?? new WeakMap<object, unknown>()
    const mapped: unknown[] = []
    activeMemo.set(arr, mapped)
    for (const item of arr) {
        mapped.push(
            typeof item === 'object' && item !== null
                ? deepCamelToSnake(item, depth + 1, undefined, activeMemo)
                : item
        )
    }
    return mapped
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
    memo?: WeakMap<object, unknown>
): unknown {
    if (depth > 12) return obj
    if (Array.isArray(obj)) return deepCamelToSnakeArray(obj, depth, memo)
    if (!isRecord(obj)) return obj
    if (memo?.has(obj)) return memo.get(obj)
    if (isCanonicalRecordValue(obj, depth, acceptsKey, new Set<object>())) {
        return obj
    }

    const activeMemo =
        memo ?? (depth > 0 || hasNestedObject(obj) ? new WeakMap<object, unknown>() : undefined)
    const newObj: Record<string, unknown> = {}
    if (activeMemo !== undefined) activeMemo.set(obj, newObj)
    const canAlias = (alias: string): boolean => depth === 0 && !(acceptsKey?.(alias) ?? false)

    for (const k in obj) {
        if (!Object.hasOwn(obj, k)) continue
        const v = obj[k]
        if (FORBIDDEN_KEYS.has(k)) continue
        if (OPAQUE_VALUE_KEYS.has(k)) {
            const opaqueKey = toSnakeCaseKey(k)
            const shouldWrite =
                k === opaqueKey
                    ? v !== undefined || !Object.hasOwn(newObj, opaqueKey)
                    : !Object.hasOwn(obj, opaqueKey) || obj[opaqueKey] === undefined
            if (!FORBIDDEN_KEYS.has(opaqueKey) && shouldWrite) {
                newObj[opaqueKey] = v
            }
            continue
        }
        if (depth === 0 && !CANONICAL_SNAKE_SCOPE_KEYS.has(k) && (acceptsKey?.(k) ?? false)) {
            if (v === undefined && Object.hasOwn(newObj, k) && newObj[k] !== undefined) continue
            newObj[k] = typeof v === 'object' && v !== null ? deepCamelToSnake(v, depth + 1, undefined, activeMemo) : v
            continue
        }
        const snakeKey = toSnakeCaseKey(k)
        if (FORBIDDEN_KEYS.has(snakeKey)) continue
        if (snakeKey === 'id' && !hasDefinedKey(obj, ['entry_id', 'entryId']) && canAlias('id')) {
            if (v === undefined && Object.hasOwn(newObj, 'entry_id') && newObj['entry_id'] !== undefined) {
                continue
            }
            newObj['entry_id'] = typeof v === 'object' && v !== null ? deepCamelToSnake(v, depth + 1, undefined, activeMemo) : v
            continue
        }
        if (snakeKey === 'ids' && !hasDefinedKey(obj, ['entry_ids', 'entryIds']) && canAlias('ids')) {
            if (v === undefined && Object.hasOwn(newObj, 'entry_ids') && newObj['entry_ids'] !== undefined) {
                continue
            }
            const vSnake = typeof v === 'object' && v !== null ? deepCamelToSnake(v, depth + 1, undefined, activeMemo) : v
            newObj['entry_ids'] = Array.isArray(vSnake) ? vSnake : [vSnake]
            continue
        }
        if (k !== snakeKey && Object.hasOwn(obj, snakeKey) && obj[snakeKey] !== undefined) {
            continue
        }
        if (v === undefined && Object.hasOwn(newObj, snakeKey) && newObj[snakeKey] !== undefined) {
            continue
        }
        newObj[snakeKey] = typeof v === 'object' && v !== null ? deepCamelToSnake(v, depth + 1, undefined, activeMemo) : v
    }
    return newObj
}
