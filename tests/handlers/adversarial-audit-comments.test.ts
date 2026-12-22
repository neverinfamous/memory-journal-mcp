import { describe, it, expect, vi } from 'vitest'
import { AUDIT_PROMPT_REVISION } from '../../src/handlers/prompts/adversarial-audit-factory.js'
import {
    COMMENTS_PROMPT_REVISION,
    getCommentsAuditPromptDefinition,
} from '../../src/handlers/prompts/adversarial-comments.js'
import { AUDIT_LANGUAGES } from '../../src/handlers/prompts/language-profiles/index.js'

function renderCommentsPrompt(args: Record<string, string> = { target: 'example-repo' }): string {
    const def = getCommentsAuditPromptDefinition()
    const mockDb = {
        searchByDateRange: vi.fn().mockReturnValue({ entries: [], total: 0 }),
    } as never
    const result = def.handler(args, mockDb) as {
        messages: { content: { text: string } }[]
    }
    return result.messages[0]?.content.text ?? ''
}

describe('adversarial-audit-comments prompt', () => {
    it('shares AUDIT_PROMPT_REVISION via COMMENTS_PROMPT_REVISION', () => {
        expect(COMMENTS_PROMPT_REVISION).toBe(AUDIT_PROMPT_REVISION)
    })

    it('renders within 15,000 chars across auto, polyglot, and all 5 concrete languages', () => {
        for (const language of AUDIT_LANGUAGES) {
            const text = renderCommentsPrompt({ target: 'example-repo', language })
            expect(text.length, `length exceeded for ${language}`).toBeLessThanOrEqual(15_000)
            expect(text).toContain("audit_kind: 'comments'")
            expect(text).toContain('COMMENT_SCAN_OK')
            expect(text).toContain('zero runtime logic changes')
            expect(text).toContain('3 consecutive passes with `0` High/Moderate')
            expect(text).toContain('offering the user the choice to fix **Low** issues')
            expect(text).toContain('intersecting configured `audit_profile` domain audits')
            expect(text).toContain('Closed-Loop Self-Improvement')
            expect(text).toContain("opt-in (`copilot: 'true'`)")
            expect(text).not.toContain('gh copilot -- -p')
            expect(text).not.toContain('invoke_subagent')
            expect(text).not.toContain('C:\\Users\\')
            expect(text).not.toContain('adamic')
            expect(text).not.toContain('CMS-')
        }
    })

    it('enables Copilot command when copilot is true and rejects unknown language fail-closed', () => {
        const enabled = renderCommentsPrompt({ target: 'src/index.ts', copilot: 'true' })
        expect(enabled).toContain('Run `gh copilot -- -p')
        expect(enabled).not.toContain('**Optional (Skip by default)**')

        expect(() => renderCommentsPrompt({ target: 'src/index.ts', language: 'cobol' })).toThrow()
    })
})
