import { describe, expect, it, vi } from 'vitest'
import { AUDIT_PROMPT_REVISION } from '../../src/handlers/prompts/adversarial-audit-factory.js'
import { getCodeQualityAuditPromptDefinition } from '../../src/handlers/prompts/adversarial-code-quality.js'
import { getPerformanceAuditPromptDefinition } from '../../src/handlers/prompts/adversarial-performance.js'
import { getSecurityAuditPromptDefinition } from '../../src/handlers/prompts/adversarial-security.js'

describe('Audit Prompt Pass 119 Hardening (AP1-AP2)', () => {
    it('bumps AUDIT_PROMPT_REVISION to 2026-11-30-audit-pass120 and embeds AP1/AP2 gates', async () => {
        expect(AUDIT_PROMPT_REVISION).toBe('2026-12-04-audit-pass133')
        const mockDb = { searchByDateRange: vi.fn().mockReturnValue([]) } as never

        const secRes = (await getSecurityAuditPromptDefinition().handler({}, mockDb)) as {
            messages: { content: { text: string } }[]
        }
        const secText = secRes.messages[0]?.content.text ?? ''
        expect(secText).toContain('Prompt revision: 2026-12-04-audit-pass133')
        expect(secText).toContain('generated Markdown tree/code-map renderers')
        expect(secText).toContain('neutralizing backtick runs and comment delimiters')

        const perfRes = (await getPerformanceAuditPromptDefinition().handler({}, mockDb)) as {
            messages: { content: { text: string } }[]
        }
        const perfText = perfRes.messages[0]?.content.text ?? ''
        expect(perfText).toContain('Prompt revision: 2026-12-04-audit-pass133')
        expect(perfText).toContain('--no-optional-locks')
        expect(perfText).toContain('bounded concurrent async probes')
    })

    it('encourages updating/pruning comments and adding AOC notes during audit fixes', async () => {
        const mockDb = { searchByDateRange: vi.fn().mockReturnValue([]) } as never
        const defs = [
            getCodeQualityAuditPromptDefinition(),
            getPerformanceAuditPromptDefinition(),
            getSecurityAuditPromptDefinition(),
        ]
        for (const def of defs) {
            const res = (await def.handler({}, mockDb)) as {
                messages: { content: { text: string } }[]
            }
            const text = res.messages[0]?.content.text ?? ''
            expect(text).toContain('update or prune adjacent comments/JSDoc')
            expect(text).toContain('[INVARIANT]')
        }
    })
})
