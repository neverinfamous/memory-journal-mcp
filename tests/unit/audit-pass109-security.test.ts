/**
 * Security Audit Pass 109 — Regression Tests (H1–H2, M1–M3, L1–L2, AP1–AP2)
 */

import { describe, it, expect, vi } from 'vitest'
import { isSafeUserRegex } from '../../src/handlers/tools/core/dummy-healing/regex-safety.js'
import { stripCommentsAndStrings, validateSandboxCode } from '../../src/codemode/security.js'
import { hasUnbalancedClosingDelimiter } from '../../src/codemode/security-stripper-delimiters.js'
import { createAuditInterceptor } from '../../src/audit/interceptor.js'
import type { AuditLogger } from '../../src/audit/audit-logger.js'
import { HttpTransport, type HttpTransportConfig } from '../../src/transports/http/server/http-transport.js'
import { AUDIT_PROMPT_REVISION } from '../../src/handlers/prompts/adversarial-audit-factory.js'
import { getSecurityAuditPromptDefinition } from '../../src/handlers/prompts/adversarial-security.js'

const { mockGetRequiredScope } = vi.hoisted(() => ({
    mockGetRequiredScope: vi.fn<(toolName: string) => string>(),
}))

vi.mock('../../src/auth/scope-map.js', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/auth/scope-map.js')>()
    mockGetRequiredScope.mockImplementation(actual.getRequiredScope)
    return {
        ...actual,
        getRequiredScope: mockGetRequiredScope,
    }
})

describe('Pass 109 Security Audit Regressions', () => {
    describe('H1–H2: isSafeUserRegex optional/nullable quantifiers and sequential alternation bounds', () => {
        it('H1: rejects excessive optional/nullable quantifier chains (? and {0,1} and (x)?)', () => {
            expect(isSafeUserRegex(`${'\\S?'.repeat(16)}\\S{16}`)).toBe(false)
            expect(isSafeUserRegex(`${'a?'.repeat(10)}a{10}`)).toBe(false)
            expect(isSafeUserRegex(`${'a{0,1}'.repeat(10)}a{10}`)).toBe(false)
            expect(isSafeUserRegex(`${'(ab)?'.repeat(8)}ab`)).toBe(false)

            expect(isSafeUserRegex('foo?.bar?')).toBe(true)
            expect(isSafeUserRegex('https?://(www\\.)?example\\.com')).toBe(true)
        })

        it('H2: rejects excessive sequential alternation groups without quantifiers', () => {
            expect(isSafeUserRegex(`${'(a|aa)'.repeat(12)}b`)).toBe(false)
            expect(isSafeUserRegex('a|b|c|d|e|f|g|h')).toBe(false)
            expect(isSafeUserRegex(`${'(x)?'.repeat(5)}a|b|c|d|e`)).toBe(false)

            expect(isSafeUserRegex('(foo|bar|baz)\\s+qux')).toBe(true)
        })
    })

    describe('M1–M3: unified async/concise-arrow scope stack, ASI/bracket pruning, and async method headers', () => {
        it('M1: inner block functions/classes inside concise arrows use their own asyncness', () => {
            const nonAsyncInsideAsyncArrow =
                'const f = async () => function g() { const await = 1; await / 1; process.exit(); 1 / 1; };'
            expect(validateSandboxCode(nonAsyncInsideAsyncArrow).valid).toBe(false)
            expect(stripCommentsAndStrings(nonAsyncInsideAsyncArrow)).toContain('process.exit')

            const asyncInsideSyncArrow = "const f = () => async function g() { await /'/; process.exit(); /'/; };"
            expect(validateSandboxCode(asyncInsideSyncArrow).valid).toBe(false)
            expect(stripCommentsAndStrings(asyncInsideSyncArrow)).toContain('process.exit')
        })

        it('M2: concise-arrow frames prune cleanly across ] brackets and ASI newlines', () => {
            const asiNewline = "const a = x => x\nawait /'/; process.exit(); /'/;"
            expect(validateSandboxCode(asiNewline).valid).toBe(false)
            expect(stripCommentsAndStrings(asiNewline)).toContain('process.exit')

            const asiBreakout = "const a = x => x\nawait /'/; })()\nprocess.exit();\n(() => { /'/;"
            expect(hasUnbalancedClosingDelimiter(stripCommentsAndStrings(asiBreakout))).toBe(true)

            const arrayElem = "const a = [x => x]\nawait /'/; process.exit(); /'/;"
            expect(validateSandboxCode(arrayElem).valid).toBe(false)
            expect(stripCommentsAndStrings(arrayElem)).toContain('process.exit')

            const multilineReturn = 'const f = async x =>\n await /foo/i'
            expect(validateSandboxCode(multilineReturn).valid).toBe(true)
        })

        it('M3: preserves async on */#/[computed] methods and resets across [no LineTerminator here]', () => {
            const asyncGen = "({ async *m() { await /'/; process.exit(); /'/; } });"
            expect(validateSandboxCode(asyncGen).valid).toBe(false)
            expect(stripCommentsAndStrings(asyncGen)).toContain('process.exit')

            const asyncPriv = "class C { async #m() { await /'/; process.exit(); /'/; } }"
            expect(validateSandboxCode(asyncPriv).valid).toBe(false)
            expect(stripCommentsAndStrings(asyncPriv)).toContain('process.exit')

            const asyncComp = "({ async [k]() { await /'/; process.exit(); /'/; } });"
            expect(validateSandboxCode(asyncComp).valid).toBe(false)
            expect(stripCommentsAndStrings(asyncComp)).toContain('process.exit')

            const asyncNewline =
                'const async = 1;\nasync\nfunction f() { const await = 1; await / 1; process.exit(); 1 / 1; }'
            expect(validateSandboxCode(asyncNewline).valid).toBe(false)
            expect(stripCommentsAndStrings(asyncNewline)).toContain('process.exit')
        })
    })

    describe('L1–L2: full scope auditing and OPTIONS preflight ordering', () => {
        it('L1: AuditInterceptor treats full-scoped tools as always audited', async () => {
            mockGetRequiredScope.mockReturnValueOnce('full')
            const log = vi.fn()
            const mockLogger = { log, config: { auditReads: false, redact: false } } as unknown as AuditLogger
            const interceptor = createAuditInterceptor(mockLogger)
            const res = await interceptor.around('test_full_tool', { ok: true }, async () => ({
                success: true,
            }))
            expect(res).toEqual({ success: true })
            expect(log).toHaveBeenCalledTimes(1)
            expect(log).toHaveBeenCalledWith(
                expect.objectContaining({ scope: 'full', tool: 'test_full_tool' })
            )
        })

        it('L2: HttpTransport installs rate-limiting before the OPTIONS 204 short-circuit', async () => {
            const transport = new HttpTransport({
                port: 0,
                host: '127.0.0.1',
                corsOrigins: ['http://localhost'],
                stateless: true,
                rateLimitMaxRequests: 1,
            } satisfies HttpTransportConfig)

            const appObj = (
                transport as unknown as {
                    app: { use: (...args: unknown[]) => unknown }
                }
            ).app
            const middlewares: Array<(...args: unknown[]) => unknown> = []
            const origUse = appObj.use.bind(appObj)
            vi.spyOn(appObj, 'use').mockImplementation(((...args: unknown[]) => {
                if (typeof args[0] === 'function' && args[0].length === 3) {
                    middlewares.push(args[0] as (...a: unknown[]) => unknown)
                }
                return origUse(...args)
            }) as never)
            vi.spyOn(transport as unknown as { listen: () => Promise<void> }, 'listen').mockResolvedValue(undefined)

            try {
                await transport.start((() => ({})) as never, {} as never)

                const makeRes = () => {
                    const res = {
                        setHeader: vi.fn(),
                        status: vi.fn(),
                        json: vi.fn(),
                        end: vi.fn(),
                    }
                    res.status.mockReturnValue(res)
                    return res
                }

                const rateLimitIdx = middlewares.findIndex((mw) => {
                    try {
                        const req = { headers: {}, ip: '127.0.0.1', socket: { remoteAddress: '127.0.0.1' } }
                        mw(req, makeRes(), () => {})
                        const res2 = makeRes()
                        mw(req, res2, () => {})
                        return res2.status.mock.calls.some((c: unknown[]) => c[0] === 429)
                    } catch {
                        return false
                    }
                })
                const optionsIdx = middlewares.findIndex((mw) => {
                    try {
                        const res = makeRes()
                        mw(
                            { method: 'OPTIONS', headers: {}, ip: '127.0.0.1', socket: { remoteAddress: '127.0.0.1' } },
                            res,
                            () => {}
                        )
                        return res.status.mock.calls.some((c: unknown[]) => c[0] === 204)
                    } catch {
                        return false
                    }
                })

                expect(rateLimitIdx).toBeGreaterThanOrEqual(0)
                expect(optionsIdx).toBeGreaterThan(rateLimitIdx)
            } finally {
                await transport.stop()
            }
        })
    })

    describe('AP1–AP2: Pass 109 prompt revision and security gates', () => {
        it('bumps AUDIT_PROMPT_REVISION and embeds Pass 109 gates', async () => {
            expect(AUDIT_PROMPT_REVISION).toBe('2026-11-26-audit-pass116')
            const secDef = getSecurityAuditPromptDefinition()
            const rendered = await Promise.resolve(
                secDef.handler(
                    { target: 'memory-journal-mcp' },
                    { searchByDateRange: () => ({ entries: [] }) } as never
                )
            )
            const text = rendered.messages[0]?.content.text ?? ''
            expect(text).toContain('Prompt revision: 2026-11-26-audit-pass116')
            expect(text).toContain('optional/nullable quantifiers')
            expect(text).toContain('unified block/concise-arrow scope stack')
        })
    })
})
