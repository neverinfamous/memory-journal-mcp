/**
 * Regression tests for the fresh CLI audit sweep 4 (1M / 13L).
 */

import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { Command } from 'commander'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveAuditCliDbAndRegistry } from '../../src/cli/commands/audit-trust-env.js'
import { safeCoerceNumber } from '../../src/cli/schemas.js'
import { normalizeCliArgv } from '../../src/cli/program-argv-helpers.js'
import { validateProjectRegistryObject } from '../../src/cli/server-options-parsers.js'
import { resolveCorsOriginsOption, resolveStartupProjectRegistry } from '../../src/cli/server-options-scope.js'
import { ConfigResolver } from '../../src/utils/config-resolver.js'
import { auditAction } from '../../src/cli/commands/admin.js'
import { resolveExplicitProjectAndWorkspace } from '../../src/cli/commands/entry-payload-helpers.js'
import { exportJsonAction } from '../../src/cli/commands/io.js'
import { resolveProjectConfigPath } from '../../src/cli/commands/project-config-helper.js'
import { projectCreateAction } from '../../src/cli/commands/project.js'
import { readBoundedCliInputFile } from '../../src/cli/commands/cli-input-reader.js'

function withTempDir<T>(fn: (dir: string) => T): T {
    const dir = path.join(os.tmpdir(), `mj-cli-sweep4-${crypto.randomUUID()}`)
    fs.mkdirSync(dir, { recursive: true })
    try {
        return fn(dir)
    } finally {
        fs.rmSync(dir, { recursive: true, force: true })
    }
}

async function withTempDirAsync<T>(fn: (dir: string) => Promise<T>): Promise<T> {
    const dir = path.join(os.tmpdir(), `mj-cli-sweep4-${crypto.randomUUID()}`)
    fs.mkdirSync(dir, { recursive: true })
    try {
        return await fn(dir)
    } finally {
        fs.rmSync(dir, { recursive: true, force: true })
    }
}

describe('CLI Audit Fresh Sweep 4 Regressions', () => {
    afterEach(() => {
        vi.restoreAllMocks()
        process.exitCode = undefined
    })

    it('fails closed when MEMORY_JOURNAL_CONFIG env var points to a missing config file', () => {
        withTempDir((tmpDir) => {
            const missingCfg = path.join(tmpDir, 'nonexistent-mj-config.json')
            expect(() =>
                resolveAuditCliDbAndRegistry(tmpDir, undefined, {
                    MEMORY_JOURNAL_CONFIG: missingCfg,
                })
            ).toThrow(/Config file not found/i)
        })
    })

    it('reuses canonical decimal coercion in safeCoerceNumber', () => {
        expect(safeCoerceNumber.parse('42.5')).toBe(42.5)
        expect(safeCoerceNumber.safeParse('-0').success).toBe(false)
        expect(safeCoerceNumber.safeParse('1e20').success).toBe(false)
        expect(safeCoerceNumber.parse(undefined)).toBeUndefined()
        expect(safeCoerceNumber.parse(null)).toBeUndefined()
        expect(safeCoerceNumber.parse(-0)).toBe(0)
    })

    it('treats --server-host as a value-taking flag in fallback argv normalization', () => {
        const normalized = normalizeCliArgv([
            'node',
            'memory-journal-mcp',
            '--server_host',
            '--foo_bar',
        ])
        expect(normalized).toEqual([
            'node',
            'memory-journal-mcp',
            '--server-host',
            '--foo_bar',
        ])
    })

    it('rejects blank projectRegistry when rejectBlank is true and via config file', () => {
        expect(validateProjectRegistryObject('')).toBeUndefined()
        expect(() => validateProjectRegistryObject('', { rejectBlank: true })).toThrow(
            /PROJECT_REGISTRY cannot be empty or whitespace/i
        )
        withTempDir((tmpDir) => {
            const cfgPath = path.join(tmpDir, 'blank-reg.json')
            fs.writeFileSync(cfgPath, JSON.stringify({ projectRegistry: '' }), 'utf8')
            const cmd = new Command()
            const resolver = new ConfigResolver(cmd, {}, cfgPath, { env: {} })
            const configErrors: string[] = []
            resolveStartupProjectRegistry(
                resolver,
                (fn, fallback) => {
                    try {
                        return fn()
                    } catch (err) {
                        configErrors.push(err instanceof Error ? err.message : String(err))
                        return fallback
                    }
                },
                undefined,
                {}
            )
            expect(configErrors.some((m) => /PROJECT_REGISTRY cannot be empty/i.test(m))).toBe(true)
        })
    })

    it('rejects oversized array entries in resolveCorsOriginsOption', () => {
        withTempDir((tmpDir) => {
            const hugeOrigin = 'https://example.com/' + 'a'.repeat(5000)
            const cfgPath = path.join(tmpDir, 'cors-huge.json')
            fs.writeFileSync(cfgPath, JSON.stringify({ corsOrigin: [hugeOrigin] }), 'utf8')
            const resolver = new ConfigResolver(new Command(), {}, cfgPath, { env: {} })
            expect(() => resolveCorsOriginsOption(resolver)).toThrow(/exceeds maximum length/i)
        })
    })

    it('sets process.exitCode = 1 instead of calling process.exit in auditAction pre-DB checks', async () => {
        const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
            throw new Error('SHOULD_NOT_CALL_PROCESS_EXIT')
        }) as never)
        const stderrChunks: string[] = []
        vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
            stderrChunks.push(String(chunk))
            return true
        })
        await auditAction({ tool: '   ' }, new Command('audit'))
        expect(exitSpy).not.toHaveBeenCalled()
        expect(process.exitCode).toBe(1)
        expect(stderrChunks.join('')).toContain('--tool cannot be blank')
    })

    it('rejects raw control-char workspace identifiers and lone blank metadata project_number in entry create helpers', () => {
        expect(() =>
            resolveExplicitProjectAndWorkspace({ workspace: '\nmy-repo\n' } as never, {})
        ).toThrow(/Invalid workspace identifier/i)
        expect(() =>
            resolveExplicitProjectAndWorkspace({} as never, { workspace_id: '\nmy-repo\n' })
        ).toThrow(/Invalid workspace identifier/i)
        expect(() =>
            resolveExplicitProjectAndWorkspace({} as never, { project_number: '' })
        ).toThrow(/project number: cannot be blank/i)
        // Sibling non-blank alias still wins over blank alias
        expect(
            resolveExplicitProjectAndWorkspace({} as never, { project: '', project_number: 5 })
        ).toEqual({ explicitProjectNum: 5, explicitWorkspaceId: undefined })
    })

    it('rejects io export-json --db :memory: without --dest before opening SQLite', async () => {
        await withTempDirAsync(async (tmpDir) => {
            const cfgPath = path.join(tmpDir, 'cfg.json')
            fs.writeFileSync(cfgPath, '{}', 'utf8')
            const stderrChunks: string[] = []
            vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
                stderrChunks.push(String(chunk))
                return true
            })
            const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
                throw new Error(`EXIT:${String(code)}`)
            }) as never)
            await exportJsonAction({ config: cfgPath, db: ':memory:' }, new Command('export-json'))
            expect(exitSpy).not.toHaveBeenCalled()
            expect(process.exitCode).toBe(1)
            expect(stderrChunks.join('')).toMatch(/Explicit --dest is required/i)
        })
    })

    it('treats short whitespace-only MEMORY_JOURNAL_CONFIG as unset in resolveProjectConfigPath', () => {
        withTempDir((tmpDir) => {
            const resolved = resolveProjectConfigPath(
                undefined,
                { MEMORY_JOURNAL_CONFIG: '   ' },
                tmpDir,
                tmpDir
            )
            expect(resolved).toContain('memory-journal.config.json')
            expect(() =>
                resolveProjectConfigPath(
                    undefined,
                    { MEMORY_JOURNAL_CONFIG: 'bad\u0000path.json' },
                    tmpDir,
                    tmpDir
                )
            ).toThrow(/Unsafe project registry config path/i)
        })
    })

    it('includes persisted project_number in project create --skip-init --json output', async () => {
        await withTempDirAsync(async (tmpDir) => {
            const cfgPath = path.join(tmpDir, 'mj.config.json')
            const repoDir = path.join(tmpDir, 'demo-repo')
            fs.mkdirSync(repoDir, { recursive: true })
            fs.writeFileSync(cfgPath, JSON.stringify({ projectRegistry: {} }), 'utf8')

            const stdoutChunks: string[] = []
            vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
                stdoutChunks.push(String(chunk))
                return true
            })
            const cmd = new Command('create')
            cmd.setOptionValueWithSource('config', cfgPath, 'cli')
            cmd.setOptionValueWithSource('path', repoDir, 'cli')
            cmd.setOptionValueWithSource('number', 5, 'cli')
            cmd.setOptionValueWithSource('skipInit', true, 'cli')
            cmd.setOptionValueWithSource('json', true, 'cli')

            await projectCreateAction(
                'demo-repo',
                { config: cfgPath, path: repoDir, number: 5, skipInit: true, json: true },
                cmd
            )
            const parsed = JSON.parse(stdoutChunks.join('')) as Record<string, unknown>
            expect(parsed['status']).toBe('success')
            expect(parsed['project_number']).toBe(5)
            expect(parsed['initialized']).toBe(false)
        })
    })

    it('reads bounded CLI input and reports errors using the resolved path', () => {
        withTempDir((tmpDir) => {
            const filePath = path.join(tmpDir, 'note.md')
            fs.writeFileSync(filePath, 'hello cli audit', 'utf8')
            expect(readBoundedCliInputFile(filePath, '--file')).toBe('hello cli audit')

            const missingRel = path.join(path.relative(process.cwd(), tmpDir), 'missing-note.md')
            const expectedResolved = path.resolve(missingRel)
            expect(() => readBoundedCliInputFile(`  ${missingRel}  `, '--file')).toThrow(
                expectedResolved
            )
        })
    })

    it('persists empty PROJECT_REGISTRY in envUpdates when HTTP filtering drops all preValidatedProjectRegistry entries', () => {
        const resolver = new ConfigResolver(new Command(), {}, undefined, { env: {} })
        const envUpdates: Record<string, string> = {}
        const result = resolveStartupProjectRegistry(
            resolver,
            (_fn, fallback) => fallback,
            {
                preValidatedProjectRegistry: {
                    secret: { path: '/outside/allowed/repo', project_number: 1 },
                },
            },
            envUpdates,
            ['/srv/allowed']
        )
        expect(Object.keys(result.projectRegistry ?? {})).toHaveLength(0)
        expect(Object.isFrozen(result.projectRegistry)).toBe(true)
        expect(envUpdates['PROJECT_REGISTRY']).toBe('{}')
    })
})
