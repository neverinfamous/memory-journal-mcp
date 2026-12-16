import { describe, it, expect, vi, afterEach } from 'vitest'
import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server'
import { getAuditResourceDef } from '../../src/audit/audit-resource.js'
import { ServerRuntime } from '../../src/utils/maintenance-lock.js'
import { mapResourceReadError } from '../../src/server/mcp-server/tool-registration/resource-read-errors.js'
import { ResourceNotFoundError, ValidationError } from '../../src/types/errors.js'
import {
    TeamGetEntryByIdSchema,
    TeamGetEntryByIdSchemaMcp,
} from '../../src/handlers/tools/team/schemas/core-search-schemas.js'
import {
    extractAndRecoverRecordCode,
    extractAndRecoverEntryCode,
} from '../../src/handlers/tools/codemode/json-entry-recovery.js'
import { buildGraphNeighborhoodMarkdown } from '../../src/handlers/resources/graph-neighborhood.js'
import { NativeConnectionManager } from '../../src/database/sqlite-adapter/native-connection.js'
import { BackupManager } from '../../src/database/sqlite-adapter/backup.js'
import {
    getRecentEntries,
    getEntriesPage,
    searchByDateRange,
} from '../../src/database/sqlite-adapter/entries/search/date-and-pagination.js'
import { searchEntries } from '../../src/database/sqlite-adapter/entries/search/fts-and-hybrid.js'
import { resolveEmbeddingCacheDir } from '../../src/vector/vector-search-manager/model-cache.js'
import { resolveOptionalNestedBooleanFlag } from '../../src/codemode/worker/nested-exec-flags.js'
import { validateRpcOverrideBounds } from '../../src/handlers/tools/codemode/dispatch-rpc-bounds.js'
import { handlePrompt, handleGetPrompt } from '../../src/handlers/tools/core/dummy-healing/mcp-prompt-fallbacks.js'
import { buildUpdateEntryPromptText } from '../../src/handlers/prompts/workflow-prompt-builders.js'
import * as promptsIndex from '../../src/handlers/prompts/index.js'
import { setCorsHeaders } from '../../src/transports/http/security.js'
import { uniqueWorkspaceForProject } from '../../src/utils/workspace-registry-match.js'

afterEach(() => {
    vi.restoreAllMocks()
})

describe('Pass 159 Code-Quality Audit Fixes', () => {
    it('M1: validates memory://audit query params even when AuditLogger is unconfigured', async () => {
        const def = getAuditResourceDef(() => null)
        const runtime = new ServerRuntime()
        await expect(
            def.handler('memory://audit?unknown=1', { runtime } as never)
        ).rejects.toSatisfy(
            (e: unknown) => e instanceof ProtocolError && e.code === ProtocolErrorCode.InvalidParams
        )
        await expect(
            def.handler('memory://audit?project_number=abc', { runtime } as never)
        ).rejects.toThrow(ValidationError)

        const ok = await def.handler('memory://audit?workspace_id=default', { runtime } as never)
        expect(String(ok.data)).toContain('audit: not configured')
    })

    it('M2: mapResourceReadError sanitizes ResourceNotFoundError and internal errors', () => {
        const secret = 'ghp_123456789012345678901234567890123456'
        expect(() =>
            mapResourceReadError(new ResourceNotFoundError('Resource', `memory://missing?token=${secret}`))
        ).toThrowError(ProtocolError)
        try {
            mapResourceReadError(new ResourceNotFoundError('Resource', `memory://missing?token=${secret}`))
        } catch (err) {
            expect(err).toBeInstanceOf(ProtocolError)
            expect((err as ProtocolError).code).toBe(ProtocolErrorCode.ResourceNotFound)
            expect((err as ProtocolError).message).not.toContain(secret)
        }
        try {
            mapResourceReadError(new Error(`boom ${secret}`))
        } catch (err) {
            expect(err).toBeInstanceOf(ProtocolError)
            expect((err as ProtocolError).code).toBe(ProtocolErrorCode.InternalError)
            expect((err as ProtocolError).message).not.toContain(secret)
        }
    })

    it('M3: TeamGetEntryByIdSchema accepts optional session_id for silent team fallback parity', () => {
        const parsed = TeamGetEntryByIdSchema.safeParse({ entry_id: 42, session_id: 's1' })
        expect(parsed.success).toBe(true)
        expect(TeamGetEntryByIdSchemaMcp.out.shape.session_id.description).toBeTruthy()
    })

    it('M4: Code Mode JSON and fuzzy entry recovery preserve auto_index / autoIndex', () => {
        const structured = extractAndRecoverRecordCode({
            operation: 'update_entry',
            entry_id: 5,
            tags: ['a'],
            auto_index: false,
        })
        expect(structured).toContain('"auto_index":false')

        const fuzzy = extractAndRecoverEntryCode(
            'mj.core.updateEntry({ entry_id: 5, content: "updated body", autoIndex: false })'
        )
        expect(fuzzy).toContain('"auto_index":false')
    })

    it('M5: buildGraphNeighborhoodMarkdown validates query params before unresolvedRepo early return', () => {
        const runtime = new ServerRuntime()
        expect(() =>
            buildGraphNeighborhoodMarkdown(
                'memory://graph/unregistered-repo?unknown=1',
                { db: undefined, runtime } as never,
                'unregistered-repo'
            )
        ).toThrowError(ProtocolError)
    })

    it('L2: pagination uses limit+1 lookahead so exact-multiple pages omit nextCursor', async () => {
        const mgr = new NativeConnectionManager(':memory:')
        await mgr.initialize()
        const db = mgr.getNativeDb()
        try {
            const stmt = db.prepare(
                `INSERT INTO memory_journal (entry_type, content, timestamp, workspace_id) VALUES (?, ?, ?, ?)`
            )
            stmt.run('technical_note', 'Page alpha', '2026-12-01T00:00:01.000Z', 'ws-a')
            stmt.run('technical_note', 'Page beta', '2026-12-01T00:00:02.000Z', 'ws-a')

            const tagsMgr = { batchGetTagsForEntries: () => new Map<number, string[]>() } as never
            const ctx = { db, tagsMgr, getEntryById: () => null } as never

            const recentExact = getRecentEntries(ctx, 2, 'timestamp', undefined, false, 'ws-a')
            expect(recentExact.entries).toHaveLength(2)
            expect(recentExact.nextCursor).toBeUndefined()

            const recentMore = getRecentEntries(ctx, 1, 'timestamp', undefined, false, 'ws-a')
            expect(recentMore.entries).toHaveLength(1)
            expect(recentMore.nextCursor).toBeDefined()

            const pageExact = getEntriesPage(ctx, 0, 2, 'desc', 'ws-a')
            expect(pageExact.nextCursor).toBeUndefined()

            const rangeExact = searchByDateRange(ctx, '2026-12-01', '2026-12-02', { limit: 2, workspaceId: 'ws-a' })
            expect(rangeExact.nextCursor).toBeUndefined()

            const searchExact = searchEntries(ctx, '', { limit: 2, workspaceId: 'ws-a', skipImportanceAttachment: true })
            expect(searchExact.nextCursor).toBeUndefined()
        } finally {
            mgr.close()
        }
    })

    it('L3: BackupManager rejects file::memory: URIs alongside :memory:', async () => {
        const backupMgr = new BackupManager({
            getDbPath: () => 'file::memory:?cache=shared',
            getBackupsDir: () => '.',
        } as never)
        expect(backupMgr.listBackups()).toEqual([])
        await expect(backupMgr.exportToFile()).rejects.toThrow(/in-memory/)
        expect(() => backupMgr.deleteOldBackups(1)).toThrow(ValidationError)
        await expect(backupMgr.validateRestoreTarget('a.db')).rejects.toThrow(ValidationError)
        await expect(backupMgr.restoreFromFile('a.db')).rejects.toThrow(ValidationError)
    })

    it('L4: resolveEmbeddingCacheDir ignores whitespace-only EMBEDDING_CACHE_DIR', () => {
        const prev = process.env['EMBEDDING_CACHE_DIR']
        process.env['EMBEDDING_CACHE_DIR'] = '   '
        try {
            expect(resolveEmbeddingCacheDir('/tmp/journal.db')).not.toBe('   ')
        } finally {
            if (prev === undefined) delete process.env['EMBEDDING_CACHE_DIR']
            else process.env['EMBEDDING_CACHE_DIR'] = prev
        }
    })

    it('L5: resolveOptionalNestedBooleanFlag rejects non-boolean and conflicting auto_version', () => {
        expect(resolveOptionalNestedBooleanFlag({ auto_version: 'false' }, 'autoversion', 'conflict')).toEqual({
            error: "Invalid value for 'auto_version': must be a boolean.",
        })
        expect(
            resolveOptionalNestedBooleanFlag({ auto_version: true, autoVersion: false }, 'autoversion', 'conflict')
        ).toEqual({ error: 'conflict' })
        expect(resolveOptionalNestedBooleanFlag({ autoVersion: false }, 'autoversion', 'conflict')).toEqual({
            value: false,
        })
    })

    it('L6: validateRpcOverrideBounds fails closed on NaN/Infinity project_number', () => {
        const res = validateRpcOverrideBounds(
            { name: 'create_entry' } as never,
            { project_number: Number.NaN },
            { workspaceId: 'memory-journal-mcp', projectNumber: 5 },
            { 'memory-journal-mcp': { project_number: 5, path: process.cwd() } }
        )
        expect(res).toMatchObject({ success: false, code: 'VALIDATION_ERROR' })
    })

    it('L7: mcp-prompt-fallbacks uses null-prototype stringArgs', async () => {
        const captured: Record<string, string>[] = []
        vi.spyOn(promptsIndex, 'getPrompt').mockImplementation((_name, args) => {
            if (args) captured.push(args)
            return Promise.resolve({ messages: [] })
        })
        await handlePrompt({ target: 'repo' }, 'load_briefing', { db: {} } as never)
        await handleGetPrompt({ name: 'load-briefing', arguments: { target: 'repo' } }, 'get_prompt', { db: {} } as never)
        expect(captured).toHaveLength(2)
        expect(Object.getPrototypeOf(captured[0])).toBeNull()
        expect(Object.getPrototypeOf(captured[1])).toBeNull()
    })

    it('L8: update-team-entry workflow prompt references mj.team.teamGetEntryById', () => {
        const text = buildUpdateEntryPromptText({
            target: 'team',
            entryContext: 'entry',
            registryHint: '',
            updateApiCall: 'mj.team.teamUpdateEntry',
            attributionArgs: '',
            cliFlags: '',
        })
        expect(text).toContain('mj.team.teamGetEntryById')
        expect(text).not.toContain('mj.core.getEntryById')
    })

    it('P3-A/B: trims authToken in CORS check, skips WeakMap cache on mutable registries, and rejects non-positive limits', () => {
        const headers: Record<string, string> = {}
        const res = { setHeader: (k: string, v: string) => { headers[k] = v } } as never
        const req = { headers: { origin: 'http://evil.example' } } as never
        const allowed = setCorsHeaders(req, res, { host: '127.0.0.1', authToken: '   ', corsOrigins: ['*'] })
        expect(allowed).toBe(false)

        const mutableReg: Record<string, { project_number: number; path: string }> = {
            alpha: { project_number: 1, path: '/tmp/a' },
        }
        expect(uniqueWorkspaceForProject(1, mutableReg)).toBe('alpha')
        mutableReg['alpha'] = { project_number: 99, path: '/tmp/a' }
        expect(uniqueWorkspaceForProject(1, mutableReg)).toBeUndefined()
        expect(uniqueWorkspaceForProject(99, mutableReg)).toBe('alpha')

        const fakeCtx = { db: {}, tagsMgr: {} } as never
        expect(getRecentEntries(fakeCtx, -1)).toEqual({ entries: [] })
        expect(getRecentEntries(fakeCtx, 10, 'timestamp', undefined, false, 'default', 0)).toEqual({ entries: [] })
        expect(getEntriesPage(fakeCtx, -1, 10)).toEqual({ entries: [] })
        expect(getEntriesPage(fakeCtx, 0, 0)).toEqual({ entries: [] })
        expect(searchByDateRange(fakeCtx, '2026-01-01', '2026-01-02', { limit: -1 })).toEqual({ entries: [] })
        expect(searchByDateRange(fakeCtx, '2026-01-01', '2026-01-02', { projectNumber: 0 })).toEqual({ entries: [] })
        expect(searchEntries(fakeCtx, '', { limit: 0 })).toEqual({ entries: [] })
        expect(searchEntries(fakeCtx, '', { offset: 1.5 })).toEqual({ entries: [] })
    })
})
