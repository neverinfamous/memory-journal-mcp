import { describe, it, expect, vi } from 'vitest'
import { CreateEntrySchema, CreateEntrySchemaMcp } from '../../src/handlers/tools/core/schemas.js'
import {
    TeamCreateEntrySchema,
    TeamCreateEntrySchemaMcp,
} from '../../src/handlers/tools/team/schemas/core-search-schemas.js'
import { linkRequestedRelationships } from '../../src/handlers/tools/relationship-linking.js'
import {
    LinkEntriesSchema,
    LinkEntriesSchemaMcp,
} from '../../src/handlers/tools/relationship-schemas.js'
import { normalizeTeamLinkRelationshipType } from '../../src/handlers/tools/team/schemas/search-preprocessors.js'
import {
    TeamLinkEntriesSchema,
    TeamUnlinkEntriesSchema,
    TeamVisualizeRelationshipsSchema,
} from '../../src/handlers/tools/team/schemas/relationship-schemas.js'
import { requestContextStorage } from '../../src/utils/request-context.js'
import { healAgentHallucinations } from '../../src/handlers/tools/schemas/hallucination-healer.js'
import { parseRelationshipArray } from '../../src/cli/commands/entry-payload-parsers.js'

describe('CMS-04 REM Healing (2026-11-26): relationships description & builds_on alias', () => {
    it('CreateEntrySchema accepts relationships[].description and relation_type builds_on', () => {
        const payload = {
            workspace_id: 'db-mcp',
            project_number: 15,
            entry_type: 'project_decision',
            content: 'Completed dynamic audit pass',
            relationships: [
                {
                    description: 'Decision and verification summary for commit b25fabd',
                    target_id: 16419,
                    relation_type: 'references',
                },
                {
                    description: 'Follow-up dynamic audit pass',
                    target_id: 16413,
                    relation_type: 'builds_on',
                },
            ],
        }
        const mcpParsed = CreateEntrySchemaMcp.parse(payload)
        expect(mcpParsed.relationships).toHaveLength(2)
        const strictParsed = CreateEntrySchema.parse(payload)
        expect(strictParsed.relationships).toEqual([
            {
                targetId: 16419,
                relationType: 'references',
                description: 'Decision and verification summary for commit b25fabd',
            },
            {
                targetId: 16413,
                relationType: 'evolves_from',
                description: 'Follow-up dynamic audit pass',
            },
        ])
    })

    it('CreateEntrySchema rejects relationships[].description exceeding 2000 chars fail-closed', () => {
        const result = CreateEntrySchema.safeParse({
            workspace_id: 'memory-journal-mcp',
            project_number: 5,
            entry_type: 'technical_note',
            content: 'Valid content',
            relationships: [
                {
                    targetId: 100,
                    relationType: 'references',
                    description: 'x'.repeat(2001),
                },
            ],
        })
        expect(result.success).toBe(false)
    })

    it('TeamCreateEntrySchema accepts relationships[].description and builds_on', () => {
        const payload = {
            workspace_id: 'memory-journal-mcp',
            project_number: 5,
            entry_type: 'technical_note',
            content: 'Team entry with described relationship',
            relationships: [
                {
                    target_id: 42,
                    relation_type: 'builds_on',
                    description: 'Extends prior architecture decision',
                },
            ],
        }
        expect(TeamCreateEntrySchemaMcp.parse(payload).relationships).toHaveLength(1)
        const strictParsed = TeamCreateEntrySchema.parse(payload)
        expect(strictParsed.relationships).toEqual([
            {
                targetId: 42,
                relationType: 'evolves_from',
                description: 'Extends prior architecture decision',
            },
        ])
    })

    it('linkRequestedRelationships maps builds_on to evolves_from and threads description to linkEntries', () => {
        const linkEntries = vi.fn()
        const warnings = linkRequestedRelationships(
            { linkEntries },
            200,
            [
                { targetId: 100, relationType: 'builds_on', description: 'Follow-up pass' },
                { targetId: 101, relationType: 'references' },
            ],
            'memory-journal-mcp'
        )
        expect(warnings).toEqual([])
        expect(linkEntries).toHaveBeenNthCalledWith(
            1,
            200,
            100,
            'evolves_from',
            'Follow-up pass',
            'memory-journal-mcp'
        )
        expect(linkEntries).toHaveBeenNthCalledWith(
            2,
            200,
            101,
            'references',
            undefined,
            'memory-journal-mcp'
        )
    })

    it('linkRequestedRelationships preserves 3-arg call when workspaceId and description are omitted', () => {
        const linkEntries = vi.fn()
        const warnings = linkRequestedRelationships({ linkEntries }, 200, [
            { targetId: 100, relationType: 'builds_on' },
            { targetId: 101, relationType: 'references', description: 'With note' },
        ])
        expect(warnings).toEqual([])
        expect(linkEntries).toHaveBeenNthCalledWith(1, 200, 100, 'evolves_from')
        expect(linkEntries).toHaveBeenNthCalledWith(2, 200, 101, 'references', 'With note')
    })

    it('healAgentHallucinations folds top-level builds_on and buildsOn into relationships as evolves_from', () => {
        const healedSnake = healAgentHallucinations({
            content: 'Snake case builds_on',
            builds_on: 123,
        }) as Record<string, unknown>
        expect(healedSnake['builds_on']).toBeUndefined()
        expect(healedSnake['relationships']).toEqual([
            { targetId: 123, relationType: 'evolves_from' },
        ])

        const healedCamel = healAgentHallucinations({
            content: 'Camel case buildsOn',
            buildsOn: [456],
        }) as Record<string, unknown>
        expect(healedCamel['buildsOn']).toBeUndefined()
        expect(healedCamel['relationships']).toEqual([
            { targetId: 456, relationType: 'evolves_from' },
        ])
    })

    it('LinkEntriesSchema, normalizeTeamLinkRelationshipType, and CLI parseRelationshipArray map builds_on to evolves_from', () => {
        const mcpParsed = LinkEntriesSchemaMcp.parse({
            from_entry_id: 20,
            to_entry_id: 10,
            relationship_type: 'builds_on',
            description: 'Iterative improvement',
        })
        const strictParsed = LinkEntriesSchema.parse(mcpParsed)
        expect(strictParsed.relationship_type).toBe('evolves_from')
        expect(strictParsed.description).toBe('Iterative improvement')

        expect(normalizeTeamLinkRelationshipType('builds_on')).toBe('evolves_from')

        const cliRels = parseRelationshipArray(
            [{ target_id: '15', relation_type: 'builds_on' }],
            'test'
        )
        expect(cliRels).toEqual([{ target_id: 15, relation_type: 'evolves_from' }])
    })

    it('normalizeTeamLinkRelationshipType and team relationship schemas honor agentHealing: false', () => {
        requestContextStorage.run({ agentHealing: false }, () => {
            expect(normalizeTeamLinkRelationshipType('builds_on')).toBe('builds_on')
            expect(normalizeTeamLinkRelationshipType('resolves')).toBe('resolves')
            expect(normalizeTeamLinkRelationshipType('depends_on')).toBe('depends_on')

            expect(
                TeamLinkEntriesSchema.safeParse({
                    from_entry_id: 20,
                    to_entry_id: 10,
                    relationship_type: 'builds_on',
                    project_number: 5,
                }).success
            ).toBe(false)

            expect(
                TeamUnlinkEntriesSchema.safeParse({
                    from_entry_id: 20,
                    to_entry_id: 10,
                    relationship_type: 'resolves',
                    project_number: 5,
                }).success
            ).toBe(false)

            expect(
                TeamVisualizeRelationshipsSchema.safeParse({
                    entry_id: 20,
                    relationship_type: 'depends_on',
                    project_number: 5,
                }).success
            ).toBe(false)
        })

        expect(normalizeTeamLinkRelationshipType('builds_on')).toBe('evolves_from')
        const parsed = TeamLinkEntriesSchema.safeParse({
            from_entry_id: 20,
            to_entry_id: 10,
            relationship_type: 'builds_on',
            project_number: 5,
        })
        expect(parsed.success).toBe(true)
        if (parsed.success) {
            expect(parsed.data.relationship_type).toBe('evolves_from')
        }
    })
})
