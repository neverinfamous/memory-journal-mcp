import { afterEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { redactConfig, dumpConfigAndExit } from '../../src/cli/dump-config.js'
import { createProgram } from '../../src/cli/program.js'
import { addPlainTextOutputOptions } from '../../src/cli/option-groups.js'
import { parseStdinAuditTrustRequest } from '../../src/cli/commands/audit-trust-stdin.js'
import { searchAction } from '../../src/cli/commands/search.js'
import { analyticsStatsAction, analyticsInsightsAction } from '../../src/cli/commands/analytics.js'
import { visualizeAction } from '../../src/cli/commands/visualize.js'
import { importMarkdownAction } from '../../src/cli/commands/io.js'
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
        expect(Object.keys(out)).toEqual(['repo31mname', 'api_key0m'])
        expect(out['api_key0m']).toBe('[REDACTED]')
    })

    it('L1: dumpConfigAndExit uses opts.exit synchronously when provided', () => {
        const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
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
        vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
            throw new Error(`EXIT:${String(code)}`)
        }) as never)
        const cmd = new Command('search')
        await expect(
            searchAction('hello', { workspace: '   ', db: dbPath } as never, cmd)
        ).rejects.toThrow('EXIT:1')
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
        await expect(
            analyticsStatsAction({ workspace: '', db: dbPath } as never, cmd)
        ).rejects.toThrow('EXIT:1')
        await expect(
            analyticsInsightsAction({ workspace: '  ', db: dbPath } as never, cmd)
        ).rejects.toThrow('EXIT:1')
        await expect(
            visualizeAction({ workspace: '', db: dbPath } as never, cmd)
        ).rejects.toThrow('EXIT:1')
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
        vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
            throw new Error(`EXIT:${String(code)}`)
        }) as never)
        const cmd = new Command('import-markdown')
        await expect(
            importMarkdownAction(
                { dir: notesDir, workspace: 'repo-a', defaultProject: 999, db: dbPath, config: configPath } as never,
                cmd
            )
        ).rejects.toThrow('EXIT:1')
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
            let stderr = ''
            let status: number | null = 0
            try {
                execFileSync(process.execPath, [cliPath, ...args], {
                    encoding: 'utf-8',
                    stdio: ['pipe', 'pipe', 'pipe'],
                    env: { ...process.env, DB_ENCRYPTION_KEY: '', MJ_DB_ENCRYPTION_KEY: '' },
                })
            } catch (err: unknown) {
                const e = err as { status?: number; stderr?: string }
                status = e.status ?? 1
                stderr = e.stderr ?? ''
            }
            expect(status).toBe(1)
            const parsed = JSON.parse(stderr.trim()) as { success?: boolean; code?: string }
            expect(parsed.success).toBe(false)
            expect(parsed.code).toBe('VALIDATION_ERROR')
        }
    })
})
