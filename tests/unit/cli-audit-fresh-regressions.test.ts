import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { Command } from 'commander'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { coreOptionsSchema } from '../../src/cli/schemas.js'
import { normalizeCliArgv } from '../../src/cli/program-argv-helpers.js'
import { resolveServerHostOption } from '../../src/cli/server-options-scope.js'
import {
    buildAuditConfigOption,
    resolvePublicOriginOption,
} from '../../src/cli/server-options-paths.js'
import { assertSafeCliDir } from '../../src/cli/commands/db-helper.js'
import { parseContent } from '../../src/cli/commands/entry-payload.js'
import { searchAction } from '../../src/cli/commands/search.js'
import { ConfigResolver } from '../../src/utils/config-resolver.js'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { createProgram } from '../../src/cli/program.js'

function makeResolver(
    cliOpts: Record<string, unknown>,
    configFileData: Record<string, unknown>,
    env: Record<string, string | undefined>
): ConfigResolver {
    const cmd = new Command()
    const resolver = new ConfigResolver(cmd, cliOpts, undefined, { skipConfigFile: true, env })
    const sources: Record<string, string> = {}
    for (const k of Object.keys(cliOpts)) sources[k] = 'cli'
    vi.spyOn(resolver, 'isCliProvided').mockImplementation((k) => Object.hasOwn(cliOpts, k))
    vi.spyOn(resolver, 'hasConfigFileKey').mockImplementation((k) =>
        Object.hasOwn(configFileData, k)
    )
    vi.spyOn(resolver, 'resolve').mockImplementation((key, envKey) => {
        if (Object.hasOwn(cliOpts, key)) return cliOpts[key]
        if (envKey !== undefined && env[envKey] !== undefined && env[envKey] !== '') {
            return env[envKey]
        }
        if (Object.hasOwn(configFileData, key)) return configFileData[key]
        return undefined
    })
    vi.spyOn(resolver, 'resolveString').mockImplementation((key, envKey) => {
        const val = resolver.resolve(key, envKey)
        return typeof val === 'string' ? val : undefined
    })
    return resolver
}

describe('CLI Audit Fresh Sweep Regressions', () => {
    afterEach(() => {
        vi.restoreAllMocks()
    })

    it('#1: ambient HOST never overrides config-file serverHost and does not leak on stdio', () => {
        const errors: string[] = []
        const catchConfig = <T>(fn: () => T, fallback: T): T => {
            try {
                return fn()
            } catch (e) {
                errors.push(e instanceof Error ? e.message : String(e))
                return fallback
            }
        }
        const cfgResolver = makeResolver({}, { serverHost: '127.0.0.1' }, { HOST: '0.0.0.0' })
        expect(resolveServerHostOption(cfgResolver, catchConfig, true)).toBe('127.0.0.1')
        expect(resolveServerHostOption(cfgResolver, catchConfig, false)).toBe('127.0.0.1')

        const stdioResolver = makeResolver({}, {}, { HOST: '0.0.0.0' })
        expect(resolveServerHostOption(stdioResolver, catchConfig, false)).toBeUndefined()
        expect(resolveServerHostOption(stdioResolver, catchConfig, true)).toBe('0.0.0.0')
        expect(errors).toEqual([])
    })

    it('#2: resolvePublicOriginOption enforces RFC 9728 WWW-Authenticate header safety', () => {
        const valid = makeResolver({ publicOrigin: '  https://api.example.com/mcp  ' }, {}, {})
        expect(resolvePublicOriginOption(valid)).toBe('https://api.example.com/mcp')

        const badCases = [
            'https://api.example.com\r\n',
            '\thttps://api.example.com',
            'https://api.example.com/\x07bad',
            'https://api.example.com/café',
            'https://api.example.com/"quote',
            'https://api.example.com/back\\slash',
            'https://api.example.com/#frag',
            'https://user:pass@api.example.com',
            'ftp://api.example.com',
            `https://api.example.com/${'a'.repeat(2040)}`,
        ]
        for (const bad of badCases) {
            const resolver = makeResolver({ publicOrigin: bad }, {}, {})
            expect(() => resolvePublicOriginOption(resolver)).toThrow(/public-origin/i)
        }
        expect(resolvePublicOriginOption(makeResolver({}, {}, { PUBLIC_ORIGIN: '' }))).toBeUndefined()
    })

    it('#4: buildAuditConfigOption validates audit flags/env eagerly even when auditLog is unset', () => {
        const errors: string[] = []
        const catchConfig = <T>(fn: () => T, fallback: T): T => {
            try {
                return fn()
            } catch (e) {
                errors.push(e instanceof Error ? e.message : String(e))
                return fallback
            }
        }
        const cmd = new Command()
        cmd.option('--audit-log-max-size <bytes>')
        const resolver = new ConfigResolver(
            cmd,
            { auditLogMaxSize: 'banana' },
            undefined,
            { skipConfigFile: true, env: { AUDIT_REDACT: 'maybe', AUDIT_READS: 'invalid' } }
        )
        const result = buildAuditConfigOption(resolver, catchConfig)
        expect(result).toBeUndefined()
        expect(errors.length).toBeGreaterThanOrEqual(3)
    })

    it('#5: coreOptionsSchema rejects invalid logLevel, instructionLevel, and maxToolInputElements', () => {
        expect(coreOptionsSchema.safeParse({ logLevel: 'info' }).success).toBe(true)
        expect(coreOptionsSchema.safeParse({ logLevel: 'bogus' }).success).toBe(false)
        expect(coreOptionsSchema.safeParse({ instructionLevel: 'full' }).success).toBe(true)
        expect(coreOptionsSchema.safeParse({ instructionLevel: 'verbose' }).success).toBe(false)
        expect(coreOptionsSchema.safeParse({ maxToolInputElements: 'infinity' }).success).toBe(true)
        expect(coreOptionsSchema.safeParse({ maxToolInputElements: '0' }).success).toBe(true)
        expect(coreOptionsSchema.safeParse({ maxToolInputElements: '-5' }).success).toBe(false)
        expect(coreOptionsSchema.safeParse({ maxToolInputElements: '1.5' }).success).toBe(false)
    })

    it('#8: assertSafeCliDir enforces configuredAllowedRoots when provided', async () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), `mj-cli-dir-${crypto.randomUUID()}-`))
        const allowed = path.join(tmpRoot, 'allowed')
        const outside = path.join(tmpRoot, 'outside')
        fs.mkdirSync(allowed, { recursive: true })
        fs.mkdirSync(outside, { recursive: true })
        try {
            await expect(assertSafeCliDir(outside, 'markdown export', [allowed])).rejects.toThrow()
            await expect(assertSafeCliDir(allowed, 'markdown export', [allowed])).resolves.toBe(
                path.resolve(allowed)
            )
        } finally {
            fs.rmSync(tmpRoot, { recursive: true, force: true })
        }
    })

    it('#10: normalizeCliArgv preserves value after commit --rescore', () => {
        const program = createProgram()
        program.command('commit [args...]')
        const normalized = normalizeCliArgv(
            ['node', 'memory-journal-mcp', 'commit', '--rescore', '--foo_bar'],
            program
        )
        expect(normalized[normalized.length - 1]).toBe('--foo_bar')
    })

    it('#13: parseContent refuses interactive prompt under TERM=dumb', async () => {
        const prevTerm = process.env['TERM']
        const prevStdinTty = process.stdin.isTTY
        const prevStdoutTty = process.stdout.isTTY
        const prevStderrTty = process.stderr.isTTY
        const stderrWrite = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
        process.env['TERM'] = 'dumb'
        Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true })
        Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true })
        Object.defineProperty(process.stderr, 'isTTY', { value: true, configurable: true })
        try {
            await expect(parseContent({})).rejects.toThrow()
            expect(stderrWrite).toHaveBeenCalledWith(
                expect.stringContaining('Must provide either --file')
            )
        } finally {
            if (prevTerm === undefined) delete process.env['TERM']
            else process.env['TERM'] = prevTerm
            Object.defineProperty(process.stdin, 'isTTY', { value: prevStdinTty, configurable: true })
            Object.defineProperty(process.stdout, 'isTTY', { value: prevStdoutTty, configurable: true })
            Object.defineProperty(process.stderr, 'isTTY', { value: prevStderrTty, configurable: true })
        }
    })

    it('#12: searchAction uses default limit 50 when options.limit is omitted', async () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), `mj-cli-search-${crypto.randomUUID()}-`))
        const dbPath = path.join(tmpRoot, 'test.db')
        const seedDb = new DatabaseAdapter(dbPath)
        await seedDb.initialize()
        try {
            for (let i = 0; i < 55; i++) {
                seedDb.createEntry({ content: `clilimitneedle entry ${String(i)}`, workspaceId: 'cli-test-ws' })
            }
        } finally {
            seedDb.close()
        }
        const searchSpy = vi.spyOn(DatabaseAdapter.prototype, 'searchEntries')
        const stdoutChunks: string[] = []
        const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
            stdoutChunks.push(String(chunk))
            return true
        })
        const cmd = new Command()
        cmd.option('--db <path>')
        cmd.option('--workspace <id>')
        cmd.option('--json')
        cmd.setOptionValueWithSource('db', dbPath, 'cli')
        cmd.setOptionValueWithSource('workspace', 'cli-test-ws', 'cli')
        cmd.setOptionValueWithSource('json', true, 'cli')
        try {
            await searchAction('clilimitneedle', { db: dbPath, workspace: 'cli-test-ws', json: true }, cmd)
            expect(searchSpy).toHaveBeenCalledWith(
                'clilimitneedle',
                expect.objectContaining({ limit: 50 })
            )
            expect(stdoutSpy).toHaveBeenCalled()
            const parsed = JSON.parse(stdoutChunks.join('')) as { entries?: unknown[] }
            expect(parsed.entries?.length).toBe(50)
        } finally {
            fs.rmSync(tmpRoot, { recursive: true, force: true })
        }
    })
})
