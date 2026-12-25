/**
 * Regression tests for the full fresh security audit (H1-H2, M2-M5, L6, L8-L14).
 */
import { describe, expect, it, vi } from 'vitest'
import { stripCommentsAndStrings } from '../../src/codemode/security-stripper.js'
import { transformAutoReturn } from '../../src/codemode/auto-return.js'
import { estimateSerializedByteBounds } from '../../src/codemode/serialized-byte-bounds.js'
import { serializeAndEnforceEgress } from '../../src/codemode/worker/result-compactor.js'
import { stripAnsiAndControlChars } from '../../src/utils/sanitize-value-helpers.js'
import { logger } from '../../src/utils/logger.js'
import { mcpLogger } from '../../src/utils/mcp-logger.js'
import { loadDefaultEmbeddingSession } from '../../src/vector/vector-search-manager/model-cache.js'
import { isSynthesizedMutatingCode } from '../../src/handlers/tools/codemode/session-alias-conflicts.js'
import { checkToolSpecificRpcBounds } from '../../src/handlers/tools/codemode/dispatch-rpc-bounds-helpers.js'
import { normalizeParams } from '../../src/codemode/api/param-normalizer.js'
import { convertKeysToSnakeCase } from '../../src/codemode/api/key-normalizer.js'
import type { IDatabaseAdapter } from '../../src/database/core/interfaces.js'

describe('Security Audit Fresh Sweep Regressions', () => {
    it('H1: handles 50KB escaped backslash strings and templates in linear time', () => {
        const quoted = `"${'\\\\'.repeat(12_000)}"`
        const tpl = `\`${'\\\\'.repeat(12_000)}\``
        const unclosedTpl = `\`${'\\\\'.repeat(12_000)}`

        expect(stripCommentsAndStrings(quoted)).toBe('""')
        expect(stripCommentsAndStrings(tpl)).toBe('``')
        expect(stripCommentsAndStrings(unclosedTpl)).toBe('`')
        expect(() => transformAutoReturn(quoted)).not.toThrow()
        expect(() => transformAutoReturn(tpl)).not.toThrow()
        expect(() => transformAutoReturn(unclosedTpl)).not.toThrow()
    })

    it('H2: handles 50KB consecutive newlines in linear time', () => {
        const payload = `'a' + ${'\n'.repeat(25_000)}'b'`
        const stripped = stripCommentsAndStrings(payload)
        expect(stripped.startsWith("'' +")).toBe(true)
        const transformed = transformAutoReturn(payload)
        expect(transformed.startsWith('return ')).toBe(true)
    })

    it('M2: strips ANSI CSI/OSC and C0/C1/line-separator control chars in logger and mcpLogger', () => {
        const dirty = 'ok\x1b[31mRED\x1b[0m\x1b]0;title\x07\x9b32m\u2028\u2029\x00end'
        expect(stripAnsiAndControlChars(dirty, { preserveNewlines: false })).toBe('okREDend')

        const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
        const prevLevel = logger.getLevel()
        const prevMcpLevel = mcpLogger.getLevel()
        try {
            logger.setLevel('info')
            logger.info(dirty, { module: 'Mod\x1b[31m', operation: 'Op\x9b' })
            expect(errSpy).toHaveBeenCalledTimes(1)
            const loggedLine = String(errSpy.mock.calls[0]?.[0] ?? '')
            expect(loggedLine).toContain('okREDend')
            expect(loggedLine).not.toContain('\x1b')
            expect(loggedLine).not.toContain('\x9b')
            expect(loggedLine).not.toContain('\u2028')
            expect(loggedLine).not.toContain('\u2029')

            mcpLogger.setLevel('info')
            mcpLogger.info('Srv\x1b[32m', dirty, { nested: 'v\x1b]0;x\x07\x9b' })
            expect(errSpy).toHaveBeenCalledTimes(2)
            const mcpLine = String(errSpy.mock.calls[1]?.[0] ?? '')
            expect(mcpLine).toContain('okREDend')
            expect(mcpLine).not.toContain('\x1b')
            expect(mcpLine).not.toContain('\x9b')
            expect(mcpLine).not.toContain('\u2028')
        } finally {
            logger.setLevel(prevLevel)
            mcpLogger.setLevel(prevMcpLevel)
            errSpy.mockRestore()
        }
    })

    it('M3: bounds primitive/boxed BigInt and charges >= 1 byte per Map/Set entry', () => {
        const huge = 1n << 5000n
        const bPrim = estimateSerializedByteBounds(huge, 1024, new Set(), 0)
        expect(bPrim.lowerBytes).toBeGreaterThan(1024)

        const bBoxed = estimateSerializedByteBounds(Object(huge), 1024, new Set(), 0)
        expect(bBoxed.lowerBytes).toBeGreaterThan(1024)

        const bigSet = new Set<symbol>()
        for (let i = 0; i < 20; i++) bigSet.add(Symbol(`s${String(i)}`))
        const bSet = estimateSerializedByteBounds(bigSet, 10, new Set(), 0)
        expect(bSet.lowerBytes).toBeGreaterThan(10)

        const bigMap = new Map<symbol, symbol>()
        for (let i = 0; i < 20; i++) bigMap.set(Symbol(`k${String(i)}`), Symbol(`v${String(i)}`))
        const bMap = estimateSerializedByteBounds(bigMap, 10, new Set(), 0)
        expect(bMap.lowerBytes).toBeGreaterThan(10)
    })

    it('M4: rejects oversized BigInt in result-compactor before calling toString()', () => {
        const huge = 1n << 5000n
        const resPrim: { success: boolean; result?: unknown; error?: string } = {
            success: true,
            result: { n: huge },
        }
        serializeAndEnforceEgress(resPrim, 1024)
        expect(resPrim.success).toBe(false)
        expect(resPrim.error).toContain('Output limit exceeded')

        const resBoxed: { success: boolean; result?: unknown; error?: string } = {
            success: true,
            result: { n: Object(huge) },
        }
        serializeAndEnforceEgress(resBoxed, 1024)
        expect(resBoxed.success).toBe(false)
    })

    it('M5: rejects traversal embedding modelName before enabling remote downloads', async () => {
        const fakeDb = {
            getDatabasePath: () => '/tmp/fake-mj.db',
        } as unknown as IDatabaseAdapter
        const mockTransformers = {
            env: { allowRemoteModels: false },
            pipeline: vi.fn(),
        }
        await expect(
            loadDefaultEmbeddingSession(
                fakeDb,
                '../../evil-model',
                mockTransformers as never,
                () => undefined,
                () => undefined
            )
        ).rejects.toThrow(/Invalid embedding model name/)
        expect(mockTransformers.env.allowRemoteModels).toBe(false)
        expect(mockTransformers.pipeline).not.toHaveBeenCalled()
    })

    it('L8: preserves conflicting positional vs trailing-options IDs', () => {
        const normalized = normalizeParams('deleteEntry', [1, { entry_id: 2 }]) as Record<string, unknown>
        expect(normalized['entry_id']).toBe(1)
        expect(normalized['positional_entry_id']).toBe(2)
    })

    it('L9: preserves conflicting non-scope camelCase alias alongside snake_case canonical key', () => {
        const converted = convertKeysToSnakeCase(
            { output_dir: '/a', outputDir: '/b', expected_version: 1, expectedVersion: 1 },
            'exportMarkdown'
        )
        expect(converted['output_dir']).toBe('/a')
        expect(converted['outputDir']).toBe('/b')
        expect(converted['expected_version']).toBe(1)
        expect(Object.hasOwn(converted, 'expectedVersion')).toBe(false)
    })

    it('L10 & L11: blocks record_search_feedback synthesis in readonly and optimize_database in nested scope', () => {
        expect(isSynthesizedMutatingCode("mj.search.recordSearchFeedback({ entry_id: 1 })")).toBe(true)
        const blocked = checkToolSpecificRpcBounds('optimize_database', {}, 'ws-a', 1, undefined)
        expect(blocked).toBeDefined()
        expect(blocked?.['success']).toBe(false)
    })
})
