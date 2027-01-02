/**
 * Regression tests for Pass 203 adversarial code-quality audit findings:
 * - H1: `run_auto_prune` and `runStartupAutoPrune` forward `allowedIoRoots` to `resolveAutoPruneScope`
 * - M1: `project create` / `project update` reject Win32 drive-relative & malformed `--path` pre-resolve
 * - M2: `hasHostScriptReferences` catches forward-slash Win32 and WSL `/mnt/<drive>/Users/` paths
 * - M3: `acquireSyncVendorLock` rejects symlinked ancestor directories (`.test-output`)
 * - M4: `runSyncVendor` rejects incompatible `--json` and `--allow-dirty` flag combinations
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { describe, expect, it, vi } from 'vitest'
import type { IDatabaseAdapter } from '../../src/database/core/interfaces.js'
import type { ToolContext } from '../../src/types/index.js'
import type { ServerOptions } from '../../src/server/mcp-server/types.js'
import { getLifecycleTools } from '../../src/handlers/tools/admin/lifecycle-tools.js'
import { runStartupAutoPrune } from '../../src/server/mcp-server/initialization-helpers.js'
import { hasHostScriptReferences } from '../../scripts/vendor-doc-neutralizer.js'
import { acquireSyncVendorLock } from '../../scripts/sync-vendor-guards.js'
import { runSyncVendor } from '../../scripts/sync-vendor.js'
import { TeamGetRecentSchemaMcp } from '../../src/handlers/tools/team/schemas/core-search-schemas.js'

describe('Pass 203 code-quality audit regressions', () => {
    describe('H1: allowedIoRoots forwarded to resolveAutoPruneScope', () => {
        const sandboxRoot = path.resolve(os.tmpdir(), 'mj-p203-sandbox')
        const allowedPath = path.join(sandboxRoot, 'allowed')
        const outsidePath = path.resolve(os.tmpdir(), 'mj-p203-outside-secret')

        it('run_auto_prune strips out-of-sandbox defaultWorkspaceId under networkTransport', async () => {
            const executeDataLifecycle = vi.fn().mockReturnValue({
                archivedCount: 0,
                prunedCount: 0,
                hardDeletedCount: 0,
            })
            const mockDb = {
                executeDataLifecycle,
            } as unknown as IDatabaseAdapter

            const context: ToolContext = {
                db: mockDb,
                config: {
                    runtime: { networkTransport: true },
                    allowedIoRoots: [sandboxRoot],
                    defaultWorkspaceId: 'secret',
                    projectRegistry: {
                        secret: { path: outsidePath, project_number: 7 },
                        allowed: { path: allowedPath, project_number: 1 },
                    },
                },
            }

            const tools = getLifecycleTools(context)
            const tool = tools.find((t) => t.name === 'run_auto_prune')
            expect(tool).toBeDefined()

            const result = (await tool!.handler({ dry_run: true })) as {
                success?: boolean
                workspaceId?: string
            }
            expect(result.success).toBe(true)
            expect(executeDataLifecycle).toHaveBeenCalledTimes(1)
            const passedOpts = executeDataLifecycle.mock.calls[0]?.[0] as {
                workspaceId?: string
                projectNumber?: number
            }
            expect(passedOpts.workspaceId).toBe('default')
            expect(passedOpts.workspaceId).not.toBe('secret')
            expect(passedOpts.projectNumber).toBeUndefined()
        })

        it('runStartupAutoPrune strips out-of-sandbox defaultWorkspaceId under networkTransport', async () => {
            const executeDataLifecycle = vi.fn().mockReturnValue({
                archivedCount: 0,
                prunedCount: 0,
                hardDeletedCount: 0,
            })
            const mockDb = {
                executeDataLifecycle,
            } as unknown as IDatabaseAdapter

            const options: ServerOptions = {
                transport: 'http',
                statelessHttp: false,
                dbPath: ':memory:',
                pruneOlderThanDays: 30,
                pruneDryRun: true,
                allowedIoRoots: [sandboxRoot],
                defaultWorkspaceId: 'secret',
                projectRegistry: {
                    secret: { path: outsidePath, project_number: 7 },
                    allowed: { path: allowedPath, project_number: 1 },
                },
            } as unknown as ServerOptions

            await runStartupAutoPrune(mockDb, options, {
                defaultWorkspaceId: 'secret',
                projectRegistry: options.projectRegistry,
                allowedIoRoots: [sandboxRoot],
                runtime: { networkTransport: true } as never,
            })
            expect(executeDataLifecycle).toHaveBeenCalledTimes(1)
            const passedOpts = executeDataLifecycle.mock.calls[0]?.[0] as {
                workspaceId?: string
                projectNumber?: number
            }
            expect(passedOpts.workspaceId).toBe('default')
            expect(passedOpts.workspaceId).not.toBe('secret')
            expect(passedOpts.projectNumber).toBeUndefined()
        })
    })

    describe('M1: project create/update reject unsafe syntactic --path pre-resolve', () => {
        it('rejects Win32 drive-relative C:foo and CON\\.. segments before path.resolve', () => {
            const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `mj-p203-proj-${randomUUID()}-`))
            try {
                const configPath = path.join(tempDir, 'config.json')
                fs.writeFileSync(configPath, JSON.stringify({ projectRegistry: {} }), 'utf8')
                const cliEntry = path.resolve(process.cwd(), 'src', 'cli', 'index.ts')
                const tsxBin = path.resolve(process.cwd(), 'node_modules', '.bin', 'tsx')
                const useShell = process.platform === 'win32'

                for (const badPath of ['C:foo', 'CON\\..']) {
                    const res = spawnSync(
                        useShell ? `"${tsxBin}.cmd"` : tsxBin,
                        [cliEntry, 'project', 'create', 'badproj', '--path', badPath, '--config', configPath],
                        { encoding: 'utf8', shell: useShell, cwd: tempDir, timeout: 30_000, windowsHide: true }
                    )
                    expect(res.error).toBeUndefined()
                    expect(res.status).not.toBe(0)
                    expect(res.stderr).toMatch(/Invalid project path/i)
                }
            } finally {
                fs.rmSync(tempDir, { recursive: true, force: true })
            }
        }, 90_000)
    })

    describe('M2: hasHostScriptReferences detects Win32 forward-slash and WSL home paths', () => {
        it('flags forward-slash Win32, file URI Win32, and WSL /mnt/<drive>/Users paths', () => {
            expect(hasHostScriptReferences('See C:/Users/alice/project/README.md')).toBe(true)
            expect(hasHostScriptReferences('See file:///C:/Users/alice/repo/index.ts')).toBe(true)
            expect(hasHostScriptReferences('See /mnt/c/Users/alice/repo')).toBe(true)
            expect(hasHostScriptReferences('See /home/alice/repo')).toBe(true)
            expect(hasHostScriptReferences('See src/index.ts for details')).toBe(false)
        })
    })

    describe('M3: acquireSyncVendorLock rejects symlinked ancestor directories', () => {
        it('throws when .test-output is a symlink/junction pointing outside cwd', () => {
            const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), `mj-p203-lock-${randomUUID()}-`))
            try {
                const cwd = path.join(baseDir, 'repo')
                const outside = path.join(baseDir, 'outside')
                fs.mkdirSync(cwd, { recursive: true })
                fs.mkdirSync(outside, { recursive: true })
                const linkPath = path.join(cwd, '.test-output')
                fs.symlinkSync(outside, linkPath, process.platform === 'win32' ? 'junction' : 'dir')

                expect(() => acquireSyncVendorLock(cwd, ['commit'])).toThrow(/symbolic link/i)
                expect(fs.existsSync(path.join(outside, 'sync-vendor.lock'))).toBe(false)
            } finally {
                fs.rmSync(baseDir, { recursive: true, force: true })
            }
        })
    })

    describe('M4: runSyncVendor rejects incompatible flag combinations', () => {
        it.each([
            [['--check', '--json'], /--json.*--check/i],
            [['--json', '--test'], /--json.*--test/i],
            [['--json', '--verify'], /--json.*--verify/i],
            [['--check', '--allow-dirty'], /--allow-dirty.*--check/i],
            [['--drift', '--allow-dirty'], /--allow-dirty.*--drift/i],
        ])('rejects %j', (argv, pattern) => {
            expect(() => runSyncVendor(argv)).toThrow(pattern)
        })
    })

    describe('M5: TeamGetRecentSchemaMcp enforces .strict()', () => {
        it('rejects unknown keys and conflicting include_archived/is_archived keys', () => {
            const unknownRes = TeamGetRecentSchemaMcp.safeParse({
                workspace_id: 'alpha',
                project_number: 5,
                foo: 'bar',
            })
            expect(unknownRes.success).toBe(false)

            const conflictRes = TeamGetRecentSchemaMcp.safeParse({
                workspace_id: 'alpha',
                project_number: 5,
                include_archived: false,
                is_archived: true,
            })
            expect(conflictRes.success).toBe(false)
        })
    })
})
