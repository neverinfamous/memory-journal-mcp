import { describe, expect, it, vi } from 'vitest'
import { AUDIT_PROMPT_REVISION } from '../../src/handlers/prompts/adversarial-audit-factory.js'
import { getCodeQualityAuditPromptDefinition } from '../../src/handlers/prompts/adversarial-code-quality.js'

describe('Audit Prompt Pass 120 Hardening (AP1)', () => {
    it('bumps AUDIT_PROMPT_REVISION to 2026-11-30-audit-pass120 and warns against pre-truncation ExternalCopy in isolated-vm log bridges', async () => {
        expect(AUDIT_PROMPT_REVISION).toBe('2026-12-04-audit-pass135')
        const mockDb = { searchByDateRange: vi.fn().mockReturnValue([]) } as never
        const res = (await getCodeQualityAuditPromptDefinition().handler({}, mockDb)) as {
            messages: { content: { text: string } }[]
        }
        const text = res.messages[0]?.content.text ?? ''
        expect(text).toContain('Prompt revision: 2026-12-04-audit-pass135')
        expect(text).toContain('applyIgnored(..., { arguments: { copy: true } })')
        expect(text).toContain('ExternalCopy')
    })
})
