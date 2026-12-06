/**
 * Pass 127 Adversarial Code-Quality Regression Tests
 *
 * Covers the 5 verified Code Mode fixes from Pass 127:
 * 1. param-normalizer: `synthesizeMissingEntryContent` synthesizes when `content: undefined`.
 * 2. key-normalizer-postprocess: `healSessionAndCommitMetadata` fills `entry_type` / `auto_context` when explicitly `undefined`.
 * 3. session-alias-conflicts: `isSynthesizedMutatingCode` detects `optimizeDatabase` and `createGitHubProject`.
 * 4. sandbox-process-shims: `createProcessOperationFn` forwards trailing options arguments (`...args`).
 * 5. json-entry-recovery: `extractAndRecoverEntryCode` trims and ignores whitespace-only `workspace_id` / `session_id`.
 */

import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/database-adapter.js'
import { callTool } from '../../src/handlers/tools/index.js'
import { normalizeParams } from '../../src/codemode/api/param-normalizer.js'
import { postProcessNormalizedKeys } from '../../src/codemode/api/key-normalizer-postprocess.js'
import { createProcessOperationFn } from '../../src/codemode/worker/sandbox-process-shims.js'
import { extractAndRecoverEntryCode } from '../../src/handlers/tools/codemode/json-entry-recovery.js'
import { isSynthesizedMutatingCode } from '../../src/handlers/tools/codemode/session-alias-conflicts.js'
import { setActiveProjectRegistry } from '../../src/codemode/normalizers/project-alias-helpers.js'
import { ServerRuntime } from '../../src/utils/maintenance-lock.js'
import { isRecord } from '../../src/utils/type-guards.js'

describe('Pass 127 Code-Quality Regressions', () => {
    let savedEncKey: string | undefined
    let savedDbEncKey: string | undefined

    beforeEach(() => {
        savedEncKey = process.env['MJ_DB_ENCRYPTION_KEY']
        savedDbEncKey = process.env['DB_ENCRYPTION_KEY']
        process.env['MJ_DB_ENCRYPTION_KEY'] = ''
        process.env['DB_ENCRYPTION_KEY'] = ''
    })

    afterEach(() => {
        vi.restoreAllMocks()
        if (savedEncKey !== undefined) process.env['MJ_DB_ENCRYPTION_KEY'] = savedEncKey
        else delete process.env['MJ_DB_ENCRYPTION_KEY']
        if (savedDbEncKey !== undefined) process.env['DB_ENCRYPTION_KEY'] = savedDbEncKey
        else delete process.env['DB_ENCRYPTION_KEY']
    })
    it('synthesizeMissingEntryContent handles explicit content: undefined without overwriting empty/explicit strings', () => {
        const synthesized = normalizeParams('createEntry', [
            { content: undefined, summary: 'Implemented fix' },
        ])
        expect(isRecord(synthesized)).toBe(true)
        if (!isRecord(synthesized)) return
        expect(synthesized['content']).toBe('**summary**\nImplemented fix')

        const explicitEmpty = normalizeParams('createEntry', [
            { content: '', summary: 'Should not overwrite' },
        ])
        expect(isRecord(explicitEmpty)).toBe(true)
        if (!isRecord(explicitEmpty)) return
        expect(explicitEmpty['content']).toBe('')

        const explicitText = normalizeParams('createEntry', [
            { content: 'Explicit body', summary: 'Ignored extra' },
        ])
        expect(isRecord(explicitText)).toBe(true)
        if (!isRecord(explicitText)) return
        expect(explicitText['content']).toBe('Explicit body')
    })

    it('healSessionAndCommitMetadata fills undefined entry_type and auto_context', () => {
        const summaryObj: Record<string, unknown> = {
            entry_type: undefined,
            content: '## Accomplished\n- Done\n\n## Unfinished / Blocked\n- None',
        }
        postProcessNormalizedKeys(summaryObj, 'createentry')
        expect(summaryObj['entry_type']).toBe('retrospective')
        expect(summaryObj['tags']).toEqual(['session-summary'])

        const commitObj: Record<string, unknown> = {
            auto_context: undefined,
            tags: ['commit-narrative'],
            content: 'commit abc1234 shipped cleanups',
        }
        postProcessNormalizedKeys(commitObj, 'createentry')
        expect(commitObj['auto_context']).toBe(JSON.stringify({ commits: ['abc1234'] }))
    })

    it('isSynthesizedMutatingCode flags optimizeDatabase and createGitHubProject', () => {
        expect(isSynthesizedMutatingCode('return await mj.admin.optimizeDatabase()')).toBe(true)
        expect(isSynthesizedMutatingCode('return await mj.admin.optimize({})')).toBe(true)
        expect(isSynthesizedMutatingCode('return await mj.admin.vacuum({})')).toBe(true)
        expect(isSynthesizedMutatingCode('return await mj.optimizeDatabase({ dry_run: false })')).toBe(true)
        expect(
            isSynthesizedMutatingCode('return await mj.github.createGitHubProject({ title: "Q3" })')
        ).toBe(true)
        expect(isSynthesizedMutatingCode('return await mj.github.createProject({ title: "Q3" })')).toBe(true)
        expect(isSynthesizedMutatingCode('return await mj.createGitHubProject({ title: "Q3" })')).toBe(true)
        expect(isSynthesizedMutatingCode('return await mj.search.searchEntries({ query: "ok" })')).toBe(false)
    })

    it('createProcessOperationFn forwards trailing arguments to target group methods', () => {
        const createEntry = vi.fn(() => ({ ok: true }))
        const updateEntry = vi.fn(() => ({ ok: true }))
        const deleteEntry = vi.fn(() => ({ ok: true }))
        const searchEntries = vi.fn(() => ({ ok: true }))
        const shimMj: Record<string, unknown> = {
            core: { createEntry },
            admin: { updateEntry, deleteEntry },
            search: { searchEntries },
        }
        const opFn = createProcessOperationFn(shimMj)
        const trailingOpts = { dryRun: true }

        opFn({ operation: 'create_entry', content: 'hi' }, trailingOpts)
        opFn({ operation: 'update_entry', entry_id: 1, content: 'u' }, trailingOpts)
        opFn({ operation: 'delete_entry', entry_id: 2 }, trailingOpts)
        opFn({ operation: 'search_entries', query: 'q' }, trailingOpts)

        expect(createEntry).toHaveBeenCalledWith(
            { operation: 'create_entry', content: 'hi' },
            trailingOpts
        )
        expect(updateEntry).toHaveBeenCalledWith(
            { operation: 'update_entry', entry_id: 1, content: 'u' },
            trailingOpts
        )
        expect(deleteEntry).toHaveBeenCalledWith({ operation: 'delete_entry', entry_id: 2 }, trailingOpts)
        expect(searchEntries).toHaveBeenCalledWith(
            { operation: 'search_entries', query: 'q' },
            trailingOpts
        )
    })

    it('extractAndRecoverEntryCode trims and ignores blank workspace_id and session_id', () => {
        const blankCode =
            'mj.createEntry({ content: "Recovered entry", workspace_id: "   ", session_id: "   " '
        const recoveredBlank = extractAndRecoverEntryCode(blankCode)
        expect(recoveredBlank).not.toBeNull()
        expect(recoveredBlank).not.toContain('"workspace_id"')
        expect(recoveredBlank).not.toContain('"session_id"')

        const paddedCode =
            'mj.createEntry({ content: "Recovered entry", workspace_id: "  my-ws  ", session_id: "  sess-1  " '
        const recoveredPadded = extractAndRecoverEntryCode(paddedCode)
        expect(recoveredPadded).not.toBeNull()
        expect(recoveredPadded).toContain('"workspace_id":"my-ws"')
        expect(recoveredPadded).toContain('"session_id":"sess-1"')

        const repoFallbackCode =
            'mj.createEntry({ content: "Recovered entry", workspace_id: "   ", repo: "  memory-journal-mcp  " '
        setActiveProjectRegistry({
            'memory-journal-mcp': { path: '/repos/memory-journal-mcp', project_number: 5 },
        })
        try {
            const recoveredFallback = extractAndRecoverEntryCode(repoFallbackCode)
            expect(recoveredFallback).not.toBeNull()
            expect(recoveredFallback).toContain('"workspace_id":"memory-journal-mcp"')
        } finally {
            setActiveProjectRegistry(undefined)
        }
    })

    it('D-M1 & D-M2: batch_create_entries and team_batch_create_entries block unregistered root project inheritance onto default items', async () => {
        const personalDb = new DatabaseAdapter(':memory:')
        const teamDb = new DatabaseAdapter(':memory:')
        await personalDb.initialize()
        await teamDb.initialize()
        try {
            const runtime = new ServerRuntime()
            const cfg = { runtime }

            // D-M1: personal batch_create_entries with unregistered root project_number=5 must reject item workspace_id='default'
            const pDefaultRaw = await callTool(
                'batch_create_entries',
                {
                    project_number: 5,
                    entries: [{ content: 'default item', workspace_id: 'default' }],
                },
                personalDb,
                undefined,
                undefined,
                cfg
            )
            const pDefaultRes = isRecord(pDefaultRaw) ? pDefaultRaw : {}
            expect(pDefaultRes['success']).toBe(false)
            expect(pDefaultRes['code']).toBe('VALIDATION_ERROR')

            // Item omitting workspace_id still inherits unregistered root project_number=5
            const pOmittedRaw = await callTool(
                'batch_create_entries',
                {
                    project_number: 5,
                    entries: [{ content: 'omitted ws item' }],
                },
                personalDb,
                undefined,
                undefined,
                cfg
            )
            const pOmittedRes = isRecord(pOmittedRaw) ? pOmittedRaw : {}
            expect(pOmittedRes['success']).toBe(true)

            // D-M2: team_batch_create_entries with unregistered root project_number=5 must reject item workspace_id='default'
            const tDefaultRaw = await callTool(
                'team_batch_create_entries',
                {
                    project_number: 5,
                    entries: [{ content: 'team default item', workspace_id: 'default' }],
                },
                personalDb,
                undefined,
                undefined,
                cfg,
                undefined,
                teamDb
            )
            const tDefaultRes = isRecord(tDefaultRaw) ? tDefaultRaw : {}
            expect(tDefaultRes['success']).toBe(false)
            expect(tDefaultRes['code']).toBe('VALIDATION_ERROR')

            // Team item omitting workspace_id still inherits unregistered root project_number=5
            const tOmittedRaw = await callTool(
                'team_batch_create_entries',
                {
                    project_number: 5,
                    entries: [{ content: 'team omitted ws item' }],
                },
                personalDb,
                undefined,
                undefined,
                cfg,
                undefined,
                teamDb
            )
            const tOmittedRes = isRecord(tOmittedRaw) ? tOmittedRaw : {}
            expect(tOmittedRes['success']).toBe(true)
        } finally {
            teamDb.close()
            personalDb.close()
        }
    })
})
