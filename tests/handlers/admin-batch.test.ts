/**
 * Admin Batch Tool Handler Tests
 *
 * Tests the admin batch tool group: batch_create_entries, batch_update_entries, batch_delete_entries
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { callTool as _callTool } from '../../src/handlers/tools/index.js'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'

const callTool = (
    name: any,
    params: any,
    db: any,
    vectorManager?: any,
    github?: any,
    config?: any,
    progress?: any
) =>
    _callTool(
        name,
        params,
        db,
        vectorManager,
        github,
        config ??
            ({
                runtime: {
                    maintenanceManager: {
                        withActiveJob: (fn: any) => fn(),
                        acquireMaintenanceLock: async () => {},
                        releaseMaintenanceLock: () => {},
                    },
                },
                io: { allowedRoots: [process.cwd()] },
            } as any),
        progress
    )

describe('Admin Batch Tool Handlers', () => {
    let db: DatabaseAdapter
    const dbPath = './.test-output/vitest/test-admin-batch.db'

    // Simple mock vector manager
    const vectorManager = {
        addEntry: vi.fn().mockResolvedValue({ success: true }),
        deleteEntry: vi.fn().mockResolvedValue({ success: true }),
    }

    beforeAll(async () => {
        try {
            const fs = require('node:fs')
            if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath)
        } catch {}

        db = new DatabaseAdapter(dbPath)
        await db.initialize()
    })

    afterAll(() => {
        db.close()
        try {
            const fs = require('node:fs')
            if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath)
        } catch {}
    })

    describe('batch_create_entries', () => {
        it('should return error if batch exceeds MAX_BATCH_SIZE', async () => {
            const entries = Array(51).fill({ content: 'Too many' })
            const result = (await callTool(
                'batch_create_entries',
                { workspace_id: 'default',  entries },
                db,
                vectorManager
            )) as any

            expect(result.success).toBe(false)
            expect(result.success).toBe(false)
            expect(result.error).toContain('Too big: expected array to have <=50 items')
        })

        it('should successfully create multiple entries and report progress', async () => {
            let progressCalls = 0
            const progress = {
                server: { notification: async () => { progressCalls++ } },
                progressToken: 'test-token'
            }

            const entries = [
                { workspace_id: 'default', content: 'Batch C1', entry_type: 'technical_note', project_number: 1 },
                { workspace_id: 'default', content: 'Batch C2', entry_type: 'technical_note', project_number: 1 },
            ]

            const result = (await callTool(
                'batch_create_entries',
                { workspace_id: 'default',  entries, auto_index: true },
                db,
                vectorManager,
                undefined,
                undefined,
                progress
            )) as any

            if (!result.success) console.error('batch_create_entries failed:', result.error)
            expect(result.success).toBe(true)
            expect(result.entries.length).toBe(2)
            expect(result.entries[0].content).toBe('Batch C1')
            
            // Progress should be called for creation and vector indexing
            expect(progressCalls).toBeGreaterThan(0)
            
            // Vector manager should be called
            expect(vectorManager.addEntry).toHaveBeenCalledTimes(2)
        })

        it('should successfully create multiple entries without auto-indexing', async () => {
            vectorManager.addEntry.mockClear()
            
            const entries = [
                { workspace_id: 'default', content: 'No index 1', project_number: 1 }
            ]

            const result = (await callTool(
                'batch_create_entries',
                { workspace_id: 'default',  entries, auto_index: false },
                db,
                vectorManager
            )) as any

            expect(result.success).toBe(true)
            expect(vectorManager.addEntry).not.toHaveBeenCalled()
        })
    })

    describe('batch_update_entries', () => {
        it('should return error if batch exceeds MAX_BATCH_SIZE', async () => {
            const updates = Array(51).fill({ entry_id: 1, project_number: 1, content: 'Too many' })
            const result = (await callTool(
                'batch_update_entries',
                { updates },
                db,
                vectorManager
            )) as any

            expect(result.success).toBe(false)
            expect(result.error).toContain('Too big: expected array to have <=50 items')
        })

        it('should successfully update entries and report notFound', async () => {
            // Seed
            const createRes = (await callTool(
                'batch_create_entries',
                { entries: [{ workspace_id: 'default', content: 'Old 1', project_number: 1 }, { workspace_id: 'default', content: 'Old 2', project_number: 1 }] },
                db,
                vectorManager
            )) as any

            let progressCalls = 0
            const progress = {
                server: { notification: async () => { progressCalls++ } },
                progressToken: 'test-token'
            }

            const updates = [
                { entry_id: createRes.entries[0].id, project_number: 1, content: 'New 1' },
                { entry_id: createRes.entries[1].id, project_number: 1, content: 'New 2' },
                { entry_id: 99999, project_number: 1, content: 'Missing' }
            ]

            const result = (await callTool(
                'batch_update_entries',
                { updates, auto_index: true },
                db,
                vectorManager,
                undefined,
                undefined,
                progress
            )) as any

            expect(result.success).toBe(false)
            expect(result.code).toBe('AGGREGATE_ERROR')
            expect(result.error).toContain('Batch update partially failed: 1 operations failed')
            expect(result.aggregated_errors[0].message).toContain('Entry 99999 not found')
            expect(progressCalls).toBeGreaterThan(0)
            
            const e1 = db.getEntryById(createRes.entries[0].id)
            expect(e1?.content).toBe('New 1')
        })
    })

    describe('batch_delete_entries', () => {
        it('should return error if batch exceeds MAX_BATCH_SIZE', async () => {
            const entry_ids = Array(51).fill(1)
            const result = (await callTool(
                'batch_delete_entries',
                { entry_ids },
                db,
                vectorManager
            )) as any

            expect(result.success).toBe(false)
            expect(result.error).toContain('Too big: expected array to have <=50 items')
        })

        it('aborts a mixed batch before deleting when an id is missing', async () => {
            const createRes = (await callTool(
                'batch_create_entries',
                { entries: [{ workspace_id: 'default', content: 'Delete 1', project_number: 1 }, { workspace_id: 'default', content: 'Delete 2', project_number: 1 }] },
                db,
                vectorManager
            )) as any

            const entry_ids = [createRes.entries[0].id, createRes.entries[1].id, 99998]

            const result = (await callTool(
                'batch_delete_entries',
                { entry_ids },
                db,
                vectorManager
            )) as any

            expect(result.success).toBe(false)
            expect(result.code).toBe('RESOURCE_NOT_FOUND')
            expect(result.notFound).toEqual([99998])
            expect(result.deleted).toBeUndefined()
            expect(result.count).toBeUndefined()
            expect(db.getEntryById(entry_ids[0])).not.toBeNull()
            expect(db.getEntryById(entry_ids[1])).not.toBeNull()
        })

        it('soft deletes every id when the batch is fully resolved', async () => {
            const createRes = (await callTool(
                'batch_create_entries',
                { entries: [{ workspace_id: 'default', content: 'Delete 1', project_number: 1 }, { workspace_id: 'default', content: 'Delete 2', project_number: 1 }] },
                db,
                vectorManager
            )) as any

            const entry_ids = [createRes.entries[0].id, createRes.entries[1].id]
            const result = (await callTool(
                'batch_delete_entries',
                { entry_ids },
                db,
                vectorManager
            )) as any

            expect(result.success).toBe(true)
            expect(result.deleted).toEqual(entry_ids)
            expect(db.getEntryById(entry_ids[0])).toBeNull()
            expect(db.getEntryById(entry_ids[1])).toBeNull()
        })
    })

    describe('strict validation, blank workspace_id preservation, and lifecycle boundaries', () => {
        it('preserves and rejects item-level blank/whitespace workspace_id even with root workspace_id', async () => {
            for (const badWs of ['', '   '] as const) {
                const res = (await callTool(
                    'batch_create_entries',
                    {
                        workspace_id: 'default',
                        project_number: 1,
                        entries: [{ content: 'Blank ws item', workspace_id: badWs }],
                    },
                    db,
                    vectorManager
                )) as { success: boolean; code?: string; error?: string }

                expect(res.success).toBe(false)
                expect(res.code).toBe('VALIDATION_ERROR')
            }
        })

        it('rejects blank/whitespace root workspace_id across batch tools', async () => {
            const createRes = (await callTool(
                'batch_create_entries',
                {
                    workspace_id: '   ',
                    project_number: 1,
                    entries: [{ workspace_id: 'default', content: 'Valid item' }],
                },
                db,
                vectorManager
            )) as { success: boolean; code?: string }
            expect(createRes.success).toBe(false)
            expect(createRes.code).toBe('VALIDATION_ERROR')

            const updateRes = (await callTool(
                'batch_update_entries',
                {
                    workspace_id: '',
                    updates: [{ entry_id: 1, content: 'Updated' }],
                },
                db,
                vectorManager
            )) as { success: boolean; code?: string }
            expect(updateRes.success).toBe(false)
            expect(updateRes.code).toBe('VALIDATION_ERROR')

            const deleteRes = (await callTool(
                'batch_delete_entries',
                {
                    workspace_id: '   ',
                    entry_ids: [1],
                },
                db,
                vectorManager
            )) as { success: boolean; code?: string }
            expect(deleteRes.success).toBe(false)
            expect(deleteRes.code).toBe('VALIDATION_ERROR')
        })

        it('rejects strict unknown keys and non-numeric strings on batch and lifecycle tools', async () => {
            const cases: Array<[string, Record<string, unknown>]> = [
                [
                    'batch_create_entries',
                    {
                        workspace_id: 'default',
                        project_number: 1,
                        unknown_key_xyz: 123,
                        entries: [{ content: 'x' }],
                    },
                ],
                [
                    'batch_update_entries',
                    {
                        workspace_id: 'default',
                        project_number: 1,
                        updates: [{ entry_id: 'abc', content: 'x' }],
                    },
                ],
                [
                    'batch_delete_entries',
                    {
                        workspace_id: 'default',
                        project_number: 1,
                        entry_ids: ['abc'],
                    },
                ],
                ['run_auto_prune', { workspace_id: 'default', dry_run: true, unknown_key_xyz: 123 }],
                ['run_auto_prune', { workspace_id: 'default', dry_run: true, importance_threshold: 'abc' }],
                ['optimize_database', { freelist_threshold: 1.5 }],
                ['optimize_database', { freelist_threshold: 'abc' }],
                ['optimize_database', { unknown_key_xyz: 123 }],
            ]

            for (const [toolName, args] of cases) {
                const res = (await callTool(toolName, args, db, vectorManager)) as {
                    success: boolean
                    code?: string
                }
                expect(res.success).toBe(false)
                expect(res.code).toBe('VALIDATION_ERROR')
            }
        })
    })
})
