import { MessageChannel } from 'node:worker_threads'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createProgram } from '../../src/cli/program.js'
import { checkSerializedByteLimit } from '../../src/codemode/serialized-byte-bounds.js'
import { handleRpcRequest } from '../../src/codemode/worker-rpc-handler.js'
import { AUDIT_PROMPT_REVISION } from '../../src/handlers/prompts/adversarial-audit-factory.js'
import { getSecurityAuditPromptDefinition } from '../../src/handlers/prompts/adversarial-security.js'
import { ValidationError } from '../../src/types/errors.js'
import { pairStoredScope } from '../../src/utils/workspace-registry-match.js'

describe('Security Audit Pass 172 — Byte Bounds, Scope Control Chars & CLI Error Redaction', () => {
    afterEach(() => {
        vi.restoreAllMocks()
    })

    describe('M1: NativeError own enumerable properties in serialized-byte-bounds', () => {
        it('counts Error own enumerable properties against maxElements', () => {
            const err = Object.assign(new Error('boom'), {
                data: Array.from({ length: 600 }, (_, i) => i),
            })
            const msg = checkSerializedByteLimit(err, 5 * 1024 * 1024, 'Too large', {
                maxElements: 500,
                errorMsg: 'Too many elements',
            })
            expect(msg).toBe('Too many elements')
        })

        it('rejects Error with oversized own enumerable array in handleRpcRequest before markValidatedToolInput', async () => {
            const errPayload = Object.assign(new Error('x'), {
                data: Array.from({ length: 600 }, () => 1),
            })
            const { port1, port2 } = new MessageChannel()
            try {
                const targetSpy = vi.fn().mockResolvedValue({ success: true })
                const replyPromise = new Promise<Record<string, unknown>>((resolve) => {
                    port1.once('message', (msg: Record<string, unknown>) => resolve(msg))
                })
                await handleRpcRequest(
                    { id: 1, group: 'core', method: 'createEntry', args: [errPayload] },
                    { core: { createEntry: targetSpy } },
                    port2,
                    { core: ['createEntry'] },
                    500
                )
                const reply = await replyPromise
                expect(targetSpy).not.toHaveBeenCalled()
                expect(reply.result).toMatchObject({
                    success: false,
                    code: 'VALIDATION_ERROR',
                    error: 'Tool input exceeds maximum of 500 elements.',
                })
            } finally {
                port1.close()
                port2.close()
            }
        })
    })

    describe('M2: Binary buffers, boxed String, and container expandos in serialized-byte-bounds', () => {
        it('charges TypedArray, ArrayBuffer, DataView, and boxed String lengths against maxElements', () => {
            const limitOpts = { maxElements: 500, errorMsg: 'Too many elements' }
            expect(checkSerializedByteLimit(new Uint8Array(600), 5 * 1024 * 1024, 'Too large', limitOpts)).toBe(
                'Too many elements'
            )
            expect(checkSerializedByteLimit(new ArrayBuffer(600), 5 * 1024 * 1024, 'Too large', limitOpts)).toBe(
                'Too many elements'
            )
            expect(
                checkSerializedByteLimit(new DataView(new ArrayBuffer(600)), 5 * 1024 * 1024, 'Too large', limitOpts)
            ).toBe('Too many elements')
            expect(
                checkSerializedByteLimit(new String('a'.repeat(600)), 5 * 1024 * 1024, 'Too large', limitOpts)
            ).toBe('Too many elements')
        })

        it('accounts for bufferBytes in lowerBytes across multiple ArrayBuffers', () => {
            const buffers = Array.from({ length: 10 }, () => new ArrayBuffer(1_000_000))
            const msg = checkSerializedByteLimit(buffers, 5 * 1024 * 1024, 'Exceeds 5 MB')
            expect(msg).toBe('Exceeds 5 MB')
        })

        it('walks own enumerable expando keys on Array, Map, Set, and TypedArray', () => {
            const limitOpts = { maxElements: 500, errorMsg: 'Too many elements' }
            const extra = Array.from({ length: 600 }, () => 1)

            const arr = Object.assign([1, 2], { extra })
            expect(checkSerializedByteLimit(arr, 5 * 1024 * 1024, 'Too large', limitOpts)).toBe('Too many elements')

            const map = Object.assign(new Map([['a', 1]]), { extra })
            expect(checkSerializedByteLimit(map, 5 * 1024 * 1024, 'Too large', limitOpts)).toBe('Too many elements')

            const set = Object.assign(new Set([1]), { extra })
            expect(checkSerializedByteLimit(set, 5 * 1024 * 1024, 'Too large', limitOpts)).toBe('Too many elements')

            const u8 = Object.assign(new Uint8Array(2), { extra })
            expect(checkSerializedByteLimit(u8, 5 * 1024 * 1024, 'Too large', limitOpts)).toBe('Too many elements')
        })

        it('counts undefined-valued own properties on objects and expandos against maxElements (B2-1)', () => {
            const limitOpts = { maxElements: 500, errorMsg: 'Too many elements' }
            const obj: Record<string, undefined> = {}
            for (let i = 0; i < 600; i++) obj[`k${String(i)}`] = undefined
            expect(checkSerializedByteLimit(obj, 5 * 1024 * 1024, 'Too large', limitOpts)).toBe('Too many elements')

            const err = new Error('x')
            const errRec = err as unknown as Record<string, unknown>
            for (let i = 0; i < 600; i++) errRec[`k${String(i)}`] = undefined
            expect(checkSerializedByteLimit(err, 5 * 1024 * 1024, 'Too large', limitOpts)).toBe('Too many elements')
        })

        it('does not under-approximate JSON.stringify size for TypedArray via exactBytes (B2-2)', () => {
            const msg = checkSerializedByteLimit(new Uint8Array(24_000), 100_000, 'Exceeds 100 KB')
            expect(msg).toBe('Exceeds 100 KB')
        })
    })

    describe('L1: pairStoredScope rejects control characters via isForbiddenProjectKey', () => {
        it('throws ValidationError when workspaceId contains control or line-separator chars', () => {
            expect(() => pairStoredScope('bad\nws', 5, undefined)).toThrow(ValidationError)
            expect(() => pairStoredScope('bad\u0000ws', undefined, undefined)).toThrow(ValidationError)
            expect(() => pairStoredScope('bad\u2028ws', 5, undefined)).toThrow(ValidationError)
        })
    })

    describe('L2: Commander outputError redacts inline credentials', () => {
        it('redacts inline token values before writing Commander parse errors to stderr', () => {
            const program = createProgram()
            const writes: string[] = []
            const outCfg = program.configureOutput()
            outCfg.outputError?.(
                "error: unknown option '--github-token=ghp_1234567890abcdef1234567890abcdef1234'\n",
                (text: string) => {
                    writes.push(text)
                }
            )
            const combined = writes.join('')
            expect(combined).not.toContain('ghp_1234567890abcdef1234567890abcdef1234')
            expect(combined).toContain('[REDACTED]')
        })
    })

    describe('AP1: AUDIT_PROMPT_REVISION & skip-cache traversal parity gate', () => {
        it('bumps AUDIT_PROMPT_REVISION to AUDIT_PROMPT_REVISION and embeds skip-cache parity gate', async () => {
            expect(AUDIT_PROMPT_REVISION).toMatch(/^\d{4}-\d{2}-\d{2}-audit-pass\d+$/)
            const def = getSecurityAuditPromptDefinition()
            const mockDb = { searchByDateRange: () => [] } as unknown as Parameters<typeof def.handler>[1]
            const res = await def.handler({}, mockDb)
            const text = res.messages[0]?.content.text ?? ''
            expect(text).toContain(`Prompt revision: ${AUDIT_PROMPT_REVISION}`)
            expect(text).toContain('bounded pre-IPC caps (depth/nodes/bytes/timers)')
            expect(text).toContain('1:1 redaction/fencing parity')
        })
    })
})
