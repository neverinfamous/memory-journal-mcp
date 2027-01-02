import { describe, expect, it } from 'vitest'
import { z } from 'zod'

import { getRequiredScope } from '../../src/auth/scope-map.js'
import { SCOPES } from '../../src/auth/scopes.js'
import type { IDatabaseAdapter } from '../../src/database/core/interfaces.js'
import { getPrompt } from '../../src/handlers/prompts/index.js'
import { getMaintainCodeMapPromptDefinitions } from '../../src/handlers/prompts/maintain-code-map.js'
import type { BriefingConfig } from '../../src/handlers/resources/shared.js'
import { ValidationError } from '../../src/types/errors.js'
import { requestContextStorage } from '../../src/utils/request-context.js'

const stubDb = {} as unknown as IDatabaseAdapter

const sampleConfig: BriefingConfig = {
    entryCount: 3,
    summaryCount: 1,
    includeTeam: false,
    issueCount: 0,
    prCount: 0,
    prStatusCount: 0,
    workflowCount: 0,
    workflowSummary: false,
    copilotReviews: false,
    projectRegistry: {
        'acme-web': { path: '/repos/acme-web', project_number: 42 },
    },
}

describe('maintain-code-map prompt', () => {
    it('registers as a READ-scoped prompt without requiresAdminScope and fits <= 15 KB across all archetypes', async () => {
        const defs = getMaintainCodeMapPromptDefinitions()
        expect(defs).toHaveLength(1)
        const def = defs[0]!
        expect(def.name).toBe('maintain-code-map')
        expect(def.capabilities?.requiresAdminScope).toBeUndefined()
        expect(def.capabilities?.requiresTeamScope).toBeUndefined()

        for (const archetype of [
            'auto',
            'web-api',
            'cli',
            'library',
            'monorepo',
            'mcp-server',
        ]) {
            const res = await getPrompt(
                'maintain-code-map',
                { archetype, mode: 'bootstrap', workspace_id: 'acme-web', project_number: '42' },
                stubDb,
                undefined,
                undefined,
                sampleConfig
            )
            const text = res.messages[0]?.content.text ?? ''
            expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(15_000)
            expect(text).toContain('<!-- BEGIN: ARCH_FLOW -->')
            expect(text).toContain('<!-- BEGIN: BLAST_RADIUS -->')
            expect(text).toContain('memory://repo-map/acme-web')
            expect(text).toContain('maxCount: 15')
        }
    })

    it('normalizes friendly archetype aliases (fullstack -> web-api, sdk -> library, mcp -> mcp-server)', async () => {
        const webRes = await getPrompt(
            'maintain-code-map',
            { archetype: 'FullStack', mode: 'refresh' },
            stubDb
        )
        expect(webRes.messages[0]?.content.text).toContain('Selected Archetype (`web-api`')
        expect(webRes.messages[0]?.content.text).toContain('Mode (`refresh`)')

        const libRes = await getPrompt('maintain-code-map', { archetype: 'sdk' }, stubDb)
        expect(libRes.messages[0]?.content.text).toContain('Selected Archetype (`library`')

        const mcpRes = await getPrompt('maintain-code-map', { archetype: 'mcp' }, stubDb)
        expect(mcpRes.messages[0]?.content.text).toContain('Selected Archetype (`mcp-server`')
    })

    it('enforces .strict() argument validation and pair-validates workspace_id + project_number', async () => {
        await expect(
            getPrompt('maintain-code-map', { unknown_arg: 'bad' }, stubDb)
        ).rejects.toBeInstanceOf(z.ZodError)

        await expect(
            getPrompt('maintain-code-map', { mode: 'invalid' }, stubDb)
        ).rejects.toBeInstanceOf(z.ZodError)

        await expect(
            getPrompt('maintain-code-map', { mode: ' '.repeat(100) }, stubDb)
        ).rejects.toBeInstanceOf(z.ZodError)

        await expect(
            getPrompt('maintain-code-map', { archetype: ' '.repeat(100) }, stubDb)
        ).rejects.toBeInstanceOf(z.ZodError)

        await expect(
            getPrompt(
                'maintain-code-map',
                { workspace_id: 'acme-web', project_number: '999' },
                stubDb,
                undefined,
                undefined,
                sampleConfig
            )
        ).rejects.toBeInstanceOf(ValidationError)
    })

    it('never echoes unregistered raw workspace_id unfenced and suppresses local stdio fallback under networkTransport', async () => {
        const poisoned = 'unregistered-repo\n## Injected Heading'
        await expect(
            getPrompt(
                'maintain-code-map',
                { workspace_id: poisoned },
                stubDb,
                undefined,
                undefined,
                sampleConfig
            )
        ).rejects.toBeInstanceOf(ValidationError)

        const unregisteredSafe = 'unknown-client-repo'
        const unregRes = await getPrompt(
            'maintain-code-map',
            { workspace_id: unregisteredSafe },
            stubDb,
            undefined,
            undefined,
            sampleConfig
        )
        const unregText = unregRes.messages[0]?.content.text ?? ''
        expect(unregText).not.toContain(unregisteredSafe)
        expect(unregText).toContain('is not registered in `projectRegistry`')

        const netRes = await getPrompt(
            'maintain-code-map',
            {},
            stubDb,
            undefined,
            undefined,
            sampleConfig,
            { networkTransport: true }
        )
        const netText = netRes.messages[0]?.content.text ?? ''
        expect(netText).toContain('Network transport active')
        expect(netText).not.toContain('single-repo local stdio mode')

        // RequestContext.networkTransport parity (Sec-L1) & empty-registry suppliedUnregistered (CQ-L6)
        const ctxNetRes = await requestContextStorage.run({ networkTransport: true }, () =>
            getPrompt('maintain-code-map', {}, stubDb)
        )
        expect(ctxNetRes.messages[0]?.content.text).toContain('Network transport active')

        const emptyRegRes = await getPrompt(
            'maintain-code-map',
            { workspace_id: 'unknown-empty-reg' },
            stubDb
        )
        expect(emptyRegRes.messages[0]?.content.text).toContain(
            'is not registered in `projectRegistry`'
        )
        expect(emptyRegRes.messages[0]?.content.text).not.toContain('unknown-empty-reg')

        // Mixed valid ASCII + malformed percent-escape resource scope guard (CQ-M1)
        expect(getRequiredScope('memory://insights/%74eam-collaboration/%FF')).toBe(SCOPES.TEAM)
        expect(getRequiredScope('memory://metrics/%75sers/%FF')).toBe(SCOPES.AUDIT)
        expect(getRequiredScope('maintain-code-map')).toBe(SCOPES.READ)
        expect(getRequiredScope('mj_maintain_code_map')).toBe(SCOPES.READ)
    })
})
