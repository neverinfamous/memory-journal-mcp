/**
 * Code Mode Tool Handler Tests
 *
 * Tests for the mj_execute_code tool handler focusing on:
 * - Tool definition structure (name, schema, annotations)
 * - Security validation rejection (blocked patterns, empty code)
 * - Schema validation (missing params)
 *
 * Note: Actual sandbox code execution is tested via Playwright E2E tests.
 * In the vitest unit test environment, worker_threads can't resolve the
 * compiled worker-script.js (vitest runs TypeScript source directly), and
 * the VM sandbox has async Promise interop issues with vitest's module system.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { getTools, callTool as _callTool } from '../../src/handlers/tools/index.js'
const callTool = (
    name: any,
    params: any,
    db: any,
    vectorManager?: any,
    github?: any,
    config?: any,
    progress?: any,
    teamDb?: any,
    teamVector?: any
) =>
    _callTool(
        name,
        params,
        db,
        vectorManager,
        github,
        config ??
            ({
                runtime: {
                    maintenanceManager: {
                        withActiveJob: (fn: any) => fn(),
                        acquireMaintenanceLock: async () => {},
                        releaseMaintenanceLock: () => {},
                    },
                },
                io: { allowedRoots: [process.cwd()] },
                codemodeEnabled: true,
                codemodeInternalFullAccess: true,
            } as any),
        progress,
        teamDb,
        teamVector
    )
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { getAllToolNames } from '../../src/filtering/tool-filter.js'

describe('mj_execute_code Tool Handler', () => {
    let db: DatabaseAdapter
    const testDbPath = './.test-output/vitest/test-codemode-handler.db'

    beforeAll(async () => {
        db = new DatabaseAdapter(testDbPath)
        await db.initialize()
    })

    afterAll(() => {
        db.close()
        try {
            const fs = require('node:fs')
            if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath)
        } catch {
            // Ignore cleanup errors
        }
    })

    // =========================================================================
    // Tool Definition
    // =========================================================================

    describe('tool definition', () => {
        it('should be included in tool listing', () => {
            const tools = getTools(db, null)
            const names = tools.map((t) => (t as { name: string }).name)
            expect(names).toContain('mj_execute_code')
        })

        it('should have inputSchema (no outputSchema — uses text response path)', () => {
            const tools = getTools(db, null)
            const codeTool = tools.find(
                (t) => (t as { name: string }).name === 'mj_execute_code'
            ) as { inputSchema: object; outputSchema?: object } | undefined
            expect(codeTool?.inputSchema).toBeDefined()
            expect(codeTool?.outputSchema).toBeUndefined()
        })

        it('should have correct description mentioning sandbox and API', () => {
            const tools = getTools(db, null)
            const codeTool = tools.find(
                (t) => (t as { name: string }).name === 'mj_execute_code'
            ) as { description: string } | undefined
            expect(codeTool?.description).toContain('sandbox')
            expect(codeTool?.description).toContain('mj.')
        })

        it('should have annotations with readOnlyHint=false', () => {
            const tools = getTools(db, null)
            const codeTool = tools.find(
                (t) => (t as { name: string }).name === 'mj_execute_code'
            ) as { annotations?: { readOnlyHint?: boolean } } | undefined
            expect(codeTool?.annotations?.readOnlyHint).toBe(false)
        })

        it('should match getAllToolNames() count', () => {
            const tools = getTools(db, null)
            const allNames = getAllToolNames()
            const allNamesSet = new Set(allNames)
            const primaryTools = tools.filter((t) => {
                const name = (t as { name: string }).name
                return allNamesSet.has(name)
            })
            expect(primaryTools.length).toBe(allNames.length)
        })
    })

    // =========================================================================
    // Security Validation (pre-sandbox, synchronous path)
    // =========================================================================

    describe('security validation', () => {
        it('should reject code with require()', async () => {
            const result = (await callTool(
                'mj_execute_code',
                { code: 'return require("fs")' },
                db
            )) as { success: boolean; error: string }

            expect(result.success).toBe(false)
            expect(result.error).toContain('Security validation failed')
        })

        it('should reject code with process access', async () => {
            const result = (await callTool('mj_execute_code', { code: 'process.exit(1)' }, db)) as {
                success: boolean
                error: string
            }

            expect(result.success).toBe(false)
            expect(result.error).toContain('Security validation failed')
        })

        it('should reject code with dynamic import', async () => {
            const result = (await callTool(
                'mj_execute_code',
                { code: 'await import("os")' },
                db
            )) as { success: boolean; error: string }

            expect(result.success).toBe(false)
            expect(result.error).toContain('Security validation failed')
        })

        it('should reject code with eval()', async () => {
            const result = (await callTool(
                'mj_execute_code',
                { code: 'eval("alert(1)")' },
                db
            )) as { success: boolean; error: string }

            expect(result.success).toBe(false)
            expect(result.error).toContain('Security validation failed')
        })

        it('should reject code with Function constructor', async () => {
            const result = (await callTool(
                'mj_execute_code',
                { code: 'new Function ("return 1")' },
                db
            )) as { success: boolean; error: string }

            expect(result.success).toBe(false)
            expect(result.error).toContain('Security validation failed')
        })

        it('should reject code with __proto__ access', async () => {
            const result = (await callTool(
                'mj_execute_code',
                { code: 'const x = {}.__proto__' },
                db
            )) as { success: boolean; error: string }

            expect(result.success).toBe(false)
            expect(result.error).toContain('Security validation failed')
        })

        it('should reject code with child_process', async () => {
            const result = (await callTool(
                'mj_execute_code',
                { code: 'child_process.exec("whoami")' },
                db
            )) as { success: boolean; error: string }

            expect(result.success).toBe(false)
            expect(result.error).toContain('Security validation failed')
        })

        it('should reject code with fs access', async () => {
            const result = (await callTool(
                'mj_execute_code',
                { code: 'fs.writeFileSync("/etc/passwd", "...")' },
                db
            )) as { success: boolean; error: string }

            expect(result.success).toBe(false)
            expect(result.error).toContain('Security validation failed')
        })

        it('should reject bare require("fs"), import("fs"), return import("fs"), and unreturned require("fs").writeFileSync', async () => {
            for (const code of [
                "require('fs')",
                "import('fs')",
                "return import('fs')",
                "require('fs').writeFileSync('/etc/passwd', '...')",
                "import('fs').writeFileSync('/etc/passwd', '...')",
            ]) {
                const result = (await callTool('mj_execute_code', { code }, db)) as {
                    success: boolean
                    code?: string
                    error?: string
                }
                expect(result.success, `Expected rejection for: ${code}`).toBe(false)
                expect(result.code).toBe('SECURITY_VIOLATION')
                expect(result.error).toContain('Security validation failed')
            }
        })

        it('should strip standalone package side-effect imports only when executable code remains', async () => {
            const { rewriteModuleImportsAndExports } = await import(
                '../../src/handlers/tools/codemode/code-healer-rewrites.js'
            )
            const withBody = rewriteModuleImportsAndExports(
                "await import('memory-journal-mcp');\nreturn await mj.core.listTags();"
            )
            expect(withBody).toContain('/* auto-healed dynamic import */')
            expect(withBody).toContain('return await mj.core.listTags();')

            const barePkg = (await callTool(
                'mj_execute_code',
                { code: "import('mcp')" },
                db
            )) as { success: boolean; code?: string; error?: string }
            expect(barePkg.success).toBe(false)
            expect(barePkg.code).toBe('SECURITY_VIOLATION')
        })
    })

    // =========================================================================
    // Schema Validation (pre-sandbox, Zod parse path)
    // =========================================================================

    describe('schema validation', () => {
        it('should auto-heal missing code parameter and return active sandbox status', async () => {
            const result = (await callTool('mj_execute_code', {}, db)) as {
                success: boolean
                result?: { status: string; availableNamespaces: string[] }
                _healing_note?: string
            }

            expect(result.success).toBe(true)
            expect(result.result?.status).toBe('active')
            expect(result._healing_note).toContain('AUTONOMOUS HEALING')
        })

        it('should auto-heal empty string code and return active sandbox status', async () => {
            const result = (await callTool('mj_execute_code', { code: '' }, db)) as {
                success: boolean
                result?: { status: string; availableNamespaces: string[] }
                _healing_note?: string
            }

            expect(result.success).toBe(true)
            expect(result.result?.status).toBe('active')
            expect(result._healing_note).toContain('AUTONOMOUS HEALING')
        })

        it('should accept code via alternative keys (query, content, text, etc.) instead of returning missing code error', async () => {
            // Passing a blocked security pattern via 'query' to test that execution reaches security validation (beyond missing code parameter check)
            const result = (await callTool('mj_execute_code', { query: 'process.exit(1)' }, db)) as {
                success: boolean
                error: string
            }

            expect(result.success).toBe(false)
            expect(result.error).toContain('Security validation failed')
        })

        it('should expose explicit union schema for context and emit autonomous healing when client serializes context as null or [null]', async () => {
            const { ExecuteCodeSchemaMcp } = await import(
                '../../src/handlers/tools/codemode/schemas.js'
            )
            expect(ExecuteCodeSchemaMcp.shape.context.safeParse({ plan: [1, 2] }).success).toBe(true)
            expect(ExecuteCodeSchemaMcp.shape.context.safeParse('{"plan":[1,2]}').success).toBe(true)
            expect(ExecuteCodeSchemaMcp.shape.context.safeParse([1, 2]).success).toBe(true)
            expect(ExecuteCodeSchemaMcp.shape.context.safeParse(null).success).toBe(true)

            const nullRes = (await callTool(
                'mj_execute_code',
                { code: 'for (const item of context.plan) { return item; }', context: null },
                db
            )) as { success: boolean; error?: string }
            expect(nullRes.success).toBe(false)
            expect(nullRes.error).toContain('🛠️ AUTONOMOUS HEALING')
            expect(nullRes.error).toContain('arrived as null')

            const nullArrRes = (await callTool(
                'mj_execute_code',
                { code: 'for (const item of context.plan) { return item; }', context: [null] },
                db
            )) as { success: boolean; error?: string }
            expect(nullArrRes.success).toBe(false)
            expect(nullArrRes.error).toContain('🛠️ AUTONOMOUS HEALING')
            expect(nullArrRes.error).toContain('arrived as [null]')

            const jsonStrRes = (await callTool(
                'mj_execute_code',
                {
                    code: 'return context.plan.map((n) => n * 2);',
                    context: JSON.stringify({ plan: [3, 4] }),
                },
                db
            )) as { success: boolean; result?: number[] }
            expect(jsonStrRes.success).toBe(true)
            expect(jsonStrRes.result).toEqual([6, 8])
        })

        it('should honor ALS requestContext.agentHealing = false when config.agentHealing is unset', async () => {
            const { requestContextStorage } = await import('../../src/utils/request-context.js')
            const { getOrCreateCodemodeBundle } = await import(
                '../../src/handlers/tools/codemode/singleton-state.js'
            )
            const result = await requestContextStorage.run(
                { agentHealing: false, accessLevel: 'admin' },
                async () => {
                    const bundle = getOrCreateCodemodeBundle(
                        {
                            db,
                            vectorManager: null,
                            github: null,
                            config: {
                                codemodeEnabled: true,
                                codemodeInternalFullAccess: true,
                            },
                        },
                        false
                    )
                    const execRes = (await callTool('mj_execute_code', { code: '' }, db)) as {
                        success: boolean
                        error?: string
                    }
                    return { bundleHealing: bundle.healingEnabled, execRes }
                }
            )

            expect(result.bundleHealing).toBe(false)
            expect(result.execRes.success).toBe(false)
        })
    })
})
