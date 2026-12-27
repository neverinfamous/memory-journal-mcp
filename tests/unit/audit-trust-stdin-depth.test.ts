import { describe, expect, it } from 'vitest'
import {
    MAX_STDIN_JSON_DEPTH,
    assertJsonMaxDepth,
} from '../../src/cli/commands/audit-trust-env.js'

describe('assertJsonMaxDepth', () => {
    it('accepts valid nested payloads up to maxDepth and ignores braces inside strings', () => {
        const atLimit = `${'['.repeat(MAX_STDIN_JSON_DEPTH)}1${']'.repeat(MAX_STDIN_JSON_DEPTH)}`
        expect(() => assertJsonMaxDepth(atLimit)).not.toThrow()

        const bracesInString = JSON.stringify({
            msg: `${'{'.repeat(100)}${'['.repeat(100)}\\"escaped\\"`,
            nested: { ok: true },
        })
        expect(() => assertJsonMaxDepth(bracesInString)).not.toThrow()
    })

    it('rejects payloads exceeding maxDepth before JSON.parse', () => {
        const tooDeep = `${'['.repeat(MAX_STDIN_JSON_DEPTH + 1)}1${']'.repeat(MAX_STDIN_JSON_DEPTH + 1)}`
        expect(() => assertJsonMaxDepth(tooDeep)).toThrow(/maximum nesting depth/)

        const customDeep = '{"a":{"b":{"c":1}}}'
        expect(() => assertJsonMaxDepth(customDeep, 2)).toThrow(/maximum nesting depth of 2/)
    })
})
