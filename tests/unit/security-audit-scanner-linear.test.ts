/**
 * Regression tests ensuring Code Mode healer and fuzzy entry recovery scanners
 * remain strictly linear O(N) on pathological unclosed/escaped inputs.
 */

import { describe, expect, it } from 'vitest'
import { buildNonCodeSpans } from '../../src/handlers/tools/codemode/code-healer-rewrites.js'
import { stripNonKeyStringLiterals } from '../../src/handlers/tools/codemode/json-entry-field-scanner.js'

const LINEAR_BUDGET_MS = 500

describe('security audit linear scanner regressions', () => {
    describe('buildNonCodeSpans', () => {
        it('handles unclosed escaped backtick template literals linearly with exact spans', () => {
            const prefix = "import a from 'b'; `"
            const input = prefix + '\\a'.repeat(24_000)
            const t0 = performance.now()
            const spans = buildNonCodeSpans(input)
            const elapsedMs = performance.now() - t0

            expect(elapsedMs).toBeLessThan(LINEAR_BUDGET_MS)
            expect(spans).toEqual([
                [14, 17],
                [19, input.length],
            ])
        })

        it('handles consecutive newlines linearly via continuation memoization', () => {
            const nlPrefix = '\n'.repeat(25_000)
            const input = `${nlPrefix}import a from 'b'`
            const t0 = performance.now()
            const spans = buildNonCodeSpans(input)
            const elapsedMs = performance.now() - t0

            expect(elapsedMs).toBeLessThan(LINEAR_BUDGET_MS)
            const quoteStart = input.indexOf("'b'")
            expect(spans).toEqual([[quoteStart, quoteStart + 3]])
        })

        it('preserves span accuracy for escaped quotes, template interpolations, comments, and regex after newlines', () => {
            const input = [
                'const s = "a\\"b";',
                'const t = `x${1 + `y`}z`;',
                '/* multi\nline */',
                'const r = /abc/g;',
            ].join('\n')

            const spans = buildNonCodeSpans(input)
            const sliced = spans.map(([start, end]) => input.slice(start, end))

            expect(sliced).toEqual([
                '"a\\"b"',
                '`x${',
                '`y`',
                '}z`',
                '/* multi\nline */',
                '/abc/g',
            ])
        })
    })

    describe('stripNonKeyStringLiterals', () => {
        it('handles 10,000 single-quoted literals with no double quotes or backticks linearly', () => {
            const input = "'a',".repeat(10_000)
            const t0 = performance.now()
            const out = stripNonKeyStringLiterals(input)
            const elapsedMs = performance.now() - t0

            expect(elapsedMs).toBeLessThan(LINEAR_BUDGET_MS)
            expect(out).toBe('"",'.repeat(10_000))
        })

        it('handles a 30 KB escaped double-quoted literal linearly', () => {
            const input = `"${'\\a'.repeat(15_000)}"`
            const t0 = performance.now()
            const out = stripNonKeyStringLiterals(input)
            const elapsedMs = performance.now() - t0

            expect(elapsedMs).toBeLessThan(LINEAR_BUDGET_MS)
            expect(out).toBe('""')
        })

        it('preserves quoted property keys and handles escaped backslashes and quotes', () => {
            const input = '{"key": "val", \'k2\': `v2`, "bs": "foo\\\\", "a\\"b": "c\\"d"}'
            const out = stripNonKeyStringLiterals(input)

            expect(out).toBe('{"key": "", \'k2\': "", "bs": "", "a\\"b": ""}')
        })
    })
})
