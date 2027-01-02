/**
 * memory-journal-mcp - Code Mode Sandbox Benchmarks
 *
 * [INTENT]: Measures AST validation, code healing, bundle caching, and isolated-vm execution.
 * Run: pnpm run bench
 */

import { test, beforeAll, afterAll } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { ServerRuntime } from '../../src/utils/maintenance-lock.js'
import { validateSandboxCode } from '../../src/codemode/security.js'
import { healCodeModeScript } from '../../src/handlers/tools/codemode/code-healer.js'
import {
    disposeCodemodeResources,
    getOrCreateCodemodeBundle,
} from '../../src/handlers/tools/codemode/singleton-state.js'
import { callTool } from '../../src/handlers/tools/index.js'
import { runWithAuthContext } from '../../src/auth/auth-context.js'
import type { ToolContext } from '../../src/types/index.js'
import { logger, type LogLevel } from '../../src/utils/logger.js'
import { isRecord } from '../../src/utils/type-guards.js'

function parseLogLevel(raw: string | undefined): LogLevel {
    return raw === 'debug' || raw === 'info' || raw === 'warning' || raw === 'error' ? raw : 'info'
}

let db: DatabaseAdapter
const runtime = new ServerRuntime()
const benchId = `${String(process.pid)}-${String(Date.now())}`
const dbPath = path.join(os.tmpdir(), `mj-bench-codemode-${benchId}.db`)
const registry = { 'bench-ws': { path: process.cwd(), project_number: 1 } }
const config = {
    runtime,
    projectRegistry: registry,
    defaultWorkspaceId: 'bench-ws',
    defaultProjectNumber: 1,
    codemodeEnabled: true,
}

let sessionContext: ToolContext
let savedEncKey: string | undefined
let savedDbEncKey: string | undefined
let savedLogLevel: string | undefined

const BENCH_CLAIM_IAT = Math.floor(Date.now() / 1000)
const BENCH_CLAIM_EXP = BENCH_CLAIM_IAT + 3600

const CLEAN_SCRIPT =
    'const res = await mj.core.getRecentEntries({ limit: 5, workspace_id: "bench-ws" }); return res.entries?.length ?? 0;'
const ALIASED_SCRIPT =
    'import { readFileSync } from "node:fs"; const r = await mj.core.getRecentEntries({ limit: 5 }); return r;'
const BENCH_CORPUS_SIZE = 300
const CLEAN_SCRIPTS_CORPUS: readonly string[] = Array.from(
    { length: BENCH_CORPUS_SIZE },
    (_, i) => `${CLEAN_SCRIPT} /* v${String(i)} */`
)
const ALIASED_SCRIPTS_CORPUS: readonly string[] = Array.from(
    { length: BENCH_CORPUS_SIZE },
    (_, i) => `${ALIASED_SCRIPT} /* v${String(i)} */`
)

function removeDbFiles(targetPath: string): void {
    for (const suffix of ['', '-wal', '-shm']) {
        try {
            const p = `${targetPath}${suffix}`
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

    db = new DatabaseAdapter(dbPath)
    await db.initialize()
    db.executeInTransaction(() => {
        for (let i = 0; i < 1000; i++) {
            db.createEntry({
                workspaceId: i % 5 === 0 ? 'bench-ws' : `ws-${i % 5}`,
                projectNumber: (i % 4) + 1,
                content: `Code Mode benchmark entry ${i} analyzing query selectivity and worker RPC overhead`,
                entryType: i % 3 === 0 ? 'project_decision' : 'technical_note',
            })
        }
    })
    // [BOUNDARY]: Reaches into private connection.getNativeDb() to run ANALYZE so sqlite_stat1 reflects seeded data.
    const nativeDb = (
        db as unknown as { connection: { getNativeDb: () => { exec: (sql: string) => void } } }
    ).connection.getNativeDb()
    nativeDb.exec('ANALYZE')
    sessionContext = { db, config }

    const validationProbe = validateSandboxCode(CLEAN_SCRIPT)
    if (!validationProbe.valid) {
        throw new Error(`Benchmark pre-flight failed for validateSandboxCode: ${validationProbe.errors.join(', ')}`)
    }
    const bundleProbe = getOrCreateCodemodeBundle(sessionContext, sessionContext, false)
    if (!bundleProbe.journalApi) {
        throw new Error('Benchmark pre-flight failed for getOrCreateCodemodeBundle')
    }
    const execProbe: unknown = await runWithAuthContext(
        {
            authenticated: true,
            claims: {
                sub: 'bench-preflight-1',
                scopes: ['full'],
                iat: BENCH_CLAIM_IAT,
                exp: BENCH_CLAIM_EXP,
            },
            scopes: ['full'],
        },
        () =>
            callTool(
                'mj_execute_code',
                { code: 'return 1 + 1', workspace_id: 'bench-ws' },
                db,
                undefined,
                undefined,
                config
            )
    )
    if (!isRecord(execProbe) || execProbe['success'] !== true || execProbe['result'] !== 2) {
        throw new Error(`Benchmark pre-flight failed for mj_execute_code: ${JSON.stringify(execProbe)}`)
    }
    // Pre-warm all 4 worker pool slots so the 4x concurrent burst bench measures steady-state RPCs.
    const prewarmBurst = await Promise.all(
        [0, 1, 2, 3].map((slot) =>
            runWithAuthContext(
                {
                    authenticated: true,
                    claims: {
                        sub: `bench-preflight-burst-${String(slot)}`,
                        scopes: ['full'],
                        iat: BENCH_CLAIM_IAT,
                        exp: BENCH_CLAIM_EXP,
                    },
                    scopes: ['full'],
                },
                () =>
                    callTool(
                        'mj_execute_code',
                        { code: CLEAN_SCRIPT, workspace_id: 'bench-ws' },
                        db,
                        undefined,
                        undefined,
                        config
                    )
            )
        )
    )
    for (const res of prewarmBurst) {
        if (!isRecord(res) || res['success'] !== true) {
            throw new Error(`Benchmark pre-flight 4x burst failed: ${JSON.stringify(res)}`)
        }
    }
    const rpcProbe: unknown = await runWithAuthContext(
        {
            authenticated: true,
            claims: {
                sub: 'bench-preflight-2',
                scopes: ['full'],
                iat: BENCH_CLAIM_IAT,
                exp: BENCH_CLAIM_EXP,
            },
            scopes: ['full'],
        },
        () =>
            callTool(
                'mj_execute_code',
                { code: CLEAN_SCRIPT, workspace_id: 'bench-ws' },
                db,
                undefined,
                undefined,
                config
            )
    )
    if (!isRecord(rpcProbe) || rpcProbe['success'] !== true || rpcProbe['result'] !== 5) {
        throw new Error(`Benchmark pre-flight failed for mj_execute_code RPC: ${JSON.stringify(rpcProbe)}`)
    }
    if (healCodeModeScript(ALIASED_SCRIPT) === ALIASED_SCRIPT) {
        throw new Error('Benchmark pre-flight failed: healCodeModeScript did not rewrite ALIASED_SCRIPT')
    }
})

afterAll(() => {
    disposeCodemodeResources()
    ;(db as DatabaseAdapter | undefined)?.close()
    removeDbFiles(dbPath)
    if (savedEncKey !== undefined) process.env['MJ_DB_ENCRYPTION_KEY'] = savedEncKey
    if (savedDbEncKey !== undefined) process.env['DB_ENCRYPTION_KEY'] = savedDbEncKey
    if (savedLogLevel !== undefined) process.env['LOG_LEVEL'] = savedLogLevel
    else delete process.env['LOG_LEVEL']
    logger.setLevel(parseLogLevel(savedLogLevel))
})

// [INVARIANT]: Observable sink prevents V8 dead-code elimination of pure benchmark loops.
let codemodeBenchSink = 0

let validateCursor = 0
test('validateSandboxCode (valid script x200)', async ({ bench }) => {
    const runValidate = validateSandboxCode
    await bench('validateSandboxCode (valid script x200)', () => {
        for (let i = 0; i < 200; i++) {
            const script = CLEAN_SCRIPTS_CORPUS[validateCursor++ % BENCH_CORPUS_SIZE] ?? CLEAN_SCRIPT
            if (runValidate(script).valid) codemodeBenchSink++
        }
    }).run({ time: 100, warmupTime: 100 })
    if (codemodeBenchSink === Number.MIN_SAFE_INTEGER) throw new Error('unreachable')
})

let healNoopCursor = 0
test('healCodeModeScript (fast-path no-op x200)', async ({ bench }) => {
    const runHeal = healCodeModeScript
    await bench('healCodeModeScript (fast-path no-op x200)', () => {
        for (let i = 0; i < 200; i++) {
            const script = CLEAN_SCRIPTS_CORPUS[healNoopCursor++ % BENCH_CORPUS_SIZE] ?? CLEAN_SCRIPT
            codemodeBenchSink += runHeal(script).length
        }
    }).run({ time: 100, warmupTime: 100 })
    if (codemodeBenchSink === Number.MIN_SAFE_INTEGER) throw new Error('unreachable')
})

let healRewriteCursor = 0
test('healCodeModeScript (import rewrite x200)', async ({ bench }) => {
    const runHeal = healCodeModeScript
    await bench('healCodeModeScript (import rewrite x200)', () => {
        for (let i = 0; i < 200; i++) {
            const script = ALIASED_SCRIPTS_CORPUS[healRewriteCursor++ % BENCH_CORPUS_SIZE] ?? ALIASED_SCRIPT
            codemodeBenchSink += runHeal(script).length
        }
    }).run({ time: 100, warmupTime: 100 })
    if (codemodeBenchSink === Number.MIN_SAFE_INTEGER) throw new Error('unreachable')
})

test('getOrCreateCodemodeBundle (warm cache hit x1000)', async ({ bench }) => {
    const getBundle = getOrCreateCodemodeBundle
    await bench('getOrCreateCodemodeBundle (warm cache hit x1000)', () => {
        for (let i = 0; i < 1000; i++) {
            codemodeBenchSink += getBundle(sessionContext, sessionContext, false).apiBindings ? 1 : 0
        }
    }).run({ time: 100, warmupTime: 100 })
    if (codemodeBenchSink === Number.MIN_SAFE_INTEGER) throw new Error('unreachable')
})

const SCALAR_EXEC_ARGS = { code: 'return 1 + 1', workspace_id: 'bench-ws' }
const RPC_EXEC_ARGS = { code: CLEAN_SCRIPT, workspace_id: 'bench-ws' }
const AUTH_RING_SIZE = 64
const AUTH_RING_MASK = AUTH_RING_SIZE - 1
const DEFAULT_BENCH_AUTH = {
    authenticated: true,
    claims: {
        sub: 'bench-client-0',
        scopes: ['full'],
        iat: BENCH_CLAIM_IAT,
        exp: BENCH_CLAIM_EXP,
    },
    scopes: ['full'],
}
const BENCH_AUTH_RING = Array.from({ length: AUTH_RING_SIZE }, (_, idx) => ({
    authenticated: true,
    claims: {
        sub: `bench-client-${String(idx)}`,
        scopes: ['full'],
        iat: BENCH_CLAIM_IAT,
        exp: BENCH_CLAIM_EXP,
    },
    scopes: ['full'],
}))

test('callTool mj_execute_code (warm worker scalar)', async ({ bench }) => {
    let scalarIter = 0
    await bench('callTool mj_execute_code (warm worker scalar)', async () => {
        const auth = BENCH_AUTH_RING[scalarIter++ & AUTH_RING_MASK] ?? DEFAULT_BENCH_AUTH
        const res: unknown = await runWithAuthContext(auth, () =>
            callTool('mj_execute_code', SCALAR_EXEC_ARGS, db, undefined, undefined, config)
        )
        if (!isRecord(res) || res['success'] !== true) {
            throw new Error(`Scalar bench failed: ${JSON.stringify(res)}`)
        }
    }).run({ iterations: 50, warmupIterations: 10, time: 300, warmupTime: 100 })
})

test('callTool mj_execute_code (warm worker RPC)', async ({ bench }) => {
    let rpcIter = 0
    await bench('callTool mj_execute_code (warm worker RPC)', async () => {
        const auth = BENCH_AUTH_RING[rpcIter++ & AUTH_RING_MASK] ?? DEFAULT_BENCH_AUTH
        const res: unknown = await runWithAuthContext(auth, () =>
            callTool('mj_execute_code', RPC_EXEC_ARGS, db, undefined, undefined, config)
        )
        if (!isRecord(res) || res['success'] !== true) {
            throw new Error(`RPC bench failed: ${JSON.stringify(res)}`)
        }
    }).run({ iterations: 50, warmupIterations: 10, time: 300, warmupTime: 100 })
})

test('callTool mj_execute_code (4x concurrent burst)', async ({ bench }) => {
    const burstSlots = [0, 1, 2, 3] as const
    let burstCursor = 0
    await bench('callTool mj_execute_code (4x concurrent burst)', async () => {
        const base = (burstCursor++ * 4) & AUTH_RING_MASK
        const results: unknown[] = await Promise.all(
            burstSlots.map((slot) =>
                runWithAuthContext(BENCH_AUTH_RING[(base + slot) & AUTH_RING_MASK] ?? DEFAULT_BENCH_AUTH, () =>
                    callTool('mj_execute_code', RPC_EXEC_ARGS, db, undefined, undefined, config)
                )
            )
        )
        for (const res of results) {
            if (!isRecord(res) || res['success'] !== true) {
                throw new Error(`Concurrent burst bench failed: ${JSON.stringify(res)}`)
            }
        }
    }).run({ iterations: 30, warmupIterations: 10, time: 300, warmupTime: 100 })
})
