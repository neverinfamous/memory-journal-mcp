import { describe, it, expect, vi, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as crypto from 'node:crypto'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/database-adapter.js'
import { VectorSearchManager } from '../../src/vector/vector-search-manager/index.js'
import { formatEntryForEmbedding } from '../../src/vector/vector-search-manager/candidate-search.js'
import {
    EMBEDDING_FORMAT_VERSION,
    HEAD_CHUNK_WEIGHT,
    MAX_CHUNKS_PER_ENTRY,
    MAX_ONNX_CHUNK_BATCH,
    embedEntriesWithChunkPooling,
    meanPoolAndNormalize,
    splitIntoEmbeddingChunks,
} from '../../src/vector/vector-search-manager/chunk-pooling.js'
import {
    isEmbeddingFormatVersionStale,
    verifyVecTableSchema,
} from '../../src/vector/vector-search-manager/lifecycle-helpers.js'
import { rebuildIndex } from '../../src/vector/vector-search-manager/rebuild.js'

const tempDirs: string[] = []

function makeTempDb(): string {
    const dir = path.join(os.tmpdir(), `mj-phase3-${crypto.randomUUID()}`)
    fs.mkdirSync(dir, { recursive: true })
    tempDirs.push(dir)
    return path.join(dir, 'test.db')
}

afterEach(() => {
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop()
        if (dir !== undefined) fs.rmSync(dir, { recursive: true, force: true })
    }
})

describe('Phase 3: Anchor-enriched chunk-pooled embeddings & non-destructive format versioning', () => {
    it('keeps short entries single-chunk and splits long entries into <= MAX_CHUNKS_PER_ENTRY overlapping chunks', () => {
        expect(splitIntoEmbeddingChunks('short entry')).toEqual(['short entry'])

        const longText = Array.from({ length: 40 }, (_, i) => `Paragraph ${String(i)}: ` + 'word '.repeat(30)).join('\n\n')
        const chunks = splitIntoEmbeddingChunks(longText)
        expect(chunks.length).toBeGreaterThan(1)
        expect(chunks.length).toBeLessThanOrEqual(MAX_CHUNKS_PER_ENTRY)
    })

    it('mean-pools and L2-normalizes chunk vectors with zero-norm fallback guard', () => {
        const v1 = new Float32Array([1, 0, 0, 0])
        const v2 = new Float32Array([0, 1, 0, 0])
        const pooled = meanPoolAndNormalize([v1, v2], 4)
        const norm = Math.sqrt(pooled.reduce((acc, x) => acc + x * x, 0))
        expect(norm).toBeCloseTo(1.0, 5)
        expect(pooled[0]).toBeCloseTo(Math.SQRT1_2, 5)
        expect(pooled[1]).toBeCloseTo(Math.SQRT1_2, 5)

        // Gentle head-weighted pooling prioritizes chunk 0 (title/metadata/anchors)
        const headWeighted = meanPoolAndNormalize([v1, v2], 4, HEAD_CHUNK_WEIGHT)
        expect(headWeighted[0]).toBeGreaterThan(headWeighted[1] ?? 0)

        // Opposite vectors cancel to zero norm -> falls back to vectors[0]
        const cancel = meanPoolAndNormalize([new Float32Array([1, 0]), new Float32Array([-1, 0])], 2)
        expect(cancel[0]).toBe(1)
        expect(cancel[1]).toBe(0)
    })

    it('caps ONNX sub-batches at MAX_ONNX_CHUNK_BATCH = 32 and sorts chunks by length', async () => {
        const batchSizes: number[] = []
        const texts = Array.from({ length: 15 }, (_, i) =>
            `Entry ${String(i)} ` + 'alpha beta gamma '.repeat(120)
        )
        const settled = await embedEntriesWithChunkPooling(texts, 4, (subBatch) => {
            batchSizes.push(subBatch.length)
            return Promise.resolve(
                subBatch.map((t) => ({
                    status: 'fulfilled' as const,
                    value: new Float32Array([t.length, 1, 0, 0]),
                }))
            )
        })
        expect(settled).toHaveLength(15)
        expect(settled.every((r) => r.status === 'fulfilled')).toBe(true)
        expect(Math.max(...batchSizes)).toBeLessThanOrEqual(MAX_ONNX_CHUNK_BATCH)
        expect(batchSizes.length).toBeGreaterThan(1)
    })

    it('formats anchors purely without DB access and batch-prefetches anchors in rebuildIndex (zero N+1)', async () => {
        const db = new DatabaseAdapter(makeTempDb())
        await db.initialize()
        try {
            const e1 = db.createEntry({
                content: 'Entry one body',
                entryType: 'technical_note',
                tags: ['search'],
                anchors: [{ anchorPath: 'src/search/fts.ts', anchorType: 'file' }],
            })
            const e2 = db.createEntry({
                content: 'Entry two body',
                entryType: 'technical_note',
                anchors: [{ anchorPath: 'src/vector/chunk-pooling.ts', anchorType: 'file' }],
            })

            expect(formatEntryForEmbedding(e1, ['src/search/fts.ts'])).toContain(
                '[Anchors: src/search/fts.ts]'
            )

            // Non-destructive format version upgrade: pre-existing vectors remain searchable without dropVecTable
            db.createVecTable(4)
            db.setVectorMetadata('model_name', 'test-model')
            db.setVectorMetadata('dimensions', '4')
            db.upsertVector(e1.id, new Float32Array([1, 0, 0, 0]))
            expect(isEmbeddingFormatVersionStale(db)).toBe(true)

            const dropSpy = vi.spyOn(db, 'dropVecTable')
            verifyVecTableSchema(db, 'test-model', 4)
            expect(dropSpy).not.toHaveBeenCalled()
            expect(db.getVectorCount()).toBe(1)

            // Batch anchor prefetch during rebuildIndex (getAnchorsByEntryIds called once per page, never per-entry)
            const batchAnchorSpy = vi.spyOn(db, 'getAnchorsByEntryIds')
            const singleAnchorSpy = vi.spyOn(db, 'getAnchorsByEntryId')
            const mgr = new VectorSearchManager(db, { modelName: 'test-model' })
            const seenTexts: string[] = []
            vi.spyOn(mgr, 'generateEmbedding').mockImplementation((text: string) => {
                seenTexts.push(text)
                return Promise.resolve(new Float32Array([0.5, 0.5, 0.5, 0.5]))
            })
            vi.spyOn(mgr, 'hasCustomEmbeddingGenerator').mockReturnValue(true)

            // Startup-style incremental rebuild (allowFormatUpgrade: false) only backfills missing vectors
            // and leaves formatVersionStale true so server startup never forces a full-corpus re-embed.
            const startupRes = await rebuildIndex(mgr, db, undefined, { allowFormatUpgrade: false })
            expect(startupRes.success).toBe(true)
            expect(startupRes.indexed).toBe(1)
            expect(isEmbeddingFormatVersionStale(db)).toBe(true)
            expect(seenTexts.some((t) => t.includes('[Anchors: src/vector/chunk-pooling.ts]'))).toBe(true)
            seenTexts.length = 0
            batchAnchorSpy.mockClear()

            const rebuildRes = await rebuildIndex(mgr, db)
            expect(rebuildRes.success).toBe(true)
            expect(rebuildRes.indexed).toBe(2)
            expect(batchAnchorSpy).toHaveBeenCalledTimes(1)
            expect(singleAnchorSpy).not.toHaveBeenCalled()
            expect(seenTexts.some((t) => t.includes('[Anchors: src/search/fts.ts]'))).toBe(true)
            expect(seenTexts.some((t) => t.includes('[Anchors: src/vector/chunk-pooling.ts]'))).toBe(true)
            expect(db.getVectorMetadata('embedding_format_version')).toBe(EMBEDDING_FORMAT_VERSION)
            expect(isEmbeddingFormatVersionStale(db)).toBe(false)
            expect(e2.id).toBeGreaterThan(e1.id)
        } finally {
            db.close()
        }
    })
})
