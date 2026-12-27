/**
 * Shared SQLite Row Mapping & Query Helpers
 *
 * Provides `runImmediateWriteTx`, `getSingleRow`, `bucketInParams`, and
 * `chunkedInPredicate` for adapter submodules.
 */

import type { Database } from 'better-sqlite3'
import { createNullProtoRecord } from '../../utils/type-guards.js'

/** Acquire `BEGIN IMMEDIATE` for top-level write transactions so WAL writers honor `busy_timeout`, keeping savepoints when nested. */
export function runImmediateWriteTx<T>(db: Database, fn: () => T): T {
    const tx = db.transaction(fn)
    return !db.inTransaction && typeof tx.immediate === 'function' ? tx.immediate() : tx()
}

export interface SqliteQueryResult {
    columns: string[]
    values: unknown[][]
}

/**
 * Maps the first row of a SQLite query result set to an object keyed by column name.
 * Returns `null` when the result set, row values, or columns are empty.
 */
export function getSingleRow(queryResult: SqliteQueryResult[]): Record<string, unknown> | null {
    const first = queryResult[0]
    if (!first || first.values.length === 0 || first.columns.length === 0) {
        return null
    }
    const row = first.values[0]
    if (!row) {
        return null
    }

    const result = createNullProtoRecord()
    for (let i = 0; i < first.columns.length; i++) {
        const col = first.columns[i]
        if (col && col !== '__proto__' && col !== 'constructor' && col !== 'prototype') {
            result[col] = row[i]
        }
    }
    return result
}

export const IN_PARAM_BUCKETS = [1, 2, 4, 8, 16, 32, 64, 128, 256, 500] as const
export const SCOPED_IN_PARAM_BUCKETS = [1, 2, 4, 8, 16, 32, 64, 128, 256, 480] as const
export const DUAL_IN_PARAM_BUCKETS = [1, 2, 4, 8, 16, 32, 64, 128, 240] as const

const BUCKET_PLACEHOLDERS = new Map<number, string>(
    [...IN_PARAM_BUCKETS, 480, 240].map((size) => [size, Array<string>(size).fill('?').join(',')])
)

export interface BucketedInChunk<T> {
    readonly placeholders: string
    readonly params: T[]
}

/**
 * [INTENT] Splits `ids` into chunks <= max bucket and pads each chunk to the next configured bucket
 * by repeating its last element so SQLite prepared statements reuse at most `buckets.length` SQL shapes.
 */
export function bucketInParams<T>(
    ids: readonly T[],
    buckets: readonly number[] = IN_PARAM_BUCKETS
): BucketedInChunk<T>[] {
    if (ids.length === 0) return []
    const chunks: BucketedInChunk<T>[] = []
    const maxChunk = buckets[buckets.length - 1] ?? 500
    for (let offset = 0; offset < ids.length; offset += maxChunk) {
        const params = ids.slice(offset, offset + maxChunk)
        const padValue = params[params.length - 1]
        if (padValue === undefined) continue
        const targetLen = buckets.find((b) => b >= params.length) ?? maxChunk
        while (params.length < targetLen) {
            params.push(padValue)
        }
        const placeholders =
            BUCKET_PLACEHOLDERS.get(targetLen) ?? Array<string>(targetLen).fill('?').join(',')
        chunks.push({ placeholders, params })
    }
    return chunks
}

/** Join bucketed `IN` fragments. Uses `json_each(?)` above 240 items to preserve the 500-bind budget. */
export function chunkedInPredicate(
    values: readonly string[],
    render: (placeholders: string) => string,
    join: 'AND' | 'OR',
    maxInline = 240
): { sql: string; params: string[] } {
    if (values.length > maxInline) {
        return {
            sql: render('SELECT value FROM json_each(?)'),
            params: [JSON.stringify(values)],
        }
    }
    const parts: string[] = []
    const params: string[] = []
    for (const chunk of bucketInParams(values, DUAL_IN_PARAM_BUCKETS)) {
        parts.push(render(chunk.placeholders))
        params.push(...chunk.params)
    }
    if (parts.length <= 1) return { sql: parts[0] ?? '', params }
    return { sql: `(${parts.join(` ${join} `)})`, params }
}
