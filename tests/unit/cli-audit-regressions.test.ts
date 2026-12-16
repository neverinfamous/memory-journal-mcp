import * as fs from 'node:fs'
import * as path from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, it, expect, vi, afterEach } from 'vitest'
import { Command } from 'commander'
import { createProgram } from '../../src/cli/program.js'
import { ConfigResolver } from '../../src/utils/config-resolver.js'
import { buildServerOptions } from '../../src/cli/server-options-builder.js'
import { parseAdditionalTeamDbsOption } from '../../src/cli/server-options-parsers.js'
import { safeCoerceValidationStatus } from '../../src/cli/schemas.js'
import { readBoundedStdin } from '../../src/cli/commands/audit-trust-env.js'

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
})
