/**
 * Regression tests for the 2026-12-30 fresh full-repo code-quality audit fixes.
 */

import vm from 'node:vm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { getToolFilterFromEnv, parseToolFilter } from '../../src/filtering/tool-filter.js'
import { resolveAutoPruneScope } from '../../src/utils/workspace-resolver.js'
import { ValidationError } from '../../src/types/errors.js'
import { rebuildIndex } from '../../src/vector/vector-search-manager/rebuild.js'
import type { VectorSearchManager } from '../../src/vector/vector-search-manager/index.js'
import type { IDatabaseAdapter } from '../../src/database/core/interfaces.js'
import { rewriteModuleImportsAndExports } from '../../src/handlers/tools/codemode/code-healer-module-rewrites.js'
import { replaceOutsideNonCode } from '../../src/handlers/tools/codemode/code-healer-rewrite-helpers.js'
import { assertToolFilterAllowsCall } from '../../src/handlers/tools/dummy-filter-helpers.js'
import { DatabaseAdapterFactory } from '../../src/database/adapter-factory.js'
import {
    closeCrossTeamAdapters,
    getCrossTeamTools,
} from '../../src/handlers/tools/search/cross-team.js'
import type { ToolContext } from '../../src/types/index.js'

describe('code-quality audit fresh 2026-12-30 regressions', () => {
    const originalToolFilter = process.env['MEMORY_JOURNAL_MCP_TOOL_FILTER']

    afterEach(() => {
        if (originalToolFilter === undefined) {
            delete process.env['MEMORY_JOURNAL_MCP_TOOL_FILTER']
        } else {
            process.env['MEMORY_JOURNAL_MCP_TOOL_FILTER'] = originalToolFilter
        }
        closeCrossTeamAdapters()
        vi.restoreAllMocks()
    })

    it('getToolFilterFromEnv returns null for whitespace-only MEMORY_JOURNAL_MCP_TOOL_FILTER', () => {
        process.env['MEMORY_JOURNAL_MCP_TOOL_FILTER'] = '   '
        expect(getToolFilterFromEnv()).toBeNull()

        process.env['MEMORY_JOURNAL_MCP_TOOL_FILTER'] = '\t \n'
        expect(getToolFilterFromEnv()).toBeNull()
    })

    it('resolveAutoPruneScope rejects control-char-only and overlong blank defaultWorkspaceId', () => {
        expect(() => resolveAutoPruneScope('\n', undefined, {})).toThrow(ValidationError)
        expect(() => resolveAutoPruneScope('\t\r', undefined, {})).toThrow(ValidationError)
        expect(() => resolveAutoPruneScope(' '.repeat(256), undefined, {})).toThrow(ValidationError)

        const validBlank = resolveAutoPruneScope('   ', undefined, {})
        expect(validBlank.workspaceId).toBe('default')
    })

    it('rebuildIndex fails closed when manager is disposed during getActiveEntryCount on empty DB', async () => {
        const disposedSet = { current: false }
        const fakeManager = {
            isDisposed: () => disposedSet.current,
        } as unknown as VectorSearchManager

        const cleanupSpy = vi.fn(() => 0)
        const fakeAdapter = {
            getActiveEntryCount: vi.fn(() => {
                disposedSet.current = true
                return 0
            }),
            cleanupStaleVectors: cleanupSpy,
        } as unknown as IDatabaseAdapter

        const result = await rebuildIndex(fakeManager, fakeAdapter)
        expect(result.success).toBe(false)
        expect(result.firstError).toMatch(/disposed/i)
        expect(cleanupSpy).not.toHaveBeenCalled()
    })

    it('rewriteModuleImportsAndExports converts aliased ESM named imports safely outside strings and comments', () => {
        const input =
            "import { join as pathJoin, $fn as localFn, default as defMod, \"a as b\" as ab, foo /* a as b */ as bar } from 'node:path';\npathJoin('a', 'b');"
        const rewritten = rewriteModuleImportsAndExports(input)
        expect(rewritten).toContain('join : pathJoin')
        expect(rewritten).toContain('$fn : localFn')
        expect(rewritten).toContain('default : defMod')
        expect(rewritten).toContain('"a as b" : ab')
        expect(rewritten).toContain('foo /* a as b */ : bar')
        expect(() => new vm.Script(rewritten)).not.toThrow()
    })

    it('cross_team_search does not poison initPromises when DatabaseAdapterFactory.create rejects', async () => {
        const createSpy = vi
            .spyOn(DatabaseAdapterFactory, 'create')
            .mockRejectedValueOnce(new Error('transient create failure'))
            .mockResolvedValueOnce({
                initialize: vi.fn().mockResolvedValue(undefined),
                applyTeamSchema: vi.fn(),
                searchEntries: vi.fn().mockReturnValue({
                    entries: [],
                    matchStrategy: 'fts',
                    degraded: false,
                }),
                close: vi.fn(),
            } as unknown as IDatabaseAdapter)

        const context = {
            db: {} as IDatabaseAdapter,
            config: {
                additionalTeamDbs: { alpha: ':memory:' },
                projectRegistry: {},
            },
        } as unknown as ToolContext

        const tool = getCrossTeamTools(context)[0]
        if (tool === undefined) {
            throw new Error('Expected cross_team_search tool to be registered')
        }

        const first = (await tool.handler({
            query: 'hello',
            workspace_id: 'default',
            project_number: 1,
        })) as {
            searched_dbs?: number
            degraded?: boolean
            errors?: { team_db: string; error: string }[]
        }
        expect(first.degraded).toBe(true)
        expect(first.errors?.[0]?.error).toContain('transient create failure')

        const second = (await tool.handler({
            query: 'hello',
            workspace_id: 'default',
            project_number: 1,
        })) as {
            searched_dbs?: number
            degraded?: boolean
            errors?: { team_db: string; error: string }[]
        }
        expect(createSpy).toHaveBeenCalledTimes(2)
        expect(second.degraded).toBe(false)
        expect(second.errors).toBeUndefined()
    })

    it('assertToolFilterAllowsCall blocks dummy tool when !isDummyAllowed even if mj_execute_code is enabled', () => {
        const filterConfig = parseToolFilter('mj_execute_code,-grep_search')
        const blockedByRule = assertToolFilterAllowsCall('grep_search', true, filterConfig, true, false)
        expect(blockedByRule).toBeDefined()
        expect(blockedByRule?.['success']).toBe(false)
        expect(blockedByRule?.['code']).toBe('TOOL_DISABLED')

        const healingDisabled = assertToolFilterAllowsCall('grep_search', true, parseToolFilter('mj_execute_code'), false, false)
        expect(healingDisabled).toBeDefined()
        expect(healingDisabled?.['success']).toBe(false)
        expect(healingDisabled?.['code']).toBe('TOOL_DISABLED')
    })

    it('replaceOutsideNonCode handles regexes with named capture groups', () => {
        const src = "const s = 'foo'; // foo\nconst x = foo;"
        const replaced = replaceOutsideNonCode(src, /(?<id>\bfoo\b)/g, (_match, id) => `REPLACED_${id}`)
        expect(replaced).toBe("const s = 'foo'; // foo\nconst x = REPLACED_foo;")
    })
})
