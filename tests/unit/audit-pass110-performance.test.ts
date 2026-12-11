import { describe, it, expect } from 'vitest'
import { AUDIT_PROMPT_REVISION } from '../../src/handlers/prompts/adversarial-audit-factory.js'
import {
    PERFORMANCE_PROMPT_REVISION,
    getPerformanceAuditPromptDefinition,
} from '../../src/handlers/prompts/adversarial-performance.js'

describe('Pass 110 Adversarial Performance Prompt Gates', () => {
    it('bumps AUDIT_PROMPT_REVISION and embeds Pass 16 AP1-AP2 rules', async () => {
        expect(AUDIT_PROMPT_REVISION).toBe('2026-12-10-audit-pass172')
        expect(PERFORMANCE_PROMPT_REVISION).toBe('2026-12-10-audit-pass172')

        const perfDef = getPerformanceAuditPromptDefinition()
        const rendered = await Promise.resolve(
            perfDef.handler(
                { target: 'memory-journal-mcp', language: 'typescript' },
                { searchByDateRange: () => ({ entries: [] }) } as never
            )
        )
        const text = rendered.messages[0]?.content.text ?? ''
        expect(text).toContain('Prompt revision: 2026-12-10-audit-pass172')
        expect(text).toContain('fs.statSync')
    })
})
