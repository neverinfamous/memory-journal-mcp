/**
 * Untrusted argument snapshot helpers for nested Code Mode `executeCode` invocations.
 * Worker-thread safe (no host DB, config-file, or external npm imports).
 */

import { types as utilTypes } from 'node:util'
import { createNullProtoRecord } from '../../utils/type-guards.js'
import { isPlainRecord, matchesNormalizedModeFlagKey } from './nested-exec-validation.js'

const NESTED_OPT_CONFLICT_GROUPS: readonly (readonly string[])[] = [
    ['workspace_id', 'workspaceId', 'workspace', 'project_name', 'projectName'],
    ['project_number', 'projectNumber', 'project_id', 'projectId', 'project'],
    ['repo', 'repo_name', 'repoName', 'repository'],
    ['target_workspace_id', 'targetWorkspaceId'],
]

const NESTED_NORMALIZED_MODE_FLAGS: readonly [string, string][] = [
    ['readonly', 'readonly'],
    ['dryrun', 'dry_run'],
    ['usetestdb', 'use_test_db'],
    ['autoversion', 'auto_version'],
]

function nestedOptValuesDiffer(a: unknown, b: unknown): boolean {
    return typeof a === 'string' && typeof b === 'string'
        ? a.trim().toLowerCase() !== b.trim().toLowerCase()
        : a !== b
}

function collectDefinedGroupVals(
    recs: readonly Record<string, unknown>[],
    keys: readonly string[]
): unknown[] {
    const out: unknown[] = []
    for (const rec of recs) {
        for (const k of keys) {
            if (rec[k] !== undefined) out.push(rec[k])
        }
    }
    return out
}

function collectNormalizedFlagVals(
    recs: readonly Record<string, unknown>[],
    normalizedName: string
): unknown[] {
    const out: unknown[] = []
    for (const rec of recs) {
        for (const k in rec) {
            if (!Object.hasOwn(rec, k)) continue
            const v = rec[k]
            if (v !== undefined && matchesNormalizedModeFlagKey(k, normalizedName)) out.push(v)
        }
    }
    return out
}

/** Merge two-arg nested `executeCode(payload, options)` objects while failing closed on conflicting scope or mode flags. */
export function mergeNestedArgAndOptions(
    argRec: Record<string, unknown>,
    optsRec: Record<string, unknown>
): { merged: Record<string, unknown> } | { error: string } {
    const recs = [argRec, optsRec] as const
    for (const group of NESTED_OPT_CONFLICT_GROUPS) {
        const vals = collectDefinedGroupVals(recs, group)
        if (vals.length > 1 && vals.some((v) => nestedOptValuesDiffer(v, vals[0]))) {
            return { error: `Conflicting nested executeCode '${group[0] ?? ''}' between argument and options.` }
        }
    }
    for (const [normName, label] of NESTED_NORMALIZED_MODE_FLAGS) {
        const flagVals = collectNormalizedFlagVals(recs, normName)
        if (flagVals.length > 1 && flagVals.some((v) => nestedOptValuesDiffer(v, flagVals[0]))) {
            return { error: `Conflicting nested executeCode '${label}' between argument and options.` }
        }
    }
    const merged = createNullProtoRecord(argRec)
    for (const k of Object.keys(optsRec)) {
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue
        if (merged[k] === undefined && optsRec[k] !== undefined) merged[k] = optsRec[k]
    }
    return { merged }
}

const MAX_SNAPSHOT_DEPTH = 12
const MAX_SNAPSHOT_NODES = 2_000
const MAX_SNAPSHOT_BYTES = 128 * 1024
const MAX_SNAPSHOT_BIGINT_ABS = 1n << 4096n

function assertSafeSnapshotBigInt(val: bigint): void {
    if (val > MAX_SNAPSHOT_BIGINT_ABS || val < -MAX_SNAPSHOT_BIGINT_ABS) {
        throw new Error('Nested executeCode argument exceeds snapshot BigInt magnitude limit')
    }
}

/** Unboxes boxed primitives via intrinsic slot accessors without invoking subclass `valueOf()` overrides. */
function unboxPrimitiveSafely(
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

interface SnapshotBudget {
    remaining: number
    remainingBytes: number
}

function snapshotPlainRecord(
    val: Record<string, unknown>,
    depth: number,
    budget: SnapshotBudget,
    active: WeakSet<object>
): Record<string, unknown> {
    if (depth >= MAX_SNAPSHOT_DEPTH || budget.remaining <= 0) {
        throw new Error('Nested executeCode argument exceeds snapshot bounds')
    }
    if (active.has(val)) {
        throw new Error('Nested executeCode argument contains circular references')
    }
    const keys = Object.keys(val)
    if (keys.length > budget.remaining) {
        throw new Error('Nested executeCode argument exceeds snapshot bounds')
    }
    budget.remaining -= Math.max(1, keys.length)
    active.add(val)
    try {
        const snap = createNullProtoRecord()
        for (const key of keys) {
            if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue
            budget.remainingBytes -= Buffer.byteLength(key, 'utf8')
            if (budget.remainingBytes < 0) {
                throw new Error('Nested executeCode argument exceeds snapshot byte limit')
            }
            snap[key] = snapshotUntrustedValue(val[key], depth + 1, budget, active)
        }
        return snap
    } finally {
        active.delete(val)
    }
}

function guardBinaryOrBoxedSnapshotValue(
    val: object,
    budget: SnapshotBudget
): { handled: boolean; unboxed?: unknown } {
    if (ArrayBuffer.isView(val) || utilTypes.isAnyArrayBuffer(val)) {
        throw new Error('Nested executeCode argument does not support binary buffers')
    }
    const boxed = unboxPrimitiveSafely(val)
    if (boxed !== undefined) {
        if (boxed.isSymbol) {
            throw new Error(
                'Nested executeCode arguments must be plain data (functions and symbols are not allowed)'
            )
        }
        if (typeof boxed.prim === 'bigint') {
            assertSafeSnapshotBigInt(boxed.prim)
        }
        if (typeof boxed.prim === 'string') {
            budget.remainingBytes -= Buffer.byteLength(boxed.prim, 'utf8')
            if (budget.remainingBytes < 0) {
                throw new Error('Nested executeCode argument exceeds snapshot byte limit')
            }
        }
        return { handled: true, unboxed: boxed.prim }
    }
    return { handled: false }
}

function snapshotUntrustedValue(
    val: unknown,
    depth: number,
    budget: SnapshotBudget,
    active: WeakSet<object>
): unknown {
    if (typeof val === 'string') {
        budget.remainingBytes -= Buffer.byteLength(val, 'utf8')
        if (budget.remainingBytes < 0) {
            throw new Error('Nested executeCode argument exceeds snapshot byte limit')
        }
        return val
    }
    if (typeof val === 'function' || typeof val === 'symbol') {
        throw new Error('Nested executeCode arguments must be plain data (functions and symbols are not allowed)')
    }
    if (typeof val === 'bigint') {
        assertSafeSnapshotBigInt(val)
        return val
    }
    if (val === null || typeof val !== 'object') return val
    if (depth >= MAX_SNAPSHOT_DEPTH || budget.remaining <= 0) {
        throw new Error('Nested executeCode argument exceeds snapshot bounds')
    }
    const special = guardBinaryOrBoxedSnapshotValue(val, budget)
    if (special.handled) return special.unboxed
    if (active.has(val)) {
        throw new Error('Nested executeCode argument contains circular references')
    }
    if (Array.isArray(val)) {
        const len = val.length
        if (len > budget.remaining) {
            throw new Error('Nested executeCode argument exceeds snapshot bounds')
        }
        budget.remaining -= Math.max(1, len)
        active.add(val)
        try {
            const out: unknown[] = new Array<unknown>(len)
            for (let i = 0; i < len; i++) {
                out[i] = snapshotUntrustedValue(val[i], depth + 1, budget, active)
            }
            return out
        } finally {
            active.delete(val)
        }
    }
    if (!isPlainRecord(val)) return val
    return snapshotPlainRecord(val, depth, budget, active)
}

// [BOUNDARY] Deep-copies untrusted VM args into bounded null-prototype clones (depth/node/byte/BigInt caps) to block TOCTOU getters, proto pollution, and DoS.
function snapshotUntrustedArg(arg: unknown): {
    safeArg: unknown
    argRec: Record<string, unknown> | undefined
} {
    if (typeof arg === 'function' || typeof arg === 'symbol') {
        throw new Error('Nested executeCode arguments must be plain data (functions and symbols are not allowed)')
    }
    if (typeof arg === 'bigint') {
        assertSafeSnapshotBigInt(arg)
        return { safeArg: arg, argRec: undefined }
    }
    if (typeof arg === 'string') {
        if (Buffer.byteLength(arg, 'utf8') > MAX_SNAPSHOT_BYTES) {
            throw new Error('Nested executeCode argument exceeds snapshot byte limit')
        }
        return { safeArg: arg, argRec: undefined }
    }
    if (arg !== null && typeof arg === 'object') {
        const special = guardBinaryOrBoxedSnapshotValue(arg, {
            remaining: MAX_SNAPSHOT_NODES,
            remainingBytes: MAX_SNAPSHOT_BYTES,
        })
        if (special.handled) return { safeArg: special.unboxed, argRec: undefined }
    }
    if (Array.isArray(arg)) {
        const snapArr = snapshotUntrustedValue(
            arg,
            0,
            { remaining: MAX_SNAPSHOT_NODES, remainingBytes: MAX_SNAPSHOT_BYTES },
            new WeakSet()
        )
        return { safeArg: snapArr, argRec: undefined }
    }
    if (!isPlainRecord(arg)) return { safeArg: arg, argRec: undefined }
    const snap = snapshotPlainRecord(
        arg,
        0,
        { remaining: MAX_SNAPSHOT_NODES, remainingBytes: MAX_SNAPSHOT_BYTES },
        new WeakSet()
    )
    return { safeArg: snap, argRec: snap }
}

/**
 * Snapshots untrusted nested `executeCode` arguments into bounded null-prototype clones
 * and merges optional two-argument `(codeOrPayload, options)` shapes.
 */
export function resolveSnapshottedNestedArgs(
    rawArgs: unknown[]
): { arg: unknown; argRec: Record<string, unknown> | undefined } | { error: string } {
    try {
        const snapped = snapshotUntrustedArg(rawArgs[0])
        let arg = snapped.safeArg
        let argRec = snapped.argRec
        const snappedOpts =
            rawArgs.length > 1 && rawArgs[1] !== undefined ? snapshotUntrustedArg(rawArgs[1]) : undefined
        if (typeof arg === 'string' && snappedOpts?.argRec !== undefined) {
            argRec = createNullProtoRecord({ ...snappedOpts.argRec, code: arg })
            arg = argRec
        } else if (argRec !== undefined && snappedOpts?.argRec !== undefined) {
            const res = mergeNestedArgAndOptions(argRec, snappedOpts.argRec)
            if ('error' in res) return { error: res.error }
            arg = argRec = res.merged
        }
        return { arg, argRec }
    } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : ''
        return {
            error:
                msg !== ''
                    ? `Nested executeCode argument snapshot failed: ${msg}`
                    : 'Nested executeCode argument snapshot failed',
        }
    }
}
