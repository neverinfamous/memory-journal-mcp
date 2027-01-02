/**
 * memory-journal-mcp - MCP Server Tool Dispatch Benchmarks
 *
 * [INTENT]: Measures getTools() filtering and callTool() read/search/burst/write overhead.
 * Run: pnpm run bench
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { test, beforeAll, afterAll } from 'vitest'
import { getTools, callTool } from '../../src/handlers/tools/index.js'
import { parseToolFilter } from '../../src/filtering/tool-filter.js'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { ServerRuntime } from '../../src/utils/maintenance-lock.js'
import { logger, type LogLevel } from '../../src/utils/logger.js'
import { isRecord } from '../../src/utils/type-guards.js'

function parseLogLevel(raw: string | undefined): LogLevel {
    return raw === 'debug' || raw === 'info' || raw === 'warning' || raw === 'error' ? raw : 'info'
}

let readDb: DatabaseAdapter
let writeDb: DatabaseAdapter
const readRuntime = new ServerRuntime()
const writeRuntime = new ServerRuntime()
const registry = { 'bench-ws': { path: process.cwd(), project_number: 1 } }
const filteredToolFilter = parseToolFilter('-team,-github')
const BENCH_SEARCH_TERMS = [
    'benchmark',
    'sqlite',
    'codemode',
    'vector',
    'briefing',
    'staleness',
    'migration',
    'telemetry',
] as const
const readConfig = {
    runtime: readRuntime,
    projectRegistry: registry,
    defaultWorkspaceId: 'bench-ws',
    defaultProjectNumber: 1,
}
const writeConfig = {
    runtime: writeRuntime,
    projectRegistry: registry,
    defaultWorkspaceId: 'bench-ws',
    defaultProjectNumber: 1,
}
const benchId = `${String(process.pid)}-${String(Date.now())}`
const readDbPath = path.join(os.tmpdir(), `mj-bench-server-read-${benchId}.db`)
const writeDbPath = path.join(os.tmpdir(), `mj-bench-server-write-${benchId}.db`)

let savedEncKey: string | undefined
let savedDbEncKey: string | undefined
let savedLogLevel: string | undefined
// [BOUNDARY]: No-op MCP server notification stub to measure progressToken dispatch overhead without transport I/O.
const mockProgressContext: Parameters<typeof callTool>[6] = {
    server: { notification: async () => {} } as unknown as NonNullable<
        NonNullable<Parameters<typeof callTool>[6]>['server']
    >,
    progressToken: 'bench-tok',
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

function seedBenchDb(db: DatabaseAdapter): void {
    db.executeInTransaction(() => {
        for (let i = 0; i < 1000; i++) {
            const ws = i >= 800 ? 'default' : 'bench-ws'
            const term = BENCH_SEARCH_TERMS[i % BENCH_SEARCH_TERMS.length] ?? 'benchmark'
            const created = db.createEntry({
                workspaceId: ws,
                projectNumber: 1,
                content: `Server benchmark ${term} tool entry ${i} ${((i * 2654435761) >>> 0).toString(36)}`,
                entryType: 'project_decision',
                tags: [`tag-${i % 10}`, term],
                anchors: [{ anchorPath: `src/bench-${i % 40}.ts`, anchorType: 'file' }],
            })
            if (i > 0 && i !== 800) {
                db.linkEntries(created.id, created.id - 1, 'references', undefined, ws)
            }
        }
    })
    // [BOUNDARY]: Reaches into private connection.getNativeDb() for ANALYZE and disables WAL autocheckpoint.
    const nativeDb = (
        db as unknown as {
            connection: { getNativeDb: () => { exec: (sql: string) => void } }
        }
    ).connection.getNativeDb()
    nativeDb.exec('ANALYZE')
    nativeDb.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    nativeDb.exec('PRAGMA wal_autocheckpoint = 0')
}

function checkpointWal(db: DatabaseAdapter): void {
    // [BOUNDARY]: Reaches into private connection.getNativeDb() for ANALYZE and disables WAL autocheckpoint.
    const nativeDb = (
        db as unknown as {
            connection: { getNativeDb: () => { exec: (sql: string) => void } }
        }
    ).connection.getNativeDb()
    nativeDb.exec('PRAGMA wal_checkpoint(TRUNCATE)')
}

async function runServerBenchPreflight(): Promise<void> {
    const probeRecent: unknown = await callTool(
        'get_recent_entries',
        { workspace_id: 'bench-ws', limit: 50 },
        readDb,
        undefined,
        undefined,
        readConfig
    )
    if (!isRecord(probeRecent) || probeRecent['success'] === false || !Array.isArray(probeRecent['entries']) || probeRecent['entries'].length === 0) {
        throw new Error(`Benchmark pre-flight failed for get_recent_entries: ${JSON.stringify(probeRecent)}`)
    }

    const probeSearch: unknown = await callTool(
        'search_entries',
        { workspace_id: 'bench-ws', query: 'benchmark', limit: 20 },
        readDb,
        undefined,
        undefined,
        readConfig
    )
    if (!isRecord(probeSearch) || probeSearch['success'] === false || !Array.isArray(probeSearch['entries']) || probeSearch['entries'].length === 0) {
        throw new Error(`Benchmark pre-flight failed for search_entries: ${JSON.stringify(probeSearch)}`)
    }

    const probeCreate: unknown = await callTool(
        'create_entry',
        {
            workspace_id: 'bench-ws',
            project_number: 1,
            content: '## Summary\nBench creation pre-flight entry text over a tool call',
            entry_type: 'technical_note',
            impact_score: 0.5,
            trust_score: 0.9,
            validation_status: 'passed',
        },
        writeDb,
        undefined,
        undefined,
        writeConfig
    )
    if (!isRecord(probeCreate) || probeCreate['success'] !== true) {
        throw new Error(`Benchmark pre-flight failed for create_entry: ${JSON.stringify(probeCreate)}`)
    }

    const probeBatch: unknown = await callTool(
        'batch_create_entries',
        {
            workspace_id: 'bench-ws',
            project_number: 1,
            entries: [
                {
                    content: 'Bench batch pre-flight entry 1',
                    entry_type: 'technical_note',
                    impact_score: 0.4,
                    trust_score: 0.9,
                    validation_status: 'passed',
                },
                {
                    content: 'Bench batch pre-flight entry 2',
                    entry_type: 'technical_note',
                    impact_score: 0.4,
                    trust_score: 0.9,
                    validation_status: 'passed',
                },
            ],
        },
        writeDb,
        undefined,
        undefined,
        writeConfig
    )
    if (!isRecord(probeBatch) || probeBatch['success'] !== true || typeof probeBatch['count'] !== 'number' || probeBatch['count'] < 2) {
        throw new Error(`Benchmark pre-flight failed for batch_create_entries: ${JSON.stringify(probeBatch)}`)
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

    seedBenchDb(readDb)
    seedBenchDb(writeDb)
    await runServerBenchPreflight()
})

afterAll(() => {
    ;(readDb as DatabaseAdapter | undefined)?.close()
    ;(writeDb as DatabaseAdapter | undefined)?.close()
    removeDbFiles(readDbPath)
    removeDbFiles(writeDbPath)
    if (savedEncKey !== undefined) process.env['MJ_DB_ENCRYPTION_KEY'] = savedEncKey
    if (savedDbEncKey !== undefined) process.env['DB_ENCRYPTION_KEY'] = savedDbEncKey
    if (savedLogLevel !== undefined) process.env['LOG_LEVEL'] = savedLogLevel
    else delete process.env['LOG_LEVEL']
    logger.setLevel(parseLogLevel(savedLogLevel))
})

// [INVARIANT]: Observable sink prevents V8 dead-code elimination of pure benchmark loops.
let benchSink = 0

test('getTools', async ({ bench }) => {
    const getToolsFn = getTools
    await bench('getTools', () => {
        for (let i = 0; i < 200; i++) {
            benchSink ^= getToolsFn(readDb, null, undefined, undefined, readConfig).length
        }
    }).run()
    if (benchSink === Number.MIN_SAFE_INTEGER) throw new Error('unreachable')
})

test('getTools (filtered -team,-github)', async ({ bench }) => {
    const getToolsFn = getTools
    await bench('getTools (filtered -team,-github)', () => {
        for (let i = 0; i < 200; i++) {
            benchSink ^= getToolsFn(readDb, filteredToolFilter, undefined, undefined, readConfig).length
        }
    }).run()
    if (benchSink === Number.MIN_SAFE_INTEGER) throw new Error('unreachable')
})

const RECENT_ARGS = { workspace_id: 'bench-ws', limit: 50 }

test('callTool get_recent_entries', async ({ bench }) => {
    await bench('callTool get_recent_entries (x10)', async () => {
        for (let i = 0; i < 10; i++) {
            const res: unknown = await callTool(
                'get_recent_entries',
                RECENT_ARGS,
                readDb,
                undefined,
                undefined,
                readConfig
            )
            if (!isRecord(res) || res['success'] === false || !Array.isArray(res['entries']) || res['entries'].length === 0) {
                throw new Error(`get_recent_entries bench failed: ${JSON.stringify(res)}`)
            }
        }
    }).run()
})

test('callTool get_recent_entries (with progressToken)', async ({ bench }) => {
    await bench('callTool get_recent_entries (with progressToken x10)', async () => {
        for (let i = 0; i < 10; i++) {
            const res: unknown = await callTool(
                'get_recent_entries',
                RECENT_ARGS,
                readDb,
                undefined,
                undefined,
                readConfig,
                mockProgressContext
            )
            if (!isRecord(res) || res['success'] === false || !Array.isArray(res['entries']) || res['entries'].length === 0) {
                throw new Error(`get_recent_entries (progressToken) bench failed: ${JSON.stringify(res)}`)
            }
        }
    }).run()
})

let searchTermCursor = 0
test('callTool search_entries', async ({ bench }) => {
    await bench('callTool search_entries (x10)', async () => {
        for (let i = 0; i < 10; i++) {
            const query = BENCH_SEARCH_TERMS[searchTermCursor++ % BENCH_SEARCH_TERMS.length] ?? 'benchmark'
            const res: unknown = await callTool(
                'search_entries',
                { workspace_id: 'bench-ws', query, limit: 20 },
                readDb,
                undefined,
                undefined,
                readConfig
            )
            if (!isRecord(res) || res['success'] === false || !Array.isArray(res['entries']) || res['entries'].length === 0) {
                throw new Error(`search_entries bench failed: ${JSON.stringify(res)}`)
            }
        }
    }).run()
})

const BURST_ARGS = { workspace_id: 'bench-ws', limit: 20 }
const BURST_SLOTS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9] as const

test('callTool concurrent burst (10x read)', async ({ bench }) => {
    await bench('callTool concurrent burst (10x read)', async () => {
        const results: unknown[] = await Promise.all(
            BURST_SLOTS.map(() => callTool('get_recent_entries', BURST_ARGS, readDb, undefined, undefined, readConfig))
        )
        for (const res of results) {
            if (!isRecord(res) || res['success'] === false || !Array.isArray(res['entries']) || res['entries'].length === 0) {
                throw new Error(`concurrent burst bench failed: ${JSON.stringify(res)}`)
            }
        }
    }).run({ time: 100, warmupTime: 20 })
})

const CREATE_ENTRY_CONTENTS = Array.from(
    { length: 128 },
    (_, i) => `## Summary\nBench creation entry ${String(i)} token ${((i * 2654435761) >>> 0).toString(36)}`
)
let createEntryCursor = 0

test('callTool create_entry', async ({ bench }) => {
    checkpointWal(writeDb)
    await bench('callTool create_entry', async () => {
        const res: unknown = await callTool(
            'create_entry',
            {
                workspace_id: 'bench-ws',
                project_number: 1,
                content: CREATE_ENTRY_CONTENTS[createEntryCursor++ & 127] ?? '## Summary\nBench entry',
                entry_type: 'technical_note',
                impact_score: 0.5,
                trust_score: 0.9,
                validation_status: 'passed',
            },
            writeDb,
            undefined,
            undefined,
            writeConfig
        )
        if (!isRecord(res) || res['success'] !== true) {
            throw new Error(`create_entry bench failed: ${JSON.stringify(res)}`)
        }
    }).run({ iterations: 120, warmupIterations: 20, time: 300, warmupTime: 100 })
})

test('callTool batch_create_entries (5 entries)', async ({ bench }) => {
    checkpointWal(writeDb)
    // Rotate anchor paths across a fixed ring so entry_anchors cardinality stays bounded across iterations.
    const batchAnchorRing = Array.from({ length: 32 }, (_, slot) =>
        Array.from({ length: 5 }, (_, idx) => ({
            content: `Batch bench entry ${String(idx)} with tags`,
            entry_type: 'technical_note',
            tags: [`batch-${String(idx)}`],
            auto_link: idx > 0,
            ...(idx === 1
                ? { anchors: [{ anchor_path: `src/bench-mod-${String(slot)}.ts`, anchor_type: 'file' }] }
                : {}),
        }))
    )
    let batchCursor = 0
    await bench('callTool batch_create_entries (5 entries)', async () => {
        const res: unknown = await callTool(
            'batch_create_entries',
            {
                workspace_id: 'bench-ws',
                project_number: 1,
                entries: batchAnchorRing[batchCursor++ & 31] ?? batchAnchorRing[0],
                auto_index: false,
            },
            writeDb,
            undefined,
            undefined,
            writeConfig
        )
        if (!isRecord(res) || res['success'] !== true) {
            throw new Error(`batch_create_entries bench failed: ${JSON.stringify(res)}`)
        }
    }).run({ iterations: 60, warmupIterations: 10, time: 300, warmupTime: 100 })
})
