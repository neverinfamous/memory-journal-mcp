/**
 * CMS-04 REM Supervisor Regression Suite (2026-12-06)
 *
 * Covers the 3 Prevent-first self-healing adaptations mined from logs/agent-issues.jsonl
 * and logs/mcp-audit.jsonl:
 * 1. `search_by_date_range` supports `compact` and `max_content_chars` parity with `search_entries`.
 * 2. `get_entry_by_id` supports `compact` and `max_content_chars` without altering default payloads.
 * 3. `batch_create_entries` & `batch_update_entries` consume/strip valid top-level envelope
 *    `session_id` (propagating on create, preserving item ownership on update) in both
 *    `batch-preprocessors.ts` and Code Mode `prepareBatchDispatch`.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { callTool } from '../../src/handlers/tools/index.js'
import {
    BatchCreateEntriesSchema,
    BatchUpdateEntriesSchema,
} from '../../src/handlers/tools/admin/schemas/crud-batch-schemas.js'
import {
    preprocessBatchCreateEntries,
    preprocessBatchUpdates,
} from '../../src/handlers/tools/admin/schemas/batch-preprocessors.js'
import { normalizeDispatchParams } from '../../src/handlers/tools/codemode/dispatch-scope.js'
import { SearchByDateRangeSchema } from '../../src/handlers/tools/search/schemas.js'
import { GetEntryByIdSchema } from '../../src/handlers/tools/core/schemas.js'
import { ServerRuntime } from '../../src/utils/maintenance-lock.js'
import type { ToolDefinition } from '../../src/types/index.js'

function isObj(v: unknown): v is Record<string, unknown> {
    return typeof v === 'object' && v !== null && !Array.isArray(v)
}

describe('CMS-04 REM Supervisor Healing (2026-12-06)', () => {
    let db: DatabaseAdapter

    beforeEach(async () => {
        db = new DatabaseAdapter(':memory:')
        await db.initialize()
    })

    afterEach(() => {
        db.close()
    })

    describe('1. search_by_date_range compact and max_content_chars', () => {
        it('accepts compact and max_content_chars and truncates long content', async () => {
            const longContent = 'A'.repeat(450)
            db.createEntry({
                content: longContent,
                entryType: 'technical_note',
                tags: ['cms-test'],
                workspaceId: 'test-ws',
                projectNumber: 1,
            })

            const today = new Date().toISOString().slice(0, 10)
            const res = await callTool(
                'search_by_date_range',
                {
                    start_date: '2020-01-01',
                    end_date: today,
                    workspace_id: 'test-ws',
                    project_number: 1,
                    compact: true,
                    max_content_chars: 120,
                },
                db,
                undefined,
                undefined,
                {
                    projectRegistry: { 'test-ws': { project_number: 1 } },
                    runtime: new ServerRuntime(),
                }
            )

            expect(isObj(res)).toBe(true)
            if (!isObj(res)) return
            expect(res['success']).toBe(true)
            const entries = res['entries']
            expect(Array.isArray(entries)).toBe(true)
            if (!Array.isArray(entries) || entries.length === 0) return
            const first = entries[0]
            expect(isObj(first)).toBe(true)
            if (!isObj(first)) return
            expect(first['truncated']).toBe(true)
            expect(first['contentLength']).toBe(450)
            expect(typeof first['content']).toBe('string')
            if (typeof first['content'] === 'string') {
                expect(first['content'].length).toBeLessThanOrEqual(121)
            }
            // compact strips null metadata keys such as significanceType
            expect(Object.hasOwn(first, 'significanceType')).toBe(false)
        })

        it('rejects out-of-range max_content_chars (< 50)', () => {
            const parsed = SearchByDateRangeSchema.safeParse({
                start_date: '2026-01-01',
                end_date: '2026-12-31',
                max_content_chars: 10,
            })
            expect(parsed.success).toBe(false)
        })
    })

    describe('2. get_entry_by_id compact and max_content_chars', () => {
        it('returns untouched entry by default and truncates when max_content_chars is passed', async () => {
            const longContent = 'B'.repeat(420)
            const created = db.createEntry({
                content: longContent,
                entryType: 'technical_note',
                tags: ['cms-test'],
                workspaceId: 'test-ws',
                projectNumber: 1,
            })

            const config = {
                projectRegistry: { 'test-ws': { project_number: 1 } },
                runtime: new ServerRuntime(),
            }

            const fullRes = await callTool(
                'get_entry_by_id',
                { entry_id: created.id, workspace_id: 'test-ws', project_number: 1 },
                db,
                undefined,
                undefined,
                config
            )
            expect(isObj(fullRes) && isObj(fullRes['entry'])).toBe(true)
            if (isObj(fullRes) && isObj(fullRes['entry'])) {
                expect(fullRes['entry']['content']).toBe(longContent)
                expect(fullRes['entry']['truncated']).toBeUndefined()
            }

            const truncRes = await callTool(
                'get_entry_by_id',
                {
                    entry_id: created.id,
                    workspace_id: 'test-ws',
                    project_number: 1,
                    compact: true,
                    max_content_chars: 80,
                },
                db,
                undefined,
                undefined,
                config
            )
            expect(isObj(truncRes) && isObj(truncRes['entry'])).toBe(true)
            if (isObj(truncRes) && isObj(truncRes['entry'])) {
                expect(truncRes['entry']['truncated']).toBe(true)
                expect(truncRes['entry']['contentLength']).toBe(420)
                expect(Object.hasOwn(truncRes['entry'], 'source')).toBe(false)
                expect(Object.hasOwn(truncRes['entry'], 'significanceType')).toBe(false)
            }
        })

        it('rejects out-of-range max_content_chars (< 50)', () => {
            const parsed = GetEntryByIdSchema.safeParse({
                entry_id: 1,
                max_content_chars: 25,
            })
            expect(parsed.success).toBe(false)
        })
    })

    describe('3. batch envelope session_id handling', () => {
        it('strips valid envelope session_id on batch_update_entries without overwriting item ownership', () => {
            const input = {
                updates: [{ entry_id: 42, tags: ['updated'], expected_version: 1 }],
                auto_index: false,
                workspace_id: 'test-ws',
                project_number: 1,
                session_id: '00000000-0000-4000-8000-000000000003',
            }
            const parsed = BatchUpdateEntriesSchema.safeParse(input)
            expect(parsed.success).toBe(true)
            if (!parsed.success) return
            expect(parsed.data.updates[0]?.session_id).toBeUndefined()
        })

        it('propagates valid envelope session_id on batch_create_entries to items lacking session_id', () => {
            const input = {
                entries: [
                    { content: 'Item A', entry_type: 'technical_note' },
                    { content: 'Item B', entry_type: 'technical_note', session_id: 'explicit-item-session' },
                ],
                workspace_id: 'test-ws',
                project_number: 1,
                session_id: 'env-session-123',
            }
            const parsed = BatchCreateEntriesSchema.safeParse(input)
            expect(parsed.success).toBe(true)
            if (!parsed.success) return
            expect(parsed.data.entries[0]?.session_id).toBe('env-session-123')
            expect(parsed.data.entries[1]?.session_id).toBe('explicit-item-session')
        })

        it('does not strip non-string envelope session_id so strict validation still rejects bad types', () => {
            const preUpdate = preprocessBatchUpdates({
                updates: [{ entry_id: 1, content: 'x' }],
                session_id: 12345,
            })
            expect(isObj(preUpdate) && preUpdate['session_id']).toBe(12345)

            const preCreate = preprocessBatchCreateEntries({
                entries: [{ content: 'x' }],
                session_id: 12345,
            })
            expect(isObj(preCreate) && preCreate['session_id']).toBe(12345)
        })

        it('normalizeDispatchParams strips consumed envelope session_id for batch_update_entries', async () => {
            const dummyTool: ToolDefinition = {
                name: 'batch_update_entries',
                description: 'batch update',
                group: 'admin',
                inputSchema: BatchUpdateEntriesSchema,
                handler: () => Promise.resolve({}),
            }
            const res = await normalizeDispatchParams(
                dummyTool,
                {
                    updates: [{ entry_id: 1, content: 'updated' }],
                    workspace_id: 'test-ws',
                    project_number: 1,
                    session_id: '00000000-0000-4000-8000-000000000003',
                },
                {
                    workspaceId: 'test-ws',
                    projectId: 1,
                    explicitWorkspace: true,
                    explicitProject: true,
                    sessionId: '00000000-0000-4000-8000-000000000003',
                    sessionContext: {
                        db,
                        config: {
                            projectRegistry: { 'test-ws': { project_number: 1 } },
                        },
                    },
                }
            )
            expect('errorResult' in res).toBe(false)
            if ('params' in res && isObj(res.params)) {
                expect(Object.hasOwn(res.params, 'session_id')).toBe(false)
            }
        })
    })
})
