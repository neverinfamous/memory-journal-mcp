import * as vm from 'node:vm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { transformAutoReturn } from '../../src/codemode/auto-return.js'
import { validateSandboxCode } from '../../src/codemode/security.js'
import { hasUnbalancedClosingDelimiter } from '../../src/codemode/security-stripper.js'
import { AUDIT_PROMPT_REVISION } from '../../src/handlers/prompts/adversarial-audit-factory.js'
import { getSecurityAuditPromptDefinition } from '../../src/handlers/prompts/adversarial-security.js'
import {
    buildNonCodeSpans,
    isOffsetInNonCodeSpan,
} from '../../src/handlers/tools/codemode/code-healer-rewrites.js'
import { stalenessFailure } from '../../src/handlers/tools/git-staleness-prefetch.js'
import { getTeamBackupTools } from '../../src/handlers/tools/team/backup-tools.js'

function assertDetectedBypassVector(code: string): void {
    expect(() => new vm.Script(`"use strict";\n(async () => {\n${code}\n})()`)).not.toThrow()
    const transformed = transformAutoReturn(code)
    const res = validateSandboxCode(code)
    expect(res.valid).toBe(false)
    expect(res.strippedCode).toContain('globalThis')
    expect(hasUnbalancedClosingDelimiter(res.strippedCode ?? '')).toBe(false)
    const transRes = validateSandboxCode(transformed)
    expect(transRes.valid).toBe(false)
    expect(transRes.strippedCode).toContain('globalThis')
    const spans = buildNonCodeSpans(code)
    expect(isOffsetInNonCodeSpan(spans, code.indexOf('globalThis'))).toBe(false)
}

describe('Security Audit Pass 118 Hardening', () => {
    afterEach(() => {
        vi.restoreAllMocks()
    })

    it('M1: multi-declarator let/var ASI declarators enable regex literal parsing after newline', () => {
        assertDetectedBypassVector("let a, b\n/'/; globalThis.process; // '")
        assertDetectedBypassVector("var a = 1, b\n/'/; globalThis.process; // '")
        assertDetectedBypassVector("let [a, b] = [1, 2], c\n/'/; globalThis.process; // '")

        // Initialized single declarator still treats `/` on next line as division
        const divRes = validateSandboxCode('let a = 10\n/ 2; 1')
        expect(divRes.valid).toBe(true)
        expect(hasUnbalancedClosingDelimiter(divRes.strippedCode ?? '')).toBe(false)
    })

    it('M2: legal newlines inside async function/method headers preserve fn_only async body scope', () => {
        assertDetectedBypassVector("const o = { async m\n() { await /'/; globalThis.process; // '\n } };")
        assertDetectedBypassVector("async function\nf() { await /'/; globalThis.process; // '\n}")
        assertDetectedBypassVector("async function f\n() { await /'/; globalThis.process; // '\n}")

        // Illegal newline directly after `async` remains sync outside async header
        assertDetectedBypassVector("async\nfunction f() { const await = 1; return await / 1 + globalThis.process / 2 }")
    })

    it('M3: class extends with {} inside template interpolation or computed bracket matches 4 depths', () => {
        assertDetectedBypassVector("class C extends foo`${void {}}` {} /'/; globalThis.process; // '")
        assertDetectedBypassVector("class C extends foo[void {}] {} /'/; globalThis.process; // '")
    })

    it('M4: team_backup sanitizes caught export error egress', async () => {
        const tool = getTeamBackupTools({
            db: {} as never,
            config: { projectRegistry: { ws: { project_number: 1 } } } as never,
            teamDb: {
                exportToFile: vi
                    .fn()
                    .mockRejectedValue(
                        new Error('EACCES at /Users/alice/team.db Bearer tok_secret_999')
                    ),
            } as never,
        }).find((t) => t.name === 'team_backup')!
        const out = (await tool.handler({ project_number: 1, workspace_id: 'ws' })) as { error?: string }
        expect(out.error).toBeDefined()
        expect(out.error).not.toContain('/Users/alice')
        expect(out.error).not.toContain('tok_secret_999')
    })

    it('M5: stalenessFailure sanitizes row.error host paths and credentials', () => {
        const outcome = stalenessFailure(
            { id: 1, anchorPath: 'src/a.ts', status: 'active' },
            new Error('fatal: /Users/alice/repo failed with https://user:pass@host/repo.git Bearer tok_999')
        )
        expect(outcome.row.error).toBeDefined()
        expect(outcome.row.error).not.toContain('/Users/alice')
        expect(outcome.row.error).not.toContain('tok_999')
        expect(outcome.row.error).not.toContain('pass@')
    })

    it('AP1: bumps AUDIT_PROMPT_REVISION to 2026-11-26-audit-pass118 and embeds Pass 118 gates', async () => {
        expect(AUDIT_PROMPT_REVISION).toBe('2026-12-04-audit-pass141')
        const def = getSecurityAuditPromptDefinition()
        const promptResult = (await def.handler(
            {},
            { searchByDateRange: vi.fn().mockReturnValue([]) } as never
        )) as { messages: { content: { text: string } }[] }
        const text = promptResult.messages[0]?.content.text ?? ''
        expect(text).toContain('Prompt revision: 2026-12-04-audit-pass141')
        expect(text).toContain('varLetDecl')
        expect(text).toContain('onLineTerminatorAsync')
        expect(text).toContain('team_backup')
        expect(text).toContain('check_entry_staleness')
    })
})
