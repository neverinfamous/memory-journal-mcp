/**
 * Targeted regression tests for fresh full-repo code-quality audit fixes.
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as crypto from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'
import { searchAuditFileBackward } from '../../src/audit/audit-file-helpers.js'
import type { AuditEntry } from '../../src/audit/types.js'
import { TagsManager } from '../../src/database/sqlite-adapter/tags.js'
import type { NativeConnectionManager } from '../../src/database/sqlite-adapter/native-connection.js'
import { createGetProjectFn } from '../../src/codemode/api/types.js'
import { applyEntryAndSearchInterceptions } from '../../src/codemode/normalizers/entry-and-search-interceptions.js'
import { applyGenericInterceptions } from '../../src/codemode/normalizers/generic-interceptions.js'
import {
    resolveCreateEntryProjectContext,
    setActiveProjectRegistry,
} from '../../src/codemode/normalizers/project-alias-helpers.js'
import { rewriteModuleImportsAndExports } from '../../src/handlers/tools/codemode/code-healer-module-rewrites.js'
import {
    maskNestedPropBlocks,
    stripNestedPropBlocks,
} from '../../src/handlers/tools/codemode/json-entry-field-scanner.js'
import { getCoreTools } from '../../src/handlers/tools/admin/core-tools.js'
import { getCloseGitHubIssueTool } from '../../src/handlers/tools/github/close-issue-tool.js'
import { getCreateGitHubIssueTool } from '../../src/handlers/tools/github/create-issue-tool.js'
import { ValidationError } from '../../src/types/errors.js'
import type { ToolContext } from '../../src/types/index.js'

describe('Fresh code-quality audit regressions', () => {
    it('A1: searchAuditFileBackward skips >1 MiB newline-less line once and preserves preceding valid entry', async () => {
        const tmpDir = path.join(os.tmpdir(), `mj-audit-test-${crypto.randomUUID()}`)
        fs.mkdirSync(tmpDir, { recursive: true })
        const logFile = path.join(tmpDir, 'audit.jsonl')
        try {
            const validEntry1 = JSON.stringify({
                timestamp: '2026-12-30T00:00:00.000Z',
                tool: 'create_entry',
                scope: 'write',
                success: true,
                durationMs: 5,
            })
            const validEntry2 = JSON.stringify({
                timestamp: '2026-12-30T00:00:01.000Z',
                tool: 'update_entry',
                scope: 'write',
                success: true,
                durationMs: 7,
            })
            const oversizedLine = 'x'.repeat(2_200_000)
            fs.writeFileSync(logFile, `${validEntry1}\n${validEntry2}\n${oversizedLine}\n`, 'utf-8')
            const results: AuditEntry[] = []
            const res = await searchAuditFileBackward(logFile, {}, 10, results)
            expect(res.skippedLines).toBe(1)
            expect(results).toHaveLength(2)
            expect(results.map((r) => r.tool)).toEqual(['update_entry', 'create_entry'])
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true })
        }
    })

    it('B4: mergeTags orphan cleanup decrements tags.usage_count', () => {
        const db = new Database(':memory:')
        try {
            db.exec(`
                CREATE TABLE memory_journal (
                    id INTEGER PRIMARY KEY,
                    workspace_id TEXT,
                    project_number INTEGER,
                    deleted_at TEXT
                );
                CREATE TABLE tags (
                    id INTEGER PRIMARY KEY,
                    name TEXT UNIQUE,
                    usage_count INTEGER NOT NULL DEFAULT 0
                );
                CREATE TABLE entry_tags (
                    entry_id INTEGER,
                    tag_id INTEGER,
                    PRIMARY KEY (entry_id, tag_id)
                );
                INSERT INTO memory_journal (id, workspace_id, project_number) VALUES (1, 'ws', 1), (2, 'other-ws', 2);
                INSERT INTO tags (id, name, usage_count) VALUES (1, 'old-tag', 3), (2, 'new-tag', 2);
                INSERT INTO entry_tags (entry_id, tag_id) VALUES (1, 1), (2, 1), (999, 1), (998, 2);
            `)
            const ctxStub = { getNativeDb: () => db, scheduleSave: vi.fn() } as unknown as NativeConnectionManager
            const mgr = new TagsManager(ctxStub)
            mgr.mergeTags('old-tag', 'new-tag', 'ws')
            const oldTag = db.prepare<[], { usage_count: number }>('SELECT usage_count FROM tags WHERE name = ?').get('old-tag')
            const newTag = db.prepare<[], { usage_count: number }>('SELECT usage_count FROM tags WHERE name = ?').get('new-tag')
            const orphans = db.prepare<[], { cnt: number }>('SELECT COUNT(*) AS cnt FROM entry_tags WHERE entry_id IN (998, 999)').get()
            expect(oldTag?.usage_count).toBe(1)
            expect(newTag?.usage_count).toBe(2)
            expect(orphans?.cnt).toBe(0)
        } finally {
            db.close()
        }
    })

    it('C1: createGetProjectFn surfaces REGISTRY_UNAVAILABLE instead of Project not found', async () => {
        const getProject = createGetProjectFn(async () => ({
            success: false,
            error: 'Config unreadable',
            code: 'REGISTRY_UNAVAILABLE',
        }))
        await expect(getProject('my-repo')).rejects.toThrow(/REGISTRY_UNAVAILABLE/)
    })

    it('C1: checkTwoArgIdConflict sanitizes control characters in conflicting string entry_id', () => {
        const res = applyEntryAndSearchInterceptions('update_entry', [12, { entry_id: 'bad\x00id', content: 'hi' }])
        expect(res).toBeDefined()
        if (res !== undefined && 'error' in res) {
            expect(String(res.error['error'])).not.toContain('\x00')
            expect(String(res.error['error'])).toContain('conflicting entry_id')
        } else {
            expect.unreachable('Expected validation error for conflicting entry_id')
        }
    })

    it('C2: mergePositionalStringAndOptions preserves conflicting positional_workspace_id', () => {
        const res = applyGenericInterceptions('custom_workspace_op', [
            'repo-a',
            { workspace_id: 'repo-b', title: 'T', content: 'C' },
        ])
        expect(res).toBeDefined()
        if (res !== undefined && 'args' in res) {
            const arg = res.args[0] as Record<string, unknown>
            expect(arg['workspace_id']).toBe('repo-b')
            expect(arg['positional_workspace_id']).toBe('repo-a')
        } else {
            expect.unreachable('Expected args array with preserved conflict key')
        }
    })

    it('C2: resolveCreateEntryProjectContext throws ValidationError on conflicting project name alias', () => {
        setActiveProjectRegistry({
            'repo-a': { project_number: 1, path: '/tmp/a' },
            'repo-b': { project_number: 2, path: '/tmp/b' },
        })
        try {
            const obj: Record<string, unknown> = { workspace_id: 'repo-a', project_number: 'repo-b' }
            expect(() => resolveCreateEntryProjectContext(obj)).toThrow(ValidationError)
        } finally {
            setActiveProjectRegistry(undefined)
        }
    })

    it('C3: rewriteModuleImportsAndExports requires leading word boundary on export default', () => {
        const src = 'const foo_export = 1; export default 42'
        expect(rewriteModuleImportsAndExports(src)).toBe('const foo_export = 1; 42')
        const untouched = 'const x = foo_export default'
        expect(rewriteModuleImportsAndExports(untouched)).toBe(untouched)
    })

    it('C4: maskNestedPropBlocks and stripNestedPropBlocks ignore quoted string literals', () => {
        const src = `{ content: "example auto_context: { a: 1 } and tags: [1, 2]", tags: ["real"] }`
        expect(maskNestedPropBlocks(src)).toContain('auto_context: { a: 1 } and tags: [1, 2]')
        expect(stripNestedPropBlocks(src)).toContain('auto_context: { a: 1 } and tags: [1, 2]')
        expect(stripNestedPropBlocks(src)).toContain(', [] }')
    })

    it('D4: delete_entry checks project ownership before expected_version to avoid version disclosure', async () => {
        const db = {
            getEntryByIdIncludeDeleted: vi.fn(() => ({
                id: 42,
                workspaceId: 'ws-a',
                projectNumber: 5,
                version: 3,
                content: 'secret',
            })),
            deleteEntry: vi.fn(() => true),
        }
        const ctx = { db, config: {} } as unknown as ToolContext
        const deleteTool = getCoreTools(ctx).find((t) => t.name === 'delete_entry')
        expect(deleteTool).toBeDefined()
        const result = (await deleteTool!.handler(
            { entry_id: 42, workspace_id: 'ws-a', project_number: 99, expected_version: 1 },
            ctx
        )) as Record<string, unknown>
        expect(result['success']).toBe(false)
        expect(result['code']).toBe('RESOURCE_NOT_FOUND')
        expect(String(result['error'])).not.toContain('version')
        expect(db.deleteEntry).not.toHaveBeenCalled()
    })

    it('D6: close_github_issue_with_entry and create_github_issue_with_entry preserve original GitHub error on rollback failure', async () => {
        const ghErr = new Error('GitHub API 503')
        const baseDb = {
            createEntry: vi.fn(() => ({ id: 77, content: 'outbox', workspaceId: 'ws-a', projectNumber: 1 })),
            deleteEntry: vi.fn(() => {
                throw new Error('SQLITE_BUSY')
            }),
            updateEntry: vi.fn(),
        }
        const closeCtx = {
            db: baseDb,
            github: {
                isApiAvailable: vi.fn(() => true),
                getRepoInfo: vi.fn(() => ({ owner: 'acme', repo: 'app' })),
                getIssue: vi.fn(async () => ({
                    number: 1,
                    title: 'Open issue',
                    state: 'open',
                    url: 'https://github.com/acme/app/issues/1',
                })),
                closeIssue: vi.fn(async () => {
                    throw ghErr
                }),
            },
            config: {},
        } as unknown as ToolContext
        const closeTool = getCloseGitHubIssueTool(closeCtx)
        const closeRes = (await closeTool.handler(
            { issue_number: 1, owner: 'acme', repo: 'app', workspace_id: 'ws-a' },
            closeCtx
        )) as Record<string, unknown>
        expect(closeRes['success']).toBe(false)
        expect(String(closeRes['error'])).toContain('GitHub API 503')

        const createCtx = {
            db: baseDb,
            github: {
                isApiAvailable: vi.fn(() => true),
                getRepoInfo: vi.fn(() => ({ owner: 'acme', repo: 'app' })),
                createIssue: vi.fn(async () => {
                    throw ghErr
                }),
            },
            config: {},
        } as unknown as ToolContext
        const createTool = getCreateGitHubIssueTool(createCtx)
        const createRes = (await createTool.handler(
            { title: 'Bug', body: 'Desc', owner: 'acme', repo: 'app', workspace_id: 'ws-a' },
            createCtx
        )) as Record<string, unknown>
        expect(createRes['success']).toBe(false)
        expect(String(createRes['error'])).toContain('GitHub API 503')
        expect(baseDb.deleteEntry).toHaveBeenCalledTimes(2)
        expect(baseDb.deleteEntry).toHaveBeenCalledWith(77, false, 'ws-a')
    })
})
