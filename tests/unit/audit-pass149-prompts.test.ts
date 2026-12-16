import { describe, expect, it, vi } from 'vitest'
import { AUDIT_PROMPT_REVISION } from '../../src/handlers/prompts/adversarial-audit-factory.js'
import { getPerformanceAuditPromptDefinition } from '../../src/handlers/prompts/adversarial-performance.js'
import { getSecurityAuditPromptDefinition } from '../../src/handlers/prompts/adversarial-security.js'

function renderPrompt(def: ReturnType<typeof getSecurityAuditPromptDefinition>): string {
    const mockDb = { searchByDateRange: vi.fn().mockReturnValue([]) } as never
    const result = def.handler({ target: 'example-repo' }, mockDb) as {
        messages: { content: { text: string } }[]
    }
    return result.messages[0]?.content.text ?? ''
}

describe('Pass 149 adversarial audit prompt hardening (AP1-AP4)', () => {
    it('bumps AUDIT_PROMPT_REVISION to 2026-12-09-audit-pass157', () => {
        expect(AUDIT_PROMPT_REVISION).toMatch(/^\d{4}-\d{2}-\d{2}-audit-pass\d+$/)
    })

    it('embeds AP1-AP4 CodeQL-derived gates in adversarial-audit-security', () => {
        const text = renderPrompt(getSecurityAuditPromptDefinition())
        expect(text).toContain(`Prompt revision: ${AUDIT_PROMPT_REVISION}`)
        // AP1: single-open O_NOFOLLOW + fstat replacing TOCTOU lstat/existsSync pairs
        expect(text).toContain('single-open `O_NOFOLLOW` + `fstat`/`handle.stat()` descriptor I/O')
        // AP2: overlapping \s+ + .* / .+ header regexes
        expect(text).toContain('no overlapping `\\s+` + `.*`/`.+` header regexes')
        // AP3: escaping <, \u2028, \u2029 beyond bare JSON.stringify() in generated JS
        expect(text).toContain('escaping `<`, `\\u2028`, and `\\u2029` beyond bare `JSON.stringify()`')
        // AP4: fail-open empty-identifier guards around authz/scope checks
        expect(text).toContain('reject fail-open empty-identifier guards (`if (id !== "")`)')
    })

    it('embeds AP1 redundant syscall / single-open O_NOFOLLOW gate in adversarial-audit-performance', () => {
        const text = renderPrompt(getPerformanceAuditPromptDefinition())
        expect(text).toContain(`Prompt revision: ${AUDIT_PROMPT_REVISION}`)
        expect(text).toContain('paired `lstat`/`existsSync` -> `readFile`/`open` syscalls')
        expect(text).toContain('single-open `O_NOFOLLOW` + `fstat`')
    })
})
