import { test, expect } from './test-fixture.js'
import { execFile } from 'node:child_process'
import { resolve } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

interface CliRunResult {
    stdout: string
    stderr: string
    failed: boolean
}

async function runCli(
    distCliPath: string,
    args: string[],
    envOverrides?: Record<string, string>
): Promise<CliRunResult> {
    try {
        const { stdout, stderr } = await execFileAsync(process.execPath, [distCliPath, ...args], {
            cwd: process.cwd(),
            encoding: 'utf-8',
            windowsHide: true,
            env: envOverrides ? { ...process.env, ...envOverrides } : process.env,
        })
        return { stdout, stderr, failed: false }
    } catch (error: unknown) {
        const rec = typeof error === 'object' && error !== null ? error : {}
        const stdout = 'stdout' in rec ? String(rec.stdout) : ''
        const stderr = 'stderr' in rec ? String(rec.stderr) : ''
        return { stdout, stderr, failed: true }
    }
}

test.describe('CLI Commands E2E', () => {
    const distCliPath = resolve(process.cwd(), 'dist/cli.js')
    const emptyConfigPath = resolve(process.cwd(), 'tests/e2e/empty-config.json')

    let backupHelp: CliRunResult
    let entryCreateHelp: CliRunResult
    let pruneHelp: CliRunResult
    let validationErrors: CliRunResult
    let dumpConfig: CliRunResult

    // [INTENT] Run the 5 independent read-only CLI subprocess invocations concurrently so
    // even single-worker runs pay 1x Node startup latency instead of 5x sequential spawns.
    test.beforeAll(async () => {
        ;[backupHelp, entryCreateHelp, pruneHelp, validationErrors, dumpConfig] = await Promise.all([
            runCli(distCliPath, ['admin', 'backup', '--help']),
            runCli(distCliPath, ['entry', 'create', '--help']),
            runCli(distCliPath, ['admin', 'prune', '--help']),
            runCli(
                distCliPath,
                ['serve', '--port', 'abc', '--archive-older-than-days', '-5'],
                {
                    ALLOWED_IO_ROOTS: 'invalid-json',
                    MEMORY_JOURNAL_CONFIG: emptyConfigPath,
                    DB_ENCRYPTION_KEY: '',
                    MJ_DB_ENCRYPTION_KEY: '',
                }
            ),
            runCli(distCliPath, ['--dump-config'], {
                MCP_AUTH_TOKEN: 'super-secret-token',
                OAUTH_ISSUER: 'https://secret.issuer',
                OAUTH_JWKS_URI: 'https://secret.jwks',
                MEMORY_JOURNAL_CONFIG: emptyConfigPath,
                DB_ENCRYPTION_KEY: '',
                MJ_DB_ENCRYPTION_KEY: '',
            }),
        ])
    })

    test('admin backup --help executes without configuration errors', () => {
        expect(backupHelp.failed).toBe(false)
        expect(backupHelp.stdout).toContain('Usage: memory-journal-mcp admin backup')
        expect(backupHelp.stdout).not.toContain('Startup Configuration Errors')
    })

    test('entry create --help executes without configuration errors', () => {
        expect(entryCreateHelp.failed).toBe(false)
        expect(entryCreateHelp.stdout).toContain('Usage: memory-journal-mcp entry create')
        expect(entryCreateHelp.stdout).not.toContain('Startup Configuration Errors')
    })

    test('admin prune --help executes without configuration errors', () => {
        expect(pruneHelp.failed).toBe(false)
        expect(pruneHelp.stdout).toContain('Usage: memory-journal-mcp admin prune')
        expect(pruneHelp.stdout).not.toContain('Startup Configuration Errors')
    })

    test('aggregates multiple startup configuration validation errors on stderr', () => {
        expect(validationErrors.failed).toBe(true)
        expect(validationErrors.stderr).toContain('Startup Configuration Errors:')
        expect(validationErrors.stderr).toContain('numeric configuration for port')
        expect(validationErrors.stderr).toContain('Invalid ALLOWED_IO_ROOTS')
        expect(validationErrors.stderr).toContain('archiveOlderThanDays must be at least 0')
    })

    test('--dump-config redacts sensitive auth and OAuth environment variables', () => {
        expect(dumpConfig.failed).toBe(false)
        const config = JSON.parse(dumpConfig.stdout) as Record<string, unknown>
        expect(config['authToken']).toBe('[REDACTED]')
        expect(config['oauthIssuer']).toBe('[REDACTED]')
        expect(config['oauthJwksUri']).toBe('[REDACTED]')
        expect(config['transport']).toBe('stdio')
    })
})
