import { afterEach, describe, expect, it, vi } from 'vitest'
import { AUDIT_PROMPT_REVISION } from '../../src/handlers/prompts/adversarial-audit-factory.js'
import { getSecurityAuditPromptDefinition } from '../../src/handlers/prompts/adversarial-security.js'
import { handleUpdateConfiguration } from '../../src/handlers/tools/admin/update_configuration.js'
import { getVectorTools } from '../../src/handlers/tools/admin/vector-tools.js'
import {
    indexCreatedEntry,
    recordTeamShareOutcome,
} from '../../src/handlers/tools/core/create-entry-helpers.js'
import { getTeamAdminCrudTools } from '../../src/handlers/tools/team/admin-tools/crud.js'
import { executeTeamRebuildVectorIndex } from '../../src/handlers/tools/team/vector-helpers.js'
import { ConfigManager } from '../../src/utils/config-manager.js'
import { resolveAuthenticatedAuthor } from '../../src/utils/security-utils.js'

describe('Security Audit Pass 117 Hardening', () => {
    afterEach(() => {
        vi.restoreAllMocks()
    })

    it('L1: create-entry helpers sanitize vector and team-share warning egress', async () => {
        const secretErr = new Error('SQLITE_CANTOPEN at /Users/alice/vector.db Bearer tok_secret_999')
        const idxWarning = await indexCreatedEntry(
            {
                db: {} as never,
                vectorManager: { addEntry: vi.fn().mockRejectedValue(secretErr) } as never,
            },
            undefined,
            { id: 1 } as never
        )
        expect(idxWarning).toBeDefined()
        expect(idxWarning).not.toContain('/Users/alice')
        expect(idxWarning).not.toContain('tok_secret_999')

        const shareWarnings: string[] = []
        await recordTeamShareOutcome(
            {
                db: {} as never,
                teamDb: { createEntry: vi.fn().mockImplementation(() => { throw secretErr }) } as never,
            },
            { content: 'c', entryType: 'note', workspaceId: 'ws', projectNumber: 1 },
            shareWarnings
        )
        expect(shareWarnings[0]).not.toContain('/Users/alice')
        expect(shareWarnings[0]).not.toContain('tok_secret_999')

        const vecWarnings: string[] = []
        const me = resolveAuthenticatedAuthor()
        await recordTeamShareOutcome(
            {
                db: {} as never,
                config: { projectRegistry: { ws: { project_number: 1 } } } as never,
                teamDb: {
                    createEntry: vi.fn().mockReturnValue({ id: 2, author: me }),
                    flushSave: vi.fn(),
                } as never,
                teamVectorManager: { addEntry: vi.fn().mockRejectedValue(secretErr) } as never,
            },
            { content: 'c', entryType: 'note', workspaceId: 'ws', projectNumber: 1 },
            vecWarnings
        )
        expect(vecWarnings[0]).not.toContain('/Users/alice')
        expect(vecWarnings[0]).not.toContain('tok_secret_999')
    })

    it('L2: team admin crud tools sanitize vector error and warning egress', async () => {
        const secretErr = new Error('ONNX load failed at /Users/alice/model.onnx Bearer tok_secret_999')
        const me = resolveAuthenticatedAuthor()
        const teamDb = {
            getEntryById: vi.fn().mockReturnValue({
                id: 1,
                content: 'old',
                tags: [],
                entryType: 'note',
                workspaceId: 'ws',
                projectNumber: 1,
                author: me,
            }),
            getEntryByIdIncludeDeleted: vi.fn().mockReturnValue({
                id: 1,
                workspaceId: 'ws',
                projectNumber: 1,
                author: me,
            }),
            getAuthor: vi.fn().mockReturnValue(me),
            getAuthorsForEntries: vi.fn().mockReturnValue(new Map([[1, me]])),
            flushSave: vi.fn(),
            updateEntry: vi.fn().mockReturnValue({
                id: 1,
                content: 'new',
                tags: [],
                entryType: 'note',
                workspaceId: 'ws',
                projectNumber: 1,
            }),
            deleteEntry: vi.fn().mockReturnValue({ success: true }),
            deleteVector: vi.fn().mockImplementation(() => { throw secretErr }),
            restoreEntry: vi.fn().mockReturnValue({ id: 1, deletedAt: null }),
        }
        const tools = getTeamAdminCrudTools({
            db: {} as never,
            config: { projectRegistry: { ws: { project_number: 1 } } } as never,
            teamDb: teamDb as never,
            teamVectorManager: { addEntry: vi.fn().mockRejectedValue(secretErr) } as never,
        })

        const upd = (await tools
            .find((t) => t.name === 'team_update_entry')!
            .handler({ entry_id: 1, content: 'new', project_number: 1, workspace_id: 'ws' })) as {
            indexError?: string
            warning?: string
        }
        expect(upd.indexError).toBeDefined()
        expect(upd.indexError).not.toContain('/Users/alice')
        expect(upd.indexError).not.toContain('tok_secret_999')
        expect(upd.warning).not.toContain('/Users/alice')

        const del = (await tools
            .find((t) => t.name === 'team_delete_entry')!
            .handler({ entry_id: 1, project_number: 1, workspace_id: 'ws' })) as { warning?: string }
        expect(del.warning).toBeDefined()
        expect(del.warning).not.toContain('/Users/alice')
        expect(del.warning).not.toContain('tok_secret_999')

        const rst = (await tools
            .find((t) => t.name === 'team_restore_entry')!
            .handler({ entry_id: 1, project_number: 1, workspace_id: 'ws' })) as { warning?: string }
        expect(rst.warning).toBeDefined()
        expect(rst.warning).not.toContain('/Users/alice')
        expect(rst.warning).not.toContain('tok_secret_999')
    })

    it('L3: update_configuration sanitizes persistError warnings', async () => {
        const mgr = new ConfigManager({ briefingConfig: {} } as never)
        vi.spyOn(mgr, 'updateConfig').mockReturnValueOnce(
            'EACCES: permission denied /Users/alice/.gemini/config.json Bearer tok_secret_999'
        )
        const out = (await handleUpdateConfiguration(
            { tool_filter: 'starter' },
            { db: {} as never, runtime: { configManager: mgr } as never } as never
        )) as { warning?: string }
        expect(out.warning).toBeDefined()
        expect(out.warning).not.toContain('/Users/alice')
        expect(out.warning).not.toContain('tok_secret_999')
    })

    it('L4: rebuild_vector_index and team_rebuild_vector_index sanitize firstError and warning egress', async () => {
        const rawErr = 'ENOENT /Users/alice/model.bin with Bearer tok_secret_999'
        const rebuildTool = getVectorTools({
            db: {} as never,
            vectorManager: {
                rebuildIndex: vi.fn().mockResolvedValue({
                    success: false,
                    indexed: 1,
                    failed: 2,
                    firstError: rawErr,
                }),
            } as never,
        }).find((t) => t.name === 'rebuild_vector_index')!
        const pOut = (await rebuildTool.handler({})) as { error?: string; warning?: string }
        expect(pOut.warning).not.toContain('/Users/alice')
        expect(pOut.warning).not.toContain('tok_secret_999')
        expect(pOut.error).not.toContain('/Users/alice')
        expect(pOut.error).not.toContain('tok_secret_999')

        const tOut = (await executeTeamRebuildVectorIndex(
            {
                db: {} as never,
                teamDb: {} as never,
                teamVectorManager: {
                    rebuildIndex: vi.fn().mockResolvedValue({
                        success: false,
                        indexed: 1,
                        failed: 2,
                        firstError: rawErr,
                        warning: `cleanup failed: ${rawErr}`,
                    }),
                } as never,
            },
            {}
        )) as { error?: string; warning?: string }
        expect(tOut.warning).not.toContain('/Users/alice')
        expect(tOut.warning).not.toContain('tok_secret_999')
        expect(tOut.error).not.toContain('/Users/alice')
        expect(tOut.error).not.toContain('tok_secret_999')
    })

    it('AP1: bumps AUDIT_PROMPT_REVISION to 2026-11-26-audit-pass117 and embeds Pass 117 gates', async () => {
        expect(AUDIT_PROMPT_REVISION).toBe('2026-11-26-audit-pass117')
        const def = getSecurityAuditPromptDefinition()
        const promptResult = (await def.handler(
            {},
            { searchByDateRange: vi.fn().mockReturnValue([]) } as never
        )) as { messages: { content: { text: string } }[] }
        const text = promptResult.messages[0]?.content.text ?? ''
        expect(text).toContain('Prompt revision: 2026-11-26-audit-pass117')
        expect(text).toContain('create-entry-helpers')
        expect(text).toContain('team-crud')
        expect(text).toContain('update_configuration')
        expect(text).toContain('rebuild_vector_index')
    })
})
