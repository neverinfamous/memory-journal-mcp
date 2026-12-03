import { describe, it, expect } from 'vitest'
import {
    sanitizeFtsQuery,
    buildTrigramQuery,
    buildRelaxedFtsQuery,
    isPlainProseMultiWord,
} from '../../src/database/sqlite-adapter/entries/search/index.js'

describe('sanitizeFtsQuery', () => {
    it('preserves balanced double quotes for exact phrases', () => {
        expect(sanitizeFtsQuery('"error handling"')).toBe('"error handling"')
        expect(sanitizeFtsQuery('find "exact phrase" here')).toBe('"exact phrase" find here')
        expect(sanitizeFtsQuery('"first phrase" and "second phrase"')).toBe('"first phrase" "second phrase"')
    })

    it('sanitizes inside phrases but preserves the quotes', () => {
        expect(sanitizeFtsQuery('"error (handling)"')).toBe('"error handling"')
        expect(sanitizeFtsQuery('"word-with-hyphen"')).toBe('"word-with-hyphen"')
        expect(sanitizeFtsQuery('"some_underscore"')).toBe('"some_underscore"')
        expect(sanitizeFtsQuery('"DROP TABLE users;"')).toBe('"DROP TABLE users"')
    })

    it('strips unbalanced quotes', () => {
        expect(sanitizeFtsQuery('"error handling')).toBe('error handling')
        expect(sanitizeFtsQuery('error" handling')).toBe('error handling')
        expect(sanitizeFtsQuery('here is "one quote')).toBe('here is one quote')
    })

    it('removes special characters outside phrases', () => {
        expect(sanitizeFtsQuery('hello (world)')).toBe('hello world')
        expect(sanitizeFtsQuery('DROP TABLE users;')).toBe('DROP TABLE users')
        expect(sanitizeFtsQuery('word-with-hyphen some_underscore')).toBe('word with hyphen some_underscore')
    })

    it('preserves asterisk at the end of tokens', () => {
        expect(sanitizeFtsQuery('prefix*')).toBe('prefix*')
        expect(sanitizeFtsQuery('prefix* AND something')).toBe('prefix* AND something')
        // Drops internal or standalone asterisks
        expect(sanitizeFtsQuery('*')).toBe('')
        expect(sanitizeFtsQuery('pre*fix')).toBe('prefix')
    })

    it('drops NEAR operator to prevent ReDoS', () => {
        expect(sanitizeFtsQuery('NEAR')).toBe('')
        expect(sanitizeFtsQuery('word NEAR other')).toBe('word other')
        expect(sanitizeFtsQuery('NEAR/5')).toBe('') // NEAR is dropped, / is stripped, 5 remains attached to NEAR and is dropped
    })

    it('validates boolean operators (AND, OR, NOT)', () => {
        // Uppercases them
        expect(sanitizeFtsQuery('word and other')).toBe('word AND other')
        
        // Cannot start with operator
        expect(sanitizeFtsQuery('AND word')).toBe('word')
        
        // Cannot have adjacent operators
        expect(sanitizeFtsQuery('word AND OR NOT other')).toBe('word AND other')
        
        // Cannot end with operator (must have valid next token)
        expect(sanitizeFtsQuery('word AND')).toBe('word')
    })

    it('handles empty or purely special character input', () => {
        expect(sanitizeFtsQuery('')).toBe('')
        expect(sanitizeFtsQuery('   ')).toBe('')
        expect(sanitizeFtsQuery('();')).toBe('')
        expect(sanitizeFtsQuery('""')).toBe('')
    })

    it('quotes compound dotted, slashed, or colon tokens as exact FTS phrases', () => {
        expect(sanitizeFtsQuery('AGENTS.md')).toBe('"AGENTS md"')
        expect(sanitizeFtsQuery('foo.ts')).toBe('"foo ts"')
        expect(sanitizeFtsQuery('v1.2.3')).toBe('"v1 2 3"')
        expect(sanitizeFtsQuery('@scope/pkg')).toBe('"scope pkg"')
        expect(sanitizeFtsQuery('memory://agent-id')).toBe('"memory agent id"')
        expect(sanitizeFtsQuery('AGENTS.md AND hooks.json')).toBe('"AGENTS md" AND "hooks json"')
        expect(sanitizeFtsQuery('"AGENTS.md"')).toBe('"AGENTS md"')
        expect(sanitizeFtsQuery('"@scope/pkg"')).toBe('"@scope pkg"'.replace('@', ''))
    })
})

describe('buildTrigramQuery', () => {
    it('wraps >= 3-codepoint tokens in double quotes and preserves % and _ literally', () => {
        const plan = buildTrigramQuery('SearchQuery 100% foo_bar')
        expect(plan.matchExpr).toBe('"SearchQuery" "100%" "foo_bar"')
        expect(plan.shortTokens).toEqual([])
        expect(plan.tokenCount).toBe(3)
    })

    it('partitions < 3-char tokens into shortTokens (capped at 4) and strips quotes/control chars', () => {
        const plan = buildTrigramQuery('a b c d e "Search\u0000Query"')
        expect(plan.matchExpr).toBe('"Search" "Query"')
        expect(plan.shortTokens).toEqual(['a', 'b', 'c', 'd'])
        expect(plan.tokenCount).toBe(2)
    })

    it('counts UTF-16 surrogate pairs by code points and caps at 64 code points and 8 tokens', () => {
        const emoji2 = '😀😀'
        const emoji3 = '😀😀😀'
        const planEmoji = buildTrigramQuery(`${emoji2} ${emoji3}`)
        expect(planEmoji.shortTokens).toEqual([emoji2])
        expect(planEmoji.matchExpr).toBe(`"${emoji3}"`)

        const longToken = 'a'.repeat(80)
        const manyTokens = Array.from({ length: 12 }, (_, i) => `tok${String(i)}`).join(' ')
        const bounded = buildTrigramQuery(`${longToken} ${manyTokens}`)
        expect(bounded.tokenCount).toBe(8)
        expect(bounded.matchExpr.split(' ')[0]).toBe(`"${'a'.repeat(64)}"`)
    })
})

describe('buildRelaxedFtsQuery & isPlainProseMultiWord', () => {
    it('strips stopwords and < 3-char tokens, deduplicates, and joins with OR', () => {
        expect(buildRelaxedFtsQuery('how does backup-schema-guard validate fts_content?')).toBe(
            'backup OR schema OR guard OR validate OR fts_content'
        )
    })

    it('opts out on exactMatch: true, quotes, or explicit OR/NOT operators', () => {
        expect(buildRelaxedFtsQuery('backup schema guard', true)).toBe('')
        expect(buildRelaxedFtsQuery('"backup schema" guard')).toBe('')
        expect(buildRelaxedFtsQuery('backup OR guard')).toBe('')
        expect(buildRelaxedFtsQuery('backup NOT guard')).toBe('')
        expect(buildRelaxedFtsQuery('onlyone')).toBe('')
    })

    it('detects plain multi-word prose vs code/camelCase queries', () => {
        expect(isPlainProseMultiWord('how does the database handle backups')).toBe(true)
        expect(isPlainProseMultiWord('how does backup-schema-guard work')).toBe(false)
        expect(isPlainProseMultiWord('how does buildSearchQuery work')).toBe(false)
        expect(isPlainProseMultiWord('short query')).toBe(false)
    })
})
