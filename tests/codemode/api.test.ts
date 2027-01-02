/**
 * Code Mode API Bridge Tests
 *
 * Tests for JournalApi, toolNameToMethodName, and createSandboxBindings:
 * - Tool name → camelCase conversion
 * - Group API creation
 * - Positional argument support
 * - Method aliases
 * - help() discoverability
 * - Top-level aliases
 * - Codemode tool exclusion (no recursion)
 */

import { describe, it, expect, beforeEach, vi } from 'vitest'
import { z } from 'zod'
import {
    JournalApi,
    toolNameToMethodName,
    createJournalApi,
    createGroupApi,
} from '../../src/codemode/api/index.js'
import { GROUP_EXAMPLES } from '../../src/codemode/constants/examples-and-params.js'
import { METHOD_ALIASES } from '../../src/codemode/constants/method-aliases.js'
import { STRICT_ATTACHED_API_KEYS } from '../../src/codemode/proxy-helpers.js'
import { FORBIDDEN_PROXY_KEYS } from '../../src/codemode/proxy-namespaces.js'
import { TOOL_GROUPS } from '../../src/filtering/tool-constants.js'
import { buildApiProxy } from '../../src/codemode/worker-api-proxy.js'
import { getAllowedMethodMetadata } from '../../src/codemode/worker-rpc-handler.js'
import { ValidationError } from '../../src/types/errors.js'
import type { ToolDefinition } from '../../src/types/index.js'

// =============================================================================
// Test Fixtures
// =============================================================================

function createMockTool(
    name: string,
    group: string,
    handler?: (params: unknown) => unknown
): ToolDefinition {
    return {
        name,
        title: name,
        description: `Test tool: ${name}`,
        group: group as ToolDefinition['group'],
        inputSchema: {} as ToolDefinition['inputSchema'],
        outputSchema: {} as ToolDefinition['outputSchema'],
        annotations: { readOnlyHint: true },
        handler: handler ?? ((params: unknown) => Promise.resolve({ success: true, params })),
    }
}

function createMinimalToolSet(): ToolDefinition[] {
    return [
        createMockTool('create_entry', 'core'),
        createMockTool('get_entry_by_id', 'core'),
        createMockTool('get_recent_entries', 'core'),
        createMockTool('search_entries', 'search'),
        createMockTool('semantic_search', 'search'),
        createMockTool('get_statistics', 'analytics'),
        createMockTool('link_entries', 'relationships'),
        createMockTool('export_entries', 'io'),
        createMockTool('update_entry', 'admin'),
        createMockTool('delete_entry', 'admin'),
        createMockTool('get_github_issues', 'github'),
        createMockTool('create_github_project', 'github'),
        createMockTool('backup_journal', 'backup'),
        createMockTool('team_create_entry', 'team'),
    ]
}

// =============================================================================
// toolNameToMethodName
// =============================================================================

describe('toolNameToMethodName', () => {
    it('should convert snake_case to camelCase', () => {
        expect(toolNameToMethodName('create_entry', 'core')).toBe('createEntry')
    })

    it('should handle multi-word names', () => {
        expect(toolNameToMethodName('get_recent_entries', 'core')).toBe('getRecentEntries')
    })

    it('should handle single-word names', () => {
        expect(toolNameToMethodName('export_entries', 'io')).toBe('exportEntries')
    })

    it('should keep prefix for github tools', () => {
        expect(toolNameToMethodName('get_github_issues', 'github')).toBe('getGithubIssues')
    })

    it('should keep prefix for team tools', () => {
        expect(toolNameToMethodName('team_create_entry', 'team')).toBe('teamCreateEntry')
    })

    it('should handle search tools', () => {
        expect(toolNameToMethodName('search_entries', 'search')).toBe('searchEntries')
        expect(toolNameToMethodName('semantic_search', 'search')).toBe('semanticSearch')
    })

    it('should handle admin tools', () => {
        expect(toolNameToMethodName('update_entry', 'admin')).toBe('updateEntry')
        expect(toolNameToMethodName('delete_entry', 'admin')).toBe('deleteEntry')
    })

    it('should handle backup tools', () => {
        expect(toolNameToMethodName('backup_journal', 'backup')).toBe('backupJournal')
        expect(toolNameToMethodName('list_backups', 'backup')).toBe('listBackups')
    })
})

// =============================================================================
// JournalApi
// =============================================================================

describe('JournalApi', () => {
    let api: JournalApi

    beforeEach(() => {
        api = new JournalApi(createMinimalToolSet())
    })

    // =========================================================================
    // Group Creation
    // =========================================================================

    describe('group creation', () => {
        it('should create all 9 group namespaces', () => {
            expect(api.core).toBeDefined()
            expect(api.search).toBeDefined()
            expect(api.analytics).toBeDefined()
            expect(api.relationships).toBeDefined()
            expect(api.io).toBeDefined()
            expect(api.admin).toBeDefined()
            expect(api.github).toBeDefined()
            expect(api.backup).toBeDefined()
            expect(api.team).toBeDefined()
        })

        it('should populate groups with methods', () => {
            expect(typeof api.core['createEntry']).toBe('function')
            expect(typeof api.search['searchEntries']).toBe('function')
            expect(typeof api.analytics['getStatistics']).toBe('function')
        })

        it('should exclude codemode tools', () => {
            const toolsWithCodemode = [
                ...createMinimalToolSet(),
                createMockTool('mj_execute_code', 'codemode'),
            ]
            const apiWithCodemode = new JournalApi(toolsWithCodemode)
            // Codemode group should not appear in groups
            expect(apiWithCodemode.getGroups()).not.toContain('codemode')
        })
    })

    // =========================================================================
    // Method Invocation
    // =========================================================================

    describe('method invocation', () => {
        it('should call handler with object params', async () => {
            const result = await api.core['createEntry']!({ content: 'test' })
            expect(result).toBeDefined()
        })

        it('should call handler with positional string arg', async () => {
            const handler = vi.fn().mockResolvedValue({ success: true })
            const tools = [createMockTool('create_entry', 'core', handler)]
            const testApi = new JournalApi(tools)
            await testApi.core['createEntry']!('My note')
            expect(handler).toHaveBeenCalledWith({ content: 'My note' })
        })

        it('should call handler with positional number arg', async () => {
            const handler = vi.fn().mockResolvedValue({ success: true })
            const tools = [createMockTool('get_entry_by_id', 'core', handler)]
            const testApi = new JournalApi(tools)
            await testApi.core['getEntryById']!(42)
            expect(handler).toHaveBeenCalledWith({ entry_id: 42 })
        })

        it('should pass through empty params for no-arg calls', async () => {
            const handler = vi.fn().mockResolvedValue({ success: true })
            const tools = [createMockTool('get_statistics', 'analytics', handler)]
            const testApi = new JournalApi(tools)
            await testApi.analytics['getStatistics']!()
            expect(handler).toHaveBeenCalledWith({})
        })

        it('should handle boolean positional args mapped properly', async () => {
            const handler = vi.fn().mockResolvedValue({ success: true })
            const tools = [createMockTool('test_boolean', 'core', handler)] // assume no mapped param, fallback to arg
            const testApi = new JournalApi(tools)
            await testApi.core['testBoolean']!(true)
            expect(handler).toHaveBeenCalledWith(true) // Fallback when no POSITIONAL_PARAM_MAP exists
        })

        it('should handle positional array mapping with length > 0 for a single arg', async () => {
            const handler = vi.fn().mockResolvedValue({ success: true })
            const tools = [createMockTool('search_by_date_range', 'search', handler)]
            const testApi = new JournalApi(tools)
            // searchByDateRange -> ['start_date', 'end_date']
            // Passing 1 arg should map just 'start_date'
            await testApi.search['searchByDateRange']!('2026-03-01')
            expect(handler).toHaveBeenCalledWith({ start_date: '2026-03-01' })
        })

        it('should fallback to {content, query} for unmapped string args', async () => {
            const handler = vi.fn().mockResolvedValue({ success: true })
            const tools = [createMockTool('unknown_string_tool', 'core', handler)]
            const testApi = new JournalApi(tools)
            await testApi.core['unknownStringTool']!('some query string')
            expect(handler).toHaveBeenCalledWith({
                content: 'some query string',
                query: 'some query string',
            })
        })

        it('should return arg[0] if mapping is undefined for multi-arg calls', async () => {
            const handler = vi.fn().mockResolvedValue({ success: true })
            const tools = [createMockTool('unknown_multi_tool', 'core', handler)]
            const testApi = new JournalApi(tools)
            await testApi.core['unknownMultiTool']!('arg1', 'arg2', 'arg3')
            expect(handler).toHaveBeenCalledWith('arg1')
        })

        it('should map multiple positional args correctly using Array mapping', async () => {
            const handler = vi.fn().mockResolvedValue({ success: true })
            const tools = [createMockTool('link_entries', 'relationships', handler)]
            const testApi = new JournalApi(tools)
            // POSITIONAL_PARAM_MAP['link_entries'] is ['from_entry_id', 'to_entry_id', 'relationship_type']
            await testApi.relationships['linkEntries']!(1, 2, 'blocks', {
                description: 'test options',
            })
            expect(handler).toHaveBeenCalledWith({
                from_entry_id: 1,
                to_entry_id: 2,
                relationship_type: 'blocks',
                description: 'test options',
            })
        })

        it('should merge trailing options correctly for single string mapping with multi-args', async () => {
            const handler = vi.fn().mockResolvedValue({ success: true })
            const tools = [createMockTool('search_entries', 'search', handler)]
            const testApi = new JournalApi(tools)
            await testApi.search['searchEntries']!('query text', { limit: 10 })
            expect(handler).toHaveBeenCalledWith({ query: 'query text', limit: 10 })
        })

        it('should merge trailing options object for multi-arg calls', async () => {
            const handler = vi.fn().mockResolvedValue({ success: true })
            const tools = [createMockTool('search_entries', 'search', handler)]
            const testApi = new JournalApi(tools)
            // search_entries maps first pos arg to "query"
            await testApi.search['searchEntries']!('test', { tags: ['a'] })
            expect(handler).toHaveBeenCalledWith({ query: 'test', tags: ['a'] })
        })

        it('should handle normalizeParams edge cases with arrays', async () => {
            const handler = vi.fn().mockResolvedValue({ success: true })
            const tools = [createMockTool('search_entries', 'search', handler)]
            const testApi = new JournalApi(tools)
            const input = [
                'array arg does not become query',
                'or options merge in certain branches',
            ]
            await testApi.search['searchEntries']!(input)
            expect(handler).toHaveBeenCalledWith(input)
        })
    })

    // =========================================================================
    // Aliases
    // =========================================================================

    describe('method aliases', () => {
        it('should have core aliases', () => {
            expect(api.core['create']).toBeDefined()
            expect(api.core['create']).toBe(api.core['createEntry'])
        })

        it('should have search aliases', () => {
            expect(api.search['find']).toBeDefined()
            expect(api.search['find']).toBe(api.search['searchEntries'])
        })

        it('should have backup aliases', () => {
            expect(api.backup['save']).toBeDefined()
            expect(api.backup['save']).toBe(api.backup['backupJournal'])
        })
    })

    // =========================================================================
    // help()
    // =========================================================================

    describe('help()', () => {
        it('should provide group-level help', async () => {
            const help = (await api.core['help']!()) as {
                group: string
                methods: string[]
                examples: string[]
            }
            expect(help.group).toBe('core')
            expect(help.methods).toContain('createEntry')
            expect(help.methods).not.toContain('help') // help itself is excluded
        })

        it('should include examples in help output', async () => {
            const help = (await api.core['help']!()) as { examples: string[] }
            expect(help.examples.length).toBeGreaterThan(0)
            expect(help.examples.some((e) => e.includes('createEntry'))).toBe(true)
        })
    })

    // =========================================================================
    // getGroups / getGroupMethods
    // =========================================================================

    describe('getGroups', () => {
        it('should return sorted group names', () => {
            const groups = api.getGroups()
            expect(groups.length).toBeGreaterThan(0)
            expect(groups).toContain('core')
            expect(groups).toContain('search')
            // Verify sorted
            const sorted = [...groups].sort()
            expect(groups).toEqual(sorted)
        })
    })

    describe('getGroupMethods', () => {
        it('should return method names for a group', () => {
            const methods = api.getGroupMethods('core')
            expect(methods).toContain('createEntry')
            expect(methods).not.toContain('help')
        })

        it('should return empty for unknown group', () => {
            const methods = api.getGroupMethods('nonexistent' as 'core')
            expect(methods).toEqual([])
        })
    })

    // =========================================================================
    // createSandboxBindings
    // =========================================================================

    describe('createSandboxBindings', () => {
        it('should include all group namespaces', () => {
            const bindings = api.createSandboxBindings()
            expect(bindings['core']).toBeDefined()
            expect(bindings['search']).toBeDefined()
            expect(bindings['analytics']).toBeDefined()
            expect(bindings['relationships']).toBeDefined()
            expect(bindings['io']).toBeDefined()
            expect(bindings['admin']).toBeDefined()
            expect(bindings['github']).toBeDefined()
            expect(bindings['backup']).toBeDefined()
            expect(bindings['team']).toBeDefined()
        })

        it('should include top-level convenience aliases', () => {
            const bindings = api.createSandboxBindings()
            expect(typeof bindings['createEntry']).toBe('function')
            expect(typeof bindings['getRecentEntries']).toBe('function')
            expect(typeof bindings['searchEntries']).toBe('function')
            expect(typeof bindings['getStatistics']).toBe('function')
        })

        it('should include top-level help()', () => {
            const bindings = api.createSandboxBindings()
            expect(typeof bindings['help']).toBe('function')
        })

        it('should return top-level help with groups and totalMethods', async () => {
            const bindings = api.createSandboxBindings()
            const help = (await (bindings['help'] as () => Promise<unknown>)()) as {
                groups: string[]
                totalMethods: number
                usage: string
            }
            expect(help.groups.length).toBeGreaterThan(0)
            expect(help.totalMethods).toBeGreaterThan(0)
            expect(help.usage).toContain('mj.')
        })
    })
})

// =============================================================================
// createJournalApi factory
// =============================================================================

describe('createJournalApi', () => {
    it('should create a JournalApi instance', () => {
        const api = createJournalApi(createMinimalToolSet())
        expect(api).toBeInstanceOf(JournalApi)
    })

    it('should work identically to constructor', () => {
        const tools = createMinimalToolSet()
        const api1 = new JournalApi(tools)
        const api2 = createJournalApi(tools)
        expect(api1.getGroups()).toEqual(api2.getGroups())
    })
})

describe('Worker buildApiProxy help() group parity', () => {
    it('returns only the 10 canonical groups from mj.help() while keeping alias namespaces callable', async () => {
        const tools = [...createMinimalToolSet(), createMockTool('get_commit_history', 'git')]
        const api = createJournalApi(tools)
        const bindings = api.createSandboxBindings()
        const { methodList } = getAllowedMethodMetadata(bindings)
        const rpcCall = vi.fn().mockResolvedValue({ success: true })
        const mj = buildApiProxy(rpcCall, methodList)

        const help = (await (mj['help'] as () => Promise<unknown>)()) as {
            groups: string[]
            totalMethods: number
            usage: string
        }

        expect(help.groups).toHaveLength(10)
        expect(help.groups).toEqual(
            expect.arrayContaining([
                'core',
                'search',
                'analytics',
                'relationships',
                'io',
                'admin',
                'github',
                'backup',
                'team',
                'git',
            ])
        )
        for (const nonCanonical of ['export', 'gitApi', 'memory', 'entries', 'Agent', '_topLevel']) {
            expect(help.groups).not.toContain(nonCanonical)
        }
        const expectedTotal = help.groups.reduce(
            (sum, group) => sum + (methodList[group]?.length ?? 0),
            0
        )
        expect(help.totalMethods).toBe(expectedTotal)

        // Alias namespaces remain callable even though excluded from mj.help().groups
        const exportNs = mj['export'] as Record<string, () => Promise<Record<string, unknown>>>
        expect((await exportNs['exportEntries']!())['success']).toBe(true)
        const gitApiNs = mj['gitApi'] as Record<string, () => Promise<Record<string, unknown>>>
        expect((await gitApiNs['getCommitHistory']!())['success']).toBe(true)

        // Unknown-group hint lists only canonical groups
        const unknownFn = mj['nonexistentNamespace'] as () => Promise<Record<string, unknown>>
        const unknownRes = await unknownFn()
        expect(unknownRes['error']).not.toContain('gitApi')
        expect(unknownRes['error']).not.toContain('Agent')
    })
})

describe('createGroupApi structured error propagation', () => {
    it('formats MemoryJournalMcpError and ZodError with category and recoverable fields', async () => {
        const kanbanTool = createMockTool('get_kanban_board', 'github')
        const zodTool = createMockTool('get_github_issue', 'github', () => {
            z.object({ issue_number: z.number() }).parse({})
            return { success: true }
        })
        const genericErrTool = createMockTool('get_github_pr', 'github', () => {
            throw new TypeError('unexpected failure')
        })

        const groupFromDispatcher = createGroupApi('github', [kanbanTool], async () => {
            throw new ValidationError("workspace 'memory-journal-mcp' uses project_number 5, not 99999.")
        })
        const dispatchFn = groupFromDispatcher['getKanbanBoard']
        expect(typeof dispatchFn).toBe('function')
        const validationRes = (await dispatchFn!({ project_number: 99999 })) as Record<string, unknown>
        expect(validationRes).toMatchObject({
            success: false,
            code: 'VALIDATION_ERROR',
            category: 'validation',
            recoverable: false,
        })
        expect(String(validationRes['error'])).toContain('uses project_number 5, not 99999')
        expect(typeof validationRes['suggestion']).toBe('string')

        const directGroup = createGroupApi('github', [zodTool, genericErrTool])
        const zodRes = (await directGroup['getGithubIssue']!({})) as Record<string, unknown>
        expect(zodRes).toMatchObject({
            success: false,
            code: 'VALIDATION_ERROR',
            category: 'validation',
            recoverable: false,
        })

        const typeErrRes = (await directGroup['getGithubPr']!({})) as Record<string, unknown>
        expect(typeErrRes).toMatchObject({
            success: false,
            code: 'TypeError',
            category: 'internal',
            recoverable: false,
        })
    })

    it('exposes createGithubProject with aliases and positional title support', async () => {
        const createProjectTool = createMockTool('create_github_project', 'github')
        const group = createGroupApi('github', [createProjectTool])

        expect(typeof group['createGithubProject']).toBe('function')
        expect(typeof group['createKanbanBoard']).toBe('function')
        expect(typeof group['createProject']).toBe('function')

        const posRes = (await group['createGithubProject']!('Q3 Board')) as {
            success: boolean
            params: Record<string, unknown>
        }
        expect(posRes.success).toBe(true)
        expect(posRes.params).toEqual({ title: 'Q3 Board' })

        const aliasRes = (await group['createKanbanBoard']!({ name: 'Alias Board' })) as {
            success: boolean
            params: Record<string, unknown>
        }
        expect(aliasRes.success).toBe(true)
        expect(aliasRes.params).toEqual({ title: 'Alias Board' })

        const descRes = (await group['createGithubProject']!({
            title: 'Board With Description',
            description: 'Project description should not become body',
        })) as {
            success: boolean
            params: Record<string, unknown>
        }
        expect(descRes.success).toBe(true)
        expect(descRes.params).toEqual({
            title: 'Board With Description',
            description: 'Project description should not become body',
        })

        const shortDescRes = (await group['createProject']!({
            name: 'Alias Board With Description',
            description: 'Description preserved on createProject alias',
            template_project_number: 5,
            link_repo: false,
        })) as {
            success: boolean
            params: Record<string, unknown>
        }
        expect(shortDescRes.success).toBe(true)
        expect(shortDescRes.params).toEqual({
            title: 'Alias Board With Description',
            description: 'Description preserved on createProject alias',
            template_project_number: 5,
            link_repo: false,
        })
    })
})

describe('METHOD_ALIASES and GROUP_EXAMPLES parity', () => {
    function createFullToolSet(): ToolDefinition[] {
        const tools: ToolDefinition[] = []
        for (const [group, names] of Object.entries(TOOL_GROUPS)) {
            if (group === 'codemode') continue
            for (const name of names) {
                tools.push(createMockTool(name, group))
            }
        }
        return tools
    }

    it('wires core.readResource and aliases with structured validation error parity', async () => {
        const fullApi = createJournalApi(createFullToolSet())
        expect(typeof fullApi.core['readResource']).toBe('function')
        expect(fullApi.core['read_resource']).toBe(fullApi.core['readResource'])
        const res = await fullApi.core['readResource']!()
        expect(res).toMatchObject({
            success: false,
            code: 'VALIDATION_ERROR',
            category: 'validation',
            recoverable: true,
        })
        const recentRes = await fullApi.core['readResource']!('memory://recent')
        expect(recentRes).toMatchObject({
            success: false,
            code: 'VALIDATION_ERROR',
            error: expect.stringContaining('mj.core.getRecentEntries()'),
        })
        const sigRes = await fullApi.core['readResource']!('memory://significant')
        expect(sigRes).toMatchObject({
            success: false,
            code: 'VALIDATION_ERROR',
            error: expect.stringContaining('mj.search.searchEntries({ sort_by: "importance" })'),
        })
    })

    it('resolves every METHOD_ALIASES target to a function on JournalApi', () => {
        const fullApi = createJournalApi(createFullToolSet())
        const unresolved: string[] = []
        for (const [group, aliases] of Object.entries(METHOD_ALIASES)) {
            const groupApi = (fullApi as unknown as Record<string, Record<string, unknown>>)[group]
            if (!groupApi) {
                unresolved.push(`${group}:<missing-group>`)
                continue
            }
            for (const [aliasName, canonical] of Object.entries(aliases)) {
                if (typeof groupApi[canonical] !== 'function') {
                    unresolved.push(`${group}.${aliasName} -> ${canonical}`)
                }
            }
        }
        expect(unresolved).toEqual([])
    })

    it('does not collide METHOD_ALIASES keys with worker group proxy reserved/introspection keys', async () => {
        // Mirror groupCallable in src/codemode/worker/worker-api-proxy-core.ts
        const groupTarget = (): void => {
            /* introspection template */
        }
        for (const key of STRICT_ATTACHED_API_KEYS) {
            Object.defineProperty(groupTarget, key, {
                value: undefined,
                enumerable: false,
                configurable: true,
                writable: true,
            })
        }
        const collisions: string[] = []
        for (const [group, aliases] of Object.entries(METHOD_ALIASES)) {
            for (const aliasName of Object.keys(aliases)) {
                if (!FORBIDDEN_PROXY_KEYS.has(aliasName) && aliasName in groupTarget) {
                    collisions.push(`${group}.${aliasName}`)
                }
            }
        }
        expect(collisions).toEqual([])

        const proxy = buildApiProxy(
            () => Promise.resolve({ success: true }),
            { analytics: ['get_statistics'] },
            {}
        )
        const analyticsGroup = proxy['analytics'] as Record<
            string,
            () => Promise<{ group: string }>
        >
        expect((await analyticsGroup['help']!()).group).toBe('analytics')
        expect((await analyticsGroup['describe']!()).group).toBe('analytics')
    })

    it('resolves every GROUP_EXAMPLES mj.<group>.<method>() call to a wired function on JournalApi', () => {
        const fullApi = createJournalApi(createFullToolSet())
        const unresolved: string[] = []
        const callRe = /\bmj\.([a-zA-Z0-9_]+)\.([a-zA-Z0-9_]+)\s*\(/g
        for (const [group, examples] of Object.entries(GROUP_EXAMPLES)) {
            for (const example of examples) {
                for (const m of example.matchAll(callRe)) {
                    const g = m[1]!
                    const method = m[2]!
                    const groupApi = (fullApi as unknown as Record<string, Record<string, unknown>>)[g]
                    if (!groupApi || typeof groupApi[method] !== 'function') {
                        unresolved.push(`${group}: mj.${g}.${method}()`)
                    }
                }
            }
        }
        expect(unresolved).toEqual([])
    })
})
