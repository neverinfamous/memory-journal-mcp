import { describe, it, expect, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as crypto from 'node:crypto'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { transformOutsideCodeFences } from '../../src/markdown/converters/utils.js'
import { buildApiProxy } from '../../src/codemode/worker-api-proxy.js'
import { buildSandboxGlobals } from '../../src/codemode/worker/sandbox-globals.js'
import { applyArgInterceptions } from '../../src/codemode/param-normalizer.js'
import { applyBatchAndMutationInterceptions } from '../../src/codemode/normalizers/batch-mutation-interceptions.js'
import { applyGithubAndBackupInterceptions } from '../../src/codemode/normalizers/github-and-backup-interceptions.js'
import { validateSandboxCode } from '../../src/codemode/security.js'
import { DEFAULT_SECURITY_CONFIG } from '../../src/codemode/types.js'
import { isFilterEffectivelyReadOnly, parseToolFilter } from '../../src/filtering/tool-filter.js'
import { applyReloadedBriefingScope } from '../../src/utils/config-manager-reload.js'
import { requestContextStorage, type RequestContext } from '../../src/utils/request-context.js'
import { clearActiveSessionProject } from '../../src/utils/workspace-resolver-session.js'
import { callTool } from '../../src/handlers/tools/index.js'
import { ServerRuntime } from '../../src/utils/maintenance-lock.js'
import { AUDIT_PROMPT_REVISION } from '../../src/handlers/prompts/adversarial-audit-factory.js'
import { getPerformanceAuditPromptDefinition } from '../../src/handlers/prompts/adversarial-performance.js'
import type { BriefingConfig } from '../../src/handlers/resources/shared.js'

function removeTempDb(dbPath: string): void {
    for (const suffix of ['', '-wal', '-shm']) {
        try {
            fs.rmSync(`${dbPath}${suffix}`, { force: true })
        } catch {
            // ignore cleanup errors
        }
    }
}

describe('Pass 104 Adversarial Performance Remediations', () => {
    it('M1: buildApiProxy and sandbox-globals resolve _topLevel methods lazily while preserving virtual overrides and keys', async () => {
        const rpcCall = vi.fn(async (group: string, method: string, args: unknown[]) => ({
            success: true,
            group,
            method,
            args,
        }))
        const methods = {
            core: ['create_entry', 'get_recent_entries'],
            _topLevel: ['createEntry', 'schema', 'customTopAlias'],
        }
        const mj = buildApiProxy(rpcCall, methods, {
            _topLevel: { createEntry: '(params) => Promise<Result>' },
        })

        // Virtual namespace overrides colliding _topLevel key `schema`
        expect(typeof mj['schema']).toBe('function')
        expect('customTopAlias' in mj).toBe(true)
        expect(Object.keys(mj)).toContain('customTopAlias')
        expect(typeof Object.getOwnPropertyDescriptor(mj, 'customTopAlias')?.get).toBe('function')
        expect(() => Object.freeze(mj)).not.toThrow()

        const sandbox = buildSandboxGlobals({
            mjApi: mj,
            shimMj: mj,
            safeFsShim: {} as never,
            frozenContext: {},
            executeCodeFn: async () => undefined,
            updateMemoryFn: () => undefined,
        })
        const desc = Object.getOwnPropertyDescriptor(sandbox, 'customTopAlias')
        expect(typeof desc?.get).toBe('function')
        expect(typeof sandbox['schema']).toBe('function')
        expect(Object.getOwnPropertyDescriptor(sandbox, 'schema')?.get).toBeUndefined()

        const fn = sandbox['customTopAlias'] as (...args: unknown[]) => Promise<unknown>
        expect(typeof fn).toBe('function')
        await fn({ ok: true })
        expect(rpcCall).toHaveBeenCalledWith('_topLevel', 'customTopAlias', [{ ok: true }])
    })

    it('L1 & L2: crud-write short-circuits undefined timestamp and transformOutsideCodeFences fast-paths fence-free prose', async () => {
        const tmpDb = path.join(os.tmpdir(), `mj-pass104-ts-${crypto.randomUUID()}.db`)
        const db = new DatabaseAdapter(tmpDb, { projectRegistry: {} })
        try {
            await db.initialize()
            const created = db.createEntry({
                content: 'Default timestamp fast path entry',
                workspaceId: 'ws-p104',
                projectNumber: 5,
            })
            expect(new Date(created.timestamp).toISOString()).toBe(created.timestamp)

            // L9: get_statistics clean params and hint remapping
            const toolConfig = { runtime: new ServerRuntime() }
            const cleanStats = (await callTool(
                'get_statistics',
                { workspace_id: 'ws-p104' },
                db,
                undefined,
                undefined,
                toolConfig
            )) as {
                success?: boolean
            }
            expect(cleanStats.success).toBe(true)
            const hintStats = (await callTool(
                'get_statistics',
                { workspace_id: 'ws-p104', timeframe: 'day' },
                db,
                undefined,
                undefined,
                toolConfig
            )) as { success?: boolean }
            expect(hintStats.success).toBe(true)
        } finally {
            db.close()
            removeTempDb(tmpDb)
        }

        const prose = 'Hello\r\nworld\r\nline3'
        expect(transformOutsideCodeFences(prose, (s) => s.toUpperCase())).toBe('HELLO\nWORLD\nLINE3')
    })

    it('L3: normalizers preserve caller objects on entry and reuse alreadyCloned objects in leaf helpers', () => {
        const original = { content: 'hello', q: undefined }
        const topRes = applyArgInterceptions('create_entry', [original])
        expect('error' in topRes).toBe(false)
        if (!('error' in topRes)) {
            expect(topRes.args[0]).not.toBe(original)
        }

        const clonedUpdate = { entry_id: 1, version: 2, content: 'updated' }
        const batchRes = applyBatchAndMutationInterceptions('update_entry', [clonedUpdate], true)
        expect('error' in batchRes).toBe(false)
        if (!('error' in batchRes)) {
            expect(batchRes.args[0]).toBe(clonedUpdate)
            expect(clonedUpdate['expected_version' as keyof typeof clonedUpdate]).toBe(2)
        }

        const clonedGh = { repo_name: 'memory-journal-mcp', state: 'open' }
        const ghRes = applyGithubAndBackupInterceptions('get_github_issues', [clonedGh], true)
        expect('error' in ghRes).toBe(false)
        if (!('error' in ghRes)) {
            expect(ghRes.args[0]).toBe(clonedGh)
            expect((ghRes.args[0] as Record<string, unknown>)['repo']).toBe('memory-journal-mcp')
        }
    })

    it('L4: DEFAULT_BLOCKED_FAST_RE covers every DEFAULT_SECURITY_CONFIG.blockedPatterns rule and fast-paths clean code', () => {
        const clean = validateSandboxCode('const x = await mj.core.getRecentEntries({ limit: 5 }); return x;')
        expect(clean.valid).toBe(true)

        const samples = [
            'require("fs")',
            'import("node:fs")',
            'import x from "fs"',
            'import { a } from "x"',
            'process.exit(1)',
            'global.foo = 1',
            'globalThis.foo = 1',
            'eval("1+1")',
            'Function("return 1")()',
            'obj.__proto__ = {}',
            'x.constructor.constructor("return 1")',
            'x["CONSTRUCTOR"]',
            'Object.getPrototypeOf(x)',
            'defineProperty(x, "a", {})',
            'Reflect.get(x, "a")',
            'symbol.for("a")',
            'new proxy({}, {})',
            'with (x) {}',
            'const cp = child_process',
            'fs.readFileSync("/etc/passwd")',
            'net.connect(80)',
            'http.get("http://x")',
            'https.get("https://x")',
        ]
        expect(samples.length).toBe(DEFAULT_SECURITY_CONFIG.blockedPatterns.length)
        for (let i = 0; i < samples.length; i++) {
            const sample = samples[i]!
            expect(DEFAULT_SECURITY_CONFIG.blockedPatterns[i]!.test(sample)).toBe(true)
            const res = validateSandboxCode(sample)
            expect(res.valid).toBe(false)
        }
    })

    it('L5, L6 & L7: tool filter readonly check, BriefingConfig reload, and RequestContext clear avoid allocations and delete', () => {
        expect(isFilterEffectivelyReadOnly(parseToolFilter('readonly'))).toBe(true)
        expect(isFilterEffectivelyReadOnly(parseToolFilter('readonly,+create_entry'))).toBe(false)
        expect(isFilterEffectivelyReadOnly(parseToolFilter('core,-write'))).toBe(true)
        expect(isFilterEffectivelyReadOnly(parseToolFilter('codemode'))).toBe(false)

        const bc = {
            commitCount: 3,
            entryCount: 3,
            includeTeam: false,
            issueCount: 0,
            prCount: 0,
            prStatusBreakdown: false,
            workflowCount: 0,
            workflowStatusBreakdown: false,
            copilotReviews: false,
            defaultWorkspaceId: 'old-ws',
            defaultProjectNumber: 5,
        } as BriefingConfig
        const reloadRes = applyReloadedBriefingScope({}, bc, {})
        expect(reloadRes.changed).toBe(true)
        expect('defaultWorkspaceId' in bc).toBe(true)
        expect(bc.defaultWorkspaceId).toBeUndefined()
        expect('defaultProjectNumber' in bc).toBe(true)
        expect(bc.defaultProjectNumber).toBeUndefined()

        const reqCtx: RequestContext = {
            ip: '127.0.0.1',
            ephemeralSessionProject: { workspaceId: 'ws', projectNumber: 5 },
        }
        requestContextStorage.run(reqCtx, () => {
            clearActiveSessionProject()
        })
        expect('ephemeralSessionProject' in reqCtx).toBe(true)
        expect(reqCtx.ephemeralSessionProject).toBeUndefined()
    })

    it('AP1 & AP2: bumps AUDIT_PROMPT_REVISION to 2026-11-25-audit-pass104 and embeds Pass 104 gates', async () => {
        expect(AUDIT_PROMPT_REVISION).toBe('2026-12-04-audit-pass130')
        const perfDef = getPerformanceAuditPromptDefinition()
        const rendered = await Promise.resolve(
            perfDef.handler(
                { target: 'memory-journal-mcp' },
                { searchByDateRange: () => ({ entries: [] }) } as never
            )
        )
        const text = rendered.messages[0]?.content.text ?? ''
        expect(text).toContain('Prompt revision: 2026-12-04-audit-pass130')
        expect(text).toContain('buildApiProxy')
        expect(text).toContain('alreadyCloned')
        expect(text).toContain('Reflect.get(obj, k)')
        expect(text).toContain('destructuring lazy getters')
    })
})
