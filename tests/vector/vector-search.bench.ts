/**
 * memory-journal-mcp - Vector Search & Chunk Pooling Benchmarks
 *
 * [INTENT]: Measures VectorSearchManager KNN search, addEntry, and chunk-pooling overhead.
 * Run: pnpm run bench
 */

import { test, beforeAll, afterAll } from 'vitest'
import {
    meanPoolAndNormalize,
    splitIntoEmbeddingChunks,
} from '../../src/vector/vector-search-manager/chunk-pooling.js'
import { VectorSearchManager } from '../../src/vector/vector-search-manager/index.js'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { logger } from '../../src/utils/logger.js'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

let readVm: VectorSearchManager
let writeVm: VectorSearchManager
let readDb: DatabaseAdapter
let writeDb: DatabaseAdapter
const benchId = `${String(process.pid)}-${String(Date.now())}`
const readDbPath = path.join(os.tmpdir(), `mj-bench-vector-read-${benchId}.db`)
const writeDbPath = path.join(os.tmpdir(), `mj-bench-vector-write-${benchId}.db`)

let savedEncKey: string | undefined
let savedDbEncKey: string | undefined
let savedLogLevel: string | undefined

function makeUnitVec(seed: number): Float32Array {
    const vec = new Float32Array(384)
    let sumSq = 0
    for (let i = 0; i < 384; i++) {
        const v = Math.cos((seed + 1) * (i + 1) * 0.13)
        vec[i] = v
        sumSq += v * v
    }
    const norm = Math.sqrt(sumSq)
    for (let i = 0; i < 384; i++) {
        vec[i] = (vec[i] ?? 0) / norm
    }
    return vec
}

function removeDbFiles(dbPath: string): void {
    for (const suffix of ['', '-wal', '-shm']) {
        try {
            const p = `${dbPath}${suffix}`
            if (fs.existsSync(p)) fs.unlinkSync(p)
        } catch {
            // Best-effort temp DB cleanup; Windows may retain transient WAL/SHM locks.
        }
    }
}

beforeAll(async () => {
    // [BOUNDARY]: Clears DB encryption keys and forces LOG_LEVEL=error for unencrypted, low-noise benchmark runs.
    savedEncKey = process.env['MJ_DB_ENCRYPTION_KEY']
    savedDbEncKey = process.env['DB_ENCRYPTION_KEY']
    savedLogLevel = process.env['LOG_LEVEL']
    delete process.env['MJ_DB_ENCRYPTION_KEY']
    delete process.env['DB_ENCRYPTION_KEY']
    process.env['LOG_LEVEL'] = 'error'
    logger.setLevel('error')

    readDb = new DatabaseAdapter(readDbPath)
    writeDb = new DatabaseAdapter(writeDbPath)
    await readDb.initialize()
    await writeDb.initialize()

    const queryVec = makeUnitVec(42)
    // [BOUNDARY]: Stubs ONNX/HuggingFace embedding generation with deterministic unit vectors to isolate sqlite-vec.
    readVm = new VectorSearchManager(readDb)
    readVm.generateEmbedding = () => Promise.resolve(queryVec)
    await readVm.initialize()

    writeVm = new VectorSearchManager(writeDb)
    writeVm.generateEmbedding = () => Promise.resolve(queryVec)
    await writeVm.initialize()

    const readItems: { entryId: number; embedding: Float32Array }[] = []
    const writeItems: { entryId: number; embedding: Float32Array }[] = []
    readDb.executeInTransaction(() => {
        for (let i = 0; i < 1000; i++) {
            const ws = i >= 980 ? 'small-ws' : i >= 800 ? 'bench-ws' : 'default'
            const entry = readDb.createEntry({
                workspaceId: ws,
                projectNumber: 1,
                content: `Vector benchmark entry ${i} content`,
            })
            const vecSeed = i === 900 || i === 990 ? 42 : i
            readItems.push({ entryId: entry.id, embedding: makeUnitVec(vecSeed) })
        }
    })
    readDb.upsertVectors(readItems)

    writeDb.executeInTransaction(() => {
        for (let i = 0; i < 1000; i++) {
            const entry = writeDb.createEntry({
                workspaceId: 'default',
                projectNumber: 1,
                content: `Write vector benchmark entry ${i} content`,
            })
            writeItems.push({ entryId: entry.id, embedding: makeUnitVec(i) })
        }
    })
    writeDb.upsertVectors(writeItems)

    for (const targetDb of [readDb, writeDb]) {
        // [BOUNDARY]: Reaches into private connection.getNativeDb() for ANALYZE and disables WAL autocheckpoint on writeDb.
        const nativeDb = (
            targetDb as unknown as {
                connection: { getNativeDb: () => { exec: (sql: string) => void } }
            }
        ).connection.getNativeDb()
        nativeDb.exec('ANALYZE')
        if (targetDb === writeDb) {
            nativeDb.exec('PRAGMA wal_checkpoint(TRUNCATE)')
            nativeDb.exec('PRAGMA wal_autocheckpoint = 0')
        }
    }

    const probeHits = await readVm.search('Vector benchmark entry 42', 10, 0.1)
    if (probeHits.length === 0) {
        throw new Error('Benchmark pre-flight failed for vector search')
    }
    const scopedHits = await readVm.search('Vector benchmark entry 42', 10, 0.1, 'bench-ws', 1)
    if (scopedHits.length === 0) {
        throw new Error('Benchmark pre-flight failed for scoped vector search')
    }
    await writeVm.addEntry({
        id: 1,
        workspaceId: 'default',
        projectNumber: 1,
        content: 'Pre-flight warm entry 1',
        entryType: 'personal_reflection',
        timestamp: new Date().toISOString(),
        isPersonal: true,
        tags: [],
        significanceType: null,
        autoContext: null,
        deletedAt: null,
        isArchived: false,
        version: 1,
    })
})

afterAll(async () => {
    await (readVm as VectorSearchManager | undefined)?.dispose()
    await (writeVm as VectorSearchManager | undefined)?.dispose()
    ;(readDb as DatabaseAdapter | undefined)?.close()
    ;(writeDb as DatabaseAdapter | undefined)?.close()
    removeDbFiles(readDbPath)
    removeDbFiles(writeDbPath)
    if (savedEncKey !== undefined) process.env['MJ_DB_ENCRYPTION_KEY'] = savedEncKey
    if (savedDbEncKey !== undefined) process.env['DB_ENCRYPTION_KEY'] = savedDbEncKey
    if (savedLogLevel !== undefined) process.env['LOG_LEVEL'] = savedLogLevel
    else delete process.env['LOG_LEVEL']
    logger.setLevel(savedLogLevel === 'debug' || savedLogLevel === 'info' || savedLogLevel === 'warning' || savedLogLevel === 'error' ? savedLogLevel : 'info')
})

// [INVARIANT]: Observable sink prevents V8 dead-code elimination of pure benchmark loops.
let vectorBenchSink = 0
let addCursor = 0

test('search', async ({ bench }) => {
    await bench('search', async () => {
        for (let i = 0; i < 20; i++) {
            const hits = await readVm.search('Vector benchmark entry 42', 10, 0.1)
            if (hits.length === 0) throw new Error('Vector search bench returned 0 hits')
            vectorBenchSink ^= hits.length
        }
    }).run()
    if (vectorBenchSink === Number.MIN_SAFE_INTEGER) throw new Error('unreachable')
})

test('search (scoped workspace + project)', async ({ bench }) => {
    await bench('search (scoped workspace + project)', async () => {
        for (let i = 0; i < 20; i++) {
            const hits = await readVm.search('Vector benchmark entry 42', 10, 0.1, 'bench-ws', 1)
            if (hits.length === 0) throw new Error('Scoped vector search bench returned 0 hits')
            vectorBenchSink ^= hits.length
        }
    }).run()
    if (vectorBenchSink === Number.MIN_SAFE_INTEGER) throw new Error('unreachable')
})

test('search (2% selectivity small-ws proportional KNN jump)', async ({ bench }) => {
    await bench('search (2% selectivity small-ws proportional KNN jump)', async () => {
        for (let i = 0; i < 20; i++) {
            const hits = await readVm.search('Vector benchmark entry 42', 10, 0.1, 'small-ws', 1)
            if (hits.length === 0) throw new Error('Small-ws vector search bench returned 0 hits')
            vectorBenchSink ^= hits.length
        }
    }).run()
    if (vectorBenchSink === Number.MIN_SAFE_INTEGER) throw new Error('unreachable')
})

const PRECOMPUTED_ADD_TS = new Date().toISOString()
const PRECOMPUTED_ADD_ENTRIES = Array.from({ length: 256 }, (_, idx) => {
    const id = ((idx * 37) % 1000) + 1
    return {
        id,
        workspaceId: 'default',
        projectNumber: 1,
        content: `New content for adding id ${String(id)}`,
        entryType: 'personal_reflection' as const,
        timestamp: PRECOMPUTED_ADD_TS,
        isPersonal: true,
        tags: [] as string[],
        significanceType: null,
        autoContext: null,
        deletedAt: null,
        isArchived: false,
        version: 1,
    }
})

test('addEntry', async ({ bench }) => {
    await bench('addEntry', async () => {
        for (let i = 0; i < 20; i++) {
            const entry = PRECOMPUTED_ADD_ENTRIES[addCursor++ & 255]
            if (entry === undefined) continue
            await writeVm.addEntry(entry)
            vectorBenchSink ^= entry.id
        }
    }).run({ iterations: 50, warmupIterations: 10, time: 500, warmupTime: 100 })
    if (vectorBenchSink === Number.MIN_SAFE_INTEGER) throw new Error('unreachable')
})

const LONG_CHUNK_TEXT = Array.from(
    { length: 24 },
    (_, i) => `Sentence ${i} documents chunk pooling, SQLite WAL checkpoints, and anchor paths.`
).join(' ')
const SAMPLE_CHUNK_VECS = [makeUnitVec(1), makeUnitVec(2), makeUnitVec(3), makeUnitVec(4)]

test('splitIntoEmbeddingChunks + meanPoolAndNormalize (chunk pooling)', async ({ bench }) => {
    await bench('splitIntoEmbeddingChunks + meanPoolAndNormalize (chunk pooling)', () => {
        for (let iter = 0; iter < 200; iter++) {
            const chunks = splitIntoEmbeddingChunks(LONG_CHUNK_TEXT)
            if (chunks.length < 2) throw new Error('Expected multi-chunk split')
            vectorBenchSink ^= Math.round((meanPoolAndNormalize(SAMPLE_CHUNK_VECS, 384)[0] ?? 0) * 1000)
        }
    }).run({ time: 100, warmupTime: 20 })
    if (vectorBenchSink === Number.MIN_SAFE_INTEGER) throw new Error('unreachable')
})
