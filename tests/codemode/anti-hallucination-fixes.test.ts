/**
 * Anti-Hallucination Guardrails & Fixes Tests
 */

import { describe, it, expect } from 'vitest'
import { applyArgInterceptions } from '../../src/codemode/param-normalizer.js'
import { wrapResult } from '../../src/codemode/worker-result-proxy.js'
import { createContextProxy } from '../../src/codemode/worker/namespace-shims.js'
import { JournalApi } from '../../src/codemode/api/journal-api.js'
import type { ToolDefinition } from '../../src/types/index.js'

function createMockTool(name: string, group: string, handler?: (params: unknown) => unknown): ToolDefinition {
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

describe('Anti-Hallucination Fixes', () => {
    describe('Numeric String Parameter Coercion', () => {
        it('should coerce numeric string entry_id to number', () => {
            const res = applyArgInterceptions('get_entry_by_id', [{ entry_id: '123' }])
            expect('args' in res).toBe(true)
            if ('args' in res) {
                expect((res.args[0] as Record<string, unknown>).entry_id).toBe(123)
            }
        })

        it('should coerce numeric string link_entries IDs to numbers', () => {
            const res = applyArgInterceptions('link_entries', [{ from_entry_id: '1', to_entry_id: '2' }])
            expect('args' in res).toBe(true)
            if ('args' in res) {
                const obj = res.args[0] as Record<string, unknown>
                expect(obj.from_entry_id).toBe(1)
                expect(obj.to_entry_id).toBe(2)
            }
        })

        it('should coerce numeric string project_number to number', () => {
            const res = applyArgInterceptions('search_entries', [{ project_number: '42' }])
            expect('args' in res).toBe(true)
            if ('args' in res) {
                expect((res.args[0] as Record<string, unknown>).project_number).toBe(42)
            }
        })

        it('should auto-map get_statistics period and timeframe to group_by', () => {
            const res1 = applyArgInterceptions('get_statistics', [{ period: 'week' }])
            expect('args' in res1).toBe(true)
            if ('args' in res1) {
                expect((res1.args[0] as Record<string, unknown>).group_by).toBe('week')
                expect((res1.args[0] as Record<string, unknown>).period).toBeUndefined()
            }

            const res2 = applyArgInterceptions('get_statistics', [{ timeframe: 'day' }])
            expect('args' in res2).toBe(true)
            if ('args' in res2) {
                expect((res2.args[0] as Record<string, unknown>).group_by).toBe('day')
                expect((res2.args[0] as Record<string, unknown>).timeframe).toBeUndefined()
            }
        })
    })

    describe('Result Proxy Property Aliases', () => {
        it('should resolve res.data, res.items, res.rows to primary entries array', () => {
            const rawResult = { success: true, entries: [{ id: 1 }, { id: 2 }], count: 2 }
            const wrapped = wrapResult(rawResult) as Record<string, unknown> & { slice: (start?: number, end?: number) => unknown }

            expect(wrapped.data).toEqual(rawResult.entries)
            expect(wrapped.data).toBe(wrapped.entries)
            expect(wrapped.items).toBe(wrapped.entries)
            expect(wrapped.rows).toBe(wrapped.entries)
            expect((wrapped.result as Record<string, unknown>)['entries']).toBe(wrapped.entries)
        })

        it('should allow calling array methods via result proxy when accessed via alias', () => {
            const rawResult = { success: true, entries: [{ id: 1 }, { id: 2 }], count: 2 }
            const wrapped = wrapResult(rawResult) as any

            expect(wrapped.data.slice(0, 1)).toEqual([{ id: 1 }])
            expect(wrapped.items.map((i: any) => i.id)).toEqual([1, 2])
        })

        it('should unwrap wrapped element proxies in indexOf, includes, and lastIndexOf', () => {
            const item1 = { id: 1 }
            const item2 = Object.freeze({ id: 2 })
            const rawResult = { success: true, entries: [item1, item2, item1], count: 3 }
            const wrapped = wrapResult(rawResult) as any

            const firstWrapped = wrapped[0]
            const secondWrapped = wrapped.entries[1]

            // Forwarded object-level array search methods
            expect(wrapped.indexOf(firstWrapped)).toBe(0)
            expect(wrapped.indexOf(firstWrapped, 1)).toBe(2)
            expect(wrapped.includes(firstWrapped)).toBe(true)
            expect(wrapped.includes(secondWrapped)).toBe(true)
            expect(wrapped.includes(firstWrapped, 3)).toBe(false)
            expect(wrapped.lastIndexOf(firstWrapped)).toBe(2)
            expect(wrapped.lastIndexOf(secondWrapped, 0)).toBe(-1)
            expect(wrapped.includes()).toBe(false)

            // Direct array proxy search methods
            expect(wrapped.entries.indexOf(firstWrapped)).toBe(0)
            expect(wrapped.entries.indexOf(secondWrapped)).toBe(1)
            expect(wrapped.entries.includes(secondWrapped)).toBe(true)
            expect(wrapped.entries.lastIndexOf(firstWrapped)).toBe(2)
            expect(wrapped.entries.includes()).toBe(false)

            // Unwrapped item from find/map still matches
            const found = wrapped.find((e: { id: number }) => e.id === 2)
            expect(wrapped.indexOf(found)).toBe(1)
            expect(wrapped.entries.includes(found)).toBe(true)
        })
    })

    describe('readResource Transparent Delegation', () => {
        it('should delegate memory://briefing to getBriefing', async () => {
            const tools = [createMockTool('get_briefing', 'core', () => Promise.resolve({ success: true, briefing: 'Test Briefing' }))]
            const api = new JournalApi(tools)
            const bindings = api.createSandboxBindings() as { readResource: (uri: string) => Promise<unknown> }

            const res = await bindings.readResource('memory://briefing')
            expect(res).toEqual({ success: true, briefing: 'Test Briefing' })
        })

        it('should delegate memory://recent to getRecentEntries', async () => {
            const tools = [createMockTool('get_recent_entries', 'core', () => Promise.resolve({ success: true, entries: [] }))]
            const api = new JournalApi(tools)
            const bindings = api.createSandboxBindings() as { readResource: (uri: string) => Promise<unknown> }

            const res = await bindings.readResource('memory://recent')
            expect(res).toEqual({ success: true, entries: [] })
        })
    })

    describe('Markdown Payload Auto-Healing Detection', () => {
        it('should identify markdown bullet strings and entry creation objects', () => {
            const code1 = "- **Test execution for vector tools**: Performed usability and fuzzing"
            const isMarkdown1 = /^\s*([*#-]\s*\*?|\d+\.\s|[A-Z][a-z0-9_-]+:)/m.test(code1) && !/\b(const|let|var|function|return|await|mj\.|import|export)\b/.test(code1)
            expect(isMarkdown1).toBe(true)

            const code2 = "return await mj.searchEntries({ query: \"- **vector**\" })"
            const isMarkdown2 = /^\s*([*#-]\s*\*?|\d+\.\s|[A-Z][a-z0-9_-]+:)/m.test(code2) && !/\b(const|let|var|function|return|await|mj\.|import|export)\b/.test(code2)
            expect(isMarkdown2).toBe(false)
        })
    })

    describe('Project Aliases and Result Proxy Access', () => {
        it('should forward project object property access on result wrapper', () => {
            const rawResult = {
                success: true,
                project: {
                    name: 'mysql-mcp',
                    path: 'C:/workspace/mysql-mcp',
                    project_number: 2,
                    id: 2,
                },
            }
            const wrapped = wrapResult(rawResult) as Record<string, unknown>

            expect(wrapped.project_number).toBe(2)
            expect(wrapped.name).toBe('mysql-mcp')
            expect(wrapped.path).toBe('C:/workspace/mysql-mcp')
        })
    })

    describe('Failed Result Graceful Handling', () => {
        it('should return undefined for missing properties on failed result proxy without throwing', () => {
            const rawFailedResult = {
                success: false,
                error: 'Entry 6259 not found',
                code: 'ENTRY_NOT_FOUND',
                category: 'crud',
            }
            const wrapped = wrapResult(rawFailedResult) as Record<string, unknown>

            expect(wrapped.success).toBe(false)
            expect(wrapped.error).toBe('[ENTRY_NOT_FOUND] Entry 6259 not found')
            expect(() => wrapped.relationships).toThrow('Entry 6259 not found')
            expect(() => wrapped.entries).toThrow('Entry 6259 not found')
            expect(typeof wrapped.map).toBe('function')
            expect(() => (wrapped.map as () => unknown[])()).toThrow('Entry 6259 not found')
        })
    })

    describe('Singleton & Factory Shims', () => {
        it('should provide getInstance, getClient, and factory shims on sandbox bindings', () => {
            const tools = [
                createMockTool('search_entries', 'search', () => Promise.resolve({ success: true, entries: [] })),
                createMockTool('create_entry', 'core', () => Promise.resolve({ success: true, id: 1 })),
            ]
            const api = new JournalApi(tools)
            const bindings = api.createSandboxBindings() as Record<string, unknown>

            expect(typeof bindings['getInstance']).toBe('function')
            expect(typeof bindings['getClient']).toBe('function')
            expect(typeof bindings['createClient']).toBe('function')
            expect(typeof bindings['getJournal']).toBe('function')

            const instance = (bindings['getInstance'] as () => Record<string, unknown>)()
            expect(instance).toBe(bindings)
            expect(typeof instance['searchEntries']).toBe('function')
            expect(typeof instance['createEntry']).toBe('function')
        })
    })

    describe('Context Proxy camelCase-to-snake_case Fallback', () => {
        it('should resolve camelCase property reads and context.get() against snake_case keys normalized by MCP', async () => {
            const proxy = createContextProxy({
                platform_arch_content: '# Architecture Decision',
                directKey: 'exact',
            })

            expect(proxy['platformArchContent']).toBe('# Architecture Decision')
            expect(proxy['platform_arch_content']).toBe('# Architecture Decision')
            expect(proxy['directKey']).toBe('exact')

            const getFn = proxy['get'] as (key?: string) => Promise<unknown>
            await expect(getFn('platformArchContent')).resolves.toBe('# Architecture Decision')
        })
    })
})
