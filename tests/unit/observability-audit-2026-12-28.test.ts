import { describe, expect, it } from 'vitest'
import { scrubAuditArgs, scrubCliArgArray } from '../../src/audit/audit-arg-scrubber.js'

describe('observability audit 2026-12-28 regressions', () => {
    it('redacts secret values after consecutive standalone sensitive CLI flags', () => {
        expect(scrubCliArgArray(['--token', '--password', 's3cr3t'], 10, (el) => el)).toEqual([
            '--token',
            '--password',
            '[REDACTED]',
        ])
    })

    it('redacts inline value when a sensitive CLI flag is followed by an =-delimited sensitive flag', () => {
        expect(
            scrubCliArgArray(['--token', '--password=s3cr3t', 'positional'], 10, (el) => el)
        ).toEqual(['--token', '--password=[REDACTED]', 'positional'])
    })

    it('redacts chained mixed standalone and =-delimited sensitive CLI flags', () => {
        expect(
            scrubCliArgArray(
                ['--token', '--password', '--api-key=abc', '--secret', 'xyz'],
                10,
                (el) => el
            )
        ).toEqual(['--token', '--password', '--api-key=[REDACTED]', '--secret', '[REDACTED]'])
    })

    it('redacts consecutive sensitive CLI flags end-to-end in scrubAuditArgs', () => {
        const scrubbed = scrubAuditArgs({ argv: ['--token', '--password', 's3cr3t'] })
        expect(scrubbed).toEqual({
            argv: ['--token', '--password', '[REDACTED]'],
        })
    })
})
