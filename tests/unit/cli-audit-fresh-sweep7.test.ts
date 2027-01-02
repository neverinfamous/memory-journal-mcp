import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { randomUUID } from 'node:crypto'
import { Command } from 'commander'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ConfigResolver } from '../../src/utils/config-resolver.js'
import { logger } from '../../src/utils/logger.js'
import { buildServerOptions } from '../../src/cli/server-options-builder.js'
import { parseMetadataAnchors } from '../../src/cli/commands/entry-payload-parsers.js'
import { serveAction } from '../../src/cli/commands/serve.js'
import { execAction } from '../../src/cli/commands/exec.js'
import { sessionAction } from '../../src/cli/commands/search.js'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'

const mockState = vi.hoisted(() => ({
    createServerError: null as Error | null,
}))

vi.mock('../../src/server/mcp-server/index.js', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/server/mcp-server/index.js')>()
    return {
        ...actual,
        createServer: async (...args: Parameters<typeof actual.createServer>) => {
            if (mockState.createServerError !== null) {
                throw mockState.createServerError
            }
            return actual.createServer(...args)
        },
    }
})

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-${randomUUID()}-`))
    tempDirs.push(dir)
    return dir
}

afterEach(() => {
    mockState.createServerError = null
    logger.setLevel('info')
    vi.restoreAllMocks()
    process.exitCode = undefined
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop()
        if (dir !== undefined) {
            fs.rmSync(dir, { recursive: true, force: true })
        }
    }
})

describe('CLI Audit Fresh Sweep 7 Regressions', () => {
    it('serveAction bypasses logger.setLevel(critical) gating for fatal startup errors', async () => {
        mockState.createServerError = new Error('Simulated listen EADDRINUSE')
        const stderrChunks: string[] = []
        vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
            stderrChunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
            return true
        })
        vi.spyOn(process, 'exit').mockImplementation((code?: string | number | null) => {
            throw new Error(`PROCESS_EXIT_${String(code)}`)
        })
        const loggerErrorSpy = vi.spyOn(logger, 'error')
        logger.setLevel('critical')

        const cmd = new Command('serve')
        cmd.setOptionValueWithSource('db', ':memory:', 'cli')

        await expect(
            serveAction({ db: ':memory:' }, cmd)
        ).rejects.toThrow('PROCESS_EXIT_1')

        const stderrText = stderrChunks.join('')
        expect(stderrText).toContain('Failed to start server:')
        expect(stderrText).toContain('Simulated listen EADDRINUSE')
        expect(loggerErrorSpy).not.toHaveBeenCalled()
    })

    it('buildServerOptions rejects whitespace-only PROJECT_REGISTRY env var fail-closed', () => {
        const cmd = new Command('serve')
        const configErrors: string[] = []
        const resolver = new ConfigResolver(
            cmd,
            {},
            undefined,
            { skipConfigFile: true, env: { PROJECT_REGISTRY: '   ' } }
        )

        buildServerOptions(resolver, {}, cmd, configErrors, { applyEnvUpdates: false })

        expect(configErrors.length).toBeGreaterThan(0)
        expect(configErrors.some((msg) => /PROJECT_REGISTRY|projectRegistry/i.test(msg))).toBe(true)
    })

    it('execAction --dump-config reflects exec workspace override and clears config-sourced test DB paths', async () => {
        const tmpDir = makeTempDir('cli-exec-dump')
        const configPath = path.join(tmpDir, 'config.json')
        const configData = {
            defaultWorkspaceId: 'old-ws',
            defaultProjectNumber: 42,
            testDbPath: path.join(tmpDir, 'cfg-test.db'),
            testTeamDbPath: path.join(tmpDir, 'cfg-team-test.db'),
        }
        fs.writeFileSync(configPath, JSON.stringify(configData), 'utf-8')

        const stdoutChunks: string[] = []
        vi.spyOn(process.stdout, 'write').mockImplementation(
            (chunk: string | Uint8Array, encodingOrCb?: BufferEncoding | ((err?: Error | null) => void), cb?: (err?: Error | null) => void) => {
                stdoutChunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
                if (typeof encodingOrCb === 'function') encodingOrCb()
                else if (typeof cb === 'function') cb()
                return true
            }
        )
        const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code?: string | number | null) => {
            throw new Error(`PROCESS_EXIT_${String(code)}`)
        })

        const cmd = new Command('exec')
        cmd.setOptionValueWithSource('config', configPath, 'cli')
        cmd.setOptionValueWithSource('workspace', 'new-ws', 'cli')
        cmd.setOptionValueWithSource('dumpConfig', true, 'cli')

        await expect(
            execAction(
                path.join(tmpDir, 'nonexistent.js'),
                { config: configPath, workspace: 'new-ws', dumpConfig: true },
                cmd
            )
        ).rejects.toThrow('PROCESS_EXIT_0')
        expect(exitSpy).toHaveBeenCalledWith(0)

        const dumped = JSON.parse(stdoutChunks.join('')) as Record<string, unknown>
        expect(dumped['defaultWorkspaceId']).toBe('new-ws')
        expect(dumped['defaultProjectNumber']).toBeUndefined()
        expect(dumped['testDbPath']).toBeUndefined()
        expect(dumped['testTeamDbPath']).toBeUndefined()
    })

    it('parseMetadataAnchors rejects own __proto__ keys before Zod z.record parsing', () => {
        const raw = JSON.parse('[{"__proto__":{"polluted":true},"anchor_path":"src/a.ts"}]') as unknown
        expect(() => parseMetadataAnchors(raw)).toThrow(/__proto__|forbidden/i)
    })
})

describe('sessionAction fail-closed query validation', () => {
    it('defaults empty args and flags to searching "session summary"', async () => {
        const tmpDir = makeTempDir('cli-session-default')
        const dbPath = path.join(tmpDir, 'journal.db')
        const db = new DatabaseAdapter(dbPath)
        await db.initialize()
        try {
            db.createEntry({ content: 'session summary for milestone release', workspaceId: 'test-ws' })
            db.createEntry({ content: 'session auth refactor notes', workspaceId: 'test-ws' })
        } finally {
            db.close()
        }

        const stdoutChunks: string[] = []
        vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
            stdoutChunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
            return true
        })

        const cmd = new Command('session')
        const configPath = path.join(tmpDir, 'config.json')
        fs.writeFileSync(configPath, '{}', 'utf-8')
        cmd.setOptionValueWithSource('config', configPath, 'cli')
        cmd.setOptionValueWithSource('db', dbPath, 'cli')
        await sessionAction([], { config: configPath, db: dbPath, workspace: 'test-ws', json: true }, cmd)

        expect(process.exitCode).toBeUndefined()
        const payload = JSON.parse(stdoutChunks.join('')) as { entries: { content: string }[] }
        expect(payload.entries.length).toBe(1)
        expect(payload.entries[0]?.content).toContain('session summary')
    })

    it('combines positional args and --query into "session <args> <query>"', async () => {
        const tmpDir = makeTempDir('cli-session-combined')
        const dbPath = path.join(tmpDir, 'journal.db')
        const db = new DatabaseAdapter(dbPath)
        await db.initialize()
        try {
            db.createEntry({ content: 'session summary for milestone release', workspaceId: 'test-ws' })
            db.createEntry({ content: 'session auth refactor notes', workspaceId: 'test-ws' })
        } finally {
            db.close()
        }

        const stdoutChunks: string[] = []
        vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
            stdoutChunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
            return true
        })

        const cmd = new Command('session')
        const configPath = path.join(tmpDir, 'config.json')
        fs.writeFileSync(configPath, '{}', 'utf-8')
        cmd.setOptionValueWithSource('config', configPath, 'cli')
        cmd.setOptionValueWithSource('db', dbPath, 'cli')
        await sessionAction(['auth'], { config: configPath, db: dbPath, workspace: 'test-ws', query: 'refactor', json: true }, cmd)

        expect(process.exitCode).toBeUndefined()
        const payload = JSON.parse(stdoutChunks.join('')) as { entries: { content: string }[] }
        expect(payload.entries.length).toBe(1)
        expect(payload.entries[0]?.content).toContain('auth refactor')
    })

    it('allows matching duplicate query alias flags without conflict', async () => {
        const tmpDir = makeTempDir('cli-session-dup-alias')
        const dbPath = path.join(tmpDir, 'journal.db')
        const db = new DatabaseAdapter(dbPath)
        await db.initialize()
        try {
            db.createEntry({ content: 'session summary for milestone release', workspaceId: 'test-ws' })
            db.createEntry({ content: 'session auth refactor notes', workspaceId: 'test-ws' })
        } finally {
            db.close()
        }

        const stdoutChunks: string[] = []
        vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
            stdoutChunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
            return true
        })

        const cmd = new Command('session')
        const configPath = path.join(tmpDir, 'config.json')
        fs.writeFileSync(configPath, '{}', 'utf-8')
        cmd.setOptionValueWithSource('config', configPath, 'cli')
        cmd.setOptionValueWithSource('db', dbPath, 'cli')
        await sessionAction([], { config: configPath, db: dbPath, workspace: 'test-ws', query: 'auth', term: 'auth', json: true }, cmd)

        expect(process.exitCode).toBeUndefined()
        const payload = JSON.parse(stdoutChunks.join('')) as { entries: { content: string }[] }
        expect(payload.entries.length).toBe(1)
        expect(payload.entries[0]?.content).toContain('auth refactor')
    })

    it.each([
        ['--query ""', [], { query: '' }],
        ['--term "   "', [], { term: '   ' }],
        ['--keyword ""', [], { keyword: '' }],
        ['blank positional [""]', [''], {}],
        ['mixed positional ["auth", "  "]', ['auth', '  '], {}],
    ] as const)('rejects %s fail-closed before opening SQLite', async (_label, args, extraOpts) => {
        const tmpDir = makeTempDir('cli-session-blank')
        const dbPath = path.join(tmpDir, 'should-not-open.db')
        const stderrChunks: string[] = []
        vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
            stderrChunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
            return true
        })

        const cmd = new Command('session')
        cmd.setOptionValueWithSource('db', dbPath, 'cli')
        await sessionAction([...args], { db: dbPath, ...extraOpts }, cmd)

        expect(process.exitCode).toBe(1)
        expect(stderrChunks.join('')).toContain('Search failed:')
        expect(stderrChunks.join('')).toContain('cannot be blank')
        expect(fs.existsSync(dbPath)).toBe(false)
    })

    it('rejects conflicting query alias flags fail-closed before opening SQLite', async () => {
        const tmpDir = makeTempDir('cli-session-conflict')
        const dbPath = path.join(tmpDir, 'should-not-open.db')
        const stderrChunks: string[] = []
        vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
            stderrChunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
            return true
        })

        const cmd = new Command('session')
        cmd.setOptionValueWithSource('db', dbPath, 'cli')
        await sessionAction([], { db: dbPath, query: 'foo', term: 'bar' }, cmd)

        expect(process.exitCode).toBe(1)
        expect(stderrChunks.join('')).toContain('Search failed:')
        expect(stderrChunks.join('')).toContain('Conflicting search query values')
        expect(fs.existsSync(dbPath)).toBe(false)
    })

    it('rejects blank --workspace fail-closed before opening SQLite', async () => {
        const tmpDir = makeTempDir('cli-session-blank-ws')
        const dbPath = path.join(tmpDir, 'should-not-open.db')
        const stderrChunks: string[] = []
        vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
            stderrChunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
            return true
        })

        const cmd = new Command('session')
        cmd.setOptionValueWithSource('db', dbPath, 'cli')
        await sessionAction([], { db: dbPath, workspace: '   ' }, cmd)

        expect(process.exitCode).toBe(1)
        expect(stderrChunks.join('')).toContain('Search failed:')
        expect(fs.existsSync(dbPath)).toBe(false)
    })

    it('delegates --dump-config with blank --query before query validation', async () => {
        const stdoutChunks: string[] = []
        vi.spyOn(process.stdout, 'write').mockImplementation(
            (chunk: string | Uint8Array, encodingOrCb?: BufferEncoding | ((err?: Error | null) => void), cb?: (err?: Error | null) => void) => {
                stdoutChunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
                if (typeof encodingOrCb === 'function') encodingOrCb()
                else if (typeof cb === 'function') cb()
                return true
            }
        )
        const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code?: string | number | null) => {
            throw new Error(`PROCESS_EXIT_${String(code)}`)
        })

        const cmd = new Command('session')
        cmd.setOptionValueWithSource('dumpConfig', true, 'cli')
        await expect(
            sessionAction([], { query: '', dumpConfig: true }, cmd)
        ).rejects.toThrow('PROCESS_EXIT_0')
        expect(exitSpy).toHaveBeenCalledWith(0)
        expect(JSON.parse(stdoutChunks.join(''))).toBeTypeOf('object')
    })
})
