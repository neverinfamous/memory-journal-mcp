/**
 * Zod/JSON Schema field introspection helpers for Code Mode pre-dispatch parameter normalization.
 * [INVARIANT] Dual Zod v3/v4 (`_zod.def` vs `_def`/`def`) + JSON Schema traversal with cycle-safe `visited` backtracking and a bounded per-schema `WeakMap` cache (512 positive insert-capped + 512 negative FIFO-evicted keys).
 */

import { isRecord } from '../../../codemode/normalizers/shared-utils.js'

interface ZodDefLike {
    typeName?: string
    type?: string
    schema?: unknown
    innerType?: unknown
    in?: unknown
    out?: unknown
    left?: unknown
    right?: unknown
    shape?: unknown
    options?: unknown[]
    getter?: () => unknown
}

type ZeroArgMethod = (this: Record<string, unknown>) => unknown

function callZeroArgMethod(
    obj: Record<string, unknown>,
    method: 'innerType' | 'unwrap'
): unknown {
    const fn = obj[method]
    const isZeroArg = (candidate: unknown): candidate is ZeroArgMethod =>
        typeof candidate === 'function'
    return isZeroArg(fn) ? fn.call(obj) : undefined
}

const WRAPPER_DEF_TYPES = new Set([
    'ZodEffects',
    'ZodPipe',
    'pipe',
    'ZodPipeline',
    'ZodOptional',
    'optional',
    'ZodNonOptional',
    'nonoptional',
    'ZodNullable',
    'nullable',
    'ZodDefault',
    'default',
    'ZodPrefault',
    'prefault',
    'ZodCatch',
    'catch',
    'ZodReadonly',
    'readonly',
    'transform',
])

function asZodDefRecord(val: unknown): ZodDefLike | undefined {
    if (!isRecord(val)) return undefined
    return val
}

function readZodDef(schema: Record<string, unknown>): ZodDefLike | undefined {
    const zObj = schema['_zod']
    if (isRecord(zObj) && isRecord(zObj['def'])) return asZodDefRecord(zObj['def'])
    return asZodDefRecord(schema['def']) ?? asZodDefRecord(schema['_def'])
}

function checkDefAcceptsKey(
    s: Record<string, unknown>,
    def: ZodDefLike,
    key: string,
    visited: Set<unknown>
): boolean {
    if (isRecord(def.shape) && Object.hasOwn(def.shape, key)) return true
    const typeName = def.typeName ?? def.type
    if ((typeName === 'ZodObject' || typeName === 'object') && isRecord(s['shape'])) {
        return Object.hasOwn(s['shape'], key)
    }
    if (typeName === 'ZodIntersection' || typeName === 'intersection') {
        return (
            checkSchemaAcceptsKey(def.left, key, visited) ||
            checkSchemaAcceptsKey(def.right, key, visited)
        )
    }
    if (
        typeName === 'ZodUnion' ||
        typeName === 'ZodDiscriminatedUnion' ||
        typeName === 'union'
    ) {
        const opts = Array.isArray(def.options)
            ? def.options
            : Array.isArray(s['options'])
              ? s['options']
              : []
        return opts.some((opt) => checkSchemaAcceptsKey(opt, key, visited))
    }
    if (typeName === 'ZodLazy' || typeName === 'lazy') {
        const getter = def.getter
        const next =
            typeof getter === 'function' ? getter() : callZeroArgMethod(s, 'unwrap')
        return next !== undefined ? checkSchemaAcceptsKey(next, key, visited) : false
    }
    if (typeName === 'ZodPipe' || typeName === 'pipe' || typeName === 'ZodPipeline') {
        const inSchema = def.in ?? s['in']
        const inDef = isRecord(inSchema) ? readZodDef(inSchema) : undefined
        const inType = inDef?.typeName ?? inDef?.type
        if (inType !== 'ZodTransform' && inType !== 'transform') {
            if (checkSchemaAcceptsKey(inSchema, key, visited)) return true
        }
        return checkSchemaAcceptsKey(def.out ?? s['out'], key, visited)
    }
    if (typeName !== undefined && WRAPPER_DEF_TYPES.has(typeName)) {
        const innerCandidates = [
            def.in,
            s['in'],
            def.schema,
            def.innerType,
            def.out,
            s['out'],
            callZeroArgMethod(s, 'innerType'),
            callZeroArgMethod(s, 'unwrap'),
        ]
        if (innerCandidates.some((child) => checkSchemaAcceptsKey(child, key, visited))) {
            return true
        }
    }
    return (
        checkSchemaAcceptsKey(def.in, key, visited) ||
        checkSchemaAcceptsKey(def.out, key, visited) ||
        checkSchemaAcceptsKey(def.schema, key, visited)
    )
}

interface SchemaKeyCacheEntry {
    positive: Set<string>
    negative: Set<string>
}

const MAX_CACHED_SCHEMA_KEYS = 512
const SCHEMA_KEY_CACHE = new WeakMap<object, SchemaKeyCacheEntry>()

function computeSchemaAcceptsKey(
    schema: unknown,
    key: string,
    visited: Set<unknown>
): boolean {
    if (!isRecord(schema) || visited.has(schema)) return false
    visited.add(schema)
    try {
        if (
            Object.hasOwn(schema, 'properties') &&
            isRecord(schema['properties']) &&
            Object.hasOwn(schema['properties'], key)
        ) {
            return true
        }
        for (const comboKey of ['anyOf', 'oneOf', 'allOf'] as const) {
            const branches = schema[comboKey]
            if (Array.isArray(branches) && branches.some((b) => computeSchemaAcceptsKey(b, key, visited))) {
                return true
            }
        }

        if (isRecord(schema) && isRecord(schema['shape']) && Object.hasOwn(schema['shape'], key)) return true

        const def = readZodDef(schema)
        if (def !== undefined && checkDefAcceptsKey(schema, def, key, visited)) {
            return true
        }
        const directOpts = schema['options']
        if (Array.isArray(directOpts) && directOpts.some((opt) => computeSchemaAcceptsKey(opt, key, visited))) {
            return true
        }
        return (
            computeSchemaAcceptsKey(schema['in'], key, visited) ||
            computeSchemaAcceptsKey(schema['out'], key, visited)
        )
    } finally {
        visited.delete(schema)
    }
}

export function checkSchemaAcceptsKey(
    schema: unknown,
    key: string,
    visited?: Set<unknown>
): boolean {
    if (visited !== undefined) {
        return computeSchemaAcceptsKey(schema, key, visited)
    }
    if (!isRecord(schema)) return false
    let cache = SCHEMA_KEY_CACHE.get(schema)
    if (cache?.positive.has(key) === true) return true
    if (cache?.negative.has(key) === true) return false
    const accepted = computeSchemaAcceptsKey(schema, key, new Set<unknown>())
    if (cache === undefined) {
        cache = { positive: new Set<string>(), negative: new Set<string>() }
        SCHEMA_KEY_CACHE.set(schema, cache)
    }
    if (accepted) {
        if (cache.positive.size < MAX_CACHED_SCHEMA_KEYS) {
            cache.positive.add(key)
        }
    } else {
        if (cache.negative.size >= MAX_CACHED_SCHEMA_KEYS) {
            const oldest = cache.negative.values().next().value
            if (oldest !== undefined) cache.negative.delete(oldest)
        }
        cache.negative.add(key)
    }
    return accepted
}
