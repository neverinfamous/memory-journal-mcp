import { execFileSync, spawnSync } from 'node:child_process'
import { createCleanSubprocessEnv } from '../helpers/subprocess-env.js'
import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { Command } from 'commander'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { executeInitOnboarding, initAction } from '../../src/cli/commands/init.js'
import {
    INIT_AGENT_CLIENTS,
    type InitAgentClient,
} from '../../src/cli/commands/init-clients.js'
import { escapeTomlBasicString, mergeCodexTomlConfig } from '../../src/cli/commands/init-toml.js'
import { withIsolatedProjectConfigEnv } from '../../src/cli/commands/project-config-helper.js'
import { normalizeCliArgv, resolveJsonHelpFlag } from '../../src/cli/program-argv-helpers.js'
import { ConfigurationError, PathTraversalError, ValidationError } from '../../src/types/errors.js'

describe('CLI Onboarding (`memory-journal-mcp init`) & Structural TOML Merger', () => {
    let tempRoot: string
    let cwdDir: string
    let homeDir: string
    let projConfigFile: string

    beforeEach(() => {
        tempRoot = path.join(os.tmpdir(), `mj-cli-init-${randomUUID()}`)
        cwdDir = path.join(tempRoot, 'workspace-repo')
        homeDir = path.join(tempRoot, 'home')
        projConfigFile = path.join(homeDir, '.gemini', 'config', 'memory-journal.config.json')
        fs.mkdirSync(cwdDir, { recursive: true })
        fs.mkdirSync(homeDir, { recursive: true })
    })

    afterEach(() => {
        fs.rmSync(tempRoot, { recursive: true, force: true })
    })

    it('generates valid configurations across all 8 --agent targets on win32 and POSIX', () => {
        const expectedRelByAgent: Record<InitAgentClient, { base: 'cwd' | 'home'; rel: string }> = {
            antigravity: { base: 'home', rel: path.join('.gemini', 'config', 'mcp_config.json') },
            'claude-code': { base: 'cwd', rel: '.mcp.json' },
            cursor: { base: 'cwd', rel: path.join('.cursor', 'mcp.json') },
            codex: { base: 'cwd', rel: path.join('.codex', 'config.toml') },
            vscode: { base: 'cwd', rel: path.join('.vscode', 'mcp.json') },
            copilot: { base: 'cwd', rel: '.mcp.json' },
            gemini: { base: 'cwd', rel: path.join('.gemini', 'settings.json') },
            generic: { base: 'cwd', rel: '.mcp.json' },
        }

        for (const agent of INIT_AGENT_CLIENTS) {
            const isolatedCwd = path.join(cwdDir, agent)
            fs.mkdirSync(isolatedCwd, { recursive: true })

            const res = executeInitOnboarding(
                agent,
                {
                    toolFilter: 'codemode',
                },
                {
                    cwd: isolatedCwd,
                    homeDir,
                    platform: 'win32',
                }
            )
            expect(res.success).toBe(true)
            expect(res.status).toBe('created')
            const expectedBase = expectedRelByAgent[agent].base === 'home' ? homeDir : isolatedCwd
            expect(res.configPath).toBe(path.join(expectedBase, expectedRelByAgent[agent].rel))
            expect(fs.existsSync(res.configPath)).toBe(true)

            const raw = fs.readFileSync(res.configPath, 'utf-8')
            if (agent === 'codex') {
                expect(raw).toContain('[mcp_servers.memory-journal-mcp]')
                expect(raw).toContain('command = "cmd"')
                expect(raw).toContain('"--tool-filter", "codemode"')
            } else {
                const parsed = JSON.parse(raw) as Record<string, Record<string, Record<string, unknown>>>
                const rootKey = agent === 'vscode' ? 'servers' : 'mcpServers'
                const serverEntry = parsed[rootKey]?.['memory-journal-mcp']
                expect(serverEntry).toBeDefined()
                expect(serverEntry?.['command']).toBe('cmd')
                expect(serverEntry?.['args']).toEqual([
                    '/c',
                    'npx',
                    '-y',
                    'memory-journal-mcp',
                    '--tool-filter',
                    'codemode',
                ])
                if (agent === 'vscode') {
                    expect(serverEntry?.['type']).toBe('stdio')
                }
                if (agent === 'copilot') {
                    expect(serverEntry?.['type']).toBe('stdio')
                    expect(serverEntry?.['tools']).toEqual(['*'])
                }
            }
        }

        // POSIX + --runner global check
        const posixDir = path.join(cwdDir, 'posix-global')
        fs.mkdirSync(posixDir, { recursive: true })
        const posixRes = executeInitOnboarding(
            'cursor',
            { runner: 'global' },
            { cwd: posixDir, homeDir, platform: 'linux' }
        )
        const parsedPosix = JSON.parse(fs.readFileSync(posixRes.configPath, 'utf-8')) as {
            mcpServers: Record<string, { command: string; args?: string[] }>
        }
        expect(parsedPosix.mcpServers['memory-journal-mcp']?.command).toBe('memory-journal-mcp')
        expect(parsedPosix.mcpServers['memory-journal-mcp']?.args).toBeUndefined()
    })

    it('supports --dry-run (never leaking sibling secrets), idempotency, .bak backup on --force, and fail-closed backup abort', () => {
        const mcpPath = path.join(cwdDir, '.mcp.json')
        const initialJson = JSON.stringify(
            {
                mcpServers: {
                    'other-server': {
                        command: 'node',
                        env: {
                            GITHUB_TOKEN: 'ghp_SUPER_SECRET_SIBLING_TOKEN_123456',
                        },
                    },
                    'memory-journal': {
                        command: 'legacy-mj',
                    },
                },
            },
            null,
            2
        )
        fs.writeFileSync(mcpPath, initialJson, 'utf-8')

        // --dry-run writes zero bytes and never echoes sibling server GITHUB_TOKEN in snippet
        const dryRes = executeInitOnboarding(
            'claude-code',
            { dryRun: true },
            { cwd: cwdDir, homeDir, platform: 'linux' }
        )
        expect(dryRes.dryRun).toBe(true)
        expect(dryRes.status).toBe('updated')
        expect(JSON.stringify(dryRes.snippet)).not.toContain('ghp_SUPER_SECRET_SIBLING_TOKEN')
        expect(JSON.stringify(dryRes.snippet)).not.toContain('other-server')
        expect(dryRes.warnings?.[0]).toContain("legacy 'memory-journal'")
        expect(fs.readFileSync(mcpPath, 'utf-8')).toBe(initialJson)

        // Live merge creates .bak and preserves sibling + legacy servers
        const firstWrite = executeInitOnboarding(
            'claude-code',
            {},
            { cwd: cwdDir, homeDir, platform: 'linux' }
        )
        expect(firstWrite.status).toBe('updated')
        expect(firstWrite.backupPath).toBe(`${mcpPath}.bak`)
        expect(fs.readFileSync(`${mcpPath}.bak`, 'utf-8')).toBe(initialJson)

        // Re-running without --force is idempotent (`already_configured`)
        const secondRun = executeInitOnboarding(
            'claude-code',
            {},
            { cwd: cwdDir, homeDir, platform: 'linux' }
        )
        expect(secondRun.status).toBe('already_configured')

        // Simulate `.bak` failure by planting a directory at `<mcpPath>.bak`: `--force` must abort without touching mcpPath
        fs.rmSync(`${mcpPath}.bak`, { force: true })
        fs.mkdirSync(`${mcpPath}.bak`)
        const beforeFailedForce = fs.readFileSync(mcpPath, 'utf-8')
        expect(() =>
            executeInitOnboarding(
                'claude-code',
                { force: true, runner: 'global' },
                { cwd: cwdDir, homeDir, platform: 'linux' }
            )
        ).toThrow()
        expect(fs.readFileSync(mcpPath, 'utf-8')).toBe(beforeFailedForce)
    })

    it('handles Codex TOML multiline strings, Windows backslashes, quoted headers, sub-tables, CRLF, and inline-table collisions', () => {
        const winDbPath = 'C:\\Users\\demo\\.memory-journal\\journal.db'
        expect(escapeTomlBasicString(winDbPath)).toBe(
            '"C:\\\\Users\\\\demo\\\\.memory-journal\\\\journal.db"'
        )

        const existingToml = [
            '# Global Codex settings',
            'model = "gpt-5"',
            'instructions = """',
            'Keep fake header inside multiline string untouched:',
            '[mcp_servers.memory-journal-mcp]',
            'command = "do-not-touch"',
            '"""',
            '',
            '[mcp_servers."memory-journal-mcp"]',
            'command = "old-bin"',
            '',
            '[mcp_servers."memory-journal-mcp".env]',
            'OLD_VAR = "1"',
            '',
            '[mcp_servers.other-tool]',
            'command = "npx"',
        ].join('\r\n')

        // Without --force, quoted header is recognized as already_configured
        const idempotent = mergeCodexTomlConfig(existingToml, {
            entry: { command: 'cmd', args: ['/c', 'npx', '-y', 'memory-journal-mcp'] },
            force: false,
        })
        expect(idempotent.status).toBe('already_configured')

        // With --force, replaces both quoted main table and .env sub-table while keeping multiline fake header & CRLF
        const forced = mergeCodexTomlConfig(existingToml, {
            entry: {
                command: 'cmd',
                args: ['/c', 'npx', '-y', 'memory-journal-mcp', '--db', winDbPath],
            },
            force: true,
        })
        expect(forced.status).toBe('updated')
        expect(forced.content).toContain('\r\n')
        expect(forced.content).toContain('command = "do-not-touch"')
        expect(forced.content).not.toContain('old-bin')
        expect(forced.content).not.toContain('OLD_VAR')
        expect(forced.content).toContain('[mcp_servers.other-tool]')
        expect(forced.content).toContain('C:\\\\Users\\\\demo\\\\.memory-journal\\\\journal.db')

        // Inline table collision fails closed
        expect(() =>
            mergeCodexTomlConfig('mcp_servers = { foo = "bar" }\n', {
                entry: { command: 'npx' },
                force: true,
            })
        ).toThrow(ConfigurationError)

        // Child inline-key collision inside [mcp_servers] fails closed
        expect(() =>
            mergeCodexTomlConfig('[mcp_servers]\nmemory-journal-mcp = { command = "npx" }\n', {
                entry: { command: 'npx' },
                force: true,
            })
        ).toThrow(ConfigurationError)

        // Multiline TOML array in sibling MCP server does not confuse line-start table/key scanner
        const multilineArrayToml = [
            '[mcp_servers.other-tool]',
            'command = "npx"',
            'args = [',
            '  "-y",',
            '  "other-mcp-server", # inline comment inside array',
            ']',
        ].join('\n')
        const mergedMultilineArr = mergeCodexTomlConfig(multilineArrayToml, {
            entry: { command: 'npx', args: ['-y', 'memory-journal-mcp'] },
            force: false,
        })
        expect(mergedMultilineArr.status).toBe('updated')
        expect(mergedMultilineArr.content).toContain('"other-mcp-server"')
        expect(mergedMultilineArr.content).toContain('[mcp_servers.memory-journal-mcp]')

        // Illegal backslash-newline escape inside a single-line basic string fails closed
        expect(() =>
            mergeCodexTomlConfig('title = "broken\\\n[mcp_servers.memory-journal-mcp]\n', {
                entry: { command: 'npx' },
                force: false,
            })
        ).toThrow(ConfigurationError)

        // 6+ consecutive closing quotes in a multiline string fail closed
        expect(() =>
            mergeCodexTomlConfig('desc = """hello""""""\n', {
                entry: { command: 'npx' },
                force: false,
            })
        ).toThrow(ConfigurationError)
    })

    it('rejects symlinks, Win32 reserved devices, invalid scopes, and pre-validates --register-project atomically', () => {
        // Antigravity rejects --scope project without --config-path
        expect(() =>
            executeInitOnboarding('antigravity', { scope: 'project' }, { cwd: cwdDir, homeDir })
        ).toThrow(ConfigurationError)

        // VS Code rejects --scope user without --config-path
        expect(() =>
            executeInitOnboarding('vscode', { scope: 'user' }, { cwd: cwdDir, homeDir })
        ).toThrow(ConfigurationError)

        // Win32 cmd.exe metacharacter rejection on --tool-filter and --db-path (npx runner)
        expect(() =>
            executeInitOnboarding(
                'cursor',
                { toolFilter: 'codemode&calc.exe' },
                { cwd: cwdDir, homeDir, platform: 'win32' }
            )
        ).toThrow(ValidationError)

        expect(() =>
            executeInitOnboarding(
                'cursor',
                { dbPath: path.join(cwdDir, 'bad%TEMP%db.sqlite') },
                { cwd: cwdDir, homeDir, platform: 'win32' }
            )
        ).toThrow(ValidationError)

        // --config Win32 reserved device rejection on --register-project
        expect(() =>
            executeInitOnboarding(
                'cursor',
                { registerProject: true, config: path.join(cwdDir, 'NUL.json') },
                { cwd: cwdDir, homeDir }
            )
        ).toThrow(PathTraversalError)

        // Blank flag rejection
        expect(() =>
            executeInitOnboarding('cursor', { toolFilter: '   ' }, { cwd: cwdDir, homeDir })
        ).toThrow(ValidationError)

        // Win32 reserved device rejection
        expect(() =>
            executeInitOnboarding(
                'generic',
                { configPath: path.join(cwdDir, 'CON.json') },
                { cwd: cwdDir, homeDir }
            )
        ).toThrow(PathTraversalError)

        // Leaf or ancestor symlink rejection (when OS permits symlink creation)
        const realOutside = path.join(tempRoot, 'outside.json')
        fs.writeFileSync(realOutside, '{}', 'utf-8')
        const symlinkTarget = path.join(cwdDir, 'linked-mcp.json')
        let createdSymlink = false
        try {
            fs.symlinkSync(realOutside, symlinkTarget, 'file')
            createdSymlink = true
        } catch {
            // Unprivileged Windows developer-mode-off environments may reject symlinkSync.
        }
        if (createdSymlink) {
            expect(() =>
                executeInitOnboarding(
                    'generic',
                    { configPath: symlinkTarget },
                    { cwd: cwdDir, homeDir }
                )
            ).toThrow()
        }

        // --register-project + idempotent re-run + conflict pre-validation (zero MCP file write on registry conflict)
        const reg1 = executeInitOnboarding(
            'cursor',
            {
                registerProject: true,
                projectName: 'demo-repo',
                projectNumber: 42,
                config: projConfigFile,
            },
            { cwd: cwdDir, homeDir, platform: 'linux' }
        )
        expect(reg1.projectRegistration?.status).toBe('registered')

        const reg2 = executeInitOnboarding(
            'cursor',
            {
                registerProject: true,
                projectName: 'demo-repo',
                projectNumber: 42,
                config: projConfigFile,
            },
            { cwd: cwdDir, homeDir, platform: 'linux' }
        )
        expect(reg2.projectRegistration?.status).toBe('already_registered')

        const conflictingCwd = path.join(tempRoot, 'other-repo')
        fs.mkdirSync(conflictingCwd, { recursive: true })
        expect(() =>
            executeInitOnboarding(
                'cursor',
                {
                    registerProject: true,
                    projectName: 'other-repo',
                    projectNumber: 42, // collides with demo-repo #42!
                    config: projConfigFile,
                },
                { cwd: conflictingCwd, homeDir, platform: 'linux' }
            )
        ).toThrow(ConfigurationError)
        // Because project registration was pre-validated, conflictingCwd/.cursor/mcp.json was NEVER created!
        expect(fs.existsSync(path.join(conflictingCwd, '.cursor', 'mcp.json'))).toBe(false)
    })

    it('prevents optional-value CLI flags from swallowing subsequent --flags in program-argv-helpers', () => {
        const root = new Command()
        root.option('--json', 'JSON help')
        const sub = root.command('demo')
        sub.option('--opt-val [name]', 'Optional value flag')
        sub.option('--dry-run', 'Dry run')

        const normalized = normalizeCliArgv(
            ['node', 'cli', 'demo', '--opt_val', '--dry_run'],
            root
        )
        expect(normalized).toEqual(['node', 'cli', 'demo', '--opt-val', '--dry-run'])
        expect(
            resolveJsonHelpFlag(['node', 'cli', 'demo', '--opt-val', '--json', '--help'], root)
        ).toBe(true)
    })

    it('rejects unsafe --config paths in withIsolatedProjectConfigEnv before invoking callback', () => {
        const cb = vi.fn(() => 'reached')
        for (const bad of ['\\\\server\\share\\cfg.json', path.join(cwdDir, 'NUL.json'), 'bad\0cfg.json']) {
            expect(() => withIsolatedProjectConfigEnv({ config: bad }, cb)).toThrow(
                PathTraversalError
            )
        }
        expect(cb).not.toHaveBeenCalled()
    })

    it('exercises initAction non-interactive fast-fail, --no-json summary, and --dump-config', async () => {
        const stdoutChunks: string[] = []
        const stderrChunks: string[] = []
        const exitCodes: number[] = []
        const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(((
            c: string | Uint8Array,
            encodingOrCb?: unknown,
            cb?: unknown
        ) => {
            stdoutChunks.push(typeof c === 'string' ? c : Buffer.from(c).toString())
            const done = typeof encodingOrCb === 'function' ? encodingOrCb : typeof cb === 'function' ? cb : undefined
            if (typeof done === 'function') (done as () => void)()
            return true
        }) as typeof process.stdout.write)
        const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation((c) => {
            stderrChunks.push(typeof c === 'string' ? c : Buffer.from(c).toString())
            return true
        })
        const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
            const c = code ?? 0
            exitCodes.push(c)
            throw new Error(`EXIT_${String(c)}`)
        }) as never)
        const savedCi = process.env['CI']
        const cmd = new Command('init')
        try {
            process.env['CI'] = 'true'
            await expect(initAction({ json: true }, cmd)).rejects.toThrow()
            expect(exitCodes[0]).toBe(1)
            expect(stderrChunks.join('')).toContain('Missing required --agent')

            stdoutChunks.length = 0
            stderrChunks.length = 0
            exitCodes.length = 0
            const targetPath = path.join(cwdDir, 'init-action.json')
            await initAction({ agent: 'generic', configPath: targetPath, dryRun: true, json: false }, cmd)
            expect(stdoutChunks.join('')).toContain('[dry-run] generic (project): created')
            expect(stderrChunks.join('')).toBe('')

            stdoutChunks.length = 0
            stderrChunks.length = 0
            exitCodes.length = 0
            await expect(
                initAction({ dumpConfig: true, config: path.join(tempRoot, 'absent.json') }, cmd)
            ).rejects.toThrow()
            expect(exitCodes[0]).toBe(0)
            expect(() => JSON.parse(stdoutChunks.join('')) as unknown).not.toThrow()
        } finally {
            if (savedCi === undefined) Reflect.deleteProperty(process.env, 'CI')
            else process.env['CI'] = savedCi
            stdoutSpy.mockRestore()
            stderrSpy.mockRestore()
            exitSpy.mockRestore()
        }
    })

    it('routes bare --json to help stdout and rejects --json with explicit serve flags', () => {
        const cliEntry = path.resolve(process.cwd(), 'dist', 'cli.js')
        const env = createCleanSubprocessEnv({ PROJECT_REGISTRY: '{}' })
        const helpOut = execFileSync(process.execPath, [cliEntry, '--json'], { encoding: 'utf-8', env })
        const parsed = JSON.parse(helpOut) as { status?: string; data?: { name?: string } }
        expect(parsed.status).toBe('success')
        expect(parsed.data?.name).toBe('memory-journal-mcp')

        const errRes = spawnSync(process.execPath, [cliEntry, '--json', '--port', '3000'], { encoding: 'utf-8', env })
        expect(errRes.status).toBe(1)
        expect(errRes.stderr).toContain('--json is only supported with --help')
    })
})
