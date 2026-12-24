/**
 * memory-journal-mcp - SQLite Adapter Benchmarks
 *
 * [INTENT]: Measures read/search/graph/importance/write operations on DatabaseAdapter.
 * Run: pnpm run bench
 */

import { test, beforeAll, afterAll } from 'vitest'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { logger } from '../../src/utils/logger.js'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

let readDb: DatabaseAdapter
let writeDb: DatabaseAdapter
let updateDb: DatabaseAdapter
const benchId = `${String(process.pid)}-${String(Date.now())}`
const readDbPath = path.join(os.tmpdir(), `mj-bench-adapter-read-${benchId}.db`)
const writeDbPath = path.join(os.tmpdir(), `mj-bench-adapter-write-${benchId}.db`)
const updateDbPath = path.join(os.tmpdir(), `mj-bench-adapter-update-${benchId}.db`)

let savedEncKey: string | undefined
let savedDbEncKey: string | undefined
let savedLogLevel: string | undefined
let batch50Ids: number[] = []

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
    updateDb = new DatabaseAdapter(updateDbPath)
    await readDb.initialize()
    await writeDb.initialize()
    await updateDb.initialize()

    const seedDataset = (targetDb: DatabaseAdapter, withGraph: boolean, splitWs: boolean): void => {
        targetDb.executeInTransaction(() => {
            for (let i = 0; i < 1000; i++) {
                const ws = splitWs && i >= 800 ? 'bench-ws' : 'default'
                const entry = targetDb.createEntry({
                    workspaceId: ws,
                    projectNumber: 1,
                    content: `Initial data entry ${i} for benchmarking read operations. This is some dummy content to make the entry a bit larger. ${((i * 2654435761) >>> 0).toString(36)}`,
                    entryType: i % 2 === 0 ? 'personal_reflection' : 'project_decision',
                    tags: [`tag-${i % 10}`],
                    isPersonal: i % 3 === 0,
                    ...(withGraph
                        ? {
                              anchors: [
                                  { anchorPath: `src/mod-${i % 50}.ts`, anchorType: 'file' },
                                  { anchorPath: `tests/mod-${i % 50}.test.ts`, anchorType: 'file' },
                              ],
                          }
                        : {}),
                })
                if (withGraph && i > 1 && i !== 800 && i !== 801) {
                    targetDb.linkEntries(entry.id, entry.id - 1, 'references', undefined, ws)
                    targetDb.linkEntries(entry.id, entry.id - 2, 'evolves_from', undefined, ws)
                }
            }
        })
    }

    // [BOUNDARY]: Reaches into private connection.getNativeDb() for ANALYZE and disables WAL autocheckpoint on write DBs.
    const runAnalyzeAndDisableAutocheckpoint = (targetDb: DatabaseAdapter, disableAutoCheckpoint: boolean): void => {
        const nativeDb = (
            targetDb as unknown as {
                connection: { getNativeDb: () => { exec: (sql: string) => void } }
            }
        ).connection.getNativeDb()
        nativeDb.exec('ANALYZE')
        if (disableAutoCheckpoint) {
            nativeDb.exec('PRAGMA wal_checkpoint(TRUNCATE)')
            nativeDb.exec('PRAGMA wal_autocheckpoint = 0')
        }
    }

    seedDataset(readDb, true, true)
    seedDataset(writeDb, false, false)
    seedDataset(updateDb, false, false)
    runAnalyzeAndDisableAutocheckpoint(readDb, false)
    runAnalyzeAndDisableAutocheckpoint(writeDb, true)
    runAnalyzeAndDisableAutocheckpoint(updateDb, true)
    batch50Ids = Array.from({ length: 50 }, (_, idx) => idx * 10 + 1)

    if (readDb.getRecentEntries(50).entries.length === 0) {
        throw new Error('Benchmark pre-flight failed for getRecentEntries')
    }
    if (readDb.getRecentEntries(50, undefined, 'timestamp', undefined, false, 'bench-ws', 1).entries.length === 0) {
        throw new Error('Benchmark pre-flight failed for scoped getRecentEntries')
    }
    if (readDb.searchEntries('dummy content', { limit: 20 }).entries.length === 0) {
        throw new Error('Benchmark pre-flight failed for searchEntries')
    }
    if (readDb.searchEntries('chmark', { limit: 20 }).entries.length === 0) {
        throw new Error('Benchmark pre-flight failed for searchEntries (fts_trigram)')
    }
    if (readDb.searchEntries('chmark operat', { limit: 20 }).entries.length === 0) {
        throw new Error('Benchmark pre-flight failed for searchEntries (fts_trigram multi-token)')
    }
    if (
        readDb.searchEntries('dummy nonexistentBenchToken', { limit: 20, sortBy: 'blended' })
            .entries.length === 0
    ) {
        throw new Error('Benchmark pre-flight failed for searchEntries (fts_relaxed + blended)')
    }
    if (
        readDb.searchEntries('', {
            limit: 20,
            anchorPath: 'src/mod-5.ts',
            excludeInvalidatedAnchors: true,
        }).entries.length === 0
    ) {
        throw new Error('Benchmark pre-flight failed for searchEntries (anchor_path)')
    }
    if (readDb.calculateImportance(10) === null) {
        throw new Error('Benchmark pre-flight failed for calculateImportance')
    }
    if (readDb.getEntriesByIds(batch50Ids, 'default').size !== 50) {
        throw new Error('Benchmark pre-flight failed for getEntriesByIds (batch 50)')
    }
    if (readDb.getNeighborSummariesForEntries(batch50Ids.slice(0, 20), { workspaceId: 'default', maxPerEntry: 5 }).size === 0) {
        throw new Error('Benchmark pre-flight failed for getNeighborSummariesForEntries (batch 20)')
    }
    if (updateDb.updateEntry(1, { content: 'Pre-flight update verification' }) === null) {
        throw new Error('Benchmark pre-flight failed for updateEntry')
    }
})

afterAll(() => {
    ;(readDb as DatabaseAdapter | undefined)?.close()
    ;(writeDb as DatabaseAdapter | undefined)?.close()
    ;(updateDb as DatabaseAdapter | undefined)?.close()
    removeDbFiles(readDbPath)
    removeDbFiles(writeDbPath)
    removeDbFiles(updateDbPath)
    if (savedEncKey !== undefined) process.env['MJ_DB_ENCRYPTION_KEY'] = savedEncKey
    if (savedDbEncKey !== undefined) process.env['DB_ENCRYPTION_KEY'] = savedDbEncKey
    if (savedLogLevel !== undefined) process.env['LOG_LEVEL'] = savedLogLevel
    else delete process.env['LOG_LEVEL']
    logger.setLevel(savedLogLevel === 'debug' || savedLogLevel === 'info' || savedLogLevel === 'warning' || savedLogLevel === 'error' ? savedLogLevel : 'info')
})

// [INVARIANT]: Observable sink prevents V8 dead-code elimination of pure benchmark loops.
let benchSink = 0
const PRECOMPUTED_IMPORTANCE_IDS = Array.from({ length: 256 }, (_, idx) => ((idx * 37) % 800) + 1)
const PRECOMPUTED_UPDATE_IDS = Array.from({ length: 256 }, (_, idx) => ((idx * 41) % 1000) + 1)
let importanceCursor = 0
let updateCursor = 0

test('getRecentEntries (limit 50)', async ({ bench }) => {
    await bench('getRecentEntries (limit 50)', () => {
        for (let i = 0; i < 200; i++) {
            const res = readDb.getRecentEntries(50)
            if (res.entries.length === 0) throw new Error('getRecentEntries bench returned 0 rows')
            benchSink ^= res.entries.length
        }
    }).run()
    if (benchSink === Number.MIN_SAFE_INTEGER) throw new Error('unreachable')
})

test('getRecentEntries (scoped workspace + project)', async ({ bench }) => {
    await bench('getRecentEntries (scoped workspace + project)', () => {
        for (let i = 0; i < 200; i++) {
            const res = readDb.getRecentEntries(50, undefined, 'timestamp', undefined, false, 'bench-ws', 1)
            if (res.entries.length === 0) throw new Error('getRecentEntries (scoped) bench returned 0 rows')
            benchSink ^= res.entries.length
        }
    }).run()
    if (benchSink === Number.MIN_SAFE_INTEGER) throw new Error('unreachable')
})

test('getEntriesByIds (batch 50)', async ({ bench }) => {
    await bench('getEntriesByIds (batch 50)', () => {
        for (let i = 0; i < 200; i++) {
            const res = readDb.getEntriesByIds(batch50Ids, 'default')
            if (res.size === 0) throw new Error('getEntriesByIds bench returned 0 rows')
            benchSink ^= res.size
        }
    }).run()
    if (benchSink === Number.MIN_SAFE_INTEGER) throw new Error('unreachable')
})

test('searchEntries (content match)', async ({ bench }) => {
    await bench('searchEntries (content match)', () => {
        for (let i = 0; i < 50; i++) {
            const res = readDb.searchEntries('dummy content', { limit: 20 })
            if (res.entries.length === 0) throw new Error('searchEntries (content) bench returned 0 rows')
            benchSink ^= res.entries.length
        }
    }).run()
    if (benchSink === Number.MIN_SAFE_INTEGER) throw new Error('unreachable')
})

test('searchEntries (fts_trigram substring)', async ({ bench }) => {
    await bench('searchEntries (fts_trigram substring)', () => {
        for (let i = 0; i < 5; i++) {
            const res = readDb.searchEntries('chmark', { limit: 20 })
            if (res.entries.length === 0) throw new Error('searchEntries (trigram) bench returned 0 rows')
            benchSink ^= res.entries.length
        }
    }).run()
    if (benchSink === Number.MIN_SAFE_INTEGER) throw new Error('unreachable')
})

test('searchEntries (fts_trigram multi-token substring)', async ({ bench }) => {
    await bench('searchEntries (fts_trigram multi-token substring)', () => {
        for (let i = 0; i < 5; i++) {
            const res = readDb.searchEntries('chmark operat', { limit: 20 })
            if (res.entries.length === 0) throw new Error('searchEntries (multi-trigram) bench returned 0 rows')
            benchSink ^= res.entries.length
        }
    }).run()
    if (benchSink === Number.MIN_SAFE_INTEGER) throw new Error('unreachable')
})

test('searchEntries (fts_relaxed + blended)', async ({ bench }) => {
    await bench('searchEntries (fts_relaxed + blended)', () => {
        for (let i = 0; i < 5; i++) {
            const res = readDb.searchEntries('dummy nonexistentBenchToken', { limit: 20, sortBy: 'blended' })
            if (res.entries.length === 0) throw new Error('searchEntries (relaxed) bench returned 0 rows')
            benchSink ^= res.entries.length
        }
    }).run()
    if (benchSink === Number.MIN_SAFE_INTEGER) throw new Error('unreachable')
})

test('searchEntries (filter-only anchor_path + excludeInvalidated)', async ({ bench }) => {
    await bench('searchEntries (filter-only anchor_path + excludeInvalidated)', () => {
        for (let i = 0; i < 100; i++) {
            const res = readDb.searchEntries('', {
                limit: 20,
                anchorPath: 'src/mod-5.ts',
                excludeInvalidatedAnchors: true,
            })
            if (res.entries.length === 0) throw new Error('searchEntries (anchor) bench returned 0 rows')
            benchSink ^= res.entries.length
        }
    }).run()
    if (benchSink === Number.MIN_SAFE_INTEGER) throw new Error('unreachable')
})

test('getNeighborSummariesForEntries (batch 20)', async ({ bench }) => {
    const sample20 = batch50Ids.slice(0, 20)
    const neighborOpts = { workspaceId: 'default', maxPerEntry: 5 }
    await bench('getNeighborSummariesForEntries (batch 20)', () => {
        for (let i = 0; i < 200; i++) {
            const size = readDb.getNeighborSummariesForEntries(sample20, neighborOpts).size
            if (size === 0) throw new Error('getNeighborSummariesForEntries returned empty map')
            benchSink ^= size
        }
    }).run({ time: 100, warmupTime: 20 })
    if (benchSink === Number.MIN_SAFE_INTEGER) throw new Error('unreachable')
})

test('calculateImportance', async ({ bench }) => {
    await bench('calculateImportance', () => {
        for (let i = 0; i < 200; i++) {
            const id = PRECOMPUTED_IMPORTANCE_IDS[importanceCursor++ & 255] ?? 1
            const imp = readDb.calculateImportance(id)
            if (imp === null) throw new Error(`Expected importance score for id ${String(id)}`)
            benchSink ^= Math.round(imp.score * 1000)
        }
    }).run()
    if (benchSink === Number.MIN_SAFE_INTEGER) throw new Error('unreachable')
})

const CREATE_PAYLOAD_RING = Array.from({ length: 64 }, (_, i) => ({
    workspaceId: 'default',
    projectNumber: 1,
    content: `Benchmark test entry content that represents a typical journal entry size #${String(i)}.`,
    entryType: 'project_decision' as const,
    tags: ['benchmark', 'test'],
}))
const UPDATE_PAYLOAD_RING = Array.from({ length: 64 }, (_, i) => ({
    content: `Updated benchmark content ${String(i)}`,
}))
let createBenchCursor = 0

test('createEntry', async ({ bench }) => {
    await bench('createEntry', () => {
        for (let i = 0; i < 10; i++) {
            const payload = CREATE_PAYLOAD_RING[createBenchCursor++ & 63]
            if (payload === undefined) continue
            const entry = writeDb.createEntry(payload)
            benchSink ^= entry.id
        }
    }).run({ iterations: 50, warmupIterations: 10, time: 300, warmupTime: 100 })
    if (benchSink === Number.MIN_SAFE_INTEGER) throw new Error('unreachable')
})

test('updateEntry', async ({ bench }) => {
    await bench('updateEntry', () => {
        for (let i = 0; i < 10; i++) {
            const id = PRECOMPUTED_UPDATE_IDS[updateCursor & 255] ?? 1
            const payload = UPDATE_PAYLOAD_RING[updateCursor++ & 63]
            if (payload === undefined) continue
            const updated = updateDb.updateEntry(id, payload)
            if (updated === null) throw new Error(`updateEntry bench returned null for id ${String(id)}`)
            benchSink ^= updated.version ?? 1
        }
    }).run({ iterations: 50, warmupIterations: 10, time: 300, warmupTime: 100 })
    if (benchSink === Number.MIN_SAFE_INTEGER) throw new Error('unreachable')
})
