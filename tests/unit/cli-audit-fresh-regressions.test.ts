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
import {
    buildEntryPayload,
    parseContent,
    parseRelatedTo,
    parseRelationships,
} from '../../src/cli/commands/entry-payload.js'
import {
    parseMetadataAnchors,
    parseRelationshipArray,
} from '../../src/cli/commands/entry-payload-parsers.js'
import {
    applyCliEntryFlagAliases,
    resolveAutoContext,
    resolveEntryTypeAndTags,
    resolveScoresAndValidation,
} from '../../src/cli/commands/entry-payload-helpers.js'
import { ValidationError } from '../../src/types/errors.js'
import { createEntryAction } from '../../src/cli/commands/entry.js'
import { projectUpdateAction } from '../../src/cli/commands/project.js'
import { updateEntryAction } from '../../src/cli/commands/entry-update-action.js'
import * as cliInputReader from '../../src/cli/commands/cli-input-reader.js'
import { searchAction } from '../../src/cli/commands/search.js'
import { readProjectRegistryFile } from '../../src/utils/registry-config-file.js'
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

    it('M1: readProjectRegistryFile rejects config path under a symlinked ancestor directory', () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), `mj-cli-sym-${crypto.randomUUID()}-`))
        try {
            const realDir = path.join(tmpRoot, 'real')
            const linkDir = path.join(tmpRoot, 'link')
            fs.mkdirSync(realDir, { recursive: true })
            fs.writeFileSync(path.join(realDir, 'config.json'), JSON.stringify({ projectRegistry: {} }))
            fs.symlinkSync(realDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir')
            expect(() => readProjectRegistryFile(path.join(linkDir, 'config.json'))).toThrow(
                /Ancestor directory is a symlink/i
            )
        } finally {
            fs.rmSync(tmpRoot, { recursive: true, force: true })
        }
    })

    it('M2: CLI relationship and anchor parsers enforce MCP CreateEntrySchema caps', () => {
        const tooManyRels = Array.from({ length: 101 }, (_, i) => ({
            target_id: i + 1,
            relation_type: 'references',
        }))
        expect(() => parseRelationshipArray(tooManyRels, '--relationships')).toThrow(
            /Too many relationships/i
        )
        const tooManyIds = Array.from({ length: 101 }, (_, i) => String(i + 1)).join(',')
        expect(() => parseRelatedTo(tooManyIds)).toThrow(/Too many --related-to entries/i)
        expect(() =>
            buildEntryPayload(
                {
                    relationships: JSON.stringify(
                        Array.from({ length: 60 }, (_, i) => ({
                            target_id: i + 1,
                            relation_type: 'references',
                        }))
                    ),
                    relatedTo: Array.from({ length: 41 }, (_, i) => String(i + 100)).join(','),
                },
                {}
            )
        ).toThrow(/Too many combined relationships/i)
        expect(() =>
            parseMetadataAnchors(Array.from({ length: 101 }, (_, i) => `src/f${String(i)}.ts`))
        ).toThrow(/Too many metadata\.anchors/i)
        expect(() => parseMetadataAnchors([`src/${'a'.repeat(500)}.ts`])).toThrow(
            /anchor_path exceeds maximum length/i
        )
        expect(() =>
            parseMetadataAnchors([{ anchor_path: 'src/a.ts', anchor_type: 't'.repeat(65) }])
        ).toThrow(/anchor_type exceeds maximum length/i)
    })

    it('M3: auto_context, tags, and sessionId enforce MCP CreateEntrySchema length/count caps', () => {
        expect(() => resolveAutoContext('x'.repeat(100_001), undefined, {})).toThrow(
            /auto_context exceeds maximum length/i
        )
        expect(() =>
            resolveEntryTypeAndTags(
                { tags: Array.from({ length: 101 }, (_, i) => `t${String(i)}`).join(',') },
                {}
            )
        ).toThrow(/Too many tags/i)
        expect(() => resolveEntryTypeAndTags({ tags: 'a'.repeat(101) }, {})).toThrow(
            /Tag exceeds maximum length/i
        )
        expect(() =>
            resolveScoresAndValidation({ sessionId: 's'.repeat(256) }, {})
        ).toThrow(/Session ID exceeds maximum length/i)
    })

    it('L1: project update --rename rejects leading/trailing control whitespace before trim', () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), `mj-cli-ren-${crypto.randomUUID()}-`))
        try {
            const cfgPath = path.join(tmpRoot, 'memory-journal.config.json')
            const repoDir = path.join(tmpRoot, 'repo')
            fs.mkdirSync(repoDir, { recursive: true })
            fs.writeFileSync(
                cfgPath,
                JSON.stringify({ projectRegistry: { myproj: { path: repoDir } } })
            )
            const stderrChunks: string[] = []
            vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
                stderrChunks.push(String(chunk))
                return true
            })
            const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
                throw new Error(`EXIT_${String(code ?? 0)}`)
            }) as never)
            const cmd = new Command()
            cmd.option('--config <path>')
            cmd.option('--rename <name>')
            cmd.setOptionValueWithSource('config', cfgPath, 'cli')
            cmd.setOptionValueWithSource('rename', '\nrenamed\r\n', 'cli')
            expect(() =>
                projectUpdateAction('myproj', { config: cfgPath, rename: '\nrenamed\r\n' }, cmd)
            ).toThrow('EXIT_1')
            expect(exitSpy).toHaveBeenCalledWith(1)
            expect(stderrChunks.join('')).toContain('--rename requires a valid non-empty project name')
            const after = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as {
                projectRegistry: Record<string, unknown>
            }
            expect(Object.hasOwn(after.projectRegistry, 'myproj')).toBe(true)
            expect(Object.hasOwn(after.projectRegistry, 'renamed')).toBe(false)
        } finally {
            fs.rmSync(tmpRoot, { recursive: true, force: true })
        }
    })

    it('L2: updateEntryAction reads --metadata, --rel-file, and --auto-context-file only once', async () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), `mj-cli-upd-${crypto.randomUUID()}-`))
        try {
            const dbPath = path.join(tmpRoot, 'test.db')
            const metaFile = path.join(tmpRoot, 'meta.json')
            const relFile = path.join(tmpRoot, 'rels.json')
            const ctxFile = path.join(tmpRoot, 'ctx.json')
            fs.writeFileSync(metaFile, JSON.stringify({ tags: ['cli-single-read'] }))
            fs.writeFileSync(relFile, JSON.stringify([]))
            fs.writeFileSync(ctxFile, JSON.stringify({ source: 'test' }))
            const seedDb = new DatabaseAdapter(dbPath)
            await seedDb.initialize()
            let entryId: number
            try {
                const created = seedDb.createEntry({
                    content: 'Original body',
                    workspaceId: 'cli-test-ws',
                })
                entryId = created.id
            } finally {
                seedDb.close()
            }
            const readSpy = vi.spyOn(cliInputReader, 'readBoundedCliInputFile')
            const stdoutChunks: string[] = []
            vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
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
            await updateEntryAction(
                {
                    id: String(entryId),
                    expectedVersion: '1',
                    db: dbPath,
                    workspace: 'cli-test-ws',
                    content: 'Updated body',
                    metadata: metaFile,
                    relFile,
                    autoContextFile: ctxFile,
                    json: true,
                },
                cmd
            )
            expect(readSpy.mock.calls.filter((c) => c[1] === '--metadata')).toHaveLength(1)
            expect(readSpy.mock.calls.filter((c) => c[1] === '--rel-file')).toHaveLength(1)
            expect(readSpy.mock.calls.filter((c) => c[1] === '--auto-context-file')).toHaveLength(1)
            const out = JSON.parse(stdoutChunks.join('')) as { status?: string; id?: number }
            expect(out.status).toBe('success')
            expect(out.id).toBe(entryId)
        } finally {
            fs.rmSync(tmpRoot, { recursive: true, force: true })
        }
    })

    it('B2-L1: applyCliEntryFlagAliases promotes --description before positional fallback without conflict', () => {
        const opts: Record<string, unknown> = { description: 'Desc body' }
        applyCliEntryFlagAliases(opts, ['trailing positional'])
        expect(opts['content']).toBe('Desc body')
        expect(() => applyCliEntryFlagAliases(opts)).not.toThrow()
    })

    it('B2-L2: blank --title/--summary fail closed before DB open and padded --title trims H1 prefix', async () => {
        expect(() => applyCliEntryFlagAliases({ title: '   ', content: 'Body' })).toThrow(
            ValidationError
        )
        expect(() => applyCliEntryFlagAliases({ summary: '', content: 'Body' })).toThrow(
            ValidationError
        )

        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), `mj-cli-title-${crypto.randomUUID()}-`))
        try {
            const dbPath = path.join(tmpRoot, 'test.db')
            const seedDb = new DatabaseAdapter(dbPath)
            try {
                await seedDb.initialize()
            } finally {
                seedDb.close()
            }

            const initSpy = vi.spyOn(DatabaseAdapter.prototype, 'initialize')

            const stderrChunks: string[] = []
            vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
                stderrChunks.push(String(chunk))
                return true
            })
            const stdoutChunks: string[] = []
            vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
                stdoutChunks.push(String(chunk))
                return true
            })

            const exitSpy = vi
                .spyOn(process, 'exit')
                .mockImplementation(((code?: number | string | null) => {
                    throw new Error(`PROCESS_EXIT:${String(code)}`)
                }) as never)

            const cmdBlank = new Command()
            cmdBlank.option('--db <path>')
            cmdBlank.option('--workspace <id>')
            cmdBlank.setOptionValueWithSource('db', dbPath, 'cli')
            cmdBlank.setOptionValueWithSource('workspace', 'cli-test-ws', 'cli')
            await expect(
                createEntryAction(
                    { db: dbPath, workspace: 'cli-test-ws', title: '   ', content: 'Body' },
                    cmdBlank
                )
            ).rejects.toThrow('PROCESS_EXIT:1')
            expect(exitSpy).toHaveBeenCalledWith(1)
            expect(initSpy).not.toHaveBeenCalled()
            expect(stderrChunks.join('')).toContain('--title cannot be blank')

            initSpy.mockRestore()
            exitSpy.mockClear()
            stderrChunks.length = 0
            const cmdPad = new Command()
            cmdPad.option('--db <path>')
            cmdPad.option('--workspace <id>')
            cmdPad.option('--project <id>')
            cmdPad.option('--json')
            cmdPad.setOptionValueWithSource('db', dbPath, 'cli')
            cmdPad.setOptionValueWithSource('workspace', 'cli-test-ws', 'cli')
            cmdPad.setOptionValueWithSource('project', '999999', 'cli')
            cmdPad.setOptionValueWithSource('json', true, 'cli')
            await createEntryAction(
                {
                    db: dbPath,
                    workspace: 'cli-test-ws',
                    project: '999999',
                    title: '  Trimmed Title  ',
                    content: 'Body text',
                    json: true,
                },
                cmdPad
            )
            expect(exitSpy).not.toHaveBeenCalled()
            const out = JSON.parse(stdoutChunks.join('')) as { id?: number }
            const checkDb = new DatabaseAdapter(dbPath)
            await checkDb.initialize()
            try {
                const entry = checkDb.getEntryById(out.id ?? 0, 'cli-test-ws')
                expect(entry?.content).toBe('# Trimmed Title\n\nBody text')
            } finally {
                checkDb.close()
            }
        } finally {
            fs.rmSync(tmpRoot, { recursive: true, force: true })
        }
    })

    it('B2-H1: conflicting inline and file flags fail closed for relationships and auto-context', async () => {
        expect(() => parseRelationships('[]', 'rels.json')).toThrow(ValidationError)
        expect(() => resolveAutoContext('{"a":1}', 'ctx.json', {})).toThrow(ValidationError)

        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), `mj-cli-conflict-${crypto.randomUUID()}-`))
        try {
            const dbPath = path.join(tmpRoot, 'test.db')
            const ctxFile = path.join(tmpRoot, 'ctx.json')
            fs.writeFileSync(ctxFile, JSON.stringify({ source: 'file' }))
            const seedDb = new DatabaseAdapter(dbPath)
            await seedDb.initialize()
            let entryId: number
            try {
                entryId = seedDb.createEntry({
                    content: 'Original',
                    workspaceId: 'cli-test-ws',
                }).id
            } finally {
                seedDb.close()
            }

            const readSpy = vi.spyOn(cliInputReader, 'readBoundedCliInputFile')
            const stderrChunks: string[] = []
            vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
                stderrChunks.push(String(chunk))
                return true
            })
            const exitSpy = vi
                .spyOn(process, 'exit')
                .mockImplementation(((code?: number | string | null) => {
                    throw new Error(`PROCESS_EXIT:${String(code)}`)
                }) as never)
            const cmd = new Command()
            cmd.option('--db <path>')
            cmd.option('--workspace <id>')
            cmd.setOptionValueWithSource('db', dbPath, 'cli')
            cmd.setOptionValueWithSource('workspace', 'cli-test-ws', 'cli')
            await expect(
                updateEntryAction(
                    {
                        id: String(entryId),
                        expectedVersion: '1',
                        db: dbPath,
                        workspace: 'cli-test-ws',
                        autoContext: '{"source":"inline"}',
                        autoContextFile: ctxFile,
                    },
                    cmd
                )
            ).rejects.toThrow('PROCESS_EXIT:1')
            expect(exitSpy).toHaveBeenCalledWith(1)
            expect(stderrChunks.join('')).toContain('--auto-context and --auto-context-file')
            expect(readSpy.mock.calls.filter((c) => c[1] === '--auto-context-file')).toHaveLength(0)
        } finally {
            fs.rmSync(tmpRoot, { recursive: true, force: true })
        }
    })

    it('B2-H2: resolveScoresAndValidation resolves direct session alias without prior applyCliEntryFlagAliases', () => {
        const result = resolveScoresAndValidation({ session: 'sess-123' }, {})
        expect(result.sessionId).toBe('sess-123')
    })
})
