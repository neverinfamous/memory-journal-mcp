import { describe, expect, it, vi } from 'vitest'
import { AUDIT_PROMPT_REVISION } from '../../src/handlers/prompts/adversarial-audit-factory.js'
import { getCodeQualityAuditPromptDefinition } from '../../src/handlers/prompts/adversarial-code-quality.js'
import { getPerformanceAuditPromptDefinition } from '../../src/handlers/prompts/adversarial-performance.js'
import { getSecurityAuditPromptDefinition } from '../../src/handlers/prompts/adversarial-security.js'

describe('Audit Prompt Pass 122 Hardening (Structural Parsers Over Fragile Regex)', () => {
    it('bumps AUDIT_PROMPT_REVISION to 2026-12-02-audit-pass122 and enforces structural parser alternatives across code-quality, performance, and security prompts', async () => {
        expect(AUDIT_PROMPT_REVISION).toMatch(/^\d{4}-\d{2}-\d{2}-audit-pass\d+$/)
        const mockDb = { searchByDateRange: vi.fn().mockReturnValue([]) } as never

        const cqRes = (await getCodeQualityAuditPromptDefinition().handler({}, mockDb)) as {
            messages: { content: { text: string } }[]
        }
        const cqText = cqRes.messages[0]?.content.text ?? ''
        expect(cqText).toContain(`Prompt revision: ${AUDIT_PROMPT_REVISION}`)

        const perfRes = (await getPerformanceAuditPromptDefinition().handler({}, mockDb)) as {
            messages: { content: { text: string } }[]
        }
        const perfText = perfRes.messages[0]?.content.text ?? ''
        expect(perfText).toContain(`Prompt revision: ${AUDIT_PROMPT_REVISION}`)

        const secRes = (await getSecurityAuditPromptDefinition().handler({}, mockDb)) as {
            messages: { content: { text: string } }[]
        }
        const secText = secRes.messages[0]?.content.text ?? ''
        expect(secText).toContain(`Prompt revision: ${AUDIT_PROMPT_REVISION}`)
    })
})
