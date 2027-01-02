import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, it, expect, vi, afterEach } from 'vitest'
import { Command } from 'commander'
import { createProgram } from '../../src/cli/program.js'
import { ConfigResolver } from '../../src/utils/config-resolver.js'
import { buildServerOptions } from '../../src/cli/server-options-builder.js'
import {
    parseAdditionalTeamDbsOption,
    parseAllowedIoRootsOption,
    validateProjectRegistryObject,
} from '../../src/cli/server-options-parsers.js'
import { safeCoerceValidationStatus } from '../../src/cli/schemas.js'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { resolveStagedAuditTrustInProcess } from '../../src/cli/commands/audit-trust.js'
import {
    discoverDefaultConfigPath,
    parseEnvProjectRegistry,
    readBoundedStdin,
    withScopedSqlCipherEnv,
} from '../../src/cli/commands/audit-trust-env.js'
import { pruneAction, rebuildIndexAction } from '../../src/cli/commands/admin.js'
import { createEntryAction } from '../../src/cli/commands/entry.js'
import {
    extractStoredProjectRegistry,
    planProjectRegistration,
    withIsolatedProjectConfigEnv,
} from '../../src/cli/commands/project-config-helper.js'

describe('CLI Audit Regressions & Static Invariants', () => {
    afterEach(() => {
        vi.restoreAllMocks()
    })

    it('AG1: src/cli/commands/** never calls sanitizeErrorForLogging directly (must use formatCliError)', () => {
        const commandsDir = path.resolve(process.cwd(), 'src/cli/commands')
        const files = fs.readdirSync(commandsDir).filter((f) => f.endsWith('.ts') && f !== 'cli-output.ts')
        const violations: string[] = []
        for (const file of files) {
            const content = fs.readFileSync(path.join(commandsDir, file), 'utf-8')
            if (content.includes('sanitizeErrorForLogging')) {
                violations.push(file)
            }
        }
        expect(violations).toEqual([])
    })

    it('H1: buildServerOptions enforces upper bounds on oauthClockTolerance, pruning days, and auditLogMaxSize', () => {
        const cmd = new Command()
        cmd.option('--oauth-clock-tolerance <n>')
        cmd.option('--prune-older-than-days <n>')
        cmd.option('--audit-log <p>')
        cmd.option('--audit-log-max-size <n>')
        cmd.parse(
            [
                'node',
                'cli',
                '--oauth-clock-tolerance',
                '999999',
                '--prune-older-than-days',
                '40000',
                '--audit-log',
                'stderr',
                '--audit-log-max-size',
                '999999999999',
            ],
            { from: 'node' }
        )
        const resolver = new ConfigResolver(cmd, cmd.opts(), undefined, {
            skipConfigFile: true,
            skipEnvFiles: true,
            env: {},
        })
        const errors: string[] = []
        buildServerOptions(resolver, cmd.opts(), cmd, errors, { applyEnvUpdates: false })
        expect(errors.length).toBe(3)
        const joined = errors.join('\n')
        expect(joined).toContain('3600')
        expect(joined).toContain('36500')
        expect(joined).toContain('1073741824')
    })

    it('H2: createProgram formatHelp uses active parseAsync argv instead of global process.argv', async () => {
        const program = createProgram()
        program.option('--json', 'JSON help')
        program.exitOverride()
        const chunks: string[] = []
        program.configureOutput({
            writeOut: (s) => chunks.push(s),
            writeErr: (s) => chunks.push(s),
        })
        await expect(program.parseAsync(['node', 'cli', '--help', '--json'])).rejects.toThrow()
        const combined = chunks.join('')
        const parsed = JSON.parse(combined) as { status: string; data: { name: string } }
        expect(parsed.status).toBe('success')
        expect(parsed.data.name).toBe('memory-journal-mcp')
    })

    it('H3: readBoundedStdin strips UTF-8 BOM, enforces 256KB cap, and rejects idle streams', async () => {
        const bomStream = new PassThrough()
        const bomPromise = readBoundedStdin({ stream: bomStream, idleTimeoutMs: 500, totalTimeoutMs: 1000 })
        bomStream.end('\uFEFF{"ok":true}')
        await expect(bomPromise).resolves.toBe('{"ok":true}')

        const bigStream = new PassThrough()
        const bigPromise = readBoundedStdin({ stream: bigStream, maxBytes: 16, idleTimeoutMs: 500, totalTimeoutMs: 1000 })
        bigStream.write('0123456789abcdef0')
        await expect(bigPromise).rejects.toThrow('16-byte cap')

        const idleStream = new PassThrough()
        await expect(
            readBoundedStdin({ stream: idleStream, idleTimeoutMs: 15, totalTimeoutMs: 500 })
        ).rejects.toThrow('idle')
    })

    it('M2 + M4: ConfigResolver env injection avoids process.env mutation and dumpConfigPayload includes logLevel/authScopes/codemodeMaxResultSize', () => {
        const cmd = new Command()
        cmd.option('--log-level <l>')
        cmd.option('--auth-scopes <s>')
        cmd.option('--codemode-max-result-size <n>')
        cmd.parse(['node', 'cli', '--log-level', 'debug', '--auth-scopes', 'read,write', '--codemode-max-result-size', '64kb'], {
            from: 'node',
        })
        const isolatedEnv: NodeJS.ProcessEnv = {}
        const resolver = new ConfigResolver(cmd, cmd.opts(), undefined, {
            skipConfigFile: true,
            skipEnvFiles: true,
            env: isolatedEnv,
        })
        const errors: string[] = []
        const built = buildServerOptions(resolver, cmd.opts(), cmd, errors, { applyEnvUpdates: false })
        expect(errors).toEqual([])
        expect(built.dumpConfigPayload['logLevel']).toBe('debug')
        expect(built.dumpConfigPayload['authScopes']).toBe('read,write')
        expect(built.dumpConfigPayload['codemodeMaxResultSize']).toBe(65536)
        expect(isolatedEnv['MCP_AUTH_SCOPES']).toBeUndefined()
    })

    it('M5: parseAdditionalTeamDbsOption rejects forbidden prototype keys and blank labels', () => {
        expect(() =>
            parseAdditionalTeamDbsOption(`{"__proto__": ${JSON.stringify(path.resolve('/tmp/a.db'))}}`)
        ).toThrow()
        expect(() =>
            parseAdditionalTeamDbsOption(JSON.stringify({ '   ': path.resolve('/tmp/a.db') }))
        ).toThrow()
    })

    it('M6: safeCoerceValidationStatus fails closed on blank strings', () => {
        expect(() => safeCoerceValidationStatus.parse('')).toThrow()
    })

    it('M1: validateProjectRegistryObject rejects own __proto__ keys before z.record drops them', () => {
        const payload = `{"__proto__": {"path": ${JSON.stringify(path.resolve('/tmp/repo'))}}}`
        expect(() => validateProjectRegistryObject(payload)).toThrow(
            "Invalid project registry key: '__proto__'"
        )
        const nestedMatchersPayload = `{"proj": {"path": ${JSON.stringify(path.resolve('/tmp/repo'))}, "audit_matchers": {"__proto__": ["src/"], "custom": ["src/"]}}}`
        expect(() => validateProjectRegistryObject(nestedMatchersPayload)).toThrow(
            "Invalid audit_matchers key: '__proto__'"
        )
    })

    it('L1: buildServerOptions resolves metricsPort once and omits invalid envUpdates', () => {
        const cmd = new Command()
        cmd.option('--metrics-port <port>')
        cmd.parse(['node', 'cli', '--metrics-port', '70000'], { from: 'node' })
        const resolver = new ConfigResolver(cmd, cmd.opts(), undefined, {
            skipConfigFile: true,
            skipEnvFiles: true,
            env: {},
        })
        const errors: string[] = []
        const built = buildServerOptions(resolver, cmd.opts(), cmd, errors, { applyEnvUpdates: false })
        expect(errors.length).toBe(1)
        expect(built.serverOptions.metricsPort).toBeUndefined()
        expect(built.envUpdates['MJ_METRICS_PORT']).toBeUndefined()
    })

    it('M2 + M3 + L5: pruneAction, rebuildIndexAction, and entry create validate scope before opening SQLite', async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mj-cli-vbo-'))
        const stderrChunks: string[] = []
        vi.spyOn(process.stderr, 'write').mockImplementation((c: string | Uint8Array) => {
            stderrChunks.push(typeof c === 'string' ? c : Buffer.from(c).toString())
            return true
        })
        vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
            throw new Error(`EXIT_${String(code)}`)
        }) as never)
        try {
            const pruneDb = path.join(tmpDir, 'prune-never-created.db')
            const pruneCmd = new Command()
            pruneCmd.setOptionValueWithSource('db', pruneDb, 'cli')
            pruneCmd.setOptionValueWithSource('allWorkspaces', true, 'cli')
            process.exitCode = undefined
            await pruneAction({ db: pruneDb, allWorkspaces: true }, pruneCmd)
            expect(process.exitCode).toBe(1)
            expect(fs.existsSync(pruneDb)).toBe(false)

            const rebuildDb = path.join(tmpDir, 'rebuild-never-created.db')
            const rebuildCmd = new Command()
            rebuildCmd.setOptionValueWithSource('db', rebuildDb, 'cli')
            rebuildCmd.setOptionValueWithSource('workspace', '*', 'cli')
            process.exitCode = undefined
            await rebuildIndexAction({ db: rebuildDb, workspace: '*' }, rebuildCmd)
            expect(process.exitCode).toBe(1)
            expect(fs.existsSync(rebuildDb)).toBe(false)
            process.exitCode = undefined

            const entryDb = path.join(tmpDir, 'entry-never-created.db')
            const entryCmd = new Command('create')
            entryCmd.setOptionValueWithSource('db', entryDb, 'cli')
            entryCmd.setOptionValueWithSource('workspace', '*', 'cli')
            await expect(
                createEntryAction(
                    ['hello world'],
                    { db: entryDb, workspace: '*' },
                    entryCmd
                )
            ).rejects.toThrow('EXIT_1')
            expect(fs.existsSync(entryDb)).toBe(false)
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true })
        }
    })

    it('L1: validateProjectRegistryObject rejects whitespace-padded duplicate keys', () => {
        expect(() =>
            validateProjectRegistryObject({
                app: { path: path.resolve('/tmp/a'), project_number: 1 },
                ' app ': { path: path.resolve('/tmp/b'), project_number: 2 },
            })
        ).toThrow('Duplicate project registry key')
    })

    it('rejects whitespace-padded forbidden workspaceId in resolveStagedAuditTrustInProcess', async () => {
        const tmpRoot = path.join(os.tmpdir(), `mj-cli-proto-${crypto.randomUUID()}`)
        const cfgDir = path.join(tmpRoot, 'cfg')
        const cwdDir = path.join(tmpRoot, 'cwd')
        fs.mkdirSync(cfgDir, { recursive: true })
        fs.mkdirSync(cwdDir, { recursive: true })
        const cfgFile = path.join(cfgDir, 'config.json')
        const testDb = path.join(cwdDir, 'proto.db')
        fs.writeFileSync(cfgFile, JSON.stringify({ db: testDb }), 'utf-8')
        try {
            const db = new DatabaseAdapter(testDb)
            try {
                await db.initialize()
            } finally {
                db.close()
            }
            const result = await resolveStagedAuditTrustInProcess(
                {
                    cwd: cwdDir,
                    configPath: cfgFile,
                    workspaceId: ' __proto__ ',
                    stagedPaths: [],
                },
                {
                    ...process.env,
                    DB_ENCRYPTION_KEY: '',
                    MJ_DB_ENCRYPTION_KEY: '',
                    PROJECT_REGISTRY: '{}',
                }
            )
            expect(result.mode).toBe('fallback')
            expect(result.trustScore).toBe(0.25)
            expect(result.criticalBlocker).toBe(false)
        } finally {
            fs.rmSync(tmpRoot, { recursive: true, force: true })
        }
    })

    it('L2: resolveStagedAuditTrustInProcess anchors relative DB_PATH to cwd when equal to config db', async () => {
        const tmpRoot = path.join(os.tmpdir(), `mj-cli-l2-${crypto.randomUUID()}`)
        const cfgDir = path.join(tmpRoot, 'cfg')
        const cwdDir = path.join(tmpRoot, 'cwd')
        fs.mkdirSync(cfgDir, { recursive: true })
        fs.mkdirSync(cwdDir, { recursive: true })
        const cfgFile = path.join(cfgDir, 'config.json')
        const cwdDb = path.join(cwdDir, 'same.db')
        fs.writeFileSync(
            cfgFile,
            JSON.stringify({
                db: './same.db',
                projectRegistry: { 'l2-ws': { path: cwdDir, project_number: 1 } },
            }),
            'utf-8'
        )
        const prevConfig = process.env['MEMORY_JOURNAL_CONFIG']
        const prevDbPath = process.env['DB_PATH']
        const prevEnc = process.env['DB_ENCRYPTION_KEY']
        const prevMjEnc = process.env['MJ_DB_ENCRYPTION_KEY']
        const prevReg = process.env['PROJECT_REGISTRY']
        try {
            process.env['DB_ENCRYPTION_KEY'] = ''
            process.env['MJ_DB_ENCRYPTION_KEY'] = ''
            const db = new DatabaseAdapter(cwdDb)
            try {
                await db.initialize()
            } finally {
                db.close()
            }
            process.env['MEMORY_JOURNAL_CONFIG'] = cfgFile
            process.env['DB_PATH'] = './same.db'
            Reflect.deleteProperty(process.env, 'PROJECT_REGISTRY')
            const result = await resolveStagedAuditTrustInProcess({
                cwd: cwdDir,
                workspaceId: 'l2-ws',
                projectNumber: 1,
                stagedPaths: [],
            })
            expect(result.mode).toBe('fast_baseline')
        } finally {
            if (prevConfig === undefined) Reflect.deleteProperty(process.env, 'MEMORY_JOURNAL_CONFIG')
            else process.env['MEMORY_JOURNAL_CONFIG'] = prevConfig
            if (prevDbPath === undefined) Reflect.deleteProperty(process.env, 'DB_PATH')
            else process.env['DB_PATH'] = prevDbPath
            if (prevEnc === undefined) Reflect.deleteProperty(process.env, 'DB_ENCRYPTION_KEY')
            else process.env['DB_ENCRYPTION_KEY'] = prevEnc
            if (prevMjEnc === undefined) Reflect.deleteProperty(process.env, 'MJ_DB_ENCRYPTION_KEY')
            else process.env['MJ_DB_ENCRYPTION_KEY'] = prevMjEnc
            if (prevReg === undefined) Reflect.deleteProperty(process.env, 'PROJECT_REGISTRY')
            else process.env['PROJECT_REGISTRY'] = prevReg
            fs.rmSync(tmpRoot, { recursive: true, force: true })
        }
    })

    it('L3: withScopedSqlCipherEnv skips non-regular files and symlinks when O_NOFOLLOW is undefined', () => {
        const tmpDir = path.join(os.tmpdir(), `mj-cli-l3-${crypto.randomUUID()}`)
        fs.mkdirSync(tmpDir, { recursive: true })
        const fakeDb = path.join(tmpDir, 'real.db')
        const subDir = path.join(tmpDir, 'not-a-file.db')
        const symDb = path.join(tmpDir, 'sym.db')
        fs.writeFileSync(fakeDb, Buffer.alloc(64, 0xaa))
        fs.mkdirSync(subDir, { recursive: true })
        fs.writeFileSync(path.join(tmpDir, '.env'), 'MJ_DB_ENCRYPTION_KEY=should_not_load\n')
        const oNoFollowDesc = Object.getOwnPropertyDescriptor(fs.constants, 'O_NOFOLLOW')
        const canRedefineOnoFollow = !oNoFollowDesc || oNoFollowDesc.configurable !== false
        const prevEnc = process.env['DB_ENCRYPTION_KEY']
        const prevMjEnc = process.env['MJ_DB_ENCRYPTION_KEY']
        try {
            Reflect.deleteProperty(process.env, 'DB_ENCRYPTION_KEY')
            Reflect.deleteProperty(process.env, 'MJ_DB_ENCRYPTION_KEY')
            if (canRedefineOnoFollow) {
                Object.defineProperty(fs.constants, 'O_NOFOLLOW', {
                    value: undefined,
                    configurable: true,
                })
            }
            const restoreDir = withScopedSqlCipherEnv(subDir, tmpDir)
            try {
                expect(process.env['MJ_DB_ENCRYPTION_KEY']).toBeUndefined()
            } finally {
                restoreDir()
            }
            let symlinkCreated = false
            try {
                fs.symlinkSync(fakeDb, symDb, 'file')
                symlinkCreated = true
            } catch {
                // Skip symlink assertion on unprivileged Windows hosts
            }
            if (symlinkCreated) {
                const restoreSym = withScopedSqlCipherEnv(symDb, tmpDir)
                try {
                    expect(process.env['MJ_DB_ENCRYPTION_KEY']).toBeUndefined()
                } finally {
                    restoreSym()
                }
            }
        } finally {
            if (canRedefineOnoFollow) {
                if (!oNoFollowDesc) {
                    Reflect.deleteProperty(fs.constants, 'O_NOFOLLOW')
                } else {
                    Object.defineProperty(fs.constants, 'O_NOFOLLOW', oNoFollowDesc)
                }
            }
            if (prevEnc === undefined) Reflect.deleteProperty(process.env, 'DB_ENCRYPTION_KEY')
            else process.env['DB_ENCRYPTION_KEY'] = prevEnc
            if (prevMjEnc === undefined) Reflect.deleteProperty(process.env, 'MJ_DB_ENCRYPTION_KEY')
            else process.env['MJ_DB_ENCRYPTION_KEY'] = prevMjEnc
            fs.rmSync(tmpDir, { recursive: true, force: true })
        }
    })

    it('discoverDefaultConfigPath rejects unsafe MEMORY_JOURNAL_CONFIG env values', () => {
        const prevConfig = process.env['MEMORY_JOURNAL_CONFIG']
        try {
            process.env['MEMORY_JOURNAL_CONFIG'] = '\\\\?\\C:\\evil.json'
            expect(() => discoverDefaultConfigPath(os.tmpdir())).toThrow('Invalid MEMORY_JOURNAL_CONFIG path.')
            process.env['MEMORY_JOURNAL_CONFIG'] = 'bad\0path.json'
            expect(() => discoverDefaultConfigPath(os.tmpdir())).toThrow('Invalid MEMORY_JOURNAL_CONFIG path.')
        } finally {
            if (prevConfig === undefined) Reflect.deleteProperty(process.env, 'MEMORY_JOURNAL_CONFIG')
            else process.env['MEMORY_JOURNAL_CONFIG'] = prevConfig
        }
    })

    it('parseAdditionalTeamDbsOption rejects trailing-dot or space path segments', () => {
        expect(() =>
            parseAdditionalTeamDbsOption(JSON.stringify({ team: 'C:/tmp/dir./team.db' }))
        ).toThrow()
        expect(() =>
            parseAdditionalTeamDbsOption(JSON.stringify({ team: 'C:/tmp/dir /team.db' }))
        ).toThrow()
    })

    it('L1: validateProjectRegistryObject returns a frozen null-prototype record with frozen entries', () => {
        const reg = validateProjectRegistryObject({
            demo: { path: path.resolve('/tmp/demo'), project_number: 1 },
        })
        expect(reg).toBeDefined()
        expect(Object.getPrototypeOf(reg)).toBeNull()
        expect(Object.isFrozen(reg)).toBe(true)
        expect(Object.isFrozen(reg!['demo'])).toBe(true)
        expect('toString' in reg!).toBe(false)
        expect(reg!['demo']?.path).toBe(path.resolve('/tmp/demo'))
        expect(reg!['demo']?.project_number).toBe(1)
    })

    it('L2: withIsolatedProjectConfigEnv preserves dangling symlinks via lstatSync instead of substituting an empty config', () => {
        const tmpDir = path.join(os.tmpdir(), `mj-cli-l2-sym-${crypto.randomUUID()}`)
        fs.mkdirSync(tmpDir, { recursive: true })
        try {
            const missingPlain = path.join(tmpDir, 'missing.json')
            const seenPlain = withIsolatedProjectConfigEnv({ config: missingPlain }, (resolved) => {
                expect(resolved).toBeDefined()
                expect(resolved).not.toBe(missingPlain)
                expect(fs.readFileSync(resolved!, 'utf-8')).toBe('{}')
                return resolved
            })
            expect(seenPlain).toBeDefined()

            const danglingLink = path.join(tmpDir, 'dangling.json')
            let symlinkCreated = false
            try {
                fs.symlinkSync(path.join(tmpDir, 'does-not-exist.json'), danglingLink, 'file')
                symlinkCreated = true
            } catch {
                // Skip symlink assertion on unprivileged Windows hosts
            }
            if (symlinkCreated) {
                const seenLink = withIsolatedProjectConfigEnv({ config: danglingLink }, (resolved) => resolved)
                expect(seenLink).toBe(path.resolve(danglingLink))
            }
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true })
        }
    })

    it('L3: planProjectRegistration normalizes existing projectRegistry entries via validatedExisting', () => {
        const tmpDir = path.join(os.tmpdir(), `mj-cli-l3-plan-${crypto.randomUUID()}`)
        const existingDir = path.join(tmpDir, 'existing')
        const nestedDir = path.join(tmpDir, 'nested')
        const newDir = path.join(tmpDir, 'new-proj')
        const cfgFile = path.join(tmpDir, 'memory-journal.config.json')
        fs.mkdirSync(existingDir, { recursive: true })
        fs.mkdirSync(nestedDir, { recursive: true })
        fs.mkdirSync(newDir, { recursive: true })
        const unnormalizedPath = path.join(nestedDir, '..', 'existing')
        fs.writeFileSync(
            cfgFile,
            JSON.stringify({
                projectRegistry: {
                    existing: { path: unnormalizedPath, project_number: 1 },
                },
            }),
            'utf-8'
        )
        try {
            const plan = planProjectRegistration({
                projectName: 'new-proj',
                projectPath: newDir,
                projectNumber: 2,
                configOption: cfgFile,
            })
            expect(plan.status).toBe('registered')
            const nextRegistry = plan.nextConfig?.['projectRegistry'] as Record<string, { path: string }>
            expect(nextRegistry['existing']?.path).toBe(path.resolve(existingDir))
            expect(nextRegistry['new-proj']?.path).toBe(path.resolve(newDir))
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true })
        }
    })

    it('Pass 2 regressions: ADDITIONAL_TEAM_DBS key cap, blank projectPath rejection, and resolved MEMORY_JOURNAL_CONFIG', () => {
        expect(() =>
            parseAdditionalTeamDbsOption({ ['a'.repeat(256)]: path.resolve('/tmp/team.db') })
        ).toThrow()
        expect(() =>
            planProjectRegistration({ projectName: 'blank', projectPath: '   ' })
        ).toThrow('Invalid blank project path.')
        const prevConfig = process.env['MEMORY_JOURNAL_CONFIG']
        try {
            process.env['MEMORY_JOURNAL_CONFIG'] = './relative-config.json'
            const seen = withIsolatedProjectConfigEnv({}, (resolved) => resolved)
            expect(seen).toBe(path.resolve('./relative-config.json'))
        } finally {
            if (prevConfig === undefined) Reflect.deleteProperty(process.env, 'MEMORY_JOURNAL_CONFIG')
            else process.env['MEMORY_JOURNAL_CONFIG'] = prevConfig
        }
    })

    it('Pass 3 regressions: parseEnvProjectRegistry __proto__, readBoundedStdin bounds, ADDITIONAL_TEAM_DBS traversal/freeze, and extractStoredProjectRegistry integer guard', async () => {
        expect(parseEnvProjectRegistry({ PROJECT_REGISTRY: '{"__proto__":{"path":"/tmp/x"}}' })).toBeUndefined()
        const validReg = parseEnvProjectRegistry({ PROJECT_REGISTRY: '{"app":{"path":"/tmp/app"}}' })
        expect(validReg).toBeDefined()
        expect(Object.getPrototypeOf(validReg)).toBeNull()

        await expect(readBoundedStdin({ stream: new PassThrough(), maxBytes: Number.NaN })).rejects.toThrow(
            'maxBytes must be a positive safe integer.'
        )

        expect(() =>
            parseAdditionalTeamDbsOption({ team: '/allowed/symlink/../target.db' })
        ).toThrow('Invalid additional team DB path')
        const frozenDbs = parseAdditionalTeamDbsOption({ team: path.resolve('/tmp/team.db') })
        expect(Object.isFrozen(frozenDbs)).toBe(true)

        const extracted = extractStoredProjectRegistry({
            app: { path: path.resolve('/tmp/app'), project_number: 1.5 },
        })
        expect(extracted['app']?.project_number).toBeUndefined()

        expect(() => parseAllowedIoRootsOption(['/tmp/safe/../../etc'])).toThrow(
            'Invalid path syntax in ALLOWED_IO_ROOTS'
        )
        expect(() => parseAllowedIoRootsOption([`/${'a'.repeat(4096)}`])).toThrow(
            'at most 4096 characters'
        )
    })
})
