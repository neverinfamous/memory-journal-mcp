import { describe, expect, it, vi } from 'vitest'
import { AUDIT_PROMPT_REVISION } from '../../src/handlers/prompts/adversarial-audit-factory.js'
import { getCodeQualityAuditPromptDefinition } from '../../src/handlers/prompts/adversarial-code-quality.js'
import { getPerformanceAuditPromptDefinition } from '../../src/handlers/prompts/adversarial-performance.js'
import { getSecurityAuditPromptDefinition } from '../../src/handlers/prompts/adversarial-security.js'

describe('Audit Prompt Pass 122 Hardening (Structural Parsers Over Fragile Regex)', () => {
    it('bumps AUDIT_PROMPT_REVISION to 2026-12-02-audit-pass122 and enforces structural parser alternatives across code-quality, performance, and security prompts', async () => {
        expect(AUDIT_PROMPT_REVISION).toBe('2026-12-04-audit-pass139')
        const mockDb = { searchByDateRange: vi.fn().mockReturnValue([]) } as never

        const cqRes = (await getCodeQualityAuditPromptDefinition().handler({}, mockDb)) as {
            messages: { content: { text: string } }[]
        }
        const cqText = cqRes.messages[0]?.content.text ?? ''
        expect(cqText).toContain('Prompt revision: 2026-12-04-audit-pass139')
        expect(cqText).toContain('multi-token or nested-grammar regexes used where a structural parser belongs')
        expect(cqText).toContain('declarative per-binary option-arity `argv[]` scanner')
        expect(cqText).toContain('rather than compounding regex lookaheads and alternations')

        const perfRes = (await getPerformanceAuditPromptDefinition().handler({}, mockDb)) as {
            messages: { content: { text: string } }[]
        }
        const perfText = perfRes.messages[0]?.content.text ?? ''
        expect(perfText).toContain('Prompt revision: 2026-12-04-audit-pass139')
        expect(perfText).toContain('repeated regex rescans or re-tokenization of the same shell/SQL/code/CLI input')
        expect(perfText).toContain('never replace a deterministic state-machine lexer, typed command/AST IR')

        const secRes = (await getSecurityAuditPromptDefinition().handler({}, mockDb)) as {
            messages: { content: { text: string } }[]
        }
        const secText = secRes.messages[0]?.content.text ?? ''
        expect(secText).toContain('Prompt revision: 2026-12-04-audit-pass139')
        expect(secText).toContain('security guards enforced via regex over non-regular or context-sensitive grammars')
        expect(secText).toContain('differential parsing between a regex guard and the downstream interpreter/OS')
        expect(secText).toContain('bolting another lookahead or alternation onto a multi-token regex')
    })
})
