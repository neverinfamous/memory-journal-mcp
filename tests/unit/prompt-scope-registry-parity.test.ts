import { describe, it, expect } from 'vitest'
import { getPrompts } from '../../src/handlers/prompts/index.js'
import {
    ADMIN_PROMPT_NAMES,
    ALL_KNOWN_PROMPT_NAMES,
    READ_PROMPT_NAMES,
} from '../../src/auth/scope-map.js'

interface PublicPromptShape {
    name: string
    capabilities?: {
        requiresAdminScope?: boolean
        requiresTeamScope?: boolean
        requiresAuditScope?: boolean
    }
}

describe('Prompt scope registry parity (SP1)', () => {
    it('registers every prompt in ALL_KNOWN_PROMPT_NAMES and classifies new prompts accurately', () => {
        const prompts = getPrompts() as PublicPromptShape[]
        expect(prompts.length).toBeGreaterThan(0)

        for (const prompt of prompts) {
            expect(
                ALL_KNOWN_PROMPT_NAMES.has(prompt.name),
                `Prompt '${prompt.name}' is missing from ALL_KNOWN_PROMPT_NAMES`
            ).toBe(true)
        }

        expect(READ_PROMPT_NAMES.has('adversarial-audit-comments')).toBe(true)
        expect(ADMIN_PROMPT_NAMES.has('onboard-audit')).toBe(true)
    })

    it('requires every registered ADMIN prompt to declare capabilities.requiresAdminScope === true', () => {
        const prompts = getPrompts() as PublicPromptShape[]
        const adminPrompts = prompts.filter((p) => ADMIN_PROMPT_NAMES.has(p.name))
        expect(adminPrompts.length).toBeGreaterThan(0)

        for (const prompt of adminPrompts) {
            expect(
                prompt.capabilities?.requiresAdminScope,
                `ADMIN prompt '${prompt.name}' must declare capabilities.requiresAdminScope === true`
            ).toBe(true)
        }
    })
})
