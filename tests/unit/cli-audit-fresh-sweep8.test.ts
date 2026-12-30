import { afterEach, describe, expect, it, vi } from 'vitest'
import { Command } from 'commander'
import { ConfigResolver } from '../../src/utils/config-resolver.js'
import {
    resolveCorsOriginsOption,
    resolveOAuthIssuerOption,
    resolveOAuthJwksUriOption,
} from '../../src/cli/server-options-paths.js'
import {
    resolveCorsOriginsOption as reExportedCors,
    resolveOAuthJwksUriOption as reExportedJwks,
} from '../../src/cli/server-options-scope.js'
import { writeCliResult } from '../../src/cli/commands/cli-output.js'
import {
    resolveEntryTypeAndTags,
    resolveScoresAndValidation,
} from '../../src/cli/commands/entry-payload-helpers.js'
import { searchAction } from '../../src/cli/commands/search.js'
import { withValidation } from '../../src/cli/program.js'
import { z } from 'zod'
import * as issueLogger from '../../src/utils/issue-logger.js'

function makeResolver(
    cliOpts: Record<string, unknown>,
    cliKeys: readonly string[],
    env: Record<string, string | undefined> = {}
): ConfigResolver {
    const keySet = new Set(cliKeys)
    const cmd = {
        getOptionValueSource: (k: string) => (keySet.has(k) ? 'cli' : undefined),
    }
    return new ConfigResolver(cmd, cliOpts, undefined, {
        skipConfigFile: true,
        skipEnvFiles: true,
        env,
    })
}

describe('CLI audit fresh sweep 8', () => {
    afterEach(() => {
        vi.restoreAllMocks()
        process.exitCode = undefined
    })

    it('re-exports resolveCorsOriginsOption and resolveOAuthJwksUriOption from server-options-scope', () => {
        expect(reExportedCors).toBe(resolveCorsOriginsOption)
        expect(reExportedJwks).toBe(resolveOAuthJwksUriOption)
    })

    it('M1: validates oauthIssuer eagerly across CLI and env with 0x20-only trim', () => {
        expect(
            resolveOAuthIssuerOption(
                makeResolver({ oauthIssuer: '  https://auth.example.com/issuer  ' }, ['oauthIssuer'])
            )
        ).toBe('https://auth.example.com/issuer')

        expect(() =>
            resolveOAuthIssuerOption(
                makeResolver({ oauthIssuer: 'javascript:alert(1)' }, ['oauthIssuer'])
            )
        ).toThrow(/scheme must be http: or https:/i)

        expect(() =>
            resolveOAuthIssuerOption(
                makeResolver({ oauthIssuer: 'https://user:pass@auth.example.com' }, ['oauthIssuer'])
            )
        ).toThrow(/userinfo and # fragments are forbidden/i)

        expect(() =>
            resolveOAuthIssuerOption(
                makeResolver({ oauthIssuer: 'https://auth.example.com\r\n' }, ['oauthIssuer'])
            )
        ).toThrow(/printable non-whitespace ASCII/i)

        expect(() =>
            resolveOAuthIssuerOption(makeResolver({}, [], { OAUTH_ISSUER: '   ' }))
        ).toThrow(/Invalid blank OAUTH_ISSUER/i)
    })

    it('M2: validates oauthJwksUri eagerly across CLI and env', () => {
        expect(
            resolveOAuthJwksUriOption(
                makeResolver({ oauthJwksUri: 'https://auth.example.com/.well-known/jwks.json' }, [
                    'oauthJwksUri',
                ])
            )
        ).toBe('https://auth.example.com/.well-known/jwks.json')

        expect(() =>
            resolveOAuthJwksUriOption(
                makeResolver({ oauthJwksUri: 'javascript:alert(1)' }, ['oauthJwksUri'])
            )
        ).toThrow(/scheme must be http: or https:/i)

        expect(() =>
            resolveOAuthJwksUriOption(
                makeResolver({}, [], { OAUTH_JWKS_URI: 'https://auth.example.com/jwks.json\r\n' })
            )
        ).toThrow(/printable non-whitespace ASCII/i)

        expect(() =>
            resolveOAuthJwksUriOption(makeResolver({}, [], { OAUTH_JWKS_URI: '   ' }))
        ).toThrow(/Invalid blank OAUTH_JWKS_URI/i)
    })

    it('M3: validates corsOrigin entries while preserving wildcard and empty comma segments', () => {
        expect(
            resolveCorsOriginsOption(
                makeResolver({ corsOrigin: 'https://app.example.com,  , * ' }, ['corsOrigin'])
            )
        ).toEqual(['https://app.example.com', '*'])

        expect(() =>
            resolveCorsOriginsOption(
                makeResolver({ corsOrigin: 'https://app.example.com\r\nX-Injected: 1' }, [
                    'corsOrigin',
                ])
            )
        ).toThrow(/printable non-whitespace ASCII/i)

        expect(() =>
            resolveCorsOriginsOption(
                makeResolver({ corsOrigin: 'javascript:alert(1)' }, ['corsOrigin'])
            )
        ).toThrow(/scheme must be http: or https:/i)

        expect(() =>
            resolveCorsOriginsOption(
                makeResolver({ corsOrigin: 'https://user:pass@app.example.com' }, ['corsOrigin'])
            )
        ).toThrow(/userinfo and # fragments are forbidden/i)

        expect(() =>
            resolveCorsOriginsOption(makeResolver({}, [], { CORS_ORIGIN: '\t\r\n' }))
        ).toThrow(/printable non-whitespace ASCII/i)
    })

    it('M4: searchAction rejects blank or forbidden --workspace before --dump-config', async () => {
        const stderrChunks: string[] = []
        vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
            stderrChunks.push(String(chunk))
            return true
        })
        const cmd = new Command('search')
        await searchAction(undefined, { dumpConfig: true, workspace: '   ' }, cmd)
        expect(process.exitCode).toBe(1)
        expect(stderrChunks.join('')).toMatch(/Search failed:/i)

        process.exitCode = undefined
        stderrChunks.length = 0
        await searchAction(undefined, { dumpConfig: true, workspace: '__proto__' }, cmd)
        expect(process.exitCode).toBe(1)
        expect(stderrChunks.join('')).toMatch(/Search failed:/i)
    })

    it('L2: writeCliResult strips ANSI/control chars and redacts secrets in plain-text mode', () => {
        const stdoutChunks: string[] = []
        vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
            stdoutChunks.push(String(chunk))
            return true
        })
        writeCliResult(
            { ok: true },
            false,
            'Saved /tmp/\x1b[31mred\x1b[0m/ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.json'
        )
        const out = stdoutChunks.join('')
        expect(out).not.toContain('\x1b[31m')
        expect(out).not.toContain('ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')
        expect(out).toMatch(/Saved \/tmp\/red\//)
    })

    it('L3: resolveScoresAndValidation honors direct options.trust and options.impact aliases', () => {
        const result = resolveScoresAndValidation(
            { trust: 0.8, impact: 0.6 },
            { trust: 0.2, impact: 0.1 }
        )
        expect(result.trustScore).toBe(0.8)
        expect(result.impactScore).toBe(0.6)
    })

    it('L4: resolveEntryTypeAndTags honors direct options.tag alias', () => {
        const result = resolveEntryTypeAndTags({ tag: 'alpha,beta' }, { tags: ['fallback'] })
        expect(result.tags).toEqual(['alpha', 'beta'])
    })

    it('L1: withValidation awaits flushAgentIssues before command.help({ error: true })', async () => {
        const events: string[] = []
        vi.spyOn(issueLogger, 'logAgentIssue').mockImplementation(() => {
            events.push('log')
        })
        vi.spyOn(issueLogger, 'flushAgentIssues').mockImplementation(async () => {
            await Promise.resolve()
            events.push('flush')
        })
        vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
        const cmd = new Command('search')
        vi.spyOn(cmd, 'help').mockImplementation(() => {
            events.push('help')
            throw new Error('help-called')
        })
        const wrapped = withValidation(z.object({ limit: z.number() }), async () => {})
        await expect(wrapped({ limit: 'abc' }, cmd)).rejects.toThrow('help-called')
        expect(events).toEqual(['log', 'flush', 'help'])
    })
})
