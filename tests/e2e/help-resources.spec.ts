/**
 * E2E Tests: Help Resources
 *
 * Validates the memory://help resource system that agents use
 * for on-demand tool reference documentation.
 *
 * Tests:
 * - memory://help (root group listing with tool counts)
 * - memory://help/{group} for all 11 tool groups
 * - memory://help/gotchas (field notes and critical patterns)
 * - memory://help/audit and memory://help/audit/{lang}
 * - Content structure and non-empty responses
 *
 * Ported from db-mcp/tests/e2e/help-resources.spec.ts — adapted for memory-journal-mcp.
 */

import { test, expect } from './test-fixture.js'
import { createClient } from './helpers.js'

test.describe.configure({ mode: 'serial' })

const HELP_GROUPS = [
    'admin',
    'analytics',
    'backup',
    'codemode',
    'core',
    'git',
    'github',
    'io',
    'relationships',
    'search',
    'team',
]

test.describe('Help Resources', () => {
    test('memory://help is listed in resources', async () => {
        const client = await createClient()
        try {
            const list = await client.listResources()
            const uris = list.resources.map((r) => r.uri)
            expect(uris).toContain('memory://help')
        } finally {
            await client.close()
        }
    })

    test('memory://help returns non-empty JSON with groups', async () => {
        const client = await createClient()
        try {
            const response = await client.readResource({ uri: 'memory://help' })

            expect(response.contents).toBeDefined()
            expect(response.contents.length).toBe(1)
            expect(response.contents[0].uri).toBe('memory://help')

            const text = (response.contents[0] as { text: string }).text
            expect(text.length).toBeGreaterThan(50)

            // Should be valid JSON with group structure
            const parsed = JSON.parse(text)
            expect(parsed.totalTools).toBeGreaterThan(0)
            expect(parsed.totalGroups).toBeGreaterThan(0)
            expect(Array.isArray(parsed.groups)).toBe(true)
        } finally {
            await client.close()
        }
    })

    test('memory://help lists all 11 tool groups', async () => {
        const client = await createClient()
        try {
            const response = await client.readResource({ uri: 'memory://help' })
            const parsed = JSON.parse((response.contents[0] as { text: string }).text)
            const groupNames = (parsed.groups as Array<{ name: string }>).map((g) => g.name)

            expect(parsed.totalGroups).toBe(HELP_GROUPS.length)
            for (const group of HELP_GROUPS) {
                expect(groupNames, `Missing group: ${group}`).toContain(group)
            }
        } finally {
            await client.close()
        }
    })

    for (const group of HELP_GROUPS) {
        test(`memory://help/${group} returns non-empty JSON`, async () => {
            const client = await createClient()
            try {
                const response = await client.readResource({
                    uri: `memory://help/${group}`,
                })

                expect(response.contents).toBeDefined()
                expect(response.contents.length).toBe(1)
                expect(response.contents[0].uri).toBe(`memory://help/${group}`)

                const text = (response.contents[0] as { text: string }).text
                expect(text.length, `${group} help content too short`).toBeGreaterThan(50)

                // Should be valid JSON with tool details
                const parsed = JSON.parse(text)
                expect(parsed.group).toBe(group)
                expect(parsed.toolCount).toBeGreaterThan(0)
                expect(Array.isArray(parsed.tools)).toBe(true)
            } finally {
                await client.close()
            }
        })
    }

    test('memory://help/{invalid} returns error response', async () => {
        const client = await createClient()
        try {
            await expect(client.readResource({
                uri: 'memory://help/nonexistentgroup',
            })).rejects.toThrow('not found')
        } finally {
            await client.close()
        }
    })

    test('memory://help/audit returns language profile index', async () => {
        const client = await createClient()
        try {
            const response = await client.readResource({ uri: 'memory://help/audit' })
            const parsed = JSON.parse((response.contents[0] as { text: string }).text) as {
                topic: string
                languages: Array<{ language: string }>
            }
            expect(parsed.topic).toBe('audit')
            const langs = parsed.languages.map((l) => l.language)
            expect(langs).toEqual(
                expect.arrayContaining(['typescript', 'python', 'powershell', 'go', 'rust'])
            )
        } finally {
            await client.close()
        }
    })

    test('memory://help/audit/typescript returns markdown audit checklist', async () => {
        const client = await createClient()
        try {
            const response = await client.readResource({ uri: 'memory://help/audit/typescript' })
            const text = (response.contents[0] as { text: string }).text
            expect(text).toContain('# TypeScript')
        } finally {
            await client.close()
        }
    })

    test('memory://help/audit?foo=bar rejects query parameters', async () => {
        const client = await createClient()
        try {
            await expect(
                client.readResource({ uri: 'memory://help/audit?foo=bar' })
            ).rejects.toThrow('Query parameters are not supported')
        } finally {
            await client.close()
        }
    })
})
