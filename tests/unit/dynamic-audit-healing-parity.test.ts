import { describe, it, expect } from 'vitest'
import { z } from 'zod'
import { deepCamelToSnake as dispatchDeepCamelToSnake } from '../../src/handlers/tools/codemode/dispatch-key-normalizer.js'
import { deepCamelToSnake as ingressDeepCamelToSnake } from '../../src/server/mcp-server/tool-registration/call-arg-snake.js'
import { normalizeDispatchParams } from '../../src/handlers/tools/codemode/dispatch-scope.js'
import { requestContextStorage } from '../../src/utils/request-context.js'
import type { ToolContext, ToolDefinition } from '../../src/types/index.js'

describe('dynamic-audit healing parity', () => {
    describe('dispatch-key-normalizer opaque audit_matchers and conflict preservation', () => {
        it('keeps audit_matchers and auditMatchers opaque including own __proto__ and camelCase keys', () => {
            const matchers: Record<string, unknown> = {}
            Object.defineProperty(matchers, '__proto__', {
                value: ['evil'],
                enumerable: true,
                configurable: true,
                writable: true,
            })
            matchers['camelCaseAudit'] = ['src/**']

            const res1 = dispatchDeepCamelToSnake({ audit_matchers: matchers }) as Record<string, unknown>
            expect(res1['audit_matchers']).toBe(matchers)
            expect(Object.hasOwn(res1['audit_matchers'] as object, '__proto__')).toBe(true)
            expect((res1['audit_matchers'] as Record<string, unknown>)['camelCaseAudit']).toEqual(['src/**'])

            const res2 = dispatchDeepCamelToSnake({ auditMatchers: matchers }) as Record<string, unknown>
            expect(res2['audit_matchers']).toBe(matchers)
            expect(Object.hasOwn(res2['audit_matchers'] as object, '__proto__')).toBe(true)
        })

        it('preserves conflicting audit_matchers/auditMatchers in either key order', () => {
            const a = { 'doc-audit': ['docs/**'] }
            const b = { 'cli-audit': ['src/cli/**'] }

            const r1 = dispatchDeepCamelToSnake({ audit_matchers: a, auditMatchers: b }) as Record<
                string,
                unknown
            >
            expect(r1['audit_matchers']).toBe(a)
            expect(r1['auditMatchers']).toBe(b)

            const r2 = dispatchDeepCamelToSnake({ auditMatchers: b, audit_matchers: a }) as Record<
                string,
                unknown
            >
            expect(r2['audit_matchers']).toBe(a)
            expect(r2['auditMatchers']).toBe(b)
        })

        it('preserves conflicting camelCase/snake_case alias pairs at depth <= 2', () => {
            const r1 = dispatchDeepCamelToSnake({ auto_index: true, autoIndex: false }) as Record<
                string,
                unknown
            >
            expect(r1['auto_index']).toBe(true)
            expect(r1['autoIndex']).toBe(false)

            const r2 = dispatchDeepCamelToSnake({
                audit_kind: 'security',
                auditKind: 'comments',
                audit_profile: ['doc-audit'],
                auditProfile: ['cli-audit'],
            }) as Record<string, unknown>
            expect(r2['audit_kind']).toBe('security')
            expect(r2['auditKind']).toBe('comments')
            expect(r2['audit_profile']).toEqual(['doc-audit'])
            expect(r2['auditProfile']).toEqual(['cli-audit'])

            const rId = dispatchDeepCamelToSnake({ id: 1, Id: 2 }, 0, () => false) as Record<
                string,
                unknown
            >
            expect(rId['entry_id']).toBe(1)
            expect(rId['Id']).toBe(2)

            const rIds = dispatchDeepCamelToSnake({ ids: [1], Ids: [2] }, 0, () => false) as Record<
                string,
                unknown
            >
            expect(rIds['entry_ids']).toEqual([1])
            expect(rIds['Ids']).toEqual([2])
        })
    })

    describe('call-arg-snake conflict preservation and opaque audit_matchers', () => {
        it('preserves conflicts for auto_index, audit_profile, and audit_matchers without recursing into opaque bags', () => {
            const r1 = ingressDeepCamelToSnake({ auto_index: true, autoIndex: false }) as Record<
                string,
                unknown
            >
            expect(r1['auto_index']).toBe(true)
            expect(r1['autoIndex']).toBe(false)

            const r2 = ingressDeepCamelToSnake({
                audit_profile: ['doc-audit'],
                auditProfile: ['cli-audit'],
            }) as Record<string, unknown>
            expect(r2['audit_profile']).toEqual(['doc-audit'])
            expect(r2['auditProfile']).toEqual(['cli-audit'])

            const a: Record<string, unknown> = { camelKey: ['a/**'] }
            Object.defineProperty(a, '__proto__', {
                value: ['bad'],
                enumerable: true,
                configurable: true,
                writable: true,
            })
            const b: Record<string, unknown> = { otherCamel: ['b/**'] }
            Object.defineProperty(b, '__proto__', {
                value: ['bad2'],
                enumerable: true,
                configurable: true,
                writable: true,
            })
            const r3 = ingressDeepCamelToSnake(
                { audit_matchers: a, auditMatchers: b },
                0,
                new Set(['audit_matchers'])
            ) as Record<string, unknown>
            expect(r3['audit_matchers']).toBe(a)
            expect(r3['auditMatchers']).toBe(b)
            expect(Object.hasOwn(r3['audit_matchers'] as object, '__proto__')).toBe(true)
            expect(Object.hasOwn(r3['auditMatchers'] as object, '__proto__')).toBe(true)

            const r4 = ingressDeepCamelToSnake(
                { auditMatchers: b, audit_matchers: a },
                0,
                new Set(['audit_matchers'])
            ) as Record<string, unknown>
            expect(r4['audit_matchers']).toBe(a)
            expect(r4['auditMatchers']).toBe(b)
            expect(Object.hasOwn(r4['audit_matchers'] as object, '__proto__')).toBe(true)
            expect(Object.hasOwn(r4['auditMatchers'] as object, '__proto__')).toBe(true)
        })
    })

    describe('normalizeDispatchParams --no-agent-healing parity', () => {
        const fakeTool = {
            name: 'record_audit_run',
            description: 'fake',
            group: 'git',
            inputSchema: z.object({
                workspace_id: z.string().optional(),
                project_number: z.number().optional(),
                entry_id: z.number().optional(),
                audit_kind: z.string().optional(),
            }),
            handler: () => Promise.resolve({ success: true }),
        } as unknown as ToolDefinition

        const makeContext = (agentHealing?: boolean): ToolContext =>
            ({
                db: {} as ToolContext['db'],
                config: {
                    ...(agentHealing !== undefined ? { agentHealing } : {}),
                    projectRegistry: {
                        'memory-journal-mcp': { path: 'C:/repo', project_number: 5 },
                    },
                },
            }) as unknown as ToolContext

        it('does not rewrite camelCase, id, or workspaceId when sessionContext.config.agentHealing === false', async () => {
            const res = await normalizeDispatchParams(
                fakeTool,
                { auditKind: 'security', id: 42, workspaceId: 'memory-journal-mcp', workspace: 'memory-journal-mcp' },
                {
                    sessionContext: makeContext(false),
                    projectId: undefined,
                    workspaceId: undefined,
                }
            )
            expect('params' in res).toBe(true)
            if ('params' in res) {
                const p = res.params as Record<string, unknown>
                expect(p['auditKind']).toBe('security')
                expect(p['audit_kind']).toBeUndefined()
                expect(p['id']).toBe(42)
                expect(p['entry_id']).toBeUndefined()
                expect(p['workspaceId']).toBe('memory-journal-mcp')
                expect(p['workspace']).toBe('memory-journal-mcp')
                expect(p['workspace_id']).toBeUndefined()
            }
        })

        it('does not rewrite camelCase, id, or workspaceId when RequestContext.agentHealing === false', async () => {
            const res = await requestContextStorage.run({ agentHealing: false }, () =>
                normalizeDispatchParams(
                    fakeTool,
                    { auditKind: 'comments', id: 7, workspaceId: 'memory-journal-mcp' },
                    {
                        sessionContext: makeContext(true),
                        projectId: undefined,
                        workspaceId: undefined,
                    }
                )
            )
            expect('params' in res).toBe(true)
            if ('params' in res) {
                const p = res.params as Record<string, unknown>
                expect(p['auditKind']).toBe('comments')
                expect(p['audit_kind']).toBeUndefined()
                expect(p['id']).toBe(7)
                expect(p['entry_id']).toBeUndefined()
                expect(p['workspaceId']).toBe('memory-journal-mcp')
                expect(p['workspace_id']).toBeUndefined()
            }
        })

        it('trims valid string workspace_id and leaves numeric workspace_id uncoerced when agentHealing === false', async () => {
            const resStr = await normalizeDispatchParams(
                fakeTool,
                {
                    workspace_id: '  memory-journal-mcp  ',
                    workspaceId: 'other-ws',
                    workspace: 'other-ws',
                },
                {
                    sessionContext: makeContext(false),
                    projectId: undefined,
                    workspaceId: undefined,
                }
            )
            expect('params' in resStr).toBe(true)
            if ('params' in resStr) {
                const p = resStr.params as Record<string, unknown>
                expect(p['workspace_id']).toBe('memory-journal-mcp')
                expect(p['workspaceId']).toBe('other-ws')
                expect(p['workspace']).toBe('other-ws')
            }

            const resNum = await normalizeDispatchParams(
                fakeTool,
                { workspace_id: 123 },
                {
                    sessionContext: makeContext(false),
                    projectId: undefined,
                    workspaceId: undefined,
                }
            )
            expect('params' in resNum).toBe(true)
            if ('params' in resNum) {
                const p = resNum.params as Record<string, unknown>
                expect(p['workspace_id']).toBe(123)
            }
        })
    })
})
