/**
 * CMS-04 REM Supervisor Regression Suite (2026-12-09)
 *
 * Covers the Prevent-first self-healing adaptations mined from logs/agent-issues.jsonl
 * and logs/mcp-audit.jsonl:
 * 1. `update_entry` and `team_update_entry` accept optional `auto_index` (default true;
 *    pass `false` to skip vector re-indexing on tag-only or bulk-repaired updates) and
 *    reject empty updates that pass only `auto_index`.
 * 2. `batch_update_entries` and `team_batch_update_entries` honor per-item `auto_index: false`
 *    even when top-level `auto_index` is `true`.
 * 3. `parseRepoMapQueryOptions` emits stateless guidance when `pin_session` is passed to
 *    `memory://repo-map` while continuing to reject unknown query parameters strictly.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { getCoreTools as getAdminCoreTools } from '../../src/handlers/tools/admin/core-tools.js'
import { getBatchTools as getAdminBatchTools } from '../../src/handlers/tools/admin/batch-tools.js'
import { getTeamAdminCrudTools } from '../../src/handlers/tools/team/admin-tools/crud.js'
import { getTeamAdminBatchTools } from '../../src/handlers/tools/team/admin-tools/batch.js'
import { parseRepoMapQueryOptions } from '../../src/handlers/resources/repo-map/index.js'
import { ServerRuntime } from '../../src/utils/maintenance-lock.js'
import type { ToolContext, ToolDefinition, ToolHandlerConfig } from '../../src/types/index.js'
import type { VectorSearchManager } from '../../src/vector/vector-search-manager/index.js'

const TEST_REGISTRY: NonNullable<ToolHandlerConfig['projectRegistry']> = {
    'test-ws': { path: process.cwd(), project_number: 10 },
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
        throw new Error(`Tool not found: ${name}`)
    }
    return found
}

function createMockVectorManager(): {
    manager: VectorSearchManager
    addEntry: ReturnType<typeof vi.fn>
} {
    const addEntry = vi.fn(async () => ({ success: true }))
    const manager = {
        isInitialized: () => true,
        addEntry,
        removeEntry: vi.fn(),
        markRemoved: vi.fn(),
    } as unknown as VectorSearchManager
    return { manager, addEntry }
}

describe('CMS-04 REM Healing (2026-12-09)', () => {
    let db: DatabaseAdapter
    let teamDb: DatabaseAdapter

    beforeEach(async () => {
        db = new DatabaseAdapter(':memory:')
        await db.initialize()
        teamDb = new DatabaseAdapter(':memory:')
        await teamDb.initialize()
    })

    afterEach(() => {
        db.close()
        teamDb.close()
    })

    it('accepts auto_index on update_entry (true indexes, false skips) and rejects auto_index-only updates', async () => {
        const { manager, addEntry } = createMockVectorManager()
        const ctx: ToolContext = { db, vectorManager: manager, config: createConfig() }
        const created = db.createEntry({
            content: 'Initial note',
            entryType: 'technical_note',
            workspaceId: 'test-ws',
            projectNumber: 10,
            tags: ['alpha'],
        })

        const updateEntry = findTool(getAdminCoreTools(ctx), 'update_entry')

        const resTrue = (await updateEntry.handler({
            entry_id: created.id,
            workspace_id: 'test-ws',
            project_number: 10,
            content: 'Updated note with auto_index true',
            auto_index: true,
            expected_version: 1,
        })) as { success: boolean; error?: string; indexStatus?: string }

        expect(resTrue.error).toBeUndefined()
        expect(resTrue.success).toBe(true)
        expect(resTrue.indexStatus).toBe('success')
        expect(addEntry).toHaveBeenCalledTimes(1)

        const resFalse = (await updateEntry.handler({
            entry_id: created.id,
            workspace_id: 'test-ws',
            project_number: 10,
            tags: ['alpha', 'beta'],
            auto_index: false,
            expected_version: 2,
        })) as { success: boolean; error?: string; indexStatus?: string }

        expect(resFalse.error).toBeUndefined()
        expect(resFalse.success).toBe(true)
        expect(resFalse.indexStatus).toBeUndefined()
        expect(addEntry).toHaveBeenCalledTimes(1)

        const resEmpty = (await updateEntry.handler({
            entry_id: created.id,
            workspace_id: 'test-ws',
            auto_index: false,
        })) as { success: boolean; error?: string }

        expect(resEmpty.success).toBe(false)
        expect(resEmpty.error).toContain('At least one mutable field')
    })

    it('honors per-item auto_index: false inside batch_update_entries when top-level auto_index is true', async () => {
        const { manager, addEntry } = createMockVectorManager()
        const ctx: ToolContext = { db, vectorManager: manager, config: createConfig() }
        const e1 = db.createEntry({
            content: 'Batch one',
            entryType: 'technical_note',
            workspaceId: 'test-ws',
            projectNumber: 10,
            tags: ['one'],
        })
        const e2 = db.createEntry({
            content: 'Batch two',
            entryType: 'technical_note',
            workspaceId: 'test-ws',
            projectNumber: 10,
            tags: ['two'],
        })

        const batchUpdate = findTool(getAdminBatchTools(ctx), 'batch_update_entries')
        const res = (await batchUpdate.handler({
            workspace_id: 'test-ws',
            project_number: 10,
            auto_index: true,
            updates: [
                { entry_id: e1.id, tags: ['one', 'calibrated'], auto_index: false },
                { entry_id: e2.id, content: 'Batch two updated', auto_index: true },
            ],
        })) as { success: boolean; error?: string }

        expect(res.error).toBeUndefined()
        expect(res.success).toBe(true)
        expect(addEntry).toHaveBeenCalledTimes(1)
        const indexedArg = addEntry.mock.calls[0]?.[0] as { id?: number } | undefined
        expect(indexedArg?.id).toBe(e2.id)
    })

    it('accepts auto_index on team_update_entry and honors per-item auto_index: false in team_batch_update_entries', async () => {
        const { manager, addEntry } = createMockVectorManager()
        const ctx: ToolContext = {
            db,
            teamDb,
            teamVectorManager: manager,
            config: createConfig(),
        }
        const t1 = teamDb.createEntry({
            content: 'Team note 1',
            entryType: 'technical_note',
            workspaceId: 'test-ws',
            projectNumber: 10,
            tags: ['team'],
        })
        const t2 = teamDb.createEntry({
            content: 'Team note 2',
            entryType: 'technical_note',
            workspaceId: 'test-ws',
            projectNumber: 10,
            tags: ['team'],
        })

        const teamUpdate = findTool(getTeamAdminCrudTools(ctx), 'team_update_entry')

        const resTrue = (await teamUpdate.handler({
            entry_id: t1.id,
            workspace_id: 'test-ws',
            project_number: 10,
            content: 'Team note 1 updated',
            auto_index: true,
            expected_version: 1,
        })) as { success: boolean; error?: string }

        expect(resTrue.error).toBeUndefined()
        expect(resTrue.success).toBe(true)
        expect(addEntry).toHaveBeenCalledTimes(1)

        const resFalse = (await teamUpdate.handler({
            entry_id: t1.id,
            workspace_id: 'test-ws',
            project_number: 10,
            tags: ['team', 'calibrated'],
            auto_index: false,
            expected_version: 2,
        })) as { success: boolean; error?: string }

        expect(resFalse.error).toBeUndefined()
        expect(resFalse.success).toBe(true)
        expect(addEntry).toHaveBeenCalledTimes(1)

        const resEmpty = (await teamUpdate.handler({
            entry_id: t1.id,
            workspace_id: 'test-ws',
            project_number: 10,
            auto_index: false,
        })) as { success: boolean; error?: string }

        expect(resEmpty.success).toBe(false)
        expect(resEmpty.error).toContain('At least one updatable field')

        const teamBatchUpdate = findTool(getTeamAdminBatchTools(ctx), 'team_batch_update_entries')
        const batchRes = (await teamBatchUpdate.handler({
            workspace_id: 'test-ws',
            project_number: 10,
            auto_index: true,
            updates: [
                { entry_id: t1.id, tags: ['team', 'tag-only'], auto_index: false },
                { entry_id: t2.id, content: 'Team note 2 updated', auto_index: true },
            ],
        })) as { success: boolean; error?: string }

        expect(batchRes.error).toBeUndefined()
        expect(batchRes.success).toBe(true)
        expect(addEntry).toHaveBeenCalledTimes(2)
        const secondCallArg = addEntry.mock.calls[1]?.[0] as { id?: number } | undefined
        expect(secondCallArg?.id).toBe(t2.id)
    })

    it('emits stateless guidance when pin_session is passed to memory://repo-map while keeping unknown keys rejected', () => {
        expect(() => parseRepoMapQueryOptions('memory://repo-map/test-ws?pin_session=false')).toThrow(
            /never pins session scope/
        )
        expect(() => parseRepoMapQueryOptions('memory://repo-map/test-ws?unknown_flag=1')).toThrow(
            /Unknown 'unknown_flag' query parameter for memory:\/\/repo-map\. Supported parameters:/
        )
    })
})
