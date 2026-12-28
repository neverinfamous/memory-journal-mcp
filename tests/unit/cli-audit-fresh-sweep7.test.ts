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
