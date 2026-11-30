/**
 * Regression suite for session-summary update healing across Code Mode and Direct MCP,
 * single and batch, personal and team entry update handlers.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { getCoreTools } from '../../src/handlers/tools/core/tools.js'
import { getAdminTools } from '../../src/handlers/tools/admin/index.js'
import { getTeamTools } from '../../src/handlers/tools/team/index.js'
import { createSecureDispatcher } from '../../src/handlers/tools/codemode/secure-dispatcher.js'
import {
    MAX_CONTENT_LENGTH,
    healExistingSessionSummaryUpdateContent,
} from '../../src/handlers/tools/schemas.js'
import { ServerRuntime } from '../../src/utils/maintenance-lock.js'
import { requestContextStorage } from '../../src/utils/request-context.js'
import { isRecord } from '../../src/utils/type-guards.js'
import type { ToolContext, ToolDefinition, ToolHandlerConfig } from '../../src/types/index.js'

const TEST_REGISTRY: NonNullable<ToolHandlerConfig['projectRegistry']> = {
    'test-ws': { path: process.cwd(), project_number: 999 },
}

function createConfig(): ToolHandlerConfig {
    return {
        projectRegistry: TEST_REGISTRY,
        runtime: new ServerRuntime(),
    }
}

function findTool(tools: readonly ToolDefinition[], name: string): ToolDefinition {
    const found = tools.find((t) => t.name === name)
    if (found === undefined) {
        throw new Error(`Expected tool '${name}' to be registered`)
    }
    return found
}

function expectSuccessEntry(res: unknown): { id: number; content: string; version: number } {
    expect(isRecord(res)).toBe(true)
    if (!isRecord(res)) throw new Error('Expected record response')
    expect(res['success']).toBe(true)
    const entry = res['entry']
    expect(isRecord(entry)).toBe(true)
    if (!isRecord(entry)) throw new Error('Expected entry record')
    expect(typeof entry['id']).toBe('number')
    expect(typeof entry['content']).toBe('string')
    expect(typeof entry['version']).toBe('number')
    return {
        id: Number(entry['id']),
        content: String(entry['content']),
        version: Number(entry['version']),
    }
}

function expectUpdatedBatchEntries(res: unknown): { id: number; content: string }[] {
    expect(isRecord(res)).toBe(true)
    if (!isRecord(res)) throw new Error('Expected record response')
    expect(res['success']).toBe(true)
    const updated = res['updated']
    expect(Array.isArray(updated)).toBe(true)
    if (!Array.isArray(updated)) throw new Error('Expected updated array')
    return updated.map((item: unknown) => {
        expect(isRecord(item)).toBe(true)
        if (!isRecord(item)) throw new Error('Expected entry item')
        return {
            id: Number(item['id']),
            content: String(item['content']),
        }
    })
}

const VALID_SUMMARY_CONTENT =
    '## Accomplished\n- Initial\n\n## Unfinished / Blocked\n- None\n\n## Context for Next Session\n- Next\n\n## Commits\n- None'

describe('Session Summary Update Healing (Code Mode & Direct MCP)', () => {
    let personalDb: DatabaseAdapter
    let teamDb: DatabaseAdapter
    let context: ToolContext
    let allTools: ToolDefinition[]

    beforeEach(async () => {
        personalDb = new DatabaseAdapter(':memory:')
        await personalDb.initialize()
        teamDb = new DatabaseAdapter(':memory:')
        await teamDb.initialize()
        context = {
            db: personalDb,
            teamDb,
            config: createConfig(),
        }
        allTools = [...getCoreTools(context), ...getAdminTools(context), ...getTeamTools(context)]
    })

    afterEach(() => {
        personalDb.close()
        teamDb.close()
    })

    it('heals team_update_entry and update_entry when updating a stored session-summary without re-passing tags', async () => {
        const teamCreate = findTool(allTools, 'team_create_entry')
        const teamUpdate = findTool(allTools, 'team_update_entry')
        const personalCreate = findTool(allTools, 'create_entry')
        const personalUpdate = findTool(allTools, 'update_entry')

        const teamCreated = expectSuccessEntry(
            await teamCreate.handler({
                workspace_id: 'test-ws',
                project_number: 999,
                entry_type: 'retrospective',
                tags: ['session-summary'],
                content: VALID_SUMMARY_CONTENT,
            })
        )

        const teamUpdated = expectSuccessEntry(
            await teamUpdate.handler({
                entry_id: teamCreated.id,
                workspace_id: 'test-ws',
                content: '\n## Done\n- Updated team\n\n## Unfinished/Blocked\n- None\n',
            })
        )
        expect(teamUpdated.content).toContain('## Accomplished\n- Updated team')
        expect(teamUpdated.content).toContain('## Unfinished / Blocked\n- None')
        expect(teamUpdated.content).toContain('## Context for Next Session')
        expect(teamUpdated.content).toContain('## Commits\n- None')

        const personalCreated = expectSuccessEntry(
            await personalCreate.handler({
                workspace_id: 'test-ws',
                project_number: 999,
                entry_type: 'retrospective',
                tags: ['session-summary'],
                content: VALID_SUMMARY_CONTENT,
            })
        )

        // Code Mode dispatcher path (omits tags, passes workspace_id + project_number)
        const dispatcher = createSecureDispatcher({
            tools: allTools,
            sessionContext: context,
            projectId: 999,
            workspaceId: 'test-ws',
            explicitWorkspace: true,
            explicitProject: true,
            autoVersion: true,
            dryRun: false,
        })

        const dispatchedTeamUpd = expectSuccessEntry(
            await dispatcher('team_update_entry', {
                entry_id: teamCreated.id,
                workspace_id: 'test-ws',
                content: '\n## Accomplishments\n- Via dispatcher\n\n## Blockers\n- None\n',
            })
        )
        expect(dispatchedTeamUpd.content).toContain('## Accomplished\n- Via dispatcher')
        expect(dispatchedTeamUpd.content).toContain('## Unfinished / Blocked\n- None')

        // Direct update_entry without tags (explicit workspace_id and omitted project_number)
        const personalUpdated = expectSuccessEntry(
            await personalUpdate.handler({
                entry_id: personalCreated.id,
                workspace_id: 'test-ws',
                content: '\n## Done\n- Updated personal\n\n## Unfinished /Blocked\n- None\n',
            })
        )
        expect(personalUpdated.content).toContain('## Accomplished\n- Updated personal')
        expect(personalUpdated.content).toContain('## Unfinished / Blocked\n- None')
        expect(personalUpdated.content).toContain('## Context for Next Session')
        expect(personalUpdated.content).toContain('## Commits\n- None')
    })

    it('heals batch_update_entries and team_batch_update_entries on stored session-summary entries without tags', async () => {
        const personalCreate = findTool(allTools, 'create_entry')
        const batchUpdate = findTool(allTools, 'batch_update_entries')
        const teamCreate = findTool(allTools, 'team_create_entry')
        const teamBatchUpdate = findTool(allTools, 'team_batch_update_entries')

        const p1 = expectSuccessEntry(
            await personalCreate.handler({
                workspace_id: 'test-ws',
                project_number: 999,
                entry_type: 'retrospective',
                tags: ['session-summary'],
                content: VALID_SUMMARY_CONTENT,
            })
        )
        const t1 = expectSuccessEntry(
            await teamCreate.handler({
                workspace_id: 'test-ws',
                project_number: 999,
                entry_type: 'retrospective',
                tags: ['session-summary'],
                content: VALID_SUMMARY_CONTENT,
            })
        )

        const pBatch = expectUpdatedBatchEntries(
            await batchUpdate.handler({
                workspace_id: 'test-ws',
                project_number: 999,
                updates: [
                    {
                        entry_id: p1.id,
                        content: '## Accomplishments\n- Batch personal\n\n## Next steps\n- Follow up',
                    },
                ],
            })
        )
        expect(pBatch[0]?.content).toContain('## Accomplished\n- Batch personal')
        expect(pBatch[0]?.content).toContain('## Unfinished / Blocked\n- None')
        expect(pBatch[0]?.content).toContain('## Context for Next Session\n- Follow up')
        expect(pBatch[0]?.content).toContain('## Commits\n- None')

        const tBatch = expectUpdatedBatchEntries(
            await teamBatchUpdate.handler({
                workspace_id: 'test-ws',
                project_number: 999,
                updates: [
                    {
                        entry_id: t1.id,
                        content: '## Done\n- Batch team\n\n## Blockers\n- None',
                    },
                ],
            })
        )
        expect(tBatch[0]?.content).toContain('## Accomplished\n- Batch team')
        expect(tBatch[0]?.content).toContain('## Unfinished / Blocked\n- None')
        expect(tBatch[0]?.content).toContain('## Context for Next Session')
        expect(tBatch[0]?.content).toContain('## Commits\n- None')
    })

    it('preserves non-session notes, tag/type transitions, partial-update guards, MAX_CONTENT_LENGTH, and agentHealing:false', async () => {
        const personalCreate = findTool(allTools, 'create_entry')
        const personalUpdate = findTool(allTools, 'update_entry')
        const teamCreate = findTool(allTools, 'team_create_entry')
        const teamUpdate = findTool(allTools, 'team_update_entry')

        // Non-session technical note keeps ## Done untouched
        const tech = expectSuccessEntry(
            await personalCreate.handler({
                workspace_id: 'test-ws',
                project_number: 999,
                entry_type: 'technical_note',
                tags: ['maintenance'],
                content: 'Initial note',
            })
        )
        const techUpdated = expectSuccessEntry(
            await personalUpdate.handler({
                entry_id: tech.id,
                workspace_id: 'test-ws',
                content: '## Done\n- Refactored helper',
            })
        )
        expect(techUpdated.content).toBe('## Done\n- Refactored helper')

        // Stored session-summary explicitly re-tagged or switched away from retrospective skips healing
        const ss = expectSuccessEntry(
            await teamCreate.handler({
                workspace_id: 'test-ws',
                project_number: 999,
                entry_type: 'retrospective',
                tags: ['session-summary'],
                content: VALID_SUMMARY_CONTENT,
            })
        )
        const semanticReTag = expectSuccessEntry(
            await teamUpdate.handler({
                entry_id: ss.id,
                workspace_id: 'test-ws',
                tags: ['session-summary', 'semantic-summary'],
                content: '## Done\n- Compacted note',
            })
        )
        expect(semanticReTag.content).toBe('## Done\n- Compacted note')

        // Partial updates on a stored session-summary fail closed or avoid synthesizing blank Accomplished
        const ssPersonal = expectSuccessEntry(
            await personalCreate.handler({
                workspace_id: 'test-ws',
                project_number: 999,
                entry_type: 'retrospective',
                tags: ['session-summary'],
                content: VALID_SUMMARY_CONTENT,
            })
        )
        const partialRes = await personalUpdate.handler({
            entry_id: ssPersonal.id,
            workspace_id: 'test-ws',
            content: '## Context for Next Session\n- Partial only',
        })
        expect(isRecord(partialRes) && partialRes['success']).toBe(false)

        const synonymPartial = expectSuccessEntry(
            await personalUpdate.handler({
                entry_id: ssPersonal.id,
                workspace_id: 'test-ws',
                content: '## Blockers\n- Partial blocker only',
            })
        )
        expect(synonymPartial.content).toBe('## Blockers\n- Partial blocker only')

        // Direct helper guards: agentHealing:false and MAX_CONTENT_LENGTH cap
        const disabledResult = requestContextStorage.run({ agentHealing: false }, () =>
            healExistingSessionSummaryUpdateContent({
                content: '## Done\n- Raw',
                existingTags: ['session-summary'],
            })
        )
        expect(disabledResult).toBe('## Done\n- Raw')

        const nearCap = `## Done\n- ${'a'.repeat(MAX_CONTENT_LENGTH - 20)}`
        const cappedResult = healExistingSessionSummaryUpdateContent({
            content: nearCap,
            existingTags: ['session-summary'],
        })
        expect(cappedResult).toBe(nearCap)
    })
})
