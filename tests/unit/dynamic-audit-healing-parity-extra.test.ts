/**
 * Additional cross-axis regression coverage for grouped commit-SHA anchor
 * edge cases and `--no-agent-healing` banner suppression across error helpers
 * and Code Mode bounds.
 */
import { describe, expect, it, vi } from 'vitest'
import { ZodError } from 'zod'
import { CodeModeSecurityManager } from '../../src/codemode/security.js'
import { serializeAndEnforceEgress } from '../../src/codemode/worker/result-compactor.js'
import { healAnchorsField } from '../../src/handlers/tools/schemas/hallucination-healer-anchors.js'
import { formatHandlerError } from '../../src/utils/error-helpers.js'
import { requestContextStorage } from '../../src/utils/request-context.js'

describe('dynamic-audit cross-axis healing parity regressions', () => {
    it('covers grouped commit-SHA edge cases and preserves rejected objects untouched', () => {
        const commitOnly: Record<string, unknown> = {
            anchors: [{ head_sha: '8c1dc5f954d12440b432be9de1cb383713115e1d' }],
        }
        expect(healAnchorsField(commitOnly)).toBe(false)
        expect(commitOnly['anchors']).toEqual([
            { head_sha: '8c1dc5f954d12440b432be9de1cb383713115e1d' },
        ])

        const topLevelObj: Record<string, unknown> = {
            anchors: {
                paths: ['src/a.ts'],
                head_sha: '8C1DC5F',
                commit_sha: '8c1dc5f',
            },
        }
        expect(healAnchorsField(topLevelObj)).toBe(true)
        expect(topLevelObj['anchors']).toEqual([
            { anchor_path: 'src/a.ts', anchor_type: 'file', status: 'pending' },
            { anchor_path: '8c1dc5f', anchor_type: 'commit', status: 'pending' },
        ])

        const nonStringSha: Record<string, unknown> = {
            anchors: [{ paths: ['src/a.ts'], head_sha: 12345 }],
        }
        expect(healAnchorsField(nonStringSha)).toBe(false)
        expect(nonStringSha['anchors']).toEqual([{ paths: ['src/a.ts'], head_sha: 12345 }])

        const shortSha: Record<string, unknown> = {
            anchors: [{ paths: ['src/a.ts'], head_sha: 'abc123' }],
        }
        expect(healAnchorsField(shortSha)).toBe(false)
        expect(shortSha['anchors']).toEqual([{ paths: ['src/a.ts'], head_sha: 'abc123' }])
    })

    it('verifies positive un-bannered error messages for egress, BigInt, and element caps', () => {
        const egressNoHeal = {
            success: true,
            result: 'x'.repeat(2048),
            metrics: { wallTimeMs: 0, cpuTimeMs: 0, memoryUsedMb: 0 },
        }
        serializeAndEnforceEgress(egressNoHeal, 100, false)
        expect(egressNoHeal.success).toBe(false)
        expect(egressNoHeal.error).toMatch(/^Output limit exceeded:/)

        const egressBigInt = {
            success: true,
            result: 1n << 4097n,
            metrics: { wallTimeMs: 0, cpuTimeMs: 0, memoryUsedMb: 0 },
        }
        serializeAndEnforceEgress(egressBigInt, 100, false)
        expect(egressBigInt.success).toBe(false)
        expect(egressBigInt.error).toMatch(/^Output limit exceeded: Result contains a BigInt/)

        const secMgr = new CodeModeSecurityManager({ maxResultSize: 1024 * 1024 })
        const bigElements = Array.from({ length: 25_001 }, () => 1)
        const elemRes = secMgr.validateResultSize(bigElements, false)
        expect(elemRes.valid).toBe(false)
        expect(elemRes.errors.join(' ')).toMatch(/^Result (?:array|exceeds maximum)/)
    })

    it('strips AUTONOMOUS HEALING banners across AggregateError, ZodError, and DEBUG details when agentHealing is false', () => {
        vi.stubEnv('DEBUG', 'true')
        try {
            const agg = new AggregateError(
                [new Error('🛠️ AUTONOMOUS HEALING: inner detail')],
                '🛠️ AUTONOMOUS HEALING: outer summary'
            )
            const aggRes = requestContextStorage.run({ agentHealing: false }, () =>
                formatHandlerError(agg)
            )
            expect(aggRes.error).toBe('outer summary')
            expect(aggRes.suggestion).toBeUndefined()
            expect(aggRes.aggregated_errors?.[0]?.message).toBe('inner detail')

            const zodErr = new ZodError([
                {
                    code: 'custom',
                    path: ['field'],
                    message: '🛠️ AUTONOMOUS HEALING: invalid field',
                },
            ])
            const zodRes = requestContextStorage.run({ agentHealing: false }, () =>
                formatHandlerError(zodErr)
            )
            expect(zodRes.error).not.toContain('AUTONOMOUS HEALING:')

            const unknownRes = requestContextStorage.run({ agentHealing: false }, () =>
                formatHandlerError('🛠️ AUTONOMOUS HEALING: raw non-error string')
            )
            expect(unknownRes.code).toBe('INTERNAL_ERROR')
            expect(unknownRes.error).not.toContain('AUTONOMOUS HEALING:')
            expect((unknownRes.details as Record<string, unknown>)?.['internal_message']).toBe(
                'raw non-error string'
            )
        } finally {
            vi.unstubAllEnvs()
        }
    })
})
