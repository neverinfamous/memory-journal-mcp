import { describe, expect, it } from 'vitest'
import { isSensitiveCliFlagToken, scrubCliArgArray } from '../../src/audit/audit-arg-scrubber.js'
import { extractRawPromptAuditScope } from '../../src/audit/audit-prompt-codemode-scope.js'
import { sanitizeErrorForLogging } from '../../src/utils/security-utils.js'

describe('observability audit 2026-12-25 regressions', () => {
    describe('audit-arg-scrubber CLI flag parity', () => {
        const flags = [
            '--authorization',
            '--auth-header',
            '--webhook-url',
            '--credential',
            '--cookie',
            '--bearer',
            '--custom-auth-header',
            '--service-webhook-url',
        ]

        it.each(flags)('flags %s as a sensitive CLI flag token', (flag) => {
            expect(isSensitiveCliFlagToken(flag)).toBe(true)
        })

        it('redacts adjacent and inline values for sensitive CLI flags in arrays', () => {
            const scrubbed = scrubCliArgArray(
                [
                    '--authorization',
                    'Bearer super-secret',
                    '--auth-header=X-Api-Key: secret123',
                    '--webhook-url',
                    'https://hooks.example.com/abc',
                    '--credential',
                    'cred-val',
                    '--cookie',
                    'sid=xyz',
                    '--bearer',
                    'tok-999',
                ],
                50,
                (el) => el
            )
            expect(scrubbed).toEqual([
                '--authorization',
                '[REDACTED]',
                '--auth-header=[REDACTED]',
                '--webhook-url',
                '[REDACTED]',
                '--credential',
                '[REDACTED]',
                '--cookie',
                '[REDACTED]',
                '--bearer',
                '[REDACTED]',
            ])
        })
    })

    describe('security-utils inline CLI flag scrubbing parity', () => {
        const cases: readonly [string, string][] = [
            ['cmd --authorization secret-a', 'secret-a'],
            ['cmd --auth-header=secret-b', 'secret-b'],
            ['cmd --webhook-url https://hooks.example.com/secret', 'hooks.example.com/secret'],
            ['cmd --credential secret-c', 'secret-c'],
            ['cmd --cookie sid=secret-d', 'secret-d'],
            ['cmd --bearer secret-e', 'secret-e'],
            ['cmd --passwd secret-f', 'secret-f'],
            ['cmd --apikey secret-g', 'secret-g'],
        ]

        it.each(cases)('redacts extended CLI secret flag in %s', (msg, secret) => {
            const sanitized = sanitizeErrorForLogging(msg)
            expect(sanitized).not.toContain(secret)
            expect(sanitized).toContain('[REDACTED]')
        })
    })

    describe('optimize-journal wildcard scope extraction', () => {
        it('returns explicit wildcard scope for pure { project: "*" }', () => {
            expect(extractRawPromptAuditScope('optimize-journal', { project: '*' })).toEqual({
                explicitWildcardWorkspace: true,
                suppressSessionFallback: true,
            })
        })

        it('still returns conflict scope when decoy workspace_id accompanies { project: "*" }', () => {
            const result = extractRawPromptAuditScope('optimize-journal', {
                project: '*',
                workspace_id: 'other',
            })
            expect(result.explicitWildcardWorkspace).toBe(false)
            expect(result.suppressSessionFallback).toBe(true)
            expect(result.hasExplicitInvalidWs).toBe(true)
        })
    })
})
