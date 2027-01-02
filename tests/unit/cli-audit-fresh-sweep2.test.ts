/**
 * Regression tests for the fresh CLI audit sweep (3M / 2L).
 */

import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { Command } from 'commander'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { databaseOptionsSchema } from '../../src/cli/schemas.js'
import { redactConfig } from '../../src/cli/dump-config.js'
import { execAction } from '../../src/cli/commands/exec.js'
import {
    parseEnvProjectRegistry,
    withScopedSqlCipherEnv,
} from '../../src/cli/commands/audit-trust-env.js'

describe('CLI Audit Fresh Sweep 2 Regressions', () => {
    afterEach(() => {
        vi.restoreAllMocks()
    })

    it('rejects invalid and blank teamDefaultRole values in databaseOptionsSchema', () => {
        expect(() => databaseOptionsSchema.parse({ teamDefaultRole: 'bogus' })).toThrow()
        expect(() => databaseOptionsSchema.parse({ teamDefaultRole: '' })).toThrow()
        expect(() => databaseOptionsSchema.parse({ teamDefaultRole: '   ' })).toThrow()

        for (const role of ['admin', 'member', 'viewer', 'denied'] as const) {
            expect(databaseOptionsSchema.parse({ teamDefaultRole: role }).teamDefaultRole).toBe(
                role
            )
            expect(
                databaseOptionsSchema.parse({ teamDefaultRole: `  ${role}  ` }).teamDefaultRole
            ).toBe(role)
        }
        expect(databaseOptionsSchema.parse({}).teamDefaultRole).toBeUndefined()
    })

    it('redacts passwd keys and CLI flag values in redactConfig', () => {
        const result = redactConfig({
            passwd: 'top-secret-value',
            db_passwd: 'another-secret',
            args: ['--db-passwd=inline-secret', '--passwd', 'spaced-secret'],
            cmd: 'connect --db-passwd=cmd-secret --passwd "quoted secret"',
        }) as Record<string, unknown>

        expect(result['passwd']).toBe('[REDACTED]')
        expect(result['db_passwd']).toBe('[REDACTED]')
        expect(result['cmd']).toBe('connect --db-passwd=[REDACTED] --passwd [REDACTED]')
        expect(result['args']).toEqual([
            '--db-passwd=[REDACTED]',
            '--passwd',
            'spaced-secret',
        ])
    })

    it('writes sanitized failure detail to stderr (not stdout) on exec --no-json failure', async () => {
        const tmpDir = path.join(os.tmpdir(), `mj-cli-sweep2-${crypto.randomUUID()}`)
        fs.mkdirSync(tmpDir, { recursive: true })
        const dbPath = path.join(tmpDir, 'test.db')
        const cfgPath = path.join(tmpDir, 'empty-config.json')
        fs.writeFileSync(cfgPath, '{}', 'utf8')
        const scriptPath = path.join(tmpDir, 'fail.js')
        fs.writeFileSync(
            scriptPath,
            'throw new Error("boom \\u001b[31msecret\\u001b[0m");\n',
            'utf8'
        )
        const stdoutChunks: string[] = []
        const stderrChunks: string[] = []
        const prevExitCode = process.exitCode
        const stdoutSpy = vi
            .spyOn(process.stdout, 'write')
            .mockImplementation((chunk: string | Uint8Array) => {
                stdoutChunks.push(typeof chunk === 'string' ? chunk : chunk.toString())
                return true
            })
        const stderrSpy = vi
            .spyOn(process.stderr, 'write')
            .mockImplementation((chunk: string | Uint8Array) => {
                stderrChunks.push(typeof chunk === 'string' ? chunk : chunk.toString())
                return true
            })

        try {
            process.exitCode = 0
            const cmd = new Command()
            await execAction(
                scriptPath,
                {
                    db: dbPath,
                    config: cfgPath,
                    json: false,
                    workspace: 'memory-journal-mcp',
                },
                cmd
            )
            expect(process.exitCode).toBe(1)
            expect(stdoutChunks.join('')).toBe('')
            const stderrText = stderrChunks.join('')
            expect(stderrText).toContain('Execution failed (status: error)')
            expect(stderrText).toContain('boom secret')
            expect(stderrText).not.toContain('\x1b[31m')
        } finally {
            stdoutSpy.mockRestore()
            stderrSpy.mockRestore()
            process.exitCode = prevExitCode
            fs.rmSync(tmpDir, { recursive: true, force: true })
        }
    })

    it('skips primaryCandidate env files under symlinked ancestor directories in withScopedSqlCipherEnv', () => {
        const tmpDir = path.join(os.tmpdir(), `mj-cli-sweep2-enc-${crypto.randomUUID()}`)
        const realDbDir = path.join(tmpDir, 'real-db')
        const linkDbDir = path.join(tmpDir, 'link-db')
        fs.mkdirSync(realDbDir, { recursive: true })
        // Use a directory junction on Windows (no admin privileges required) or symlink on POSIX
        fs.symlinkSync(realDbDir, linkDbDir, process.platform === 'win32' ? 'junction' : 'dir')
        const dbPath = path.join(linkDbDir, 'encrypted.db')
        // Non-SQLite header simulates an encrypted SQLCipher file
        fs.writeFileSync(dbPath, Buffer.alloc(64, 0xaa))
        fs.writeFileSync(path.join(realDbDir, 'secrets.env'), 'MJ_DB_ENCRYPTION_KEY=should-not-load\n')
        fs.writeFileSync(path.join(realDbDir, '.env'), 'MJ_DB_ENCRYPTION_KEY=should-not-load\n')

        const prevKey = process.env['MJ_DB_ENCRYPTION_KEY']
        Reflect.deleteProperty(process.env, 'MJ_DB_ENCRYPTION_KEY')
        const emptyEnv: NodeJS.ProcessEnv = {}
        try {
            const restore = withScopedSqlCipherEnv(dbPath, tmpDir, emptyEnv)
            try {
                expect(process.env['MJ_DB_ENCRYPTION_KEY']).not.toBe('should-not-load')
            } finally {
                restore()
            }
        } finally {
            if (prevKey !== undefined) {
                process.env['MJ_DB_ENCRYPTION_KEY'] = prevKey
            } else {
                Reflect.deleteProperty(process.env, 'MJ_DB_ENCRYPTION_KEY')
            }
            fs.rmSync(tmpDir, { recursive: true, force: true })
        }
    })

    it('redacts inline secrets in forbidden key stderr warnings from parseEnvProjectRegistry', () => {
        const stderrChunks: string[] = []
        const stderrSpy = vi
            .spyOn(process.stderr, 'write')
            .mockImplementation((chunk: string | Uint8Array) => {
                stderrChunks.push(typeof chunk === 'string' ? chunk : chunk.toString())
                return true
            })

        try {
            const badKey = 'prefix\x1b[31m Bearer sk-test-1234567890abcdef\nend'
            const env: NodeJS.ProcessEnv = {
                PROJECT_REGISTRY: JSON.stringify({
                    [badKey]: { path: '/tmp/repo' },
                }),
            }
            const parsed = parseEnvProjectRegistry(env)
            expect(parsed).toBeUndefined()
            const warning = stderrChunks.join('')
            expect(warning).toContain('forbidden key')
            expect(warning).not.toContain('sk-test-1234567890abcdef')
            expect(warning).not.toContain('\x1b[31m')
            expect(warning).not.toContain('\nend')
        } finally {
            stderrSpy.mockRestore()
        }
    })

    it('ensures every execAction unit test call isolates config or auditLog from production logs', () => {
        const unitDir = path.resolve(process.cwd(), 'tests', 'unit')
        const files = fs.readdirSync(unitDir).filter((f) => f.endsWith('.test.ts'))
        const unisolated: string[] = []

        const callPrefix = 'exec' + 'Action('
        for (const file of files) {
            const src = fs.readFileSync(path.join(unitDir, file), 'utf8')
            let idx = 0
            while ((idx = src.indexOf(callPrefix, idx)) !== -1) {
                const prev = idx > 0 ? src[idx - 1] : ''
                const start = idx + callPrefix.length
                if (prev === "'" || prev === '"' || prev === '`') {
                    idx = start
                    continue
                }
                let depth = 1
                let pos = start
                while (pos < src.length && depth > 0) {
                    const ch = src[pos]
                    if (ch === '(') depth += 1
                    else if (ch === ')') depth -= 1
                    pos += 1
                }
                const callArgs = src.slice(start, pos - 1)
                if (!/\b(?:config|auditLog)\s*:/.test(callArgs)) {
                    unisolated.push(`${file}@offset:${String(idx)}`)
                }
                idx = pos
            }
        }

        expect(unisolated).toEqual([])
    })
})
