import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { Command } from 'commander'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { colorizeStderrError, formatCliError } from '../../src/cli/commands/cli-output.js'
import {
    assertSafeInitTargetPathSync,
    executeInitOnboarding,
    initAction,
} from '../../src/cli/commands/init.js'
import { buildMcpServerEntry } from '../../src/cli/commands/init-clients.js'
import {
    discoverDefaultConfigPath,
    isSafeCliPath,
    parseEnvProjectRegistry,
    withScopedSqlCipherEnv,
} from '../../src/cli/commands/audit-trust-env.js'
import {
    parseStdinAuditTrustRequest,
    resolveStagedAuditTrustInProcess,
} from '../../src/cli/commands/audit-trust.js'
import { queryAuditRunsFromPayload } from '../../src/cli/commands/audit-trust-query.js'
import { recordAuditRunFromPayload } from '../../src/cli/commands/audit-trust-record.js'
import { redactConfig } from '../../src/cli/dump-config.js'
import { addServerOptions } from '../../src/cli/option-groups.js'
import { normalizeCliArgv } from '../../src/cli/program-argv-helpers.js'
import {
    adminRepoMapOptionsSchema,
    createEntryOptionsSchema,
    safeCoerceDefaultProject,
    safeCoercePositiveInt,
    searchOptionsSchema,
} from '../../src/cli/schemas.js'
import { extractLooseCliOptions } from '../../src/cli/commands/entry-payload-helpers.js'
import {
    parseContent,
    parseFrontmatter,
    parseMetadata,
    parseRelatedTo,
} from '../../src/cli/commands/entry-payload.js'
import { writeSafeCliOutputFile } from '../../src/cli/commands/db-helper.js'
import { collectExternalMarkdownFiles } from '../../src/cli/commands/io-external-helpers.js'
import { validateProjectRegistryObject } from '../../src/cli/server-options-parsers.js'
import { resolveNonBlankStringOption } from '../../src/cli/server-options-groups.js'
import { ValidationError } from '../../src/types/errors.js'
import { ConfigResolver } from '../../src/utils/config-resolver.js'
import { readSafeRegularConfigTextSync } from '../../src/utils/config-file-safety.js'
import { resolveRegistryConfigPath } from '../../src/utils/registry-config-file.js'

const tempDirs: string[] = []

function makeTempDir(): string {
    const dir = path.join(os.tmpdir(), `mj-cli-audit-${crypto.randomUUID()}`)
    fs.mkdirSync(dir, { recursive: true })
    tempDirs.push(dir)
    return dir
}

afterEach(() => {
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop()
        if (dir !== undefined) {
            fs.rmSync(dir, { recursive: true, force: true })
        }
    }
    vi.restoreAllMocks()
})

describe('CLI Hardening Audit Regression Tests', () => {
    it('strips ANSI CSI/OSC and C0/C1 control sequences unconditionally in formatCliError', () => {
        const dirty = '\x1b[31mError:\x1b[0m \x1b]0;title\x07bad\x00\x07\x9b31mmsg\nnext'
        const cleaned = formatCliError(new Error(dirty))
        expect(cleaned).toBe('Error: badmsg\nnext')
        expect(cleaned).not.toContain('\x1b')
        expect(cleaned).not.toContain('\x00')
        expect(cleaned).not.toContain('\x9b')
    })

    it('gates colorizeStderrError on stderr.isTTY and NO_COLOR', () => {
        const prevNoColor = process.env['NO_COLOR']
        process.env['NO_COLOR'] = '1'
        try {
            expect(colorizeStderrError('Error:')).toBe('Error:')
        } finally {
            if (prevNoColor === undefined) {
                delete process.env['NO_COLOR']
            } else {
                process.env['NO_COLOR'] = prevNoColor
            }
        }
    })

    it('redactConfig returns null-prototype records, strips __proto__, redacts dsn/bearer flags, and normalizes Infinity', () => {
        const input = JSON.parse(
            '{"__proto__":{"polluted":true},"note":"--bearer=abc1234567890 --dsn=postgres://u:p@h/db","limit":1}'
        ) as Record<string, unknown>
        input['inf'] = Number.POSITIVE_INFINITY

        const redacted = redactConfig(input) as Record<string, unknown>
        expect(Object.getPrototypeOf(redacted)).toBeNull()
        expect(Object.hasOwn(redacted, '__proto__')).toBe(false)
        expect(redacted['inf']).toBeNull()
        expect(redacted['note']).toContain('--bearer=[REDACTED]')
        expect(redacted['note']).toContain('--dsn=[REDACTED]')
    })

    it('normalizeCliArgv preserves argv[0..1] untouched', () => {
        const out = normalizeCliArgv(['C:\\node_exec\\node.exe', 'C:\\my_cli\\index.js', '--dry_run', '--', '--keep_underscore'])
        expect(out[0]).toBe('C:\\node_exec\\node.exe')
        expect(out[1]).toBe('C:\\my_cli\\index.js')
        expect(out[2]).toBe('--dry-run')
        expect(out[3]).toBe('--')
        expect(out[4]).toBe('--keep_underscore')
    })

    it('schemas reject unsafe 1e20 integers, decimal strings, out-of-bounds values, and unknown strict keys', () => {
        expect(safeCoercePositiveInt.safeParse(1e20).success).toBe(false)
        expect(safeCoercePositiveInt.safeParse('100000000000000000000.0').success).toBe(false)
        expect(safeCoerceDefaultProject.safeParse(1e20).success).toBe(false)
        expect(adminRepoMapOptionsSchema.safeParse({ depth: 5 }).success).toBe(false)
        expect(adminRepoMapOptionsSchema.safeParse({ maxEntries: 251 }).success).toBe(false)
        expect(searchOptionsSchema.safeParse({ limit: 10001 }).success).toBe(false)
        expect(createEntryOptionsSchema.safeParse({ trustScore: 1.5 }).success).toBe(false)
        expect(createEntryOptionsSchema.safeParse({ unknownBogusFlag: true }).success).toBe(false)
    })

    it('extractLooseCliOptions fails closed on invalid known keys while allowing alias keys', () => {
        const ok = extractLooseCliOptions(createEntryOptionsSchema, { tag: 'x', trustScore: '0.8' })
        expect(ok.tag).toBe('x')
        expect(ok.trustScore).toBe(0.8)
        expect(() => extractLooseCliOptions(createEntryOptionsSchema, { trustScore: '1.5' })).toThrow()
    })

    it('parseContent skips interactive prompts when json is true', async () => {
        await expect(parseContent({ json: true })).rejects.toThrow()
    })

    it('parseFrontmatter and parseMetadata strip __proto__ and preserve scalar YAML body', () => {
        const scalar = parseFrontmatter('---\njust a scalar\n---\nbody')
        expect(scalar.body).toBe('---\njust a scalar\n---\nbody')

        const dir = makeTempDir()
        const metaFile = path.join(dir, 'meta.json')
        fs.writeFileSync(metaFile, '{"__proto__":{"polluted":true},"ok":"yes"}', 'utf-8')
        expect(() => parseMetadata(metaFile)).toThrow(/Forbidden key '__proto__'/i)
    })

    it('parseRelatedTo fails closed on blank strings and empty comma segments', () => {
        expect(() => parseRelatedTo('')).toThrow()
        expect(() => parseRelatedTo('1,,2')).toThrow()
        expect(parseRelatedTo('1, 2')).toEqual([1, 2])
    })

    it('writeSafeCliOutputFile writes atomically and leaves no temp files', async () => {
        const dir = makeTempDir()
        const out = path.join(dir, 'out.txt')
        await writeSafeCliOutputFile(out, '--out', 'hello world')
        expect(fs.readFileSync(out, 'utf-8')).toBe('hello world')
        expect(fs.readdirSync(dir)).toEqual(['out.txt'])
    })

    it('readSafeRegularConfigTextSync enforces maxBytes via bounded reads', () => {
        const dir = makeTempDir()
        const cfg = path.join(dir, 'cfg.json')
        fs.writeFileSync(cfg, '{"a":"1234567890"}', 'utf-8')
        expect(() => readSafeRegularConfigTextSync(cfg, 5)).toThrow(/maximum allowed size/i)
    })

    it('resolveNonBlankStringOption rejects explicit blank CLI flags', () => {
        const stubCmd = {
            name: () => 'serve',
            getOptionValueSource: (k: string) => (k === 'oauthIssuer' ? 'cli' : undefined),
        }
        const resolver = new ConfigResolver(stubCmd, { oauthIssuer: '   ' }, undefined)
        expect(() => resolveNonBlankStringOption(resolver, 'oauthIssuer', 'OAUTH_ISSUER')).toThrow(
            /Invalid blank oauthIssuer/
        )
    })

    it('validateProjectRegistryObject validates absolute non-temp paths and rejects relative paths', () => {
        const validMissingDir = path.resolve(process.cwd(), 'nonexistent-cli-audit-dir')
        const res = validateProjectRegistryObject({
            myproj: { path: validMissingDir, project_number: 5 },
        })
        expect(res?.['myproj']?.path).toBe(validMissingDir)
        expect(() =>
            validateProjectRegistryObject({
                myproj: { path: 'relative/path' },
            })
        ).toThrow(/absolute path/i)
    })

    it('collectExternalMarkdownFiles rejects negative or out-of-range limit', async () => {
        const dir = makeTempDir()
        await expect(collectExternalMarkdownFiles(dir, 'obsidian', -1)).rejects.toThrow(
            /Invalid external import limit/
        )
    })

    it('AG1: every CLI flag emitted by buildMcpServerEntry parses cleanly through serve Commander options', () => {
        const serveCmd = new Command('serve')
        serveCmd.exitOverride()
        addServerOptions(serveCmd)

        for (const runner of ['global', 'npx'] as const) {
            for (const platform of ['win32', 'linux'] as const) {
                const entry = buildMcpServerEntry({
                    agent: 'claude-code',
                    runner,
                    platform,
                    toolFilter: 'codemode',
                    dbPath: path.join(os.tmpdir(), 'mj-parity.db'),
                })
                const rawArgs = entry.args ?? []
                const serverArgs =
                    runner === 'global'
                        ? rawArgs
                        : rawArgs.slice(rawArgs.indexOf('memory-journal-mcp') + 1)
                expect(serverArgs).toContain('--db')
                expect(serverArgs).not.toContain('--db-path')
                expect(() => serveCmd.parse(['node', 'cli', ...serverArgs], { from: 'node' })).not.toThrow()
            }
        }
    })

    it('init --register-project respects injected ctx.homeDir and ctx.env without leaking process.env', () => {
        const root = makeTempDir()
        const cwdDir = path.join(root, 'repo')
        const fakeHome = path.join(root, 'home')
        fs.mkdirSync(cwdDir, { recursive: true })
        fs.mkdirSync(fakeHome, { recursive: true })
        const res = executeInitOnboarding(
            'cursor',
            { registerProject: true, projectName: 'isolated-proj', projectNumber: 77 },
            { cwd: cwdDir, homeDir: fakeHome, platform: 'linux', env: {} }
        )
        expect(res.projectRegistration?.configPath).toBe(
            path.resolve(fakeHome, '.gemini', 'config', 'memory-journal.config.json')
        )
        expect(fs.existsSync(res.projectRegistration?.configPath ?? '')).toBe(true)
    })

    it('initAction fast-fails with missing --agent when NonInteractive is set', async () => {
        const stderrChunks: string[] = []
        vi.spyOn(process.stderr, 'write').mockImplementation((c) => {
            stderrChunks.push(typeof c === 'string' ? c : Buffer.from(c).toString())
            return true
        })
        vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
            throw new Error(`EXIT_${String(code)}`)
        }) as never)
        const prevCi = process.env['CI']
        const prevNi = process.env['NonInteractive']
        try {
            Reflect.deleteProperty(process.env, 'CI')
            process.env['NonInteractive'] = '1'
            await expect(initAction({}, new Command('init'))).rejects.toThrow('EXIT_1')
            expect(stderrChunks.join('')).toContain('Missing required --agent')
        } finally {
            if (prevCi === undefined) Reflect.deleteProperty(process.env, 'CI')
            else process.env['CI'] = prevCi
            if (prevNi === undefined) Reflect.deleteProperty(process.env, 'NonInteractive')
            else process.env['NonInteractive'] = prevNi
        }
    })

    it('assertSafeInitTargetPathSync accepts default path under canonicalized root and rejects escaping target', () => {
        const root = makeTempDir()
        const cwdDir = path.join(root, 'repo')
        const homeDir = path.join(root, 'home')
        fs.mkdirSync(cwdDir, { recursive: true })
        fs.mkdirSync(homeDir, { recursive: true })
        expect(() =>
            assertSafeInitTargetPathSync({
                targetPath: path.join(cwdDir, '.mcp.json'),
                scope: 'project',
                customConfigPath: false,
                cwd: cwdDir,
                homeDir,
            })
        ).not.toThrow()
        expect(() =>
            assertSafeInitTargetPathSync({
                targetPath: path.join(homeDir, 'escape.json'),
                scope: 'project',
                customConfigPath: false,
                cwd: cwdDir,
                homeDir,
            })
        ).toThrow()
    })

    it('discoverDefaultConfigPath with explicit empty env ignores global MEMORY_JOURNAL_CONFIG', () => {
        const dir = makeTempDir()
        const prev = process.env['MEMORY_JOURNAL_CONFIG']
        try {
            process.env['MEMORY_JOURNAL_CONFIG'] = path.join(dir, 'should-not-leak.json')
            const found = discoverDefaultConfigPath(dir, {})
            expect(found).not.toContain('should-not-leak.json')
            expect(found).toBe(path.resolve(os.homedir(), '.gemini', 'config', 'memory-journal.config.json'))
        } finally {
            if (prev === undefined) Reflect.deleteProperty(process.env, 'MEMORY_JOURNAL_CONFIG')
            else process.env['MEMORY_JOURNAL_CONFIG'] = prev
        }
    })

    it('parseEnvProjectRegistry redacts inline secrets in malformed JSON stderr warning', () => {
        const stderrChunks: string[] = []
        vi.spyOn(process.stderr, 'write').mockImplementation((c) => {
            stderrChunks.push(typeof c === 'string' ? c : Buffer.from(c).toString())
            return true
        })
        const res = parseEnvProjectRegistry({
            PROJECT_REGISTRY: '{bad ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890}',
        })
        expect(res).toBeUndefined()
        const output = stderrChunks.join('')
        expect(output).toContain('malformed PROJECT_REGISTRY')
        expect(output).not.toContain('ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890')
    })

    it('withScopedSqlCipherEnv cleanup callback is idempotent across duplicate calls', () => {
        const dir = makeTempDir()
        const fakeDb = path.join(dir, 'enc.db')
        fs.writeFileSync(fakeDb, Buffer.alloc(64, 0xaa))
        fs.writeFileSync(path.join(dir, '.env'), 'MJ_DB_ENCRYPTION_KEY=temp_test_key\n', 'utf-8')
        const prevEnc = process.env['DB_ENCRYPTION_KEY']
        const prevMj = process.env['MJ_DB_ENCRYPTION_KEY']
        try {
            Reflect.deleteProperty(process.env, 'DB_ENCRYPTION_KEY')
            Reflect.deleteProperty(process.env, 'MJ_DB_ENCRYPTION_KEY')
            const restore = withScopedSqlCipherEnv(fakeDb, dir)
            expect(process.env['MJ_DB_ENCRYPTION_KEY']).toBe('temp_test_key')
            restore()
            expect(process.env['MJ_DB_ENCRYPTION_KEY']).toBeUndefined()
            process.env['MJ_DB_ENCRYPTION_KEY'] = 'subsequent_key'
            restore()
            expect(process.env['MJ_DB_ENCRYPTION_KEY']).toBe('subsequent_key')
        } finally {
            if (prevEnc === undefined) Reflect.deleteProperty(process.env, 'DB_ENCRYPTION_KEY')
            else process.env['DB_ENCRYPTION_KEY'] = prevEnc
            if (prevMj === undefined) Reflect.deleteProperty(process.env, 'MJ_DB_ENCRYPTION_KEY')
            else process.env['MJ_DB_ENCRYPTION_KEY'] = prevMj
        }
    })

    it('resolveStagedAuditTrustInProcess fails closed on blank explicit configPath', async () => {
        const dir = makeTempDir()
        const res = await resolveStagedAuditTrustInProcess({
            cwd: dir,
            configPath: '   ',
            workspaceId: 'test-ws',
            projectNumber: 1,
            stagedPaths: [],
        })
        expect(res.mode).toBe('fallback')
        expect(res.trustScore).toBe(res.baselineScore)
        expect(res.criticalBlocker).toBe(false)
    })

    it('recordAuditRunFromPayload rejects forbidden prototype keys before copying payload', async () => {
        const dir = makeTempDir()
        const payload = JSON.parse(`{"__proto__":{"polluted":true},"cwd":${JSON.stringify(dir)}}`) as unknown
        const res = await recordAuditRunFromPayload(payload)
        expect(res['success']).toBe(false)
        expect(String(res['error'] ?? '')).toMatch(/forbidden payload key/i)

        const nestedPayload = JSON.parse(
            `{"cwd":${JSON.stringify(dir)},"open_counts":{"__proto__":{"critical":99}}}`
        ) as unknown
        const nestedRes = await recordAuditRunFromPayload(nestedPayload)
        expect(nestedRes['success']).toBe(false)
        expect(String(nestedRes['error'] ?? '')).toMatch(/forbidden nested key/i)
    })

    it('discoverDefaultConfigPath throws ValidationError on unsafe MEMORY_JOURNAL_CONFIG', () => {
        const dir = makeTempDir()
        expect(() =>
            discoverDefaultConfigPath(dir, {
                MEMORY_JOURNAL_CONFIG: '\\\\server\\share\\config.json',
            })
        ).toThrow(ValidationError)
        expect(() =>
            discoverDefaultConfigPath(dir, {
                MEMORY_JOURNAL_CONFIG: 'bad\x00config.json',
            })
        ).toThrow(ValidationError)
    })

    it('initAction fails closed without prompting when stderr.isTTY is false even if stdin/stdout are TTY', async () => {
        const stderrChunks: string[] = []
        vi.spyOn(process.stderr, 'write').mockImplementation((c) => {
            stderrChunks.push(typeof c === 'string' ? c : Buffer.from(c).toString())
            return true
        })
        vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
            throw new Error(`EXIT_${String(code ?? 0)}`)
        }) as never)
        const stdinDesc = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY')
        const stdoutDesc = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY')
        const stderrDesc = Object.getOwnPropertyDescriptor(process.stderr, 'isTTY')
        const prevCi = process.env['CI']
        const prevNonInteractive = process.env['NonInteractive']
        try {
            Reflect.deleteProperty(process.env, 'CI')
            Reflect.deleteProperty(process.env, 'NonInteractive')
            Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true })
            Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true })
            Object.defineProperty(process.stderr, 'isTTY', { value: false, configurable: true })
            const cmd = new Command('init').option('--json')
            await expect(initAction({}, cmd)).rejects.toThrow('EXIT_1')
            expect(stderrChunks.join('')).toContain('Missing required --agent')
        } finally {
            if (stdinDesc) Object.defineProperty(process.stdin, 'isTTY', stdinDesc)
            else Reflect.deleteProperty(process.stdin, 'isTTY')
            if (stdoutDesc) Object.defineProperty(process.stdout, 'isTTY', stdoutDesc)
            else Reflect.deleteProperty(process.stdout, 'isTTY')
            if (stderrDesc) Object.defineProperty(process.stderr, 'isTTY', stderrDesc)
            else Reflect.deleteProperty(process.stderr, 'isTTY')
            if (prevCi !== undefined) process.env['CI'] = prevCi
            if (prevNonInteractive !== undefined) process.env['NonInteractive'] = prevNonInteractive
        }
    })

    it('resolveRegistryConfigPath honors injected env and homeDir ignoring global process.env', () => {
        const dir = makeTempDir()
        const decoyConfigPath = path.join(dir, 'decoy-global.json')
        const envConfigPath = path.join(dir, 'custom-registry.json')
        const fakeHome = path.join(dir, 'fake-home')
        const prevEnv = process.env['MEMORY_JOURNAL_CONFIG']
        try {
            process.env['MEMORY_JOURNAL_CONFIG'] = decoyConfigPath
            expect(
                resolveRegistryConfigPath(undefined, { MEMORY_JOURNAL_CONFIG: envConfigPath }, fakeHome)
            ).toBe(path.resolve(envConfigPath))
            expect(resolveRegistryConfigPath(undefined, {}, fakeHome)).toBe(
                path.resolve(fakeHome, '.gemini', 'config', 'memory-journal.config.json')
            )
            const explicitPath = path.join(dir, 'explicit.json')
            expect(
                resolveRegistryConfigPath(explicitPath, { MEMORY_JOURNAL_CONFIG: envConfigPath }, fakeHome)
            ).toBe(path.resolve(explicitPath))
            expect(() =>
                resolveRegistryConfigPath(undefined, { MEMORY_JOURNAL_CONFIG: '   ' }, fakeHome)
            ).toThrow(ValidationError)
            expect(resolveRegistryConfigPath(undefined, { MEMORY_JOURNAL_CONFIG: '' }, fakeHome)).toBe(
                path.resolve(fakeHome, '.gemini', 'config', 'memory-journal.config.json')
            )
            expect(() => resolveRegistryConfigPath('   ', {}, fakeHome)).toThrow(ValidationError)
            expect(() =>
                resolveRegistryConfigPath('\\\\server\\share\\config.json', {}, fakeHome)
            ).toThrow(ValidationError)
            expect(() => resolveRegistryConfigPath('bad\x00config.json', {}, fakeHome)).toThrow(
                ValidationError
            )
        } finally {
            if (prevEnv === undefined) Reflect.deleteProperty(process.env, 'MEMORY_JOURNAL_CONFIG')
            else process.env['MEMORY_JOURNAL_CONFIG'] = prevEnv
        }
    })

    it('queryAuditRunsFromPayload strips ANSI/C0/C1 sequences from error responses unconditionally', async () => {
        const dir = makeTempDir()
        const res = await queryAuditRunsFromPayload({
            cwd: dir,
            audit_kind: '\x1b[31mbad\x00kind\x9b\x1b[0m',
        })
        expect(res.success).toBe(false)
        if (!res.success) {
            expect(res.error).not.toContain('\x1b')
            expect(res.error).not.toContain('\x00')
            expect(res.error).not.toContain('\x9b')
            expect(res.error).toContain('badkind')
        }
    })

    it('rejects forbidden/wildcard workspaceId in parseStdinAuditTrustRequest and C1/line-separator chars in isSafeCliPath', () => {
        expect(parseStdinAuditTrustRequest({ cwd: '/repo', workspaceId: '__proto__' })).toBeNull()
        expect(parseStdinAuditTrustRequest({ cwd: '/repo', workspaceId: 'constructor' })).toBeNull()
        expect(parseStdinAuditTrustRequest({ cwd: '/repo', workspaceId: 'prototype' })).toBeNull()
        expect(parseStdinAuditTrustRequest({ cwd: '/repo', workspaceId: '*' })).toBeNull()
        expect(parseStdinAuditTrustRequest({ cwd: '/repo', workspaceId: 'bad\x1bws' })).toBeNull()
        expect(parseStdinAuditTrustRequest({ cwd: '/repo', workspaceId: 'valid-ws' })).not.toBeNull()
        expect(isSafeCliPath('/repo/bad\u0085path')).toBe(false)
        expect(isSafeCliPath('/repo/bad\u2028path')).toBe(false)
        expect(isSafeCliPath('/repo/bad\u2029path')).toBe(false)
    })

    it('recordAuditRunFromPayload strips ANSI/C0/C1 sequences from error responses', async () => {
        const dir = makeTempDir()
        const payload = Object.create(null) as Record<string, unknown>
        payload['cwd'] = dir
        payload['bad\x1b[31mkey\x9b'] = 'x'
        const res = await recordAuditRunFromPayload(payload)
        expect(res['success']).toBe(false)
        const errText = String(res['error'] ?? '')
        expect(errText).not.toContain('\x1b')
        expect(errText).not.toContain('\x9b')
    })
})
