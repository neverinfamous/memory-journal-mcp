/**
 * Regression tests for the fresh full-repo adversarial code-quality audit.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import Database from 'better-sqlite3'
import { describe, expect, it, vi, afterEach } from 'vitest'
import { cleanSdkMetadataKeys } from '../../src/codemode/normalizers/sdk-metadata-cleaner.js'
import { rewriteModuleImportsAndExports } from '../../src/handlers/tools/codemode/code-healer-module-rewrites.js'
import { healCodeModeScript } from '../../src/handlers/tools/codemode/code-healer.js'
import { collectNestedContainerRecords } from '../../src/handlers/tools/codemode/dispatch-rpc-bounds-helpers.js'
import { TagsManager } from '../../src/database/sqlite-adapter/tags.js'
import { matchesScopePaths } from '../../src/handlers/tools/audit-trust-ancestry-index.js'
import { normalizeDispatchParams } from '../../src/handlers/tools/codemode/dispatch-scope.js'
import { normalizeBatchDispatchItems } from '../../src/handlers/tools/codemode/dispatch-batch-scope.js'
import { collectExternalMarkdownFiles } from '../../src/cli/commands/io-external-helpers.js'
import { resolveActiveBriefingConfig } from '../../src/server/mcp-server/tool-registration/register-tools-helpers.js'
import { DEFAULT_BRIEFING_CONFIG } from '../../src/handlers/resources/shared.js'
import type { ToolContext, ToolDefinition } from '../../src/types/index.js'
import { z } from 'zod'
import { enrichEntryRecord } from '../../src/codemode/api/cross-group-aliases.js'
import { resolveUpdateScope } from '../../src/handlers/tools/admin/update-scope-helpers.js'

afterEach(() => {
    vi.useRealTimers()
})

describe('code-quality audit regressions', () => {
    it('L2: TagsManager.batchGetTagsForEntries deduplicates IDs across buckets and skips invalid IDs', () => {
        const db = new Database(':memory:')
        try {
            db.exec(`
                CREATE TABLE tags (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, usage_count INTEGER NOT NULL DEFAULT 0);
                CREATE TABLE entry_tags (entry_id INTEGER NOT NULL, tag_id INTEGER NOT NULL);
                INSERT INTO tags (id, name, usage_count) VALUES (1, 'alpha', 1);
                INSERT INTO entry_tags (entry_id, tag_id) VALUES (7, 1);
            `)
            const mgr = new TagsManager({ getNativeDb: () => db } as unknown as ConstructorParameters<typeof TagsManager>[0])
            const ids = [0, -1, 1.5, Number.NaN, 7, ...Array.from({ length: 520 }, (_, i) => i + 100), 7]
            const map = mgr.batchGetTagsForEntries(ids)
            expect(map.get(7)).toEqual(['alpha'])
            expect(map.size).toBe(1)
        } finally {
            db.close()
        }
    })

    it('L3: enrichEntryRecord respects activeReg without falling back to disk config when registryProvider returns undefined', () => {
        const rec: Record<string, unknown> = { workspace_id: 'memory-journal-mcp', content: 'test' }
        enrichEntryRecord(rec, () => undefined, undefined, undefined, null)
        expect(rec['project_number']).toBeUndefined()
    })

    it('L5: cleanSdkMetadataKeys preserves __constructor and __prototype keys for strict rejection', () => {
        const obj: Record<string, unknown> = {
            content: 'x',
            __constructor: 'evil',
            __prototype: 'evil',
            _prototype: 'evil',
        }
        cleanSdkMetadataKeys(obj)
        expect(obj['__constructor']).toBe('evil')
        expect(obj['__prototype']).toBe('evil')
        expect(obj['_prototype']).toBe('evil')
    })

    it('L6: rewriteModuleImportsAndExports preserves local tools bindings in params, arrows, and array destructuring', () => {
        const cases = [
            'const fn = (a, tools) => tools.length; return fn(1, [2]);',
            'return items.map(tools => tools.name);',
            'const [tools] = pair; return tools.length;',
        ]
        for (const src of cases) {
            expect(rewriteModuleImportsAndExports(src)).toBe(src)
        }
    })

    it('L7: code-healer heals single- and double-quoted mj_create_entry calls', () => {
        const singleQuoted = "mj_create_entry('hello 'world'')"
        const doubleQuoted = 'mj_create_entry("hello "world"")'
        expect(healCodeModeScript(singleQuoted)).toContain("hello \\'world\\'")
        expect(healCodeModeScript(doubleQuoted)).toContain('hello \\"world\\"')
    })

    it('L8: collectExternalMarkdownFiles accepts valid filenames starting with ..', async () => {
        const dir = path.join(os.tmpdir(), `mj-cq-l8-${crypto.randomUUID()}`)
        fs.mkdirSync(dir, { recursive: true })
        try {
            fs.writeFileSync(path.join(dir, '...thoughts.md'), '# Thoughts\nHello', 'utf8')
            const res = await collectExternalMarkdownFiles(dir, 'obsidian', 10)
            expect(res.errors).toEqual([])
            expect(res.parsedFiles.length).toBe(1)
        } finally {
            fs.rmSync(dir, { recursive: true, force: true })
        }
    })

    it('H1: batch dispatch does not bleed session workspace_id onto parent-overridden batch items', () => {
        const reg = {
            'session-ws': { path: '/tmp/session-ws', project_number: 1 },
            'other-ws': { path: '/tmp/other-ws', project_number: 99 },
        }
        const params: Record<string, unknown> = {
            workspace_id: 'other-ws',
            entries: [{ content: 'hi', project_number: 99 }],
        }
        const res = normalizeBatchDispatchItems(
            'entries',
            params,
            reg,
            {
                projectId: 1,
                workspaceId: 'session-ws',
                explicitWorkspace: true,
                explicitProject: true,
                isDefaultWorkspaceName: (v) => typeof v === 'string' && v.toLowerCase() === 'default',
                coerceProjectNumberField: () => {},
            }
        )
        expect(res).toBeUndefined()
        const entries = params['entries'] as Record<string, unknown>[]
        expect(entries[0]?.['workspace_id']).toBeUndefined()
        expect(entries[0]?.['project_number']).toBe(99)
    })

    it('M1: resolveActiveBriefingConfig bypasses WeakMap cache for unfrozen projectRegistry', () => {
        const mutableReg: Record<string, { path: string; project_number: number }> = {
            alpha: { path: '/tmp/alpha', project_number: 1 },
        }
        const cfg = { ...DEFAULT_BRIEFING_CONFIG, projectRegistry: mutableReg }
        const first = resolveActiveBriefingConfig(cfg, ['/tmp'], undefined, false)
        expect(first.projectRegistry?.['alpha']?.project_number).toBe(1)
        mutableReg['alpha'] = { path: '/tmp/alpha', project_number: 42 }
        const second = resolveActiveBriefingConfig(cfg, ['/tmp'], undefined, false)
        expect(second.projectRegistry?.['alpha']?.project_number).toBe(42)
    })

    it('M2: normalizeDispatchParams does not inject session workspace_id on foreign repo + project_number', async () => {
        const tool = {
            name: 'create_github_issue_with_entry',
            description: 'test',
            inputSchema: z.object({
                repo: z.string().optional(),
                workspace_id: z.string().optional(),
                project_number: z.number().optional(),
            }),
            handler: async () => ({}),
        } as unknown as ToolDefinition
        const sessionContext = {
            config: {
                projectRegistry: {
                    'session-ws': { path: '/tmp/session-ws', project_number: 1 },
                },
            },
        } as unknown as ToolContext
        const params: Record<string, unknown> = {
            repo: 'someone/other-repo',
            project_number: 99,
        }
        const res = await normalizeDispatchParams(tool, params, {
            projectId: 1,
            workspaceId: 'session-ws',
            explicitWorkspace: true,
            explicitProject: true,
            sessionContext,
            isDefaultWorkspaceName: (v) => typeof v === 'string' && v.toLowerCase() === 'default',
            coerceProjectNumberField: () => {},
            validateProjectScope: () => undefined,
        })
        expect('errorResult' in res).toBe(false)
        if ('params' in res) {
            expect(res.params['workspace_id']).toBeUndefined()
        }
    })

    it('FH1: collectNestedContainerRecords returns a frozen empty array when no containers exist', () => {
        const res = collectNestedContainerRecords({ title: 'plain' })
        expect(res).toEqual([])
        expect(Object.isFrozen(res)).toBe(true)
    })

    it('FH2: matchesScopePaths does not cache unfrozen scopePaths arrays', () => {
        const paths = ['src/a.ts']
        expect(matchesScopePaths(paths, 'src/a.ts')).toBe(true)
        expect(matchesScopePaths(paths, 'src/b.ts')).toBe(false)
        paths.push('src/b.ts')
        expect(matchesScopePaths(paths, 'src/b.ts')).toBe(true)
    })

    it('H2: resolveUpdateScope rejects wildcard * move with project_number against an unnumbered entry', () => {
        const db = {
            getEntryById: () => ({
                id: 1,
                workspaceId: 'default',
                projectNumber: null,
                content: 'legacy unnumbered',
                entryType: 'technical_note',
                tags: [],
                version: 1,
            }),
        } as unknown as ToolContext['db']
        const config = {
            projectRegistry: {
                dest: { path: '/tmp/dest', project_number: 42 },
            },
        } as unknown as ToolContext['config']
        const res = resolveUpdateScope(
            {
                entry_id: 1,
                workspace_id: '*',
                project_number: 42,
                target_workspace_id: 'dest',
            },
            'dest',
            db,
            config
        )
        expect('errorResponse' in res).toBe(true)
        if ('errorResponse' in res) {
            expect(res.errorResponse['success']).toBe(false)
            expect(res.errorResponse['code']).toBe('RESOURCE_NOT_FOUND')
        }
    })
})
