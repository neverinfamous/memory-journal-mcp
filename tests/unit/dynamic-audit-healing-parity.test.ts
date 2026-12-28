import { describe, expect, it, vi } from 'vitest'
import { wrapRootApiProxy } from '../../src/codemode/worker/api-proxy-trap.js'
import { preprocessRelationshipItem } from '../../src/handlers/tools/schemas/constants-and-primitives.js'
import { healAgentHallucinations } from '../../src/handlers/tools/schemas/hallucination-healer.js'
import {
    normalizeLinkEntriesInput,
    normalizeUnlinkEntriesInput,
    normalizeVisualizeRelationshipsInput,
} from '../../src/handlers/tools/relationship-normalizers.js'
import { CreateEntrySchema } from '../../src/handlers/tools/core/schemas.js'
import { TeamCreateEntrySchema } from '../../src/handlers/tools/team/schemas/core-search-schemas.js'
import { requestContextStorage } from '../../src/utils/request-context.js'

describe('dynamic-audit healing and --no-agent-healing parity', () => {
    describe('mj.reportProgress under healingEnabled: false', () => {
        it('exposes and invokes reportProgress while keeping healing-only top-level methods hidden', () => {
            const called: { group: string; method: string; args: unknown[] }[] = []
            const createMethodProxyFn = vi.fn(
                (group: string, method: string) =>
                    (...args: unknown[]): unknown => {
                        called.push({ group, method, args })
                        return 'ok'
                    }
            )
            const methods: Record<string, string[]> = {
                core: ['create_entry'],
                _topLevel: ['reportProgress', 'createEntry'],
            }
            const topLevelMethods = ['reportProgress', 'createEntry']
            const topLevelSet = new Set(topLevelMethods)

            const proxy = wrapRootApiProxy(
                {},
                methods,
                undefined,
                false,
                topLevelMethods,
                topLevelSet,
                createMethodProxyFn,
                false
            )

            expect('reportProgress' in proxy).toBe(true)
            expect(Object.keys(proxy)).toContain('reportProgress')
            const desc = Object.getOwnPropertyDescriptor(proxy, 'reportProgress')
            expect(desc?.enumerable).toBe(true)
            expect(typeof desc?.get).toBe('function')

            const reportProgress = proxy['reportProgress']
            expect(typeof reportProgress).toBe('function')
            expect((reportProgress as (p: number, t: number) => unknown)(1, 2)).toBe('ok')
            expect(called).toEqual([{ group: '_topLevel', method: 'reportProgress', args: [1, 2] }])

            expect('createEntry' in proxy).toBe(false)
            expect(proxy['createEntry']).toBeUndefined()
            expect(Object.keys(proxy)).not.toContain('createEntry')
        })

        it('preserves reportProgress when api has extra keys under healingEnabled: false', () => {
            const createMethodProxyFn = vi.fn((group: string, method: string) => () => `${group}.${method}`)
            const proxy = wrapRootApiProxy(
                { customExtraKey: true },
                { core: ['create_entry'], _topLevel: ['reportProgress', 'createEntry'] },
                undefined,
                false,
                ['reportProgress', 'createEntry'],
                new Set(['reportProgress', 'createEntry']),
                createMethodProxyFn,
                false
            )

            expect('reportProgress' in proxy).toBe(true)
            expect(Object.keys(proxy)).toContain('reportProgress')
            expect('createEntry' in proxy).toBe(false)
            expect(proxy['createEntry']).toBeUndefined()
        })
    })

    describe('preprocessRelationshipItem --no-agent-healing gating', () => {
        it('returns raw item unchanged when agentHealing is false', () => {
            requestContextStorage.run({ agentHealing: false }, () => {
                expect(preprocessRelationshipItem(42)).toBe(42)
                const aliased = { target_id: '42', relation_type: 'follows' }
                expect(preprocessRelationshipItem(aliased)).toBe(aliased)

                const createResult = CreateEntrySchema.safeParse({
                    content: 'strict test',
                    workspace_id: 'test-ws',
                    project_number: 999,
                    relationships: [aliased],
                })
                expect(createResult.success).toBe(false)

                const teamResult = TeamCreateEntrySchema.safeParse({
                    content: 'strict team test',
                    workspace_id: 'test-ws',
                    project_number: 999,
                    relationships: [42],
                })
                expect(teamResult.success).toBe(false)
            })
        })

        it('heals bare IDs, aliases, and follows synonym when agentHealing is enabled', () => {
            requestContextStorage.run({ agentHealing: true }, () => {
                expect(preprocessRelationshipItem(42)).toEqual({
                    targetId: 42,
                    relationType: 'references',
                })
                expect(
                    preprocessRelationshipItem({ target_id: '23764', relation_type: 'follows' })
                ).toEqual({
                    targetId: 23764,
                    relationType: 'evolves_from',
                })
            })
        })
    })

    describe('follows relationship synonym parity', () => {
        it('normalizes follows to evolves_from across link, unlink, visualize, and top-level healer', () => {
            requestContextStorage.run({ agentHealing: true }, () => {
                expect(
                    normalizeLinkEntriesInput({
                        from_entry_id: 1,
                        to_entry_id: 2,
                        relationship_type: 'follows',
                    })
                ).toEqual({
                    from_entry_id: 1,
                    to_entry_id: 2,
                    relationship_type: 'evolves_from',
                })

                expect(
                    normalizeUnlinkEntriesInput({
                        from_entry_id: 1,
                        to_entry_id: 2,
                        relationship_type: 'follows',
                    })
                ).toEqual({
                    from_entry_id: 1,
                    to_entry_id: 2,
                    relationship_type: 'evolves_from',
                })

                expect(
                    normalizeVisualizeRelationshipsInput({
                        entry_id: 1,
                        relationship_type: 'follows',
                    })
                ).toEqual({
                    entry_id: 1,
                    relationship_type: 'evolves_from',
                })

                const healed = healAgentHallucinations({
                    content: 'Follow-up note',
                    follows: 99,
                }) as Record<string, unknown>
                expect(healed['follows']).toBeUndefined()
                expect(healed['relationships']).toEqual([
                    { targetId: 99, relationType: 'evolves_from' },
                ])
            })
        })
    })

    describe('benign anchor role metadata handling', () => {
        it('strips string role metadata during default healing without setting status stale', () => {
            const healed = requestContextStorage.run({ agentHealing: true }, () =>
                healAgentHallucinations({
                    content: 'Anchor note',
                    anchors: [
                        {
                            anchor_path: 'src/index.ts',
                            anchor_type: 'file',
                            role: 'modified',
                        },
                    ],
                })
            ) as { anchors: Record<string, unknown>[] }

            expect(healed.anchors).toHaveLength(1)
            expect(healed.anchors[0]?.['anchor_path']).toBe('src/index.ts')
            expect(healed.anchors[0]?.['anchor_type']).toBe('file')
            expect('role' in (healed.anchors[0] ?? {})).toBe(false)
            expect(healed.anchors[0]?.['status']).toBeUndefined()
        })

        it('rejects anchor role metadata when agentHealing is false', () => {
            requestContextStorage.run({ agentHealing: false }, () => {
                const parsed = CreateEntrySchema.safeParse({
                    content: 'Strict anchor note',
                    workspace_id: 'test-ws',
                    project_number: 999,
                    anchors: [
                        {
                            anchor_path: 'src/index.ts',
                            anchor_type: 'file',
                            role: 'modified',
                        },
                    ],
                })
                expect(parsed.success).toBe(false)
            })
        })
    })
})
