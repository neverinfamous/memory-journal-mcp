import { afterEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { createCleanSubprocessEnv } from '../helpers/subprocess-env.js'
import { redactConfig, dumpConfigAndExit } from '../../src/cli/dump-config.js'
import { createProgram } from '../../src/cli/program.js'
import { addPlainTextOutputOptions } from '../../src/cli/option-groups.js'
import { parseStdinAuditTrustRequest } from '../../src/cli/commands/audit-trust-stdin.js'
import { resolveStagedAuditTrustInProcess } from '../../src/cli/commands/audit-trust.js'
import { recordAuditRunFromPayload } from '../../src/cli/commands/audit-trust-record.js'
import { discoverDefaultConfigPath } from '../../src/cli/commands/audit-trust-env.js'
import { resolveRegistryConfigPath } from '../../src/utils/registry-config-file.js'
import { searchAction } from '../../src/cli/commands/search.js'
import { initAction } from '../../src/cli/commands/init.js'
import { analyticsStatsAction, analyticsInsightsAction } from '../../src/cli/commands/analytics.js'
import { visualizeAction } from '../../src/cli/commands/visualize.js'
import { exportJsonAction, exportMarkdownAction, importMarkdownAction } from '../../src/cli/commands/io.js'
import { projectCreateAction, projectUpdateAction } from '../../src/cli/commands/project.js'
import { backupAction, restoreAction } from '../../src/cli/commands/admin.js'
import { repoMapAction } from '../../src/cli/commands/admin-repo-map.js'
import { registerAdminCommands } from '../../src/cli/register-admin-commands.js'
import { parseMetadata, parseFrontmatter } from '../../src/cli/commands/entry-payload.js'
import { parseRelationshipArray } from '../../src/cli/commands/entry-payload-parsers.js'
import { resolveImportWriteScope } from '../../src/cli/commands/io-import-scope.js'
import { Command } from 'commander'

describe('CLI Audit Hardening Regressions', () => {
    const tempDirs: string[] = []

    function makeTempDir(): string {
        const dir = path.join(os.tmpdir(), `mj-cli-audit-${crypto.randomUUID()}`)
        fs.mkdirSync(dir, { recursive: true })
        tempDirs.push(dir)
        return dir
    }

    afterEach(() => {
        vi.restoreAllMocks()
        process.exitCode = undefined
        while (tempDirs.length > 0) {
            const d = tempDirs.pop()
            if (d !== undefined) fs.rmSync(d, { recursive: true, force: true })
        }
    })

    it('L2: redactConfig strips C1/line-separator control chars from object keys and skips empty sanitized keys', () => {
        const input: Record<string, unknown> = {
            'repo\u009b31m\u2028name': { path: '/tmp/ok' },
            '\u009b\u2028': 'should-be-dropped',
            'api_key\u009b0m': 'super-secret-value',
        }
        const out = redactConfig(input) as Record<string, unknown>
        expect(Object.getPrototypeOf(out)).toBeNull()
        expect(Object.keys(out)).toEqual(['reponame', 'api_key'])
        expect(out['api_key']).toBe('[REDACTED]')
    })

    it('L1: dumpConfigAndExit awaits stdout flush and calls opts.exit(0) when provided', () => {
        const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation((_chunk, cb) => {
            if (typeof cb === 'function') cb()
            return true
        })
        const exitMock = vi.fn((code: number): never => {
            throw new Error(`EXIT:${String(code)}`)
        })
        expect(() => dumpConfigAndExit({ ok: true }, { exit: exitMock })).toThrow('EXIT:0')
        expect(writeSpy).toHaveBeenCalledTimes(1)
        expect(exitMock).toHaveBeenCalledWith(0)
    })

    it('L3: program.parseAsync with { from: "user" } preserves --json in active argv for help output', async () => {
        const chunks: string[] = []
        vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
            chunks.push(String(chunk))
            return true
        })
        const program = createProgram()
        program.exitOverride()
        await expect(program.parseAsync(['--help', '--json'], { from: 'user' })).rejects.toThrow()
        const output = chunks.join('')
        const parsed = JSON.parse(output) as { status?: string; data?: { name?: string } }
        expect(parsed.status).toBe('success')
        expect(parsed.data?.name).toBe('memory-journal-mcp')
    })

    it('M6: addPlainTextOutputOptions labels --no-json as default plain-text summary', () => {
        const cmd = new Command('demo')
        addPlainTextOutputOptions(cmd)
        const noJsonOpt = cmd.options.find((o) => o.long === '--no-json')
        expect(noJsonOpt?.description).toBe('Output plain-text summary (default)')
    })

    it('M5: searchAction rejects blank --workspace "" before opening/creating DB', async () => {
        const dir = makeTempDir()
        const dbPath = path.join(dir, 'should-not-exist.db')
        const stderrChunks: string[] = []
        vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
            stderrChunks.push(String(chunk))
            return true
        })
        const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
            throw new Error(`EXIT:${String(code)}`)
        }) as never)
        const cmd = new Command('search')
        process.exitCode = undefined
        await searchAction('hello', { workspace: '   ', db: dbPath } as never, cmd)
        expect(exitSpy).not.toHaveBeenCalled()
        expect(process.exitCode).toBe(1)
        expect(fs.existsSync(dbPath)).toBe(false)
        expect(stderrChunks.join('')).toContain("Invalid --workspace ''")
    })

    it('M5: analyticsStatsAction, analyticsInsightsAction, and visualizeAction reject blank --workspace "" before DB creation', async () => {
        const dir = makeTempDir()
        const dbPath = path.join(dir, 'should-not-exist.db')
        vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
        vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
            throw new Error(`EXIT:${String(code)}`)
        }) as never)
        const cmd = new Command('analytics')
        const origExitCode = process.exitCode
        process.exitCode = undefined
        await analyticsStatsAction({ workspace: '', db: dbPath } as never, cmd)
        expect(process.exitCode).toBe(1)
        process.exitCode = undefined
        await analyticsInsightsAction({ workspace: '  ', db: dbPath } as never, cmd)
        expect(process.exitCode).toBe(1)
        process.exitCode = undefined
        await visualizeAction({ workspace: '', db: dbPath } as never, cmd)
        expect(process.exitCode).toBe(1)
        process.exitCode = origExitCode
        expect(fs.existsSync(dbPath)).toBe(false)
    })

    it('M3: importMarkdownAction validates scope before opening/creating DB', async () => {
        const dir = makeTempDir()
        const notesDir = path.join(dir, 'notes')
        fs.mkdirSync(notesDir, { recursive: true })
        const dbPath = path.join(dir, 'should-not-exist.db')
        const configPath = path.join(dir, 'mj.config.json')
        fs.writeFileSync(
            configPath,
            JSON.stringify({ projectRegistry: { 'repo-a': { path: notesDir, project_number: 1 } } }),
            'utf-8'
        )
        const stderrChunks: string[] = []
        vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
            stderrChunks.push(String(chunk))
            return true
        })
        const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
            throw new Error(`EXIT:${String(code)}`)
        }) as never)
        const cmd = new Command('import-markdown')
        process.exitCode = undefined
        await importMarkdownAction(
            { dir: notesDir, workspace: 'repo-a', defaultProject: 999, db: dbPath, config: configPath } as never,
            cmd
        )
        expect(process.exitCode).toBe(1)
        expect(exitSpy).not.toHaveBeenCalled()
        process.exitCode = undefined
        expect(fs.existsSync(dbPath)).toBe(false)
        expect(stderrChunks.join('')).toContain('Import markdown failed:')
    })

    it('L8: parseStdinAuditTrustRequest validates fields and rejects unknown keys or prototype keys', () => {
        expect(parseStdinAuditTrustRequest({ cwd: '/repo', workspaceId: 'app', projectNumber: 5 })).toEqual({
            cwd: '/repo',
            workspaceId: 'app',
            projectNumber: 5,
        })
        expect(parseStdinAuditTrustRequest({ cwd: '/repo', extra: true })).toBeNull()
        expect(parseStdinAuditTrustRequest({ cwd: '/repo', workspaceId: '*' })).toBeNull()
        expect(parseStdinAuditTrustRequest({ cwd: '/repo', projectNumber: 0 })).toBeNull()
    })

    it('L8: audit-trust built CLI rejects unknown flags and positional args after -- via util.parseArgs', () => {
        const cliPath = path.resolve(process.cwd(), 'dist/cli/commands/audit-trust.js')
        expect(fs.existsSync(cliPath)).toBe(true)
        for (const args of [['--unknown-flag'], ['--stdin-json', '--', 'extra']]) {
            let stdout = ''
            let status: number | null = 0
            try {
                execFileSync(process.execPath, [cliPath, ...args], {
                    encoding: 'utf-8',
                    stdio: ['pipe', 'pipe', 'pipe'],
                    env: createCleanSubprocessEnv(),
                })
            } catch (err: unknown) {
                const e = err as { status?: number; stdout?: string }
                status = e.status ?? 1
                stdout = e.stdout ?? ''
            }
            expect(status).toBe(1)
            const parsed = JSON.parse(stdout.trim()) as { success?: boolean; code?: string }
            expect(parsed.success).toBe(false)
            expect(parsed.code).toBe('VALIDATION_ERROR')
        }
    })

    it('M1: resolveRegistryConfigPath rejects C1 control chars, line separators, NT object prefix, and >4096-char paths', () => {
        expect(() => resolveRegistryConfigPath('C:\\cfg\\\x9bbad.json')).toThrow(/Unsafe config path/i)
        expect(() => resolveRegistryConfigPath('C:\\cfg\\\u2028bad.json')).toThrow(/Unsafe config path/i)
        expect(() => resolveRegistryConfigPath('\\??\\UNC\\server\\share\\cfg.json')).toThrow(/Unsafe config path/i)
        expect(() => resolveRegistryConfigPath(`C:\\${'a'.repeat(4100)}.json`)).toThrow(/Unsafe config path/i)
    })

    it('L1: resolveStagedAuditTrustInProcess rejects forbidden workspaceId keys', async () => {
        const dir = makeTempDir()
        for (const badId of ['__proto__', 'constructor', 'prototype']) {
            const res = await resolveStagedAuditTrustInProcess({ cwd: dir, workspaceId: badId })
            expect(res.mode).toBe('fallback')
        }
    })

    it('L2: stdin/probe/record reject leading/trailing control whitespace on cwd and config paths before trimming', async () => {
        expect(parseStdinAuditTrustRequest({ cwd: '\t/repo' })).toBeNull()
        expect(parseStdinAuditTrustRequest({ cwd: '/repo\n' })).toBeNull()
        expect(parseStdinAuditTrustRequest({ cwd: '/repo', configPath: '\r/cfg.json' })).toBeNull()

        const dir = makeTempDir()
        const probeRes = await resolveStagedAuditTrustInProcess({ cwd: `\t${dir}` })
        expect(probeRes.mode).toBe('fallback')
        const probeCfgRes = await resolveStagedAuditTrustInProcess({ cwd: dir, configPath: `\n${dir}/cfg.json` })
        expect(probeCfgRes.mode).toBe('fallback')

        const recCwd = await recordAuditRunFromPayload({ cwd: `\n${dir}` })
        expect(recCwd['success']).toBe(false)
        expect(String(recCwd['error'])).toMatch(/unsafe cwd/i)
        const recCfg = await recordAuditRunFromPayload({ cwd: dir, config_path: `\t${dir}/cfg.json` })
        expect(recCfg['success']).toBe(false)
        expect(String(recCfg['error'])).toMatch(/unsafe config_path/i)

        expect(() =>
            discoverDefaultConfigPath(dir, { MEMORY_JOURNAL_CONFIG: '\t/cfg.json' })
        ).toThrow(/Invalid MEMORY_JOURNAL_CONFIG path/i)
        expect(() =>
            discoverDefaultConfigPath(dir, { MEMORY_JOURNAL_CONFIG: `C:\\${'a'.repeat(4100)}.json` })
        ).toThrow(/Invalid MEMORY_JOURNAL_CONFIG path/i)
    })

    it('M1: admin repo-map --no-json documents plain-text summary as default', () => {
        const program = createProgram()
        registerAdminCommands(program)
        const adminCmd = program.commands.find((c) => c.name() === 'admin')
        const repoMapCmd = adminCmd?.commands.find((c) => c.name() === 'repo-map')
        const noJsonOpt = repoMapCmd?.options.find((o) => o.long === '--no-json')
        expect(noJsonOpt?.description).toBe('Output plain-text summary (default)')
    })

    it('M2: exportJsonAction and exportMarkdownAction reject invalid/conflicting scope before DB creation', async () => {
        const dir = makeTempDir()
        const exportDir = path.join(dir, 'md-out')
        fs.mkdirSync(exportDir, { recursive: true })
        const dbPath = path.join(dir, 'should-not-exist.db')
        const configPath = path.join(dir, 'mj.config.json')
        fs.writeFileSync(
            configPath,
            JSON.stringify({ projectRegistry: { 'repo-a': { path: exportDir, project_number: 1 } } }),
            'utf-8'
        )
        const stderrChunks: string[] = []
        vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
            stderrChunks.push(String(chunk))
            return true
        })
        const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
            throw new Error(`EXIT:${String(code)}`)
        }) as never)

        process.exitCode = undefined
        await exportJsonAction(
            { workspace: 'repo-a', defaultProject: 999, db: dbPath, config: configPath } as never,
            new Command('export-json')
        )
        expect(process.exitCode).toBe(1)
        process.exitCode = undefined
        await exportMarkdownAction(
            { dir: exportDir, workspace: 'repo-a', defaultProject: 999, db: dbPath, config: configPath } as never,
            new Command('export-markdown')
        )
        expect(process.exitCode).toBe(1)
        expect(exitSpy).not.toHaveBeenCalled()
        process.exitCode = undefined
        expect(fs.existsSync(dbPath)).toBe(false)
        expect(stderrChunks.join('')).toContain('JSON export failed:')
        expect(stderrChunks.join('')).toContain('Markdown export failed:')
    })

    it('L1/L2: backupAction/restoreAction validate paths before DB creation and set exitCode instead of exit() on post-open failure', async () => {
        const dir = makeTempDir()
        const dbPath = path.join(dir, 'should-not-exist.db')
        const stderrChunks: string[] = []
        vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
            stderrChunks.push(String(chunk))
            return true
        })
        const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
            throw new Error(`EXIT:${String(code)}`)
        }) as never)

        // L2: unsafe --dest / <file> rejected before DB open via process.exitCode = 1
        process.exitCode = undefined
        await backupAction({ dest: 'bad\u0000path.db', db: dbPath } as never, new Command('backup'))
        expect(process.exitCode).toBe(1)
        expect(exitSpy).not.toHaveBeenCalled()
        process.exitCode = undefined
        await restoreAction('bad\u0000backup.db', { db: dbPath } as never, new Command('restore'))
        expect(process.exitCode).toBe(1)
        expect(exitSpy).not.toHaveBeenCalled()
        process.exitCode = undefined
        expect(fs.existsSync(dbPath)).toBe(false)

        // L2: --dump-config skips blank --dest pre-check and dumps config instead of rejecting --dest ""
        const stdoutChunks: string[] = []
        vi.spyOn(process.stdout, 'write').mockImplementation(((
            chunk: string | Uint8Array,
            encodingOrCb?: unknown,
            cb?: unknown
        ) => {
            stdoutChunks.push(String(chunk))
            const done = typeof encodingOrCb === 'function' ? encodingOrCb : typeof cb === 'function' ? cb : undefined
            if (typeof done === 'function') (done as () => void)()
            return true
        }) as typeof process.stdout.write)
        await expect(
            backupAction({ dest: '', dumpConfig: true, db: dbPath } as never, new Command('backup'))
        ).rejects.toThrow('EXIT:0')
        expect(stdoutChunks.join('')).toContain('dbPath')

        // L1: post-DB-open error in restoreAction sets process.exitCode = 1 without calling process.exit()
        exitSpy.mockClear()
        const missingBackup = path.join(dir, 'nonexistent-backup.db')
        await restoreAction(missingBackup, { db: dbPath } as never, new Command('restore'))
        expect(exitSpy).not.toHaveBeenCalled()
        expect(process.exitCode).toBe(1)

        // L1: post-open error in repoMapAction sets process.exitCode = 1 without calling process.exit()
        process.exitCode = undefined
        exitSpy.mockClear()
        const badConfig = path.join(dir, 'cfg.json')
        fs.writeFileSync(
            badConfig,
            JSON.stringify({ projectRegistry: { 'my-repo': { path: path.join(dir, 'missing-repo-dir') } } }),
            'utf-8'
        )
        await repoMapAction(
            { repo: 'my-repo', anchors: false, config: badConfig } as never,
            new Command('repo-map')
        )
        expect(exitSpy).not.toHaveBeenCalled()
        expect(process.exitCode).toBe(1)
    })

    it('L3: recordAuditRunFromPayload honors injected env instead of global process.env', async () => {
        const dir = makeTempDir()
        const existingDb = path.join(dir, 'real.db')
        fs.writeFileSync(existingDb, '', 'utf-8')
        const missingDb = path.join(dir, 'injected-missing.db')
        const prevDbPath = process.env['DB_PATH']
        process.env['DB_PATH'] = existingDb
        try {
            const res = await recordAuditRunFromPayload(
                {
                    cwd: dir,
                    workspace_id: 'demo-repo',
                    project_number: 1,
                    audit_kind: 'cli-audit',
                    scope_paths: ['src/cli'],
                    pass_count: 1,
                    outcome: 'passed',
                    open_counts: { critical: 0, high: 0, moderate: 0, low: 0 },
                },
                { DB_PATH: missingDb }
            )
            expect(res['success']).toBe(false)
            expect(String(res['error'])).toMatch(/Database file not found or unsafe/i)
        } finally {
            if (prevDbPath === undefined) delete process.env['DB_PATH']
            else process.env['DB_PATH'] = prevDbPath
        }
    })

    it('M2: exportJsonAction sets process.exitCode = 1 without calling process.exit on post-DB-open failure', async () => {
        const dir = makeTempDir()
        const dbPath = path.join(dir, 'test-export.db')
        const configPath = path.join(dir, 'mj.config.json')
        fs.writeFileSync(
            configPath,
            JSON.stringify({ projectRegistry: { 'repo-a': { path: dir, project_number: 1 } } }),
            'utf-8'
        )
        const prevAllowedRoots = process.env['ALLOWED_IO_ROOTS']
        process.env['ALLOWED_IO_ROOTS'] = dir
        const stderrChunks: string[] = []
        vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
            stderrChunks.push(String(chunk))
            return true
        })
        const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
            throw new Error(`EXIT:${String(code)}`)
        }) as never)
        const dirAtDest = path.join(dir, 'out.json')
        fs.mkdirSync(dirAtDest)
        try {
            await exportJsonAction(
                {
                    workspace: 'repo-a',
                    defaultProject: 1,
                    dest: dirAtDest,
                    db: dbPath,
                    config: configPath,
                } as never,
                new Command('export-json')
            )
            expect(exitSpy).not.toHaveBeenCalled()
            expect(process.exitCode).toBe(1)
            expect(stderrChunks.join('')).toContain('JSON export failed:')
        } finally {
            if (prevAllowedRoots === undefined) delete process.env['ALLOWED_IO_ROOTS']
            else process.env['ALLOWED_IO_ROOTS'] = prevAllowedRoots
        }
    })

    it('M4: projectCreateAction and projectUpdateAction reject NUL-byte and oversized --path values', async () => {
        const dir = makeTempDir()
        const configPath = path.join(dir, 'mj.config.json')
        fs.writeFileSync(
            configPath,
            JSON.stringify({ projectRegistry: { 'repo-a': { path: dir, project_number: 1 } } }),
            'utf-8'
        )
        const stderrChunks: string[] = []
        vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
            stderrChunks.push(String(chunk))
            return true
        })
        vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
            throw new Error(`EXIT:${String(code)}`)
        }) as never)

        await expect(
            projectCreateAction(
                'repo-b',
                { path: 'bad\u0000path', config: configPath, skipInit: true },
                new Command('create')
            )
        ).rejects.toThrow('EXIT:1')
        await expect(
            projectCreateAction(
                'repo-b',
                { path: `C:\\${'a'.repeat(4100)}`, config: configPath, skipInit: true },
                new Command('create')
            )
        ).rejects.toThrow('EXIT:1')
        expect(() =>
            projectUpdateAction(
                'repo-a',
                { path: 'bad\u0000path', config: configPath },
                new Command('update')
            )
        ).toThrow('EXIT:1')
        expect(stderrChunks.join('')).toContain('Invalid project path:')
    })

    it('Fresh CLI audit regressions: proto-key rejection, shared relationship aliases, and wildcard default import scope', () => {
        const tmpDir = makeTempDir()
        const metaPath = path.join(tmpDir, 'proto.json')
        fs.writeFileSync(metaPath, '{"__proto__":{"polluted":true}}', 'utf-8')
        expect(() => parseMetadata(metaPath)).toThrow(/Forbidden key '__proto__'/i)
        expect(() => parseFrontmatter('---\n__proto__:\n  polluted: true\n---\nbody')).toThrow(
            /Forbidden key '__proto__'/i
        )
        const aliasYaml = `---\na0: &a0 [1,2,3]\na1: &a1 [*a0,*a0,*a0]\na2: &a2 [*a1,*a1,*a1]\na3: &a3 [*a2,*a2,*a2]\n---\nbody`
        expect(() => parseFrontmatter(aliasYaml)).toThrow(/maximum YAML alias count/i)
        const parsedRels = parseRelationshipArray(
            [{ target_id: 1, relation_type: 'relates-to' }, { target_id: 2, relation_type: 'dependsOn' }],
            '--relationships'
        )
        expect(parsedRels).toEqual([
            { target_id: 1, relation_type: 'references' },
            { target_id: 2, relation_type: 'blocked_by' },
        ])
        expect(() =>
            resolveImportWriteScope(
                { dir: tmpDir },
                { defaultWorkspaceId: '*' } as unknown as Parameters<typeof resolveImportWriteScope>[1]
            )
        ).toThrow(/wildcard|\*/i)
    })

    it('CLI audit: searchAction rejects explicit blank or conflicting query flags before opening DB', async () => {
        const dir = makeTempDir()
        const dbPath = path.join(dir, 'should-not-exist.db')
        const stderrChunks: string[] = []
        vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
            stderrChunks.push(String(chunk))
            return true
        })
        const cmd = new Command('search')

        const cases: Array<[string | undefined, Record<string, unknown>, RegExp]> = [
            ['', { db: dbPath }, /query cannot be blank/i],
            [undefined, { query: '   ', db: dbPath }, /--query cannot be blank/i],
            [undefined, { term: '', db: dbPath }, /--term cannot be blank/i],
            [undefined, { keyword: '  ', db: dbPath }, /--keyword cannot be blank/i],
            ['foo', { query: 'bar', db: dbPath }, /Conflicting search query values.*query.*--query/i],
            [undefined, { query: 'foo', term: 'bar', db: dbPath }, /Conflicting search query values.*--query.*--term/i],
        ]

        for (const [pos, opts, pattern] of cases) {
            stderrChunks.length = 0
            process.exitCode = undefined
            await searchAction(pos, opts as never, cmd)
            expect(process.exitCode).toBe(1)
            expect(fs.existsSync(dbPath)).toBe(false)
            expect(stderrChunks.join('')).toContain('Search failed:')
            expect(stderrChunks.join('')).toMatch(pattern)
        }
    })

    it('CLI audit: searchAction accepts matching trimmed query aliases without conflict', async () => {
        const dir = makeTempDir()
        const dbPath = path.join(dir, 'matching-query.db')
        const stdoutChunks: string[] = []
        const stderrChunks: string[] = []
        vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
            stdoutChunks.push(String(chunk))
            return true
        })
        vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
            stderrChunks.push(String(chunk))
            return true
        })
        const cmd = new Command('search')
        process.exitCode = undefined
        await searchAction(
            'alpha',
            { query: ' alpha ', term: 'alpha', db: dbPath, workspace: 'cli-test-ws', json: true } as never,
            cmd
        )
        expect(process.exitCode).toBeUndefined()
        expect(stderrChunks.join('')).toBe('')
        expect(JSON.parse(stdoutChunks.join(''))).toEqual({ entries: [], matchStrategy: 'fts' })
    })

    it('CLI audit: initAction redacts inline secrets in legacy-entry warnings on stderr', async () => {
        const dir = makeTempDir()
        const fakeSecret = 'ghp_1234567890abcdef1234567890abcdef1234'
        const configPath = path.join(dir, `mcp-${fakeSecret}.json`)
        fs.writeFileSync(
            configPath,
            JSON.stringify({ mcpServers: { 'memory-journal': { command: 'npx', args: [] } } }),
            'utf-8'
        )
        const stdoutChunks: string[] = []
        const stderrChunks: string[] = []
        vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
            stdoutChunks.push(String(chunk))
            return true
        })
        vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
            stderrChunks.push(String(chunk))
            return true
        })
        const cmd = new Command('init')
        await initAction(
            { agent: 'generic', configPath, dryRun: true, json: true } as never,
            cmd
        )
        const stderr = stderrChunks.join('')
        expect(stderr).toContain('Warning:')
        expect(stderr).not.toContain(fakeSecret)
        expect(stderr).toContain('REDACTED')
    })
})
