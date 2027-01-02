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
import { validateRpcOverrideBounds } from '../../src/handlers/tools/codemode/dispatch-rpc-bounds.js'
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
import { postProcessNormalizedKeys } from '../../src/codemode/api/key-normalizer-postprocess.js'
import { resolveTopLevelScopeAliases } from '../../src/handlers/tools/codemode/session-alias-conflicts.js'
import { validateProjectRegistryObject } from '../../src/cli/server-options-parsers.js'
import {
    assertNoForbiddenRawRegistryKeys,
    isRegistryDeeplyFrozen,
    mergeLiveAndDiskRegistry,
} from '../../src/utils/project-registry-guards.js'
import { findBestMatchingPathEntry } from '../../src/utils/workspace-registry-paths.js'
import { ConfigurationError, ValidationError } from '../../src/types/errors.js'
import { extractExecuteCodeAuditScope } from '../../src/audit/audit-codemode-scope.js'
import { MAX_AUDIT_LINE_BYTES, serializeBoundedAuditEntry } from '../../src/audit/audit-entry-serializer.js'
import { executeLinkEntriesMutation } from '../../src/database/sqlite-adapter/relationship-mutations.js'
import { importMarkdownEntries } from '../../src/markdown/importer.js'
import { wrapResult } from '../../src/codemode/worker-result-proxy.js'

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

    it('M1: postProcessNormalizedKeys skips session-summary injection on update_entry and consolidation summaries', () => {
        const updatePayload: Record<string, unknown> = {
            entry_id: 12,
            content: '## Accomplished\n- Done\n## Unfinished / Blocked\n- None',
        }
        postProcessNormalizedKeys(updatePayload, 'update_entry')
        expect(updatePayload['tags']).toBeUndefined()
        expect(updatePayload['entry_type']).toBeUndefined()

        const taggedUpdate: Record<string, unknown> = {
            entry_id: 12,
            tags: ['session-summary'],
            content: '## Notes\n- Kept intact',
        }
        postProcessNormalizedKeys(taggedUpdate, 'update_entry')
        expect(taggedUpdate['content']).toBe('## Notes\n- Kept intact')

        const consolidation: Record<string, unknown> = {
            tags: ['semantic-summary', 'cms-02-nrem-consolidation'],
            entry_type: 'technical_note',
            content: '## Accomplished\n- A\n## Unfinished / Blocked\n- B',
        }
        postProcessNormalizedKeys(consolidation, 'create_entry')
        expect(consolidation['tags']).toEqual(['semantic-summary', 'cms-02-nrem-consolidation'])
        expect(consolidation['entry_type']).toBe('technical_note')
        expect(consolidation['content']).toBe('## Accomplished\n- A\n## Unfinished / Blocked\n- B')
    })

    it('M2: resolveTopLevelScopeAliases fails closed on unresolvable or path-only alias paired with project_number', () => {
        const reg = {
            'path-only-repo': { path: path.resolve(os.tmpdir(), 'path-only-repo') },
            'real-repo': { path: path.resolve(os.tmpdir(), 'real-repo'), project_number: 5 },
        }
        const unregistered = resolveTopLevelScopeAliases(
            { code: 'return 1', project_number: 5, project_name: 'missing-repo' },
            reg
        )
        expect('errorResponse' in unregistered).toBe(true)

        const pathOnly = resolveTopLevelScopeAliases(
            { code: 'return 1', project_number: 5, project: 'path-only-repo' },
            reg
        )
        expect('errorResponse' in pathOnly).toBe(true)
    })

    it('M3+L4: validateProjectRegistryObject and mergeLiveAndDiskRegistry return deeply frozen registries', () => {
        const tmpDir = path.join(os.tmpdir(), `mj-cq-freeze-${crypto.randomUUID()}`)
        const otherDir = path.join(os.tmpdir(), `mj-cq-freeze-other-${crypto.randomUUID()}`)
        fs.mkdirSync(tmpDir, { recursive: true })
        fs.mkdirSync(otherDir, { recursive: true })
        try {
            const validated = validateProjectRegistryObject({
                demo: {
                    path: tmpDir,
                    project_number: 5,
                    audit_profile: ['doc-audit'],
                    audit_matchers: { 'doc-audit': ['docs/'] },
                },
            })
            expect(validated).toBeDefined()
            expect(isRegistryDeeplyFrozen(validated)).toBe(true)

            const merged = mergeLiveAndDiskRegistry(validated!, {
                other: {
                    path: otherDir,
                    project_number: 6,
                    audit_profile: ['cli-audit'],
                    audit_matchers: { 'cli-audit': ['src/cli/'] },
                },
            })
            expect(isRegistryDeeplyFrozen(merged)).toBe(true)
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true })
            fs.rmSync(otherDir, { recursive: true, force: true })
        }
    })

    it('L1: ConfigurationError promotes cause to Error.cause and strips it from details', () => {
        const root = new Error('disk boom')
        const onlyCause = new ConfigurationError('failed', { cause: root })
        expect(onlyCause.cause).toBe(root)
        expect(onlyCause.details).toBeUndefined()

        const mixed = new ConfigurationError('failed', { field: 'dbPath', cause: root })
        expect(mixed.cause).toBe(root)
        expect(mixed.details).toEqual({ field: 'dbPath' })
    })

    it('A1: audit-codemode-scope rejects separator-only repo aliases', () => {
        const res = extractExecuteCodeAuditScope({ repo: '///' })
        expect(res.workspaceId).toBeUndefined()
        expect(res.hasExplicitInvalidWs).toBe(true)
    })

    it('A1: serializeBoundedAuditEntry preserves sessionId, workspaceId, and projectNumber in last-resort fallback', () => {
        const huge = 'x'.repeat(MAX_AUDIT_LINE_BYTES + 1024)
        const json = serializeBoundedAuditEntry({
            timestamp: '2026-12-29T00:00:00.000Z',
            requestId: 'req-1',
            sessionId: 'sess-1',
            tool: 'create_entry',
            category: 'write',
            scope: 'write',
            user: 'u'.repeat(MAX_AUDIT_LINE_BYTES + 10),
            scopes: [],
            durationMs: 12,
            tokenEstimate: 34,
            workspaceId: 'memory-journal-mcp',
            projectNumber: 5,
            success: true,
            args: { big: huge },
        })
        const parsed = JSON.parse(json) as Record<string, unknown>
        expect(parsed['sessionId']).toBe('sess-1')
        expect(parsed['workspaceId']).toBe('memory-journal-mcp')
        expect(parsed['projectNumber']).toBe(5)
    })

    it('B4: executeLinkEntriesMutation rejects blank targetWorkspaceId fail-closed', () => {
        const db = new Database(':memory:')
        try {
            db.exec(`
                CREATE TABLE memory_journal (id INTEGER PRIMARY KEY, workspace_id TEXT NOT NULL, project_number INTEGER, deleted_at TEXT);
                CREATE TABLE relationships (id INTEGER PRIMARY KEY AUTOINCREMENT, from_entry_id INTEGER NOT NULL, to_entry_id INTEGER NOT NULL, relationship_type TEXT NOT NULL, description TEXT, created_at TEXT NOT NULL);
                INSERT INTO memory_journal (id, workspace_id, project_number) VALUES (1, 'ws-a', 1), (2, 'default', 1);
            `)
            expect(() =>
                executeLinkEntriesMutation(
                    { db, flushSave: () => undefined } as unknown as Parameters<typeof executeLinkEntriesMutation>[0],
                    1,
                    2,
                    'references',
                    undefined,
                    'ws-a',
                    { targetWorkspaceId: '   ' }
                )
            ).toThrow(ValidationError)
        } finally {
            db.close()
        }
    })

    it('B4: importMarkdownEntries rejects invalid limit before touching filesystem', async () => {
        const missingDir = path.join(os.tmpdir(), `mj-nonexistent-${crypto.randomUUID()}`)
        await expect(
            importMarkdownEntries(missingDir, {} as never, { limit: -1 }, undefined, [os.tmpdir()])
        ).rejects.toThrow(ValidationError)
    })

    it('C3: wrapResult returns a throwing function on get for array mutator methods on object wrappers', () => {
        const wrapped = wrapResult({ entries: [{ id: 1 }] }) as Record<string, unknown>
        expect(typeof wrapped['push']).toBe('function')
        expect(() => (wrapped['push'] as () => unknown)()).toThrow(TypeError)
    })

    it('audit-trust hardening: deduplicates _ vs - slugs, ignores inherited audit_matchers, and skips proto keys', () => {
        const merged = mergeLiveAndDiskRegistry(
            { 'my-app': { path: '/live/my-app', project_number: 10 } },
            { my_app: { path: '/disk/my_app', project_number: 11 } }
        )
        expect(Object.keys(merged)).toEqual(['my-app'])
        expect(merged['my-app']?.path).toBe('/live/my-app')

        const proto = { audit_matchers: Object.defineProperty({}, '__proto__', { value: ['src'], enumerable: true }) }
        const entryWithInheritedMatchers = Object.create(proto) as Record<string, unknown>
        entryWithInheritedMatchers['path'] = '/tmp/inherited'
        expect(() => assertNoForbiddenRawRegistryKeys({ safe: entryWithInheritedMatchers })).not.toThrow()

        const regWithProtoKey = Object.create(null) as Record<string, { path?: string; project_number?: number }>
        Object.defineProperty(regWithProtoKey, '__proto__', {
            value: { path: '/tmp', project_number: 999 },
            enumerable: true,
        })
        expect(findBestMatchingPathEntry('/tmp/sub', regWithProtoKey)).toBeUndefined()
    })

    it('validateRpcOverrideBounds fails closed when nested containers exceed maxDepth (4) or count (64)', () => {
        const toolDef = {
            name: 'create_entry',
            title: 'Create Entry',
            description: '',
            group: 'core',
            inputSchema: z.object({}),
            handler: async () => ({}),
        } as unknown as ToolDefinition
        const registry = { alpha: { path: '/tmp/alpha', project_number: 5 } }
        const overrides = { workspaceId: 'alpha' }

        // Valid depth-4 nested container within scope should pass
        const depth4 = {
            entry: { metadata: { filters: { context: { workspace_id: 'alpha' } } } },
        }
        expect(validateRpcOverrideBounds(toolDef, depth4, overrides, registry)).toBeUndefined()

        // Depth-5 nested container exceeds maxDepth=4 and must fail closed even when in scope
        const depth5 = {
            entry: { metadata: { filters: { context: { entry: { workspace_id: 'alpha' } } } } },
        }
        expect(validateRpcOverrideBounds(toolDef, depth5, overrides, registry)).toMatchObject({
            success: false,
            code: 'VALIDATION_ERROR',
            error: expect.stringContaining('exceed maximum container depth or count bounds'),
        })

        // Wide tree exceeding MAX_COLLECTED_CONTAINERS=64 (1 + 5 + 25 + 125) must fail closed
        const makeWide = (lvl: number): Record<string, unknown> => {
            if (lvl === 0) return { workspace_id: 'alpha' }
            return {
                entry: makeWide(lvl - 1),
                filters: makeWide(lvl - 1),
                filter: makeWide(lvl - 1),
                metadata: makeWide(lvl - 1),
                context: makeWide(lvl - 1),
            }
        }
        expect(validateRpcOverrideBounds(toolDef, makeWide(3), overrides, registry)).toMatchObject({
            success: false,
            code: 'VALIDATION_ERROR',
            error: expect.stringContaining('exceed maximum container depth or count bounds'),
        })
    })
})
