import { describe, expect, it } from 'vitest'
import { mergeCodexTomlConfig } from '../../src/cli/commands/init-toml.js'
import { resolveAuthTokenOption } from '../../src/cli/server-options-groups.js'
import { resolveServerHostOption } from '../../src/cli/server-options-scope.js'
import { ConfigurationError } from '../../src/types/errors.js'
import type { ConfigResolver } from '../../src/utils/config-resolver.js'

function makeMockResolver(opts: {
    cli?: Record<string, string>
    cfg?: Record<string, string>
    env?: Record<string, string>
}): ConfigResolver {
    const cli = opts.cli ?? {}
    const cfg = opts.cfg ?? {}
    const env = opts.env ?? {}
    return {
        env,
        isCliProvided: (key: string) => Object.hasOwn(cli, key),
        hasConfigFileKey: (key: string) => Object.hasOwn(cfg, key),
        resolveString: (key: string) => cli[key] ?? cfg[key],
    } as unknown as ConfigResolver
}

function makeThrowingCatch(): <T>(fn: () => T, fallback: T) => T {
    return <T>(fn: () => T): T => fn()
}

describe('cli-audit fresh sweep 9 regressions', () => {
    describe('resolveServerHostOption', () => {
        const catchConfig = makeThrowingCatch()

        it('rejects control chars, BiDi chars, internal whitespace, and overlong --server-host', () => {
            for (const bad of [
                '127.0.0.1\r\n',
                '127.0.0.1\x00',
                '127.0.0.1\u202e',
                '127.0.0.1 0.0.0.0',
                'a'.repeat(256),
            ]) {
                const resolver = makeMockResolver({ cli: { serverHost: bad } })
                expect(() => resolveServerHostOption(resolver, catchConfig, true)).toThrow(
                    /Invalid --server-host/
                )
            }
        })

        it('fails closed on whitespace-only MCP_HOST instead of falling through, while empty string stays unset', () => {
            const wsResolver = makeMockResolver({
                cfg: { serverHost: '0.0.0.0' },
                env: { MCP_HOST: '   ', HOST: '0.0.0.0' },
            })
            expect(() => resolveServerHostOption(wsResolver, catchConfig, true)).toThrow(
                /Invalid blank MCP_HOST/
            )

            const emptyResolver = makeMockResolver({
                cfg: { serverHost: '127.0.0.1' },
                env: { MCP_HOST: '' },
            })
            expect(resolveServerHostOption(emptyResolver, catchConfig, true)).toBe('127.0.0.1')
        })

        it('rejects control chars in MCP_HOST, config.serverHost, and network-mode HOST', () => {
            expect(() =>
                resolveServerHostOption(
                    makeMockResolver({ env: { MCP_HOST: '127.0.0.1\n' } }),
                    catchConfig,
                    false
                )
            ).toThrow(/Invalid MCP_HOST/)

            expect(() =>
                resolveServerHostOption(
                    makeMockResolver({ cfg: { serverHost: '\t127.0.0.1' } }),
                    catchConfig,
                    false
                )
            ).toThrow(/Invalid serverHost in configuration file/)

            expect(() =>
                resolveServerHostOption(
                    makeMockResolver({ env: { HOST: '127.0.0.1\r\n' } }),
                    catchConfig,
                    true
                )
            ).toThrow(/Invalid HOST/)
        })

        it('accepts valid IPv4, IPv6, hostname, and ASCII space-padded host values', () => {
            expect(
                resolveServerHostOption(makeMockResolver({ cli: { serverHost: '127.0.0.1' } }), catchConfig, true)
            ).toBe('127.0.0.1')
            expect(
                resolveServerHostOption(makeMockResolver({ cli: { serverHost: '::1' } }), catchConfig, true)
            ).toBe('::1')
            expect(
                resolveServerHostOption(makeMockResolver({ cli: { serverHost: 'localhost' } }), catchConfig, true)
            ).toBe('localhost')
            expect(
                resolveServerHostOption(makeMockResolver({ cli: { serverHost: ' 127.0.0.1 ' } }), catchConfig, true)
            ).toBe('127.0.0.1')
            expect(
                resolveServerHostOption(makeMockResolver({ env: { HOST: '   ' } }), catchConfig, true)
            ).toBeUndefined()
        })
    })

    describe('resolveAuthTokenOption', () => {
        it('rejects control characters in CLI, MCP_AUTH_TOKEN, and config authToken', () => {
            for (const bad of ['s3cr3t-token-with\r\n', 's3cr3t-token\x00abc', 's3cr3t\ttoken-val']) {
                expect(() =>
                    resolveAuthTokenOption(makeMockResolver({ cli: { authToken: bad } }))
                ).toThrow(/control characters/)
                expect(() =>
                    resolveAuthTokenOption(makeMockResolver({ env: { MCP_AUTH_TOKEN: bad } }))
                ).toThrow(/control characters/)
                expect(() =>
                    resolveAuthTokenOption(makeMockResolver({ cfg: { authToken: bad } }))
                ).toThrow(/control characters/)
            }
        })

        it('accepts clean non-placeholder tokens and keeps empty env/config unset', () => {
            const token = 'prod-9f2c8d4a7b1e6f3c'
            expect(resolveAuthTokenOption(makeMockResolver({ cli: { authToken: token } }))).toBe(token)
            expect(resolveAuthTokenOption(makeMockResolver({ env: { MCP_AUTH_TOKEN: '' } }))).toBeUndefined()
            expect(resolveAuthTokenOption(makeMockResolver({ cfg: { authToken: '' } }))).toBeUndefined()
        })
    })

    describe('mergeCodexTomlConfig key escape decoding', () => {
        it('recognizes \\uXXXX and \\UXXXXXXXX escaped table headers without duplicating sections', () => {
            const existing4 = '[mcp_servers."\\u006demory-journal-mcp"]\ncommand = "npx"\n'
            const res4 = mergeCodexTomlConfig(existing4, { entry: { command: 'npx' } })
            expect(res4.status).toBe('already_configured')

            const updated4 = mergeCodexTomlConfig(existing4, {
                entry: { command: 'node', args: ['dist/cli.js'] },
                force: true,
            })
            expect(updated4.status).toBe('updated')
            expect(updated4.content.match(/\[mcp_servers\./g)?.length).toBe(1)

            const existing8 = '[mcp_servers."\\U0000006demory-journal-mcp"]\ncommand = "npx"\n'
            const res8 = mergeCodexTomlConfig(existing8, { entry: { command: 'npx' } })
            expect(res8.status).toBe('already_configured')
        })

        it('decodes \\b and \\f escapes in quoted TOML table keys', () => {
            const existing = '[mcp_servers."other\\b\\fserver"]\ncommand = "npx"\n'
            const res = mergeCodexTomlConfig(existing, { entry: { command: 'npx' } })
            expect(res.status).toBe('updated')
        })

        it('rejects unsupported, truncated, non-hex, surrogate, out-of-range, trailing, and raw control sequences', () => {
            for (const badHeader of [
                '[mcp_servers."bad\\qkey"]\ncommand = "npx"\n',
                '[mcp_servers."\\u12"]\ncommand = "npx"\n',
                '[mcp_servers."\\uZZZZ"]\ncommand = "npx"\n',
                '[mcp_servers."\\uD800"]\ncommand = "npx"\n',
                '[mcp_servers."\\U00110000"]\ncommand = "npx"\n',
                '[mcp_servers."trailing\\',
                '[mcp_servers."raw\x00key"]\ncommand = "npx"\n',
            ]) {
                expect(() => mergeCodexTomlConfig(badHeader, { entry: { command: 'npx' } })).toThrow(
                    ConfigurationError
                )
            }
        })
    })
})
