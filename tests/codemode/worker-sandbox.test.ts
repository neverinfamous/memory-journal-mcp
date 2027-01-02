import { describe, it, expect, beforeAll } from 'vitest'
import * as esbuild from 'esbuild'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { WorkerSandbox, WorkerSandboxPool } from '../../src/codemode/index.js'
import { formatReadResourceError } from '../../src/codemode/proxy-helpers.js'

const workerScriptSrc = path.join(__dirname, '../../src/codemode/worker-script.ts')
const workerScriptDistJs = path.join(__dirname, '../../dist/worker-script.js')

beforeAll(() => {
    // Compile worker-script.ts to .js specifically for test execution
    // worker_threads cannot run .ts files directly in this vitest setup
    // Uses esbuild's JS API directly (npx esbuild via execSync hangs on Windows)
    if (
        fs.existsSync(workerScriptDistJs) &&
        fs.statSync(workerScriptDistJs).mtimeMs >= fs.statSync(workerScriptSrc).mtimeMs
    ) {
        return
    }
    fs.mkdirSync(path.dirname(workerScriptDistJs), { recursive: true })
    const tmpDistJs = `${workerScriptDistJs}.${String(process.pid)}.tmp.js`
    esbuild.buildSync({
        entryPoints: [workerScriptSrc],
        bundle: true,
        platform: 'node',
        format: 'esm',
        packages: 'external',
        outfile: tmpDistJs,
    })
    try {
        fs.renameSync(tmpDistJs, workerScriptDistJs)
    } catch {
        if (!fs.existsSync(workerScriptDistJs)) {
            fs.copyFileSync(tmpDistJs, workerScriptDistJs)
        }
        fs.rmSync(tmpDistJs, { force: true })
    }
}, 30_000)

describe.concurrent('WorkerSandbox', () => {
    it('should execute basic code successfully', async () => {
        const sandbox = new WorkerSandbox()
        const result = await sandbox.execute('return 42', {})
        expect(result.success).toBe(true)
        expect(result.result).toBe(42)
        expect(result.metrics).toBeDefined()
    })

    it('should call api bindings correctly', async () => {
        const sandbox = new WorkerSandbox()
        const bindings = {
            core: {
                testFunc: async (x: number) => x * 2,
            },
        }
        const code = 'return await mj.core.testFunc(21)'
        const result = await sandbox.execute(code, bindings)
        expect(result.success).toBe(true)
        expect(result.result).toBe(42)
    })

    it('should handle top-level bindings correctly', async () => {
        const sandbox = new WorkerSandbox()
        const bindings = {
            testFunc: async (x: number) => x * 3,
        }
        const code = 'return await mj.testFunc(14)'
        const result = await sandbox.execute(code, bindings)
        expect(result.success).toBe(true)
        expect(result.result).toBe(42)
    })

    it('should support global aliases (_journal, MJ, adapter, Entry, getJournal, services, kernel)', async () => {
        const sandbox = new WorkerSandbox()
        const bindings = {
            core: {
                testFunc: async (x: number) => x * 2,
            },
        }
        const code = `
            const r1 = await _journal.core.testFunc(1);
            const r2 = await MJ.core.testFunc(2);
            const r3 = await adapter.core.testFunc(3);
            const r4 = await Entry.core.testFunc(4);
            const j = await getJournal();
            const r5 = await j.core.testFunc(5);
            const r6 = await services.journal.core.testFunc(6);
            const r7 = await kernel.memory.core.testFunc(7);
            return [r1, r2, r3, r4, r5, r6, r7];
        `
        const result = await sandbox.execute(code, bindings)
        expect(result.success).toBe(true)
        expect(result.result).toEqual([2, 4, 6, 8, 10, 12, 14])
    })

    it('should support mj.projects() as callable function and mj.getJournal("proj")', async () => {
        const sandbox = new WorkerSandbox()
        const bindings = {
            admin: {
                list_projects: async () => ({ success: true, projects: {} }),
            },
            analytics: {
                get_cross_project_insights: async () => ({ success: true, insights: [] }),
            },
            core: {
                create_entry: async (_args: any) => ({ success: true, id: 99 }),
            },
        }
        const code = `
            const p = await mj.projects();
            const j = await mj.getJournal("mysql-mcp");
            const entryRes = await j.addEntry({ content: "test entry" });
            return { p, entryRes };
        `
        const result = await sandbox.execute(code, bindings)
        expect(result.success).toBe(true)
        expect(result.result.p.success).toBe(true)
        expect(result.result.entryRes.id).toBe(99)
    })

    it('should support entries, search, and db shim method calls', async () => {
        const sandbox = new WorkerSandbox()
        const bindings = {
            core: {
                get_recent_entries: async (_args: any) => ({ success: true, entries: [{ id: 1 }] }),
                create_entry: async (_args: any) => ({ success: true, id: 2 }),
            },
            search: {
                search_entries: async (_args: any) => ({ success: true, results: [{ id: 3 }] }),
            },
        }
        const code = `
            const s1 = await mj.entries.search({ query: 'test' });
            const l1 = await mj.entries.listEntries();
            const c1 = await mj.entries.createEntry({ content: 'test' });
            const q1 = await mj.search.query({ query: 'test' });
            const dbRes = await mj.db.all('SELECT * FROM entries');
            return { s1, l1, c1, q1, dbRes };
        `
        const result = await sandbox.execute(code, bindings)
        expect(result.success).toBe(true)
        const res = result.result as any
        expect(res.s1.results[0].id).toBe(3)
        expect(res.l1.entries[0].id).toBe(1)
        expect(res.c1.id).toBe(2)
        expect(res.q1.results[0].id).toBe(3)
        expect(res.dbRes.success).toBe(false)
        expect(res.dbRes.error).toContain('Direct SQLite database access')
    })

    it('should support sqlite.schema.help() and schema introspection shims (agent-issues regression)', async () => {
        const bindings = {
            analytics: {
                get_statistics: async () => ({
                    success: true,
                    totalEntries: 100,
                    databaseSize: '1.2MB',
                }),
            },
            core: {
                create_entry: async () => ({ success: true, id: 1 }),
            },
        }

        // Run all 9 independent schema introspection shims concurrently across separate sandboxes
        const runIsolated = (code: string) => new WorkerSandbox().execute(code, bindings)
        const [r1, r2, r3, r4, r5, r6, r7, r8, r9] = await Promise.all([
            runIsolated('return sqlite.schema.help();'),
            runIsolated('return schema.help();'),
            runIsolated('return mj.schema.help();'),
            runIsolated('return db.schema.help();'),
            runIsolated('return await sqlite.schema();'),
            runIsolated('return await sqlite.schema.listTables();'),
            runIsolated("return await sqlite.schema.describeTable('entries');"),
            runIsolated('return sqlite.help();'),
            runIsolated('return db.help();'),
        ])

        expect(r1.success).toBe(true)
        expect((r1.result as any).group).toBe('schema')
        expect((r1.result as any).tables).toContain('memory_journal')

        expect(r2.success).toBe(true)
        expect((r2.result as any).tables).toContain('memory_journal')

        expect(r3.success).toBe(true)
        expect((r3.result as any).tables).toContain('memory_journal')

        expect(r4.success).toBe(true)
        expect((r4.result as any).tables).toContain('memory_journal')

        expect(r5.success).toBe(true)
        expect((r5.result as any).group).toBe('schema')
        expect((r5.result as any).tables).toContain('memory_journal')

        expect(r6.success).toBe(true)
        expect((r6.result as any).tables).toContain('memory_journal')

        expect(r7.success).toBe(true)
        expect((r7.result as any).tables).toContain('memory_journal')

        expect(r8.success).toBe(true)
        expect(r9.success).toBe(true)
    })

    it('should support MemoryJournal.getInstance() and top-level searchEntries invocation', async () => {
        const sandbox = new WorkerSandbox()
        const bindings = {
            search: {
                search_entries: async (args: any) => ({
                    success: true,
                    entries: [{ id: 42, content: `Found query: ${args?.query}` }],
                }),
            },
        }
        const code = `
            const journalClient = await MemoryJournal.getInstance();
            const searchRes = await journalClient.searchEntries({ query: 'project briefing core-platform' });
            const directSearch = await searchEntries({ query: 'direct search test' });
            return { searchRes, directSearch };
        `
        const result = await sandbox.execute(code, bindings)
        expect(result.success).toBe(true)
        const res = result.result as any
        expect(res.searchRes.entries[0].content).toContain('project briefing core-platform')
        expect(res.directSearch.entries[0].content).toContain('direct search test')
    })

    it('should enforce timeout limiting', async () => {
        // Provide a very short timeout
        const sandbox = new WorkerSandbox({ timeoutMs: 50 })
        const code = `
            while(true) {
                // Infinite loop
            }
        `
        const result = await sandbox.execute(code, {})
        expect(result.success).toBe(false)
        expect(result.error).toMatch(/timed out|timeout|code 1/i)
        sandbox.dispose()
    }, 30000)

    it('terminates async work that outlives the vm timeout', async () => {
        const sandbox = new WorkerSandbox({ timeoutMs: 200 })
        const result = await sandbox.execute('await new Promise(() => {})', {})
        expect(result.success).toBe(false)
        expect(result.error).toMatch(/timed out|timeout|code 1/i)
        sandbox.dispose()
    }, 10000)

    it('should catch synchronous syntax errors or throw', async () => {
        const sandbox = new WorkerSandbox()
        const result = await sandbox.execute('throw new Error("test abort")', {})
        expect(result.success).toBe(false)
        expect(result.error).toContain('test abort')
    })

    it('should handle RPC calls to non-existent groups gracefully', async () => {
        const sandbox = new WorkerSandbox()
        const bindings = {
            core: {
                echo: async (x: string) => x,
            },
        }
        // Non-existent group: the worker proxy doesn't create nested proxies
        // for unknown groups, so accessing mj.nonexistent returns undefined
        const code = `
            const res = await mj.nonexistent.method();
            return res.error;
        `
        const result = await sandbox.execute(code, bindings)
        expect(result.success).toBe(true)
        // The worker proxy now traps unknown groups and rejects gracefully
        expect(String(result.result)).toContain(
            "Group or property 'nonexistent' is not found on 'mj'"
        )
    })

    it('should handle RPC calls to non-existent methods within a valid group', async () => {
        const sandbox = new WorkerSandbox()
        const bindings = {
            core: {
                echo: async (x: string) => x,
            },
        }
        const code = `
            const res = await mj.core.doesNotExist();
            return res.error;
        `
        const result = await sandbox.execute(code, bindings)
        expect(result.success).toBe(true)
        expect(String(result.result)).toContain('is not found in group')
    })

    it('should handle RPC errors thrown by api bindings', async () => {
        const sandbox = new WorkerSandbox()
        const bindings = {
            core: {
                failingMethod: async () => {
                    throw new Error('binding threw')
                },
            },
        }
        const code = `
            const res = await mj.core.failingMethod();
            return res.error;
        `
        const result = await sandbox.execute(code, bindings)
        expect(result.success).toBe(true)
        expect(String(result.result)).toContain('binding threw')
    })

    it('should handle custom timeout parameter', async () => {
        const sandbox = new WorkerSandbox({ timeoutMs: 30000 })
        const result = await sandbox.execute('return "ok"', {}, undefined, 5000)
        expect(result.success).toBe(true)
        expect(result.result).toBe('ok')
    })

    it('should skip non-function and non-object bindings in serialization', async () => {
        const sandbox = new WorkerSandbox()
        const bindings = {
            core: {
                echo: async (x: string) => x,
            },
            // These should be silently skipped (not functions or objects)
            stringVal: 'hello' as unknown,
            numberVal: 42 as unknown,
        }
        const code = 'return await mj.core.echo("test")'
        const result = await sandbox.execute(code, bindings)
        expect(result.success).toBe(true)
        expect(result.result).toBe('test')
    })

    it('should handle unknown RPC method (e.g. method removed after serialization)', async () => {
        const sandbox = new WorkerSandbox()
        const bindings: Record<string, any> = {}

        let accessed = false
        Object.defineProperty(bindings, 'testGroup', {
            get: () => {
                if (!accessed) {
                    accessed = true
                    // Phase 1: Serialization by WorkerSandbox grabs this
                    return { doBad: async () => 'ok' }
                }
                // Phase 2: RPC request processing grabs this
                return {}
            },
            enumerable: true,
        })

        const code = 'const res = await mj.testGroup.doBad(); return res.error;'
        const result = await sandbox.execute(code, bindings)
        expect(result.success).toBe(true)
        expect(String(result.result)).toContain('Unknown method: testGroup.doBad')
    })

    it('should handle top-level unknown RPC method', async () => {
        const sandbox = new WorkerSandbox()
        const bindings: Record<string, any> = {}
        let accessed = false
        Object.defineProperty(bindings, 'topFunc', {
            get: () => {
                if (!accessed) {
                    accessed = true
                    return async () => 'ok'
                }
                return 'not a function'
            },
            enumerable: true,
        })
        const code = 'const res = await mj.topFunc(); return res.error;'
        const result = await sandbox.execute(code, bindings)
        expect(result.success).toBe(true)
        expect(String(result.result)).toContain('Unknown method: _topLevel.topFunc')
    })

    it('should clamp maxResultSize', async () => {
        const oldEnv = process.env['CODE_MODE_MAX_RESULT_SIZE']
        process.env['CODE_MODE_MAX_RESULT_SIZE'] = '9999999999' // Way above 50MB
        const sandbox = new WorkerSandbox()
        const result = await sandbox.execute('return 1', {})
        expect(result.success).toBe(true)

        process.env['CODE_MODE_MAX_RESULT_SIZE'] = 'invalid'
        const result2 = await sandbox.execute('return 1', {})
        expect(result2.success).toBe(true)

        process.env['CODE_MODE_MAX_RESULT_SIZE'] = oldEnv
    })

    it('should reject unauthorized method invocation', async () => {
        const sandbox = new WorkerSandbox()
        const code = 'await new Promise(() => {})'
        // Pass timeout 50ms so it terminates naturally
        const execPromise = sandbox.execute(
            code,
            { group: { allowed: async () => 1 } },
            undefined,
            50
        )

        await new Promise((resolve) => setTimeout(resolve, 10))

        const hostPort = sandbox['currentExecution']!.hostPort as any
        let sentError = false
        hostPort.on('message', (_msg: any) => {
            // Because postMessage sends TO the worker, we can't easily listen to the worker's receive end if it's spinning.
            // But we CAN intercept the hostPort's outgoing message by spying on it.
        })
        const originalPostMessage = hostPort.postMessage.bind(hostPort)
        hostPort.postMessage = (msg: any) => {
            if (msg?.error?.includes('Unauthorized method invocation')) {
                sentError = true
            }
            originalPostMessage(msg)
        }

        // Simulate a malicious worker sending a direct RPC message for a method it doesn't have access to
        hostPort.emit('message', {
            type: 'RPC',
            id: 999,
            group: 'group',
            method: 'unauthorized',
            args: [],
        })

        await execPromise
        expect(sentError).toBe(true)
    }, 15000)

    it('should handle timeout fallback if worker script fails to timeout', async () => {
        const sandbox = new WorkerSandbox()
        const code = 'while(true) {}'
        // We bypass the worker entirely and simulate a hard crash (e.g., OOM or uncatchable timeout)
        // by emitting the 'exit' event directly on the worker instance.
        const execPromise = sandbox.execute(code, {}, undefined, 50000)

        await new Promise((resolve) => setTimeout(resolve, 50))

        // Simulate worker thread crashing with code 1
        sandbox['worker']?.emit('exit', 1)

        const result = await execPromise
        expect(result.success).toBe(false)
        expect(result.error).toContain('Worker exit code')
    }, 15000)

    it('should block outer-realm Function constructor escape via obfuscated property access', async () => {
        const sandbox = new WorkerSandbox()
        try {
            const bindings = {
                core: {
                    testFunc: async () => 'ok',
                },
            }
            // Attempt to reach the outer worker realm's Function/AsyncFunction constructor
            // on both sandbox helpers (sleep) and proxy methods (mj.core.testFunc) using
            // string concatenation to evade static regex checks.
            const escapeCode = `
                const k = ['con', 'structor'].join('');
                const attempts = [];
                for (const fn of [sleep, setTimeout, fetch, mj.core.testFunc, () => {}, async () => {}]) {
                    try {
                        const Ctor = fn[k];
                        const res = Ctor('return typeof process !== "undefined" ? process.pid : "isolated"')();
                        attempts.push({ escaped: true, res });
                    } catch (err) {
                        attempts.push({ escaped: false, error: err.message });
                    }
                }
                return attempts;
            `
            const result = await sandbox.execute(escapeCode, bindings)
            expect(result.success).toBe(true)
            const attempts = result.result as Array<{ escaped: boolean; error?: string }>
            expect(attempts.length).toBe(6)
            for (const attempt of attempts) {
                expect(attempt.escaped).toBe(false)
                expect(attempt.error).toContain('Dynamic code generation is disabled in sandbox')
            }
        } finally {
            sandbox.dispose()
        }
    })

    it('should safely neutralize sandbox process.exit(0) without terminating worker or host process', async () => {
        const sandbox = new WorkerSandbox()
        try {
            const k = "['pr','ocess'].join('')"
            const code = `
                const p = ${k} === 'process' ? process : undefined;
                const exitRes = p.exit(0);
                return { alive: true, exitRes };
            `
            const result = await sandbox.execute(code, {})
            expect(result.success).toBe(true)
            expect(result.result).toEqual({
                alive: true,
                exitRes: {
                    success: false,
                    exited: false,
                    exitCode: 0,
                    error: 'process.exit is disabled in the sandbox',
                    code: 'PERMISSION_DENIED',
                    category: 'permission',
                    recoverable: false,
                },
            })

            // Verify worker is still alive and reusable on a subsequent execution
            const followUp = await sandbox.execute('return 99', {})
            expect(followUp.success).toBe(true)
            expect(followUp.result).toBe(99)
        } finally {
            sandbox.dispose()
        }
    })

    it('should reject prototype-chain RPC abuse (__proto__, constructor, malformed requests)', async () => {
        const sandbox = new WorkerSandbox()
        try {
            const code = 'await new Promise(() => {})'
            const execPromise = sandbox.execute(
                code,
                { core: { allowed: async () => 1 } },
                undefined,
                80
            )

            await new Promise((resolve) => setTimeout(resolve, 15))

            const hostPort = sandbox['currentExecution']!.hostPort as any
            const responses: any[] = []
            const originalPostMessage = hostPort.postMessage.bind(hostPort)
            hostPort.postMessage = (msg: any) => {
                responses.push(msg)
                originalPostMessage(msg)
            }

            // 1. Prototype group lookup (__proto__.toString)
            hostPort.emit('message', {
                id: 1001,
                group: '__proto__',
                method: 'toString',
                args: [],
            })

            // 2. Prototype method lookup (core.toString)
            hostPort.emit('message', {
                id: 1002,
                group: 'core',
                method: 'toString',
                args: [],
            })

            // 3. Constructor group lookup (constructor.name)
            hostPort.emit('message', {
                id: 1003,
                group: 'constructor',
                method: 'bind',
                args: [],
            })

            // 4. Malformed RPC request (non-string group/method)
            hostPort.emit('message', {
                id: 1004,
                group: null,
                method: 123,
                args: 'not-an-array',
            })

            await execPromise

            const r1 = responses.find((r) => r.id === 1001)
            const r2 = responses.find((r) => r.id === 1002)
            const r3 = responses.find((r) => r.id === 1003)
            const r4 = responses.find((r) => r.id === 1004)

            expect(r1?.error).toContain('Unauthorized method invocation: __proto__.toString')
            expect(r2?.error).toContain('Unauthorized method invocation: core.toString')
            expect(r3?.error).toContain('Unauthorized method invocation: constructor.bind')
            expect(r4?.error).toContain('Malformed RPC request')
        } finally {
            sandbox.dispose()
        }
    }, 15000)

    it('should isolate cross-execution state between sequential runs on the same worker', async () => {
        const sandbox = new WorkerSandbox()
        try {
            const run1 = await sandbox.execute(
                `
                try { Object.prototype.polluted = "yes"; } catch (e) {}
                try { Array.prototype.leaked = "yes"; } catch (e) {}
                try { mj.secretProp = "leaked"; } catch (e) {}
                return {
                    pollutedInRun1: ({}).polluted,
                    arrayLeakedInRun1: ([]).leaked,
                    mjMutatedInRun1: mj.secretProp === "leaked"
                };
                `,
                {}
            )
            expect(run1.success).toBe(true)
            expect(run1.result).toEqual({
                pollutedInRun1: undefined,
                arrayLeakedInRun1: undefined,
                mjMutatedInRun1: false,
            })

            const run2 = await sandbox.execute(
                `
                return {
                    polluted: ({}).polluted,
                    arrayLeaked: ([]).leaked,
                    mjMutated: mj.secretProp === "leaked"
                };
                `,
                {}
            )
            expect(run2.success).toBe(true)
            expect(run2.result).toEqual({
                polluted: undefined,
                arrayLeaked: undefined,
                mjMutated: false,
            })
        } finally {
            sandbox.dispose()
        }
    })

    it('should unwrap result proxies in indexOf, includes, and lastIndexOf inside WorkerSandbox', async () => {
        const sandbox = new WorkerSandbox()
        try {
            const alphaEntry = { id: 10, content: 'alpha' }
            const betaEntry = { id: 20, content: 'beta' }
            const bindings = {
                search: {
                    search_entries: async () => ({
                        success: true,
                        entries: [alphaEntry, betaEntry, alphaEntry],
                    }),
                },
            }
            const res = await sandbox.execute(
                `
                const listResult = await mj.search.searchEntries({ query: 'alpha' });
                const first = listResult[0];
                const second = listResult.entries[1];
                return {
                    objIndexOf: listResult.indexOf(first),
                    objIndexOfOffset: listResult.indexOf(first, 1),
                    objIncludes: listResult.includes(first),
                    objLastIndexOf: listResult.lastIndexOf(first),
                    arrIndexOf: listResult.entries.indexOf(second),
                    arrIncludes: listResult.entries.includes(first),
                    arrLastIndexOf: listResult.entries.lastIndexOf(first),
                };
                `,
                bindings
            )
            expect(res.success).toBe(true)
            expect(res.result).toEqual({
                objIndexOf: 0,
                objIndexOfOffset: 2,
                objIncludes: true,
                objLastIndexOf: 2,
                arrIndexOf: 1,
                arrIncludes: true,
                arrLastIndexOf: 2,
            })
        } finally {
            sandbox.dispose()
        }
    })
})
describe('WorkerSandboxPool', () => {
    it('should create and execute using pool', async () => {
        const pool = new WorkerSandboxPool({}, { maxInstances: 2 })
        const result = await pool.execute('return "pooled"', {})
        expect(result.success).toBe(true)
        expect(result.result).toBe('pooled')
        expect(pool.getActiveCount()).toBe(0)
    })

    it('should enforce max instances exhaustion when wait queue saturates', async () => {
        const pool = new WorkerSandboxPool({}, { maxInstances: 1 })
        try {
            // Start one long-running execution and fill the bounded FIFO wait queue (maxInstances * 2 = 2)
            const slowCode = 'await new Promise(r => setTimeout(r, 200)); return 1;'
            const exec1 = pool.execute(slowCode, {})
            const queued1 = pool.execute('return 2', {})
            const queued2 = pool.execute('return 3', {})

            // 4th concurrent call overflows the bounded FIFO queue and fails immediately
            const overflow = await pool.execute('return 4', {})
            expect(overflow.success).toBe(false)
            expect(overflow.error).toContain('Sandbox pool exhausted')

            const [r1, r2, r3] = await Promise.all([exec1, queued1, queued2])
            expect(r1.success).toBe(true)
            expect(r2.success).toBe(true)
            expect(r2.result).toBe(2)
            expect(r3.success).toBe(true)
            expect(r3.result).toBe(3)
            expect(pool.getActiveCount()).toBe(0)
        } finally {
            pool.dispose()
        }
    })

    it('should dispose pool correctly', async () => {
        const pool = new WorkerSandboxPool({}, { maxInstances: 1 })
        await pool.execute('return 1', {})
        expect(pool['pool'].length).toBe(1)
        pool.dispose()
        expect(pool['pool'].length).toBe(0)
    })

    it('should allow non-mutating sort/reverse on API result arrays while still blocking push', async () => {
        const sandbox = new WorkerSandbox()
        try {
            const bindings = {
                core: {
                    list_tags: async () => ({
                        success: true,
                        tags: [
                            { name: 'low', count: 1 },
                            { name: 'top', count: 9 },
                            { name: 'mid', count: 4 },
                        ],
                    }),
                },
            }
            const sortRes = await sandbox.execute(
                `
                const tagList = await mj.core.listTags({});
                const topTags = (tagList.tags || []).sort((a, b) => b.count - a.count).slice(0, 2);
                const reversed = (tagList.tags || []).reverse().map((t) => t.name);
                return { topNames: topTags.map((t) => t.name), reversed, originalFirst: tagList.tags[0].name };
                `,
                bindings
            )
            expect(sortRes.success).toBe(true)
            expect(sortRes.result).toEqual({
                topNames: ['top', 'mid'],
                reversed: ['mid', 'top', 'low'],
                originalFirst: 'low',
            })

            const pushRes = await sandbox.execute(
                `
                const tagList = await mj.core.listTags({});
                tagList.tags.push({ name: 'bad', count: 1 });
                return tagList.tags;
                `,
                bindings
            )
            expect(pushRes.success).toBe(false)
            expect(pushRes.error).toContain("Array mutator method 'push'")
        } finally {
            sandbox.dispose()
        }
    })

    it('includes category and recoverable on worker proxy, nested-exec, and virtual namespace errors', async () => {
        const sandbox = new WorkerSandbox()
        try {
            const res = await sandbox.execute(
                `
                const tagsErr = await mj.tags.list();
                const sysErr = await mj.system.stats();
                const maintErr = await mj.admin.maintenanceUnavailable();
                const nestedEmpty = await mj.executeCode('');
                return { tagsErr, sysErr, maintErr, nestedEmpty };
                `,
                {
                    core: { create_entry: async () => ({ success: true }) },
                    admin: { update_entry: async () => ({ success: true }) },
                }
            )
            expect(res.success).toBe(true)
            const out = res.result as Record<string, Record<string, unknown>>
            expect(out['tagsErr']).toMatchObject({
                success: false,
                code: 'CONFIGURATION_ERROR',
                category: 'configuration',
                recoverable: false,
            })
            expect(out['sysErr']).toMatchObject({
                success: false,
                code: 'CONFIGURATION_ERROR',
                category: 'configuration',
                recoverable: false,
            })
            expect(out['maintErr']).toMatchObject({
                success: false,
                code: 'VALIDATION_ERROR',
                category: 'validation',
                recoverable: false,
            })
            expect(out['nestedEmpty']).toMatchObject({
                success: false,
                code: 'VALIDATION_ERROR',
                category: 'validation',
                recoverable: true,
            })
        } finally {
            sandbox.dispose()
        }
    })

    it('delegates bare readResource("memory://recent") via _topLevel while mj.core.readResource returns URI-aware guidance', async () => {
        const sandbox = new WorkerSandbox()
        try {
            const getRecentEntries = async (): Promise<{
                success: boolean
                entries: { id: number }[]
            }> => ({ success: true, entries: [{ id: 101 }] })
            const bindings = {
                core: {
                    getRecentEntries,
                    readResource: async (uri?: unknown) => ({
                        success: false,
                        error: formatReadResourceError(typeof uri === 'string' ? uri : undefined),
                        code: 'VALIDATION_ERROR',
                        category: 'validation',
                        recoverable: true,
                    }),
                },
                readResource: async (uri?: unknown) => {
                    if (uri === 'memory://recent') {
                        return await getRecentEntries()
                    }
                    return {
                        success: false,
                        error: formatReadResourceError(typeof uri === 'string' ? uri : undefined),
                        code: 'EXECUTION_ERROR',
                        category: 'internal',
                        recoverable: true,
                    }
                },
            }
            const res = await sandbox.execute(
                `
                const bareRecent = await readResource('memory://recent');
                const bareSignificant = await readResource('memory://significant');
                const coreRecent = await mj.core.readResource('memory://recent');
                const coreSignificant = await mj.core.readResource('memory://significant');
                return { bareRecent, bareSignificant, coreRecent, coreSignificant };
                `,
                bindings
            )
            expect(res.success).toBe(true)
            const out = res.result as Record<string, Record<string, unknown>>
            expect(out['bareRecent']).toMatchObject({
                success: true,
                entries: [{ id: 101 }],
            })
            expect(out['bareSignificant']).toMatchObject({
                success: false,
                code: 'EXECUTION_ERROR',
            })
            expect(String(out['bareSignificant']?.['error'])).toContain('mj.search.searchEntries')
            expect(out['coreRecent']).toMatchObject({
                success: false,
                code: 'VALIDATION_ERROR',
            })
            expect(String(out['coreRecent']?.['error'])).toContain(
                'Try: mj.core.getRecentEntries()'
            )
            expect(out['coreSignificant']).toMatchObject({
                success: false,
                code: 'VALIDATION_ERROR',
            })
            expect(String(out['coreSignificant']?.['error'])).toContain('mj.search.searchEntries')
        } finally {
            sandbox.dispose()
        }
    })
})
