import { describe, it, expect, vi, afterEach } from 'vitest'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/database-adapter.js'
import { callTool } from '../../src/handlers/tools/index.js'
import { CreateEntrySchema, CreateEntrySchemaMcp } from '../../src/handlers/tools/core/schemas.js'
import {
    TeamCreateEntrySchema,
    TeamCreateEntrySchemaMcp,
} from '../../src/handlers/tools/team/schemas/core-search-schemas.js'
import { ServerRuntime } from '../../src/utils/maintenance-lock.js'
import type { ToolHandlerConfig } from '../../src/types/index.js'
import type { VectorSearchManager } from '../../src/vector/index.js'

const origTeamAuthor = process.env['TEAM_AUTHOR']

function makeConfig(): ToolHandlerConfig {
    return {
        defaultWorkspaceId: 'test-ws',
        defaultProjectNumber: 99,
        projectRegistry: {
            'test-ws': { path: '/tmp/test-ws', project_number: 99 },
        },
        runtime: new ServerRuntime(),
    }
}

describe('create_entry / team_create_entry / batch_create auto_index parity', () => {
    afterEach(() => {
        if (origTeamAuthor === undefined) {
            delete process.env['TEAM_AUTHOR']
        } else {
            process.env['TEAM_AUTHOR'] = origTeamAuthor
        }
    })

    it('accepts optional auto_index in strict and relaxed schemas', () => {
        expect(
            CreateEntrySchema.parse({
                content: 'hello',
                workspace_id: 'ws',
                auto_index: false,
            }).auto_index
        ).toBe(false)
        expect(
            CreateEntrySchemaMcp.parse({
                content: 'hello',
                workspace_id: 'ws',
                auto_index: false,
            }).auto_index
        ).toBe(false)
        expect(
            TeamCreateEntrySchema.parse({
                content: 'hello',
                workspace_id: 'ws',
                auto_index: false,
            }).auto_index
        ).toBe(false)
        expect(
            TeamCreateEntrySchemaMcp.parse({
                content: 'hello',
                workspace_id: 'ws',
                auto_index: false,
            }).auto_index
        ).toBe(false)
    })

    it('create_entry skips personal and team-mirror vector indexing when auto_index is false', async () => {
        process.env['TEAM_AUTHOR'] = 'alice'
        const db = new DatabaseAdapter(':memory:')
        await db.initialize()
        const teamDb = new DatabaseAdapter(':memory:')
        await teamDb.initialize()
        const personalAdd = vi.fn().mockResolvedValue(undefined)
        const teamAdd = vi.fn().mockResolvedValue(undefined)
        const vectorManager = {
            addEntry: personalAdd,
            isInitialized: () => true,
        } as unknown as VectorSearchManager
        const teamVectorManager = {
            addEntry: teamAdd,
            isInitialized: () => true,
        } as unknown as VectorSearchManager
        const config = makeConfig()

        try {
            const skipped = (await callTool(
                'create_entry',
                {
                    content: 'skip indexing',
                    workspace_id: 'test-ws',
                    project_number: 99,
                    share_with_team: true,
                    auto_index: false,
                },
                db,
                vectorManager,
                undefined,
                config,
                undefined,
                teamDb,
                teamVectorManager
            )) as { success: boolean; sharedWithTeam?: boolean }
            expect(skipped.success).toBe(true)
            expect(skipped.sharedWithTeam).toBe(true)
            expect(personalAdd).not.toHaveBeenCalled()
            expect(teamAdd).not.toHaveBeenCalled()

            const indexed = (await callTool(
                'create_entry',
                {
                    content: 'index by default',
                    workspace_id: 'test-ws',
                    project_number: 99,
                    share_with_team: true,
                },
                db,
                vectorManager,
                undefined,
                config,
                undefined,
                teamDb,
                teamVectorManager
            )) as { success: boolean; sharedWithTeam?: boolean }
            expect(indexed.success).toBe(true)
            expect(indexed.sharedWithTeam).toBe(true)
            expect(personalAdd).toHaveBeenCalledTimes(1)
            expect(teamAdd).toHaveBeenCalledTimes(1)
        } finally {
            db.close()
            teamDb.close()
        }
    })

    it('team_create_entry skips vector indexing when auto_index is false and indexes by default', async () => {
        process.env['TEAM_AUTHOR'] = 'alice'
        const db = new DatabaseAdapter(':memory:')
        await db.initialize()
        const teamDb = new DatabaseAdapter(':memory:')
        await teamDb.initialize()
        const teamAdd = vi.fn().mockResolvedValue(undefined)
        const teamVectorManager = {
            addEntry: teamAdd,
            isInitialized: () => true,
        } as unknown as VectorSearchManager
        const config = makeConfig()

        try {
            const skipped = (await callTool(
                'team_create_entry',
                {
                    content: 'team skip indexing',
                    workspace_id: 'test-ws',
                    project_number: 99,
                    auto_index: false,
                },
                db,
                undefined,
                undefined,
                config,
                undefined,
                teamDb,
                teamVectorManager
            )) as { success: boolean; vectorIndex?: string }
            expect(skipped.success).toBe(true)
            expect(skipped.vectorIndex).toBe('skipped')
            expect(teamAdd).not.toHaveBeenCalled()

            const indexed = (await callTool(
                'team_create_entry',
                {
                    content: 'team default indexing',
                    workspace_id: 'test-ws',
                    project_number: 99,
                },
                db,
                undefined,
                undefined,
                config,
                undefined,
                teamDb,
                teamVectorManager
            )) as { success: boolean; vectorIndex?: string }
            expect(indexed.success).toBe(true)
            expect(indexed.vectorIndex).toBe('success')
            expect(teamAdd).toHaveBeenCalledTimes(1)
        } finally {
            db.close()
            teamDb.close()
        }
    })

    it('batch_create_entries and team_batch_create_entries honor per-item auto_index: false', async () => {
        process.env['TEAM_AUTHOR'] = 'alice'
        const db = new DatabaseAdapter(':memory:')
        await db.initialize()
        const teamDb = new DatabaseAdapter(':memory:')
        await teamDb.initialize()
        const personalAdd = vi.fn().mockResolvedValue(undefined)
        const teamAdd = vi.fn().mockResolvedValue(undefined)
        const vectorManager = {
            addEntry: personalAdd,
            isInitialized: () => true,
        } as unknown as VectorSearchManager
        const teamVectorManager = {
            addEntry: teamAdd,
            isInitialized: () => true,
        } as unknown as VectorSearchManager
        const config = makeConfig()

        try {
            const personalRes = (await callTool(
                'batch_create_entries',
                {
                    workspace_id: 'test-ws',
                    project_number: 99,
                    entries: [
                        { content: 'skip me', workspace_id: 'test-ws', share_with_team: true, auto_index: false },
                        { content: 'index me', workspace_id: 'test-ws', share_with_team: true },
                    ],
                },
                db,
                vectorManager,
                undefined,
                config,
                undefined,
                teamDb,
                teamVectorManager
            )) as { success: boolean; count: number; sharedWithTeamCount?: number }
            expect(personalRes.success).toBe(true)
            expect(personalRes.count).toBe(2)
            expect(personalRes.sharedWithTeamCount).toBe(2)
            expect(personalAdd).toHaveBeenCalledTimes(1)
            expect((personalAdd.mock.calls[0]?.[0] as { content: string }).content).toBe('index me')
            expect(teamAdd).toHaveBeenCalledTimes(1)
            expect((teamAdd.mock.calls[0]?.[0] as { content: string }).content).toBe('index me')
            teamAdd.mockClear()

            const teamRes = (await callTool(
                'team_batch_create_entries',
                {
                    workspace_id: 'test-ws',
                    project_number: 99,
                    entries: [
                        { content: 'team skip me', workspace_id: 'test-ws', auto_index: false },
                        { content: 'team index me', workspace_id: 'test-ws' },
                    ],
                },
                db,
                vectorManager,
                undefined,
                config,
                undefined,
                teamDb,
                teamVectorManager
            )) as { success: boolean; count: number }
            expect(teamRes.success).toBe(true)
            expect(teamRes.count).toBe(2)
            expect(teamAdd).toHaveBeenCalledTimes(1)
            expect((teamAdd.mock.calls[0]?.[0] as { content: string }).content).toBe('team index me')
        } finally {
            db.close()
            teamDb.close()
        }
    })
})
