import * as vm from 'node:vm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { transformAutoReturn } from '../../src/codemode/auto-return.js'
import { validateSandboxCode } from '../../src/codemode/security.js'
import { hasUnbalancedClosingDelimiter } from '../../src/codemode/security-stripper.js'
import type { IDatabaseConnection } from '../../src/database/core/interfaces.js'
import { MembersManager } from '../../src/database/sqlite-adapter/members.js'
import { AUDIT_PROMPT_REVISION } from '../../src/handlers/prompts/adversarial-audit-factory.js'
import { getSecurityAuditPromptDefinition } from '../../src/handlers/prompts/adversarial-security.js'
import {
    buildNonCodeSpans,
    isOffsetInNonCodeSpan,
} from '../../src/handlers/tools/codemode/code-healer-rewrites.js'

function assertDetectedParamBypass(code: string, expectedToken = 'globalThis'): void {
    expect(() => new vm.Script(`"use strict";\n(async () => {\n${code}\n})()`)).not.toThrow()
    const res = validateSandboxCode(code)
    expect(res.valid).toBe(false)
    expect(res.strippedCode).toContain(expectedToken)
    expect(hasUnbalancedClosingDelimiter(res.strippedCode ?? '')).toBe(false)

    const transformed = transformAutoReturn(code)
    const transRes = validateSandboxCode(transformed)
    expect(transRes.valid).toBe(false)
    expect(transRes.strippedCode).toContain(expectedToken)

    const spans = buildNonCodeSpans(code)
    expect(isOffsetInNonCodeSpan(spans, code.indexOf(expectedToken))).toBe(false)
}

function createExecOnlyDb(
    execImpl: (sql: string, params?: unknown[]) => { columns: string[]; values: unknown[][] }[]
): IDatabaseConnection {
    return {
        initialize: vi.fn(),
        close: vi.fn(),
        exec: vi.fn(execImpl),
        run: vi.fn(),
        exportToFile: vi.fn(),
        isInitialized: vi.fn().mockReturnValue(true),
    } as unknown as IDatabaseConnection
}

describe('Security Audit Pass 121 Hardening', () => {
    afterEach(() => {
        vi.restoreAllMocks()
    })

    it('M1: non-async function/generator/method FormalParameters treat await / ... / as division', () => {
        assertDetectedParamBypass(
            'function f(await = 10, x = await / (globalThis.process) / 1) { return x }; f()'
        )
        assertDetectedParamBypass(
            'function* g(await = 10, x = await / (process.env) / 1) { yield x }; g().next()',
            'process'
        )
        assertDetectedParamBypass(
            "const f = function(await = 10, x = await / (eval('1')) / 1) { return x }; f()",
            'eval'
        )
        assertDetectedParamBypass(
            "const f = function named(await = 10, x = await / (Function('return 1')) / 1) { return x }; f()",
            'Function'
        )
        assertDetectedParamBypass(
            'function async(await = 10, x = await / (globalThis.process) / 1) { return x }; async()'
        )
        assertDetectedParamBypass(
            'const o = { m(await = 10, x = await / (globalThis.process) / 1) { return x } }; o.m()'
        )
        assertDetectedParamBypass(
            'const o = { *m(await = 10, x = await / (globalThis.process) / 1) { yield x } }; o.m().next()'
        )
        assertDetectedParamBypass(
            'const o = { ["m"](await = 10, x = await / (globalThis.process) / 1) { return x } }; o.m()'
        )
        assertDetectedParamBypass(
            "const o = { 'm'(await = 10, x = await / (globalThis.process) / 1) { return x } }; o.m()"
        )
        assertDetectedParamBypass('const o = { set m(x = await / (globalThis.process) / 1) {} }')
        assertDetectedParamBypass(
            'const o = { async(await = 10, x = await / (globalThis.process) / 1) { return x } }; o.async()'
        )
    })

    it('M1 positive controls: async contexts, object property values, spread, destructuring, and arrow params unwind cleanly', () => {
        const asyncBody = validateSandboxCode("async function f() { return await /safe/.test('safe') }")
        expect(asyncBody.valid).toBe(true)

        const propVal = validateSandboxCode(
            "const o = { a: await /safe/.test('safe'), m(x = 1) { return x } }; o.m()"
        )
        expect(propVal.valid).toBe(true)

        const computedKey = validateSandboxCode(
            "const o = { [await /safe/.test('safe')](x = 1) { return x } }; o"
        )
        expect(computedKey.valid).toBe(true)

        const spreadProp = validateSandboxCode("const o = { ...([await /safe/.test('safe')]) }; o")
        expect(spreadProp.valid).toBe(true)

        const destructuringDefault = validateSandboxCode(
            "let a; ({ a = await /safe/.test('safe') } = {}); a"
        )
        expect(destructuringDefault.valid).toBe(true)

        const nestedAsyncArrowInParam = validateSandboxCode(
            'function f(g = async () => await /innerRegex/) { return g }; const r = await /outerRegex/; globalThis.process'
        )
        expect(nestedAsyncArrowInParam.valid).toBe(false)
        expect(nestedAsyncArrowInParam.strippedCode).toContain('globalThis.process')
        expect(nestedAsyncArrowInParam.strippedCode).not.toContain('innerRegex')
        expect(nestedAsyncArrowInParam.strippedCode).not.toContain('outerRegex')
    })

    it('L1: MembersManager.isRbacActive() handles null from getSingleRow() on exec()-only connections', () => {
        const emptyDb = createExecOnlyDb(() => [{ columns: ['1'], values: [] }])
        const emptyMembers = new MembersManager(emptyDb)
        expect(emptyMembers.isRbacActive()).toBe(false)
        expect(emptyMembers.resolveRole('unknown')).toBe('admin')
        expect(() => emptyMembers.addMember('alice', 'member')).toThrow(
            "First team member must be bootstrapped with the 'admin' role"
        )

        const populatedDb = createExecOnlyDb((sql) => {
            if (sql.includes('LIMIT 1')) {
                return [{ columns: ['1'], values: [[1]] }]
            }
            return [{ columns: ['id', 'author', 'role', 'display_name', 'added_by', 'created_at', 'updated_at'], values: [] }]
        })
        const populatedMembers = new MembersManager(populatedDb)
        expect(populatedMembers.isRbacActive()).toBe(true)
        expect(populatedMembers.resolveRole('unknown')).toBeNull()
    })

    it('AP1: bumps AUDIT_PROMPT_REVISION to 2026-12-01-audit-pass121 and includes FormalParameters guidance', async () => {
        expect(AUDIT_PROMPT_REVISION).toBe('2026-12-02-audit-pass123')
        const def = getSecurityAuditPromptDefinition()
        const promptResult = (await def.handler(
            {},
            { searchByDateRange: vi.fn().mockReturnValue([]) } as never
        )) as { messages: { content: { text: string } }[] }
        const text = promptResult.messages[0]?.content.text ?? ''
        expect(text).toContain('Prompt revision: 2026-12-02-audit-pass123')
        expect(text).toContain('FormalParameters')
    })
})
