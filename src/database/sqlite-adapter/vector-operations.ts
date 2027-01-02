import { ValidationError } from '../../types/errors.js'
import type { NativeConnectionManager } from './native-connection.js'
import { effectiveWorkspace } from '../workspace-scope.js'
import { isMissingTableError } from './schema-errors.js'
import { bucketInParams, runImmediateWriteTx } from './row-helpers.js'

/** Initial KNN over-fetch factor applied before the workspace filter. */
const VECTOR_KNN_OVERFETCH = 4
/** sqlite-vec rejects k above 4096. */
const VECTOR_KNN_MAX_K = 4096

export class VectorOperations {
    constructor(private connection: NativeConnectionManager) {}

    getVectorMetadata(key: string): string | undefined {
        return this.connection.getVectorMetadata(key)
    }

    setVectorMetadata(key: string, value: string): void {
        this.connection.setVectorMetadata(key, value)
    }

    createVecTable(dimensions: number): void {
        this.connection.createVecTable(dimensions)
    }

    dropVecTable(): void {
        this.connection.dropVecTable()
    }

    upsertVector(entryId: number, embedding: Float32Array): void {
        if (!Number.isSafeInteger(entryId) || entryId <= 0) {
            throw new ValidationError('entryId must be a positive safe integer')
        }
        // [INVARIANT] sqlite-vec vec0 requires BigInt binds and rejects INSERT OR REPLACE/ON CONFLICT; delete+insert inside runImmediateWriteTx is required.
        const bigId = BigInt(entryId)
        const db = this.connection.getNativeDb()
        const deleteStmt = db.prepare('DELETE FROM vec_embeddings WHERE entry_id = ?')
        const insertStmt = db.prepare(
            'INSERT INTO vec_embeddings(entry_id, embedding) VALUES (?, ?)'
        )
        runImmediateWriteTx(db, () => {
            deleteStmt.run(bigId)
            insertStmt.run(bigId, embedding)
        })
    }

    upsertVectors(vectors: { entryId: number; embedding: Float32Array }[]): void {
        if (vectors.length === 0) return
        const deduped = new Map<bigint, Float32Array>()
        for (const vec of vectors) {
            if (!Number.isSafeInteger(vec.entryId) || vec.entryId <= 0) {
                throw new ValidationError('entryId must be a positive safe integer')
            }
            deduped.set(BigInt(vec.entryId), vec.embedding)
        }
        const uniqueIds = Array.from(deduped.keys())
        const db = this.connection.getNativeDb()
        const insertStmt = db.prepare(
            'INSERT INTO vec_embeddings(entry_id, embedding) VALUES (?, ?)'
        )

        runImmediateWriteTx(db, () => {
            for (const { placeholders, params } of bucketInParams(uniqueIds)) {
                db.prepare(`DELETE FROM vec_embeddings WHERE entry_id IN (${placeholders})`).run(
                    ...params
                )
            }
            for (const [bigId, embedding] of deduped) {
                insertStmt.run(bigId, embedding)
            }
        })
    }

    private expandAdaptiveKnnProbe(
        db: ReturnType<NativeConnectionManager['getNativeDb']>,
        runKnn: (kVal: number) => { entry_id: number; distance: number }[],
        initialRows: { entry_id: number; distance: number }[],
        initialK: number,
        limit: number,
        wsScoped: boolean,
        scopeId: string,
        pnScoped: boolean,
        projectNumber: number | undefined
    ): { entry_id: number; distance: number }[] {
        const totalVectors = this.getVectorCount()
        if (totalVectors === 0) return []
        const effectiveMaxK = Math.min(VECTOR_KNN_MAX_K, totalVectors)
        if (initialK >= effectiveMaxK) return initialRows

        const countClauses = ['deleted_at IS NULL']
        const countParams: unknown[] = []
        if (wsScoped) {
            countClauses.push('workspace_id = ?')
            countParams.push(scopeId)
        }
        if (pnScoped) {
            countClauses.push('project_number = ?')
            countParams.push(projectNumber)
        }
        const countRow = db
            .prepare<unknown[], { count: number }>(
                `SELECT COUNT(*) as count FROM memory_journal WHERE ${countClauses.join(' AND ')}`
            )
            .get(...countParams)
        const scopedCount = countRow?.count ?? 0
        const targetRows = Math.min(limit, scopedCount)
        if (targetRows === 0) return []

        let rows = initialRows
        let k = initialK
        while (rows.length < targetRows && k < effectiveMaxK) {
            const proportionalK = Math.ceil(
                targetRows * (totalVectors / Math.max(1, scopedCount)) * 1.5
            )
            k = Math.min(effectiveMaxK, Math.max(k * 4, proportionalK))
            rows = runKnn(k)
        }
        return rows
    }

    searchVectors(
        embedding: Float32Array,
        limit: number,
        workspaceId?: string,
        projectNumber?: number
    ): { entry_id: number; distance: number }[] {
        if (!Number.isSafeInteger(limit) || limit <= 0) {
            return []
        }
        if (
            projectNumber !== undefined &&
            (!Number.isSafeInteger(projectNumber) || projectNumber <= 0)
        ) {
            return []
        }
        const db = this.connection.getNativeDb()
        const scopeId = effectiveWorkspace(workspaceId)
        const wsScoped = scopeId !== '*'
        const pnScoped = projectNumber !== undefined

        const clauses = ['v.embedding MATCH ?', 'v.k = ?', 'mj.deleted_at IS NULL']
        if (wsScoped) clauses.push('mj.workspace_id = ?')
        if (pnScoped) clauses.push('mj.project_number = ?')
        // [INVARIANT]: CROSS JOIN forces sqlite-vec MATCH to drive the join; VECTOR_KNN_OVERFETCH + expandAdaptiveKnnProbe compensate for post-KNN filtering.
        const sql = `SELECT v.entry_id, v.distance
             FROM vec_embeddings v
             CROSS JOIN memory_journal mj ON v.entry_id = mj.id
             WHERE ${clauses.join(' AND ')}
             LIMIT ?`
        const params = (kVal: number): unknown[] => [
            embedding,
            kVal,
            ...(wsScoped ? [scopeId] : []),
            ...(pnScoped ? [projectNumber] : []),
            limit,
        ]
        let runKnn: (kVal: number) => { entry_id: number; distance: number }[]
        let rows: { entry_id: number; distance: number }[]
        const k = Math.min(Math.max(1, limit * VECTOR_KNN_OVERFETCH), VECTOR_KNN_MAX_K)
        try {
            const stmt = db.prepare<unknown[], { entry_id: number; distance: number }>(sql)
            runKnn = (kVal: number): { entry_id: number; distance: number }[] =>
                stmt.all(...params(kVal))
            rows = runKnn(k)
        } catch (error: unknown) {
            if (isMissingTableError(error)) {
                return []
            }
            throw error
        }

        if (rows.length >= limit || k >= VECTOR_KNN_MAX_K) {
            return rows
        }
        return this.expandAdaptiveKnnProbe(
            db, runKnn, rows, k, limit, wsScoped, scopeId, pnScoped, projectNumber
        )
    }

    hasVectors(): boolean {
        try {
            const row = this.connection.getNativeDb().prepare('SELECT 1 FROM vec_embeddings LIMIT 1').get()
            return row !== undefined
        } catch (error) {
            if (isMissingTableError(error)) {
                return false
            }
            throw error
        }
    }

    deleteVectors(entryIds: number[]): number {
        const validIds = entryIds.filter((id) => Number.isSafeInteger(id) && id > 0)
        if (validIds.length === 0) return 0
        const db = this.connection.getNativeDb()
        try {
            return runImmediateWriteTx(db, () => {
                let deleted = 0
                for (const { placeholders, params } of bucketInParams(validIds)) {
                    const bigIds = params.map((id) => BigInt(id))
                    const result = db
                        .prepare(`DELETE FROM vec_embeddings WHERE entry_id IN (${placeholders})`)
                        .run(...bigIds)
                    deleted += result.changes
                }
                return deleted
            })
        } catch (error) {
            if (isMissingTableError(error)) {
                return 0
            }
            throw error
        }
    }

    getVector(entryId: number): Float32Array | null {
        if (!Number.isSafeInteger(entryId) || entryId <= 0) return null
        try {
            const db = this.connection.getNativeDb()
            const row = db
                .prepare<unknown[], { embedding: Buffer }>(
                    'SELECT embedding FROM vec_embeddings WHERE entry_id = ?'
                )
                .get(BigInt(entryId))
            if (!row) return null
            const count = Math.floor(row.embedding.byteLength / Float32Array.BYTES_PER_ELEMENT)
            // [INVARIANT] Unaligned SQLite BLOB `Buffer` views throw `RangeError` in `new Float32Array(...)`, requiring the aligned slice copy fallback.
            if (row.embedding.byteOffset % Float32Array.BYTES_PER_ELEMENT === 0) {
                return new Float32Array(row.embedding.buffer, row.embedding.byteOffset, count)
            }
            const aligned = row.embedding.buffer.slice(
                row.embedding.byteOffset,
                row.embedding.byteOffset + count * Float32Array.BYTES_PER_ELEMENT
            )
            return new Float32Array(aligned)
        } catch (error: unknown) {
            if (isMissingTableError(error)) {
                return null
            }
            throw error
        }
    }

    getExistingVectorIds(entryIds: number[]): Set<number> {
        const existing = new Set<number>()
        const validIds = entryIds.filter((id) => Number.isSafeInteger(id) && id > 0)
        if (validIds.length === 0) return existing
        try {
            const db = this.connection.getNativeDb()
            for (const { placeholders, params } of bucketInParams(validIds)) {
                const bigIds = params.map((id) => BigInt(id))
                const rows = db
                    .prepare<unknown[], { entry_id: number | bigint }>(
                        `SELECT entry_id FROM vec_embeddings WHERE entry_id IN (${placeholders})`
                    )
                    .all(...bigIds)
                for (const row of rows) {
                    existing.add(typeof row.entry_id === 'bigint' ? Number(row.entry_id) : row.entry_id)
                }
            }
            return existing
        } catch (error: unknown) {
            if (isMissingTableError(error)) {
                return existing
            }
            throw error
        }
    }

    deleteVector(entryId: number): boolean {
        if (!Number.isSafeInteger(entryId) || entryId <= 0) return false
        try {
            const result = this.connection
                .getNativeDb()
                .prepare('DELETE FROM vec_embeddings WHERE entry_id = ?')
                .run(BigInt(entryId))
            return result.changes > 0
        } catch (error: unknown) {
            if (isMissingTableError(error)) {
                return false
            }
            throw error
        }
    }

    clearVectors(): void {
        try {
            this.connection.getNativeDb().prepare('DELETE FROM vec_embeddings').run()
        } catch (error: unknown) {
            if (isMissingTableError(error)) {
                return
            }
            throw error
        }
    }

    getVectorCount(): number {
        try {
            const row = this.connection
                .getNativeDb()
                .prepare<unknown[], { count: number }>('SELECT COUNT(*) as count FROM vec_embeddings')
                .get()
            return row?.count ?? 0
        } catch (error: unknown) {
            if (isMissingTableError(error)) {
                return 0
            }
            throw error
        }
    }

    cleanupStaleVectors(): number {
        try {
            const db = this.connection.getNativeDb()
            const result = db
                .prepare(
                    'DELETE FROM vec_embeddings WHERE NOT EXISTS (SELECT 1 FROM memory_journal mj WHERE mj.id = vec_embeddings.entry_id AND mj.deleted_at IS NULL)'
                )
                .run()
            return result.changes
        } catch (error: unknown) {
            if (isMissingTableError(error)) {
                return 0
            }
            throw error
        }
    }
}
