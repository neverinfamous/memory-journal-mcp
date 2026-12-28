import { describe, it, expect } from 'vitest'
import { getPrompts } from '../../src/handlers/prompts/index.js'
import {
    ADMIN_PROMPT_NAMES,
    ALL_KNOWN_PROMPT_NAMES,
    READ_PROMPT_NAMES,
    TEAM_PROMPT_NAMES,
    getRequiredScope,
} from '../../src/auth/scope-map.js'
import { SCOPES } from '../../src/auth/scopes.js'
import { KNOWN_PROMPT_NAMES } from '../../src/codemode/worker/api-proxy-trap.js'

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
        expect(READ_PROMPT_NAMES.has('maintain-code-map')).toBe(true)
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

    it('requires every registered TEAM prompt to declare requiresTeamScope === true and READ prompts to omit admin/team scopes', () => {
        const prompts = getPrompts() as PublicPromptShape[]
        const teamPrompts = prompts.filter((p) => TEAM_PROMPT_NAMES.has(p.name))
        expect(teamPrompts.length).toBeGreaterThan(0)

        for (const prompt of teamPrompts) {
            expect(
                prompt.capabilities?.requiresTeamScope,
                `TEAM prompt '${prompt.name}' must declare capabilities.requiresTeamScope === true`
            ).toBe(true)
        }

        const readPrompts = prompts.filter((p) => READ_PROMPT_NAMES.has(p.name))
        expect(readPrompts.length).toBeGreaterThan(0)

        for (const prompt of readPrompts) {
            expect(
                prompt.capabilities?.requiresAdminScope,
                `READ prompt '${prompt.name}' must not declare requiresAdminScope`
            ).not.toBe(true)
            expect(
                prompt.capabilities?.requiresTeamScope,
                `READ prompt '${prompt.name}' must not declare requiresTeamScope`
            ).not.toBe(true)
            expect(
                prompt.capabilities?.requiresAuditScope,
                `READ prompt '${prompt.name}' must not declare requiresAuditScope`
            ).not.toBe(true)
        }
    })

    it('keeps prompt scope sets pairwise disjoint and matches getRequiredScope()', () => {
        for (const name of READ_PROMPT_NAMES) {
            expect(TEAM_PROMPT_NAMES.has(name), `READ/TEAM overlap: ${name}`).toBe(false)
            expect(ADMIN_PROMPT_NAMES.has(name), `READ/ADMIN overlap: ${name}`).toBe(false)
        }
        for (const name of TEAM_PROMPT_NAMES) {
            expect(ADMIN_PROMPT_NAMES.has(name), `TEAM/ADMIN overlap: ${name}`).toBe(false)
        }

        const prompts = getPrompts() as PublicPromptShape[]
        for (const prompt of prompts) {
            const expectedScope =
                prompt.capabilities?.requiresAdminScope === true
                    ? SCOPES.ADMIN
                    : prompt.capabilities?.requiresTeamScope === true
                      ? SCOPES.TEAM
                      : SCOPES.READ
            expect(
                getRequiredScope(prompt.name),
                `getRequiredScope('${prompt.name}') mismatch`
            ).toBe(expectedScope)
        }
    })

    it('keeps Code Mode KNOWN_PROMPT_NAMES in parity with registered prompts and ALL_KNOWN_PROMPT_NAMES', () => {
        const prompts = getPrompts() as PublicPromptShape[]
        for (const prompt of prompts) {
            expect(
                KNOWN_PROMPT_NAMES.has(prompt.name),
                `Prompt '${prompt.name}' is missing from KNOWN_PROMPT_NAMES in api-proxy-trap.ts`
            ).toBe(true)
        }
        for (const name of KNOWN_PROMPT_NAMES) {
            expect(
                ALL_KNOWN_PROMPT_NAMES.has(name),
                `Stale prompt '${name}' in KNOWN_PROMPT_NAMES is missing from ALL_KNOWN_PROMPT_NAMES`
            ).toBe(true)
        }
    })
})
