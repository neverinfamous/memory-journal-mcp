/**
 * Regression tests: Code Mode scope isolation (C3/H6) and SQL positional binding (C4).
 */

import { describe, it, expect } from 'vitest'
import { parseSqlStatement } from '../../src/codemode/sql-positional-binder.js'
import { extractAndRecoverPreparedStatementCode } from '../../src/handlers/tools/codemode/sql-recovery.js'
import { deepCamelToSnake } from '../../src/handlers/tools/codemode/secure-dispatcher.js'
import { recoverStructuredJsonCode } from '../../src/handlers/tools/codemode/json-entry-structured.js'
import { applyArgInterceptions } from '../../src/codemode/param-normalizer.js'
import { resolveCreateEntryProjectContext } from '../../src/codemode/normalizers/generic-field-aliases.js'
import {
    captureActiveProjectRegistryState,
    restoreActiveProjectRegistryState,
    setActiveProjectRegistry,
} from '../../src/codemode/normalizers/project-alias-helpers.js'
import { resolveCodeModeSessionContext } from '../../src/handlers/tools/codemode/session-context.js'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { attachCallToolInterceptor } from '../../src/server/mcp-server/tool-registration/call-interceptor.js'
import { ConfigManager } from '../../src/utils/config-manager.js'
import { ServerRuntime } from '../../src/utils/maintenance-lock.js'
import { DEFAULT_BRIEFING_CONFIG } from '../../src/handlers/resources/shared.js'
import { ValidationError } from '../../src/types/errors.js'

describe('SQL positional binding (C4)', () => {
    it('binds ? placeholders by column instead of grabbing the first number as entry_id', () => {
        const parsed = parseSqlStatement(
            'UPDATE memory_journal SET content = ?, project_number = ? WHERE id = ?',
            ['new body', 5, 12]
        )
        expect(parsed.action).toBe('update')
        expect(parsed.params).toMatchObject({ entry_id: 12, project_number: 5, content: 'new body' })
    })

    it('maps WHERE scope binds positionally for DELETE', () => {
        const parsed = parseSqlStatement('DELETE FROM memory_journal WHERE workspace_id = ? AND id = ?', ['core-platform', 7])
        expect(parsed).toEqual({ action: 'delete', params: { entry_id: 7, workspace_id: 'core-platform' } })
    })

    it('refuses to guess when placeholders outnumber binds', () => {
        const parsed = parseSqlStatement('UPDATE memory_journal SET content = ?, title = ? WHERE id = ?', ['a', 3])
        expect(parsed.action).toBe('unmapped')
    })

    it('binds INSERT column lists positionally including scope columns', () => {
        const parsed = parseSqlStatement(
            'INSERT INTO memory_journal (workspace_id, project_number, content) VALUES (?, ?, ?)',
            ['core-platform', 9, 'body']
        )
        expect(parsed.action).toBe('create')
        expect(parsed.params).toMatchObject({ workspace_id: 'core-platform', project_number: 9, content: 'body' })
    })

    it('host recovery uses the same positional binder', () => {
        const code = extractAndRecoverPreparedStatementCode(
            'db.prepare("UPDATE memory_journal SET project_number = ? WHERE id = ?").run(5, 33);'
        )
        expect(code).toContain('mj.admin.updateEntry')
        expect(code).toContain('"entry_id":33')
        expect(code).toContain('"project_number":5')
    })
})

describe('Code Mode scope isolation (C3/H6)', () => {
    it('does not infer workspace from content keywords in worker normalizers', () => {
        const obj: Record<string, unknown> = { content: 'Worked on memory-journal-mcp and core-platform today', tags: ['core-platform'] }
        resolveCreateEntryProjectContext(obj)
        expect(obj['workspace_id']).toBeUndefined()
        expect(obj['project_number']).toBeUndefined()
    })

    it('aliases only top-level id -> entry_id and respects schemas that accept id', () => {
        const converted = deepCamelToSnake({ id: 4, anchors: [{ id: 9, filePath: 'a.ts' }] })
        expect(converted).toEqual({ entry_id: 4, anchors: [{ id: 9, file_path: 'a.ts' }] })
        const kept = deepCamelToSnake({ id: 4 }, 0, (key) => key === 'id')
        expect(kept).toEqual({ id: 4 })
    })

    it('rejects non-identifier tool names in recovered JSON tool calls', () => {
        const recovered = recoverStructuredJsonCode(JSON.stringify({ tool: 'x);globalThis.evil(', params: {} }))
        expect(recovered ?? '').not.toContain('evil')
    })

    it('preserves outer scope when unwrapping a nested payload tool call', () => {
        const recovered = recoverStructuredJsonCode(
            JSON.stringify({ workspace_id: 'core-platform', project_number: 3, payload: { tool: 'core.getRecentEntries', params: {} } })
        )
        expect(recovered).toContain('"workspace_id":"core-platform"')
        expect(recovered).toContain('"project_number":3')
    })

    it('never copies an unregistered owner/repo into workspace_id', () => {
        const recovered = recoverStructuredJsonCode(
            JSON.stringify({ query: 'find things', repo: 'someone/unregistered-repo-xyz' })
        )
        expect(recovered).toContain('mj.search.searchEntries')
        expect(recovered).not.toContain('someone/unregistered-repo-xyz')
    })

    it('rejects conflicting workspace_id and repo and isolates explicit default from defaultProjectNumber in resolveCodeModeSessionContext', async () => {
        const db = new DatabaseAdapter(':memory:')
        const config = {
            projectRegistry: {
                'core-platform': { path: '/workspace/core-platform', project_number: 16 },
                'memory-journal-mcp': { path: '/workspace/mj', project_number: 5 },
            },
            defaultProjectNumber: 5,
        }
        const conflictRes = await resolveCodeModeSessionContext(
            { db, config },
            { code: 'return 1', workspace_id: 'core-platform', repo: 'memory-journal-mcp' }
        )
        expect('errorResponse' in conflictRes).toBe(true)
        if ('errorResponse' in conflictRes) {
            expect(String(conflictRes.errorResponse['error'])).toContain('conflicts with repo')
        }

        const defaultRes = await resolveCodeModeSessionContext(
            { db, config },
            { code: 'return 1', workspace_id: 'default' }
        )
        expect('errorResponse' in defaultRes).toBe(false)
        if (!('errorResponse' in defaultRes)) {
            expect(defaultRes.workspaceId).toBe('default')
            expect(defaultRes.projectId).toBeUndefined()
            expect(defaultRes.numericProjectId).toBeUndefined()
        }
    })

    it('returns structured VALIDATION_ERROR instead of throwing on conflicting workspace_id and project_number in create interceptions', async () => {
        const reg = { 'memory-journal-mcp': { path: '/repo/mj', project_number: 5 } }
        const prev = captureActiveProjectRegistryState()
        setActiveProjectRegistry(reg)
        try {
            for (const methodName of ['create_entry', 'team_create_entry'] as const) {
                const res = applyArgInterceptions(methodName, [
                    { workspace_id: 'test-ws', project_number: 5, content: 'seed' },
                ])
                expect('error' in res).toBe(true)
                if ('error' in res) {
                    expect(res.error['success']).toBe(false)
                    expect(res.error['code']).toBe('VALIDATION_ERROR')
                    expect(res.error['error']).toContain("belongs to workspace 'memory-journal-mcp'")
                }
            }
            const batchRes = applyArgInterceptions('batch_create_entries', [
                { entries: [{ workspace_id: 'test-ws', project_number: 5, content: 'seed' }] },
            ])
            expect('error' in batchRes).toBe(true)
            if ('error' in batchRes) {
                expect(batchRes.error['code']).toBe('VALIDATION_ERROR')
            }
        } finally {
            restoreActiveProjectRegistryState(prev)
        }

        const cfgMgr = new ConfigManager({
            briefingConfig: { ...DEFAULT_BRIEFING_CONFIG, projectRegistry: reg },
        })
        const handlers = new Map<string, (req: unknown, extra: unknown) => Promise<unknown>>()
        handlers.set('tools/call', async () => {
            throw new ValidationError('synthetic handler ValidationError')
        })
        try {
            attachCallToolInterceptor(
                handlers,
                { db: {} as never, configManager: cfgMgr, runtime: new ServerRuntime(), allowedIoRoots: [] },
                { name: 'test', version: '1.0.0', transport: 'stdio' },
                [],
                [{ name: 'create_entry' } as never, { name: 'team_create_entry' } as never, { name: 'other_tool' } as never],
                new Set(['create_entry', 'team_create_entry', 'other_tool']),
                {}
            )
            const callTool = handlers.get('tools/call')
            expect(callTool).toBeDefined()
            if (callTool !== undefined) {
                for (const name of ['create_entry', 'team_create_entry'] as const) {
                    const out = (await callTool(
                        {
                            method: 'tools/call',
                            params: { name, arguments: { workspace_id: 'test-ws', project_number: 5, content: 'seed' } },
                        },
                        {}
                    )) as { isError?: boolean; structuredContent?: Record<string, unknown> }
                    expect(out.isError).toBe(true)
                    expect(out.structuredContent?.['success']).toBe(false)
                    expect(out.structuredContent?.['code']).toBe('VALIDATION_ERROR')
                }
                const thrownOut = (await callTool(
                    { method: 'tools/call', params: { name: 'other_tool', arguments: {} } },
                    {}
                )) as { isError?: boolean; structuredContent?: Record<string, unknown> }
                expect(thrownOut.isError).toBe(true)
                expect(thrownOut.structuredContent?.['code']).toBe('VALIDATION_ERROR')
                expect(thrownOut.structuredContent?.['error']).toBe('synthetic handler ValidationError')
            }
        } finally {
            cfgMgr.close()
        }
    })
})
