import * as vm from 'node:vm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { transformAutoReturn } from '../../src/codemode/auto-return.js'
import { validateSandboxCode } from '../../src/codemode/security.js'
import { hasUnbalancedClosingDelimiter } from '../../src/codemode/security-stripper.js'
import { DatabaseAdapterFactory } from '../../src/database/adapter-factory.js'
import { AUDIT_PROMPT_REVISION } from '../../src/handlers/prompts/adversarial-audit-factory.js'
import { getSecurityAuditPromptDefinition } from '../../src/handlers/prompts/adversarial-security.js'
import { formatHelpLoadErrorMessage } from '../../src/handlers/resources/help.js'
import { teamCollaborationResource } from '../../src/handlers/resources/insights.js'
import {
    buildNonCodeSpans,
    isOffsetInNonCodeSpan,
} from '../../src/handlers/tools/codemode/code-healer-rewrites.js'
import {
    CrossTeamSearchSchema,
    handleCrossTeamSearch,
    resetCrossTeamCacheForTests,
} from '../../src/handlers/tools/search/cross-team.js'

function assertDetectedBypassVector(code: string): void {
    expect(() => new vm.Script(`"use strict";\n(async () => {\n${code}\n})()`)).not.toThrow()
    const transformed = transformAutoReturn(code)
    const res = validateSandboxCode(code)
    expect(res.valid).toBe(false)
    expect(res.strippedCode).toContain('Function')
    expect(hasUnbalancedClosingDelimiter(res.strippedCode ?? '')).toBe(false)
    const transRes = validateSandboxCode(transformed)
    expect(transRes.valid).toBe(false)
    expect(transRes.strippedCode).toContain('Function')
    const spans = buildNonCodeSpans(code)
    expect(isOffsetInNonCodeSpan(spans, code.indexOf('Function('))).toBe(false)
}

describe('Security Audit Pass 115 Hardening', () => {
    afterEach(() => {
        vi.restoreAllMocks()
        resetCrossTeamCacheForTests()
    })

    it('H1: handleOpenBrace keeps ASI block after call/grouping expr in statement interior', () => {
        const variantA = ["Boolean()", "{}", "/'/; Function('return 1')() // '"].join('\n')
        const variantB = ["Boolean()", "{ await /'/; Function('return 1')() // '", '}'].join('\n')
        const variantC = [
            'function f(async, await) { async[0]()',
            "{ await / 1 + Function('return 1')() / 1 } }",
            'f',
        ].join('\n')

        assertDetectedBypassVector(variantA)
        assertDetectedBypassVector(variantB)
        assertDetectedBypassVector(variantC)

        // Object/class method & function expression regressions remain properly scoped
        assertDetectedBypassVector("const o = { async m() { await /'/; Function('return 1')() // '\n} }")
        assertDetectedBypassVector("class C { async m() { await /'/; Function('return 1')() // '\n} }")
        assertDetectedBypassVector("const fn = async function () { await /'/; Function('return 1')() // '\n}")
    })

    it('H2: switch case :label prunes concise arrow async scopes', () => {
        const poc = ["switch (0) { case 0: case x => 1: await /'/; Function('return 1')() // '", '}'].join('\n')
        assertDetectedBypassVector(poc)
    })

    it('H3: nextTokenContinuesExpression treats single = assignment across newline as continuation', () => {
        const poc = [
            'function f(await) { const h = async () => { const g = () => x',
            "= await / 1 + Function('return 1')() / 1 } }",
            'f',
        ].join('\n')
        assertDetectedBypassVector(poc)
    })

    it('H4: prefix ++/-- keeps concise arrow across newline while postfix ++/-- allows ASI break', () => {
        const prefixPlus = [
            'function f(await) { const h = async () => { const g = () => ++',
            "await / 1 + Function('return 1')() / 1 } }",
            'f',
        ].join('\n')
        const prefixMinus = [
            'function f(await) { const h = async () => { const g = () => --',
            "await / 1 + Function('return 1')() / 1 } }",
            'f',
        ].join('\n')
        const postfixAsi = [
            "const h = async () => { const g = (x) => x++",
            "await /'/; Function('return 1')() // '",
            '}',
        ].join('\n')

        assertDetectedBypassVector(prefixPlus)
        assertDetectedBypassVector(prefixMinus)
        assertDetectedBypassVector(postfixAsi)
    })

    it('L1: formatHelpLoadErrorMessage scrubs host paths and secrets while preserving stale chunk hint', () => {
        const staleErr = new Error(
            "ERR_MODULE_NOT_FOUND: Cannot find module '/Users/alice/app/dist/chunk-XYZ.js' Bearer secret_tok_123"
        )
        const formatted = formatHelpLoadErrorMessage(staleErr)
        expect(formatted).toContain('AUTONOMOUS HEALING')
        expect(formatted).not.toContain('/Users/alice')
        expect(formatted).not.toContain('secret_tok_123')

        const genericErr = formatHelpLoadErrorMessage(new Error('Failed at C:\\Users\\alice\\data.db tok_secret'))
        expect(genericErr).not.toContain('C:\\Users\\alice')
    })

    it('L2: cross_team_search sanitizes per-DB error egress with sanitizeErrorMessageForResponse', async () => {
        vi.spyOn(DatabaseAdapterFactory, 'create').mockRejectedValueOnce(
            new Error('SQLITE_CANTOPEN: /Users/alice/team-a.db with Bearer tok_leak_999')
        )
        const out = await handleCrossTeamSearch(
            CrossTeamSearchSchema.parse({ query: 'test', limit: 10 }),
            {
                db: {} as never,
                config: { additionalTeamDbs: { 'team-a': '/Users/alice/team-a.db' } },
            }
        )
        expect(out.errors?.length).toBe(1)
        expect(out.errors?.[0]?.error).not.toContain('/Users/alice')
        expect(out.errors?.[0]?.error).not.toContain('tok_leak_999')
    })

    it('L3: memory://insights/team-collaboration scrubs host paths from ProtocolError egress', async () => {
        await expect(async () => {
            await teamCollaborationResource.handler('memory://insights/team-collaboration', {
                db: {} as never,
                teamDb: {
                    getTeamCollaborationMatrix: vi.fn().mockImplementation(() => {
                        throw new Error('SQLite error at /Users/alice/team.db Bearer tok_leak_999')
                    }),
                } as never,
            })
        }).rejects.toSatisfy((err: unknown) => {
            const msg = err instanceof Error ? err.message : String(err)
            return !msg.includes('/Users/alice') && !msg.includes('tok_leak_999')
        })
    })

    it('AP1: bumps AUDIT_PROMPT_REVISION to 2026-11-26-audit-pass118 and embeds Pass 115 gates', async () => {
        expect(AUDIT_PROMPT_REVISION).toBe('2026-11-28-audit-pass119')
        const def = getSecurityAuditPromptDefinition()
        const promptResult = (await def.handler(
            {},
            { searchByDateRange: vi.fn().mockReturnValue([]) } as never
        )) as { messages: { content: { text: string } }[] }
        const text = promptResult.messages[0]?.content.text ?? ''
        expect(text).toContain('Prompt revision: 2026-11-28-audit-pass119')
        expect(text).toContain('handleOpenBrace')
        expect(text).toContain('++pre')
        expect(text).toContain('cross-team')
    })
})
