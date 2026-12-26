/**
 * Regression tests for the fresh CLI audit sweep 3 (4M / 1L).
 */

import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { Command } from 'commander'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { projectListAction } from '../../src/cli/commands/project.js'
import { resolveRemapDbAndWorkspace } from '../../src/cli/commands/commit-remap-helpers.js'
import { assertValidRawCliWorkspaceFlag } from '../../src/cli/commands/db-helper.js'
import { validateCliUpdateArgsAndTarget } from '../../src/cli/commands/entry-update-helpers.js'
import {
    exportJsonAction,
    importExternalAction,
    importMarkdownAction,
} from '../../src/cli/commands/io.js'
import { rebuildIndexAction } from '../../src/cli/commands/admin-rebuild-index.js'
import { analyticsInsightsAction, analyticsStatsAction } from '../../src/cli/commands/analytics.js'
import { searchAction } from '../../src/cli/commands/search.js'
import { visualizeAction } from '../../src/cli/commands/visualize.js'
import { VectorSearchManager } from '../../src/vector/vector-search-manager/index.js'

function withTempDir<T>(fn: (dir: string) => T): T {
    const dir = path.join(os.tmpdir(), `mj-cli-sweep3-${crypto.randomUUID()}`)
    fs.mkdirSync(dir, { recursive: true })
    try {
        return fn(dir)
    } finally {
        fs.rmSync(dir, { recursive: true, force: true })
    }
}

async function withTempDirAsync<T>(fn: (dir: string) => Promise<T>): Promise<T> {
    const dir = path.join(os.tmpdir(), `mj-cli-sweep3-${crypto.randomUUID()}`)
    fs.mkdirSync(dir, { recursive: true })
    try {
        return await fn(dir)
    } finally {
        fs.rmSync(dir, { recursive: true, force: true })
    }
}

function captureExitAndStderr(): {
    stderr: string[]
    stdout: string[]
    restore: () => void
} {
    const stderr: string[] = []
    const stdout: string[] = []
    const prevExitCode = process.exitCode
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code?: string | number | null) => {
        throw new Error(`PROCESS_EXIT:${String(code ?? 0)}`)
    })
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
        stderr.push(typeof chunk === 'string' ? chunk : chunk.toString())
        return true
    })
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
        stdout.push(typeof chunk === 'string' ? chunk : chunk.toString())
        return true
    })
    return {
        stderr,
        stdout,
        restore: () => {
            exitSpy.mockRestore()
            stderrSpy.mockRestore()
            stdoutSpy.mockRestore()
            process.exitCode = prevExitCode
        },
    }
}

describe('CLI Audit Fresh Sweep 3 Regressions', () => {
    afterEach(() => {
        vi.restoreAllMocks()
    })

    it('rejects own __proto__ and invalid audit_matchers in projectListAction', () => {
        withTempDir((tmpDir) => {
            const protoCfg = path.join(tmpDir, 'proto-config.json')
            fs.writeFileSync(
                protoCfg,
                '{"projectRegistry":{"__proto__":{"path":"' + tmpDir.replace(/\\/g, '\\\\') + '"}}}',
                'utf8'
            )
            const badMatcherCfg = path.join(tmpDir, 'bad-matcher.json')
            fs.writeFileSync(
                badMatcherCfg,
                JSON.stringify({
                    projectRegistry: {
                        'demo-proj': {
                            path: tmpDir,
                            audit_matchers: { security: ['src/auth'] },
                        },
                    },
                }),
                'utf8'
            )

            for (const cfgPath of [protoCfg, badMatcherCfg]) {
                for (const jsonFlag of [true, false]) {
                    const cap = captureExitAndStderr()
                    try {
                        expect(() =>
                            projectListAction({ config: cfgPath, json: jsonFlag }, new Command())
                        ).toThrow('PROCESS_EXIT:1')
                        expect(cap.stdout.join('')).toBe('')
                        expect(cap.stderr.join('')).toMatch(/Project list failed:/i)
                    } finally {
                        cap.restore()
                    }
                }
            }
        })
    })

    it('rejects non-string db config values and padded :memory: in resolveRemapDbAndWorkspace', () => {
        withTempDir((tmpDir) => {
            const cfgNumeric = path.join(tmpDir, 'numeric-db.json')
            fs.writeFileSync(cfgNumeric, JSON.stringify({ db: 123, projectRegistry: {} }), 'utf8')

            const cfgObject = path.join(tmpDir, 'obj-db.json')
            fs.writeFileSync(cfgObject, JSON.stringify({ dbPath: { nested: true }, projectRegistry: {} }), 'utf8')

            const cfgMemory = path.join(tmpDir, 'mem-db.json')
            fs.writeFileSync(cfgMemory, JSON.stringify({ database: ' :memory: ', projectRegistry: {} }), 'utf8')

            const baseReq = {
                cwd: tmpDir,
                mappings: [{ oldSha: 'a'.repeat(40), newSha: 'b'.repeat(40) }],
                workspaceId: 'demo',
                dryRun: true,
                apply: false,
            }

            expect(() =>
                resolveRemapDbAndWorkspace({ ...baseReq, configPath: cfgNumeric }, {})
            ).toThrow(/expected a string/i)
            expect(() =>
                resolveRemapDbAndWorkspace({ ...baseReq, configPath: cfgObject }, {})
            ).toThrow(/expected a string/i)
            expect(() =>
                resolveRemapDbAndWorkspace({ ...baseReq, configPath: cfgMemory }, {})
            ).toThrow(/:memory:/i)
        })
    })

    it('sanitizes ANSI, control chars, and inline secrets in rebuildIndexAction failed JSON output', async () => {
        await withTempDirAsync(async (tmpDir) => {
            const dbPath = path.join(tmpDir, 'rebuild.db')
            const cfgPath = path.join(tmpDir, 'cfg.json')
            fs.writeFileSync(cfgPath, '{}', 'utf8')

            vi.spyOn(VectorSearchManager.prototype, 'rebuildIndex').mockResolvedValue({
                success: false,
                indexed: 0,
                failed: 1,
                firstError: 'fail \u001b[31mBearer supersecretvalue123\u001b[0m\u0007',
                warning: 'warn \u001b[33m--password=anothersecret456\u001b[0m',
            })
            vi.spyOn(VectorSearchManager.prototype, 'getStats').mockReturnValue({
                itemCount: 0,
                dimensions: 384,
                modelName: 'mock',
                isLoaded: false,
            })

            const cap = captureExitAndStderr()
            try {
                await rebuildIndexAction(
                    {
                        config: cfgPath,
                        db: dbPath,
                        workspace: 'test-ws',
                        json: true,
                    },
                    new Command()
                )
                expect(process.exitCode).toBe(1)
                const parsed = JSON.parse(cap.stdout.join('')) as Record<string, unknown>
                expect(parsed['status']).toBe('failed')
                expect(typeof parsed['firstError']).toBe('string')
                expect(parsed['firstError']).toContain('fail')
                expect(parsed['firstError']).not.toContain('\u001b')
                expect(parsed['firstError']).not.toContain('\u0007')
                expect(parsed['firstError']).not.toContain('supersecretvalue123')
                expect(typeof parsed['warning']).toBe('string')
                expect(parsed['warning']).toContain('warn')
                expect(parsed['warning']).not.toContain('\u001b')
                expect(parsed['warning']).not.toContain('anothersecret456')
            } finally {
                cap.restore()
            }
        })
    })

    it('rejects forbidden prototype keys, control chars, and >255-char identifiers in entry update', () => {
        const longWs = 'a'.repeat(256)
        for (const badWs of ['__proto__', 'constructor', 'prototype', '\nmy-ws', '\n*', longWs]) {
            expect(() =>
                validateCliUpdateArgsAndTarget({
                    id: 1,
                    expectedVersion: 1,
                    workspace: badWs,
                })
            ).toThrow(/(?:Invalid workspace identifier|workspace_id '\*' cannot be used)/i)
            expect(() =>
                validateCliUpdateArgsAndTarget({
                    id: 1,
                    expectedVersion: 1,
                    targetWorkspace: badWs,
                })
            ).toThrow(/(?:Invalid target_workspace identifier|target_workspace '\*' cannot be used)/i)
        }
    })

    it('rejects raw invalid --workspace flags before trim across io, analytics, search, visualize, and helper', async () => {
        const longWs = 'w'.repeat(256)
        const badValues = ['\n*', '\nmy-ws', 'my-ws\r', '__proto__', 'constructor', longWs, '   ']

        for (const bad of badValues) {
            expect(() => assertValidRawCliWorkspaceFlag(bad)).toThrow(/Invalid --workspace/i)
        }

        await withTempDirAsync(async (tmpDir) => {
            const cfgPath = path.join(tmpDir, 'cfg.json')
            const dbPath = path.join(tmpDir, 'never-opened.db')
            fs.writeFileSync(cfgPath, '{}', 'utf8')

            for (const bad of ['\n*', '\nmy-ws', '__proto__', longWs]) {
                // io export-json
                const capExp = captureExitAndStderr()
                try {
                    await expect(
                        exportJsonAction({ config: cfgPath, db: dbPath, workspace: bad }, new Command())
                    ).rejects.toThrow('PROCESS_EXIT:1')
                    expect(capExp.stderr.join('')).toMatch(/JSON export failed:/i)
                } finally {
                    capExp.restore()
                }

                // io import-markdown
                const capMd = captureExitAndStderr()
                try {
                    await expect(
                        importMarkdownAction(
                            { config: cfgPath, db: dbPath, dir: tmpDir, workspace: bad },
                            new Command()
                        )
                    ).rejects.toThrow('PROCESS_EXIT:1')
                    expect(capMd.stderr.join('')).toMatch(/Import markdown failed:/i)
                } finally {
                    capMd.restore()
                }

                // io import-external
                const capExt = captureExitAndStderr()
                try {
                    await expect(
                        importExternalAction(
                            {
                                config: cfgPath,
                                db: dbPath,
                                dir: tmpDir,
                                format: 'generic',
                                workspace: bad,
                            },
                            new Command()
                        )
                    ).rejects.toThrow('PROCESS_EXIT:1')
                    expect(capExt.stderr.join('')).toMatch(/Import external failed:/i)
                } finally {
                    capExt.restore()
                }

                // analytics stats + insights
                const capStats = captureExitAndStderr()
                try {
                    await analyticsStatsAction({ config: cfgPath, db: dbPath, workspace: bad }, new Command())
                    expect(process.exitCode).toBe(1)
                    expect(capStats.stderr.join('')).toMatch(/Analytics stats failed:/i)
                } finally {
                    capStats.restore()
                }

                const capIns = captureExitAndStderr()
                try {
                    await analyticsInsightsAction(
                        { config: cfgPath, db: dbPath, workspace: bad },
                        new Command()
                    )
                    expect(process.exitCode).toBe(1)
                    expect(capIns.stderr.join('')).toMatch(/Analytics insights failed:/i)
                } finally {
                    capIns.restore()
                }

                // search
                const capSearch = captureExitAndStderr()
                try {
                    await searchAction(
                        'hello',
                        { config: cfgPath, db: dbPath, workspace: bad },
                        new Command()
                    )
                    expect(process.exitCode).toBe(1)
                    expect(capSearch.stderr.join('')).toMatch(/Search failed:/i)
                } finally {
                    capSearch.restore()
                }

                // visualize
                const capVis = captureExitAndStderr()
                try {
                    await visualizeAction(
                        { config: cfgPath, db: dbPath, workspace: bad },
                        new Command()
                    )
                    expect(process.exitCode).toBe(1)
                    expect(capVis.stderr.join('')).toMatch(/Visualize failed:/i)
                } finally {
                    capVis.restore()
                }
            }

            expect(fs.existsSync(dbPath)).toBe(false)
        })
    })
})
