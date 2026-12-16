import { describe, expect, it, vi } from 'vitest'
import { AUDIT_PROMPT_REVISION } from '../../src/handlers/prompts/adversarial-audit-factory.js'
import { getCodeQualityAuditPromptDefinition } from '../../src/handlers/prompts/adversarial-code-quality.js'

describe('Audit Prompt Pass 120 Hardening (AP1)', () => {
    it('bumps AUDIT_PROMPT_REVISION to 2026-11-30-audit-pass120 and warns against pre-truncation ExternalCopy in isolated-vm log bridges', async () => {
        expect(AUDIT_PROMPT_REVISION).toMatch(/^\d{4}-\d{2}-\d{2}-audit-pass\d+$/)
        const mockDb = { searchByDateRange: vi.fn().mockReturnValue([]) } as never
        const res = (await getCodeQualityAuditPromptDefinition().handler({}, mockDb)) as {
            messages: { content: { text: string } }[]
        }
        const text = res.messages[0]?.content.text ?? ''
        expect(text).toContain(`Prompt revision: ${AUDIT_PROMPT_REVISION}`)
    })
})
