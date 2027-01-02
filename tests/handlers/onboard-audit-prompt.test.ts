import { describe, it, expect, vi } from 'vitest'
import { getAuditOnboardingPromptDefinitions } from '../../src/handlers/prompts/onboard-audit.js'
import {
    BIG_FOUR_CORE_AUDITS,
    KNOWN_DOMAIN_AUDIT_SET,
} from '../../src/handlers/tools/audit-trust-paths.js'
import type { BriefingConfig } from '../../src/handlers/resources/shared.js'

const REGISTERED_CONFIG: BriefingConfig = {
    projectRegistry: {
        'demo-repo': {
            path: '/tmp/demo-repo',
            project_number: 42,
        },
    },
}

function renderOnboardPrompt(
    args: Record<string, string> = {},
    briefingConfig?: BriefingConfig
): string {
    const def = getAuditOnboardingPromptDefinitions()[0]!
    const mockDb = {
        searchByDateRange: vi.fn().mockReturnValue({ entries: [], total: 0 }),
    } as never
    const result = def.handler(args, mockDb, undefined, undefined, briefingConfig) as {
        messages: { content: { text: string } }[]
    }
    return result.messages[0]?.content.text ?? ''
}

describe('onboard-audit prompt', () => {
    it('declares requiresAdminScope capability', () => {
        const def = getAuditOnboardingPromptDefinitions()[0]!
        expect(def.name).toBe('onboard-audit')
        expect(def.capabilities?.requiresAdminScope).toBe(true)
    })

    it('renders every KNOWN_DOMAIN_AUDIT_SET member, merge/get_project wording, and maintainer PR rule', () => {
        const text = renderOnboardPrompt({ workspace_id: 'demo-repo' }, REGISTERED_CONFIG)
        for (const slug of KNOWN_DOMAIN_AUDIT_SET) {
            expect(text).toContain(slug)
        }
        expect(text).toContain('get_project')
        expect(text).toContain('Merge')
        expect(text).toContain('update_project')
        expect(text).toContain('get_audit_trust')
        expect(text).toContain('doc-audit')
        expect(text).toContain('maintainer PR only')
        expect(text).toContain('demo-repo')
        expect(text).toContain("Neither (Mode 1, default for `['doc-audit']`): `0.25 + 0.55 Big4 + 0.20 / N`.")
        expect(text).toContain("Only `'dynamic-test'` (Mode 2): `0.25 + 0.40 Big4 + 0.20 dynamic-test + 0.15 supp` (`0.40 + 0.35` when sole).")
    })

    it('renders the no-registry-change branch for Big Four core slugs', () => {
        for (const coreSlug of BIG_FOUR_CORE_AUDITS) {
            const text = renderOnboardPrompt(
                { audit_kind: coreSlug, workspace_id: 'demo-repo' },
                REGISTERED_CONFIG
            )
            expect(text).toContain('Big Four Core')
            expect(text).toContain('No registry change needed')
            expect(text).toContain('recordAuditRun')
        }
    })

    it('renders the register-first branch without echoing raw unregistered workspace_id', () => {
        const sentinelId = 'unregistered-secret-ws-991'
        const text = renderOnboardPrompt({ workspace_id: sentinelId }, REGISTERED_CONFIG)
        expect(text).toContain('register_project')
        expect(text).not.toContain(sentinelId)
    })

    it('rejects unknown keys and invalid audit_kind slugs strictly', () => {
        expect(() =>
            renderOnboardPrompt({ extra_key: 'boom' }, REGISTERED_CONFIG)
        ).toThrow()
        expect(() =>
            renderOnboardPrompt({ audit_kind: 'INVALID_SLUG!' }, REGISTERED_CONFIG)
        ).toThrow()
        expect(() =>
            renderOnboardPrompt({ audit_kind: 'a' }, REGISTERED_CONFIG)
        ).toThrow()
    })
})
