import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { wrapRootApiProxy } from '../../src/codemode/worker/api-proxy-trap.js'
import {
    GitAnalyzePatternsOptionsSchema,
    GitHistoryOptionsSchema,
    GitHistoryOptionsSchemaMcp,
    GitReleaseInfoOptionsSchema,
    GitReleaseInfoOptionsSchemaMcp,
    GitSearchOptionsSchema,
    GitSearchOptionsSchemaMcp,
    GitUnreleasedOptionsSchema,
    normalizeGitHistoryInput,
    normalizeGitReleaseInfoInput,
    normalizeGitSearchInput,
} from '../../src/handlers/tools/git-schemas.js'
import { CheckEntryStalenessParseSchema } from '../../src/handlers/tools/git-staleness-schemas.js'
import { ListDeletedEntriesStrictSchema } from '../../src/handlers/tools/search/misc-tools.js'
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

    describe('git and search strict schema --no-agent-healing parity', () => {
        it('returns aliased git inputs untouched from normalizers when agentHealing is false', () => {
            requestContextStorage.run({ agentHealing: false }, () => {
                const histInput = { max_count: 5, limit: 5, sort_by: 'date', tech_debt_audit: true }
                expect(normalizeGitHistoryInput(histInput)).toBe(histInput)

                const searchInput = { query: 'feat', max_count: 3, project_number: '5' }
                expect(normalizeGitSearchInput(searchInput)).toBe(searchInput)

                const releaseInput = { project_number: '5' }
                expect(normalizeGitReleaseInfoInput(releaseInput)).toBe(releaseInput)
            })
        })

        it('rejects alias keys on strict git schemas when agentHealing is false while accepting canonical keys', () => {
            requestContextStorage.run({ agentHealing: false }, () => {
                expect(GitHistoryOptionsSchema.safeParse({ repo_name: 'r' }).success).toBe(false)
                expect(GitHistoryOptionsSchema.safeParse({ workspaceId: 'ws' }).success).toBe(false)
                expect(GitHistoryOptionsSchema.safeParse({ repo: 'r', workspace_id: 'ws' }).success).toBe(true)

                expect(GitSearchOptionsSchema.safeParse({ query: 'q', repo_name: 'r' }).success).toBe(false)
                expect(GitSearchOptionsSchema.safeParse({ query: 'q', workspaceId: 'ws' }).success).toBe(false)
                expect(GitSearchOptionsSchema.safeParse({ query: 'q', repo: 'r', workspace_id: 'ws' }).success).toBe(true)

                expect(GitReleaseInfoOptionsSchema.safeParse({ repo_name: 'r' }).success).toBe(false)
                expect(GitReleaseInfoOptionsSchema.safeParse({ workspaceId: 'ws' }).success).toBe(false)
                expect(GitReleaseInfoOptionsSchema.safeParse({ repo: 'r', workspace_id: 'ws' }).success).toBe(true)

                for (const payload of [
                    { max_count: 5 },
                    { limit: 5 },
                    { repo_name: 'r' },
                    { workspaceId: 'ws' },
                ]) {
                    expect(GitUnreleasedOptionsSchema.safeParse(payload).success).toBe(false)
                    expect(GitAnalyzePatternsOptionsSchema.safeParse(payload).success).toBe(false)
                }
                expect(GitUnreleasedOptionsSchema.safeParse({ maxCount: 5, repo: 'r', workspace_id: 'ws' }).success).toBe(true)
                expect(GitAnalyzePatternsOptionsSchema.safeParse({ maxCount: 5, repo: 'r', workspace_id: 'ws' }).success).toBe(true)

                for (const payload of [
                    { max_count: 5 },
                    { limit: 5 },
                    { sort_by: 'date' },
                    { tech_debt_audit: true },
                    { repo_name: 'r' },
                    { workspaceId: 'ws' },
                ]) {
                    expect(GitHistoryOptionsSchemaMcp.safeParse(payload).success).toBe(false)
                    expect(GitSearchOptionsSchemaMcp.safeParse(payload).success).toBe(false)
                }
                expect(GitReleaseInfoOptionsSchemaMcp.safeParse({ repo_name: 'r' }).success).toBe(false)
                expect(GitReleaseInfoOptionsSchemaMcp.safeParse({ workspaceId: 'ws' }).success).toBe(false)
                expect(GitReleaseInfoOptionsSchemaMcp.parse({ project_number: '5' }).project_number).toBe('5')
            })
        })

        it('rejects camelCase aliases on CheckEntryStalenessParseSchema and ListDeletedEntriesStrictSchema when agentHealing is false', () => {
            requestContextStorage.run({ agentHealing: false }, () => {
                for (const payload of [
                    { entryId: 1 },
                    { entryIds: [1] },
                    { statusFilter: 'stale' },
                    { workspaceId: 'test-ws' },
                    { projectNumber: 5 },
                    { includeInvalidated: true },
                    { includeDownstreamImpact: true },
                    { transitionsOnly: true },
                ]) {
                    expect(CheckEntryStalenessParseSchema.safeParse(payload).success).toBe(false)
                }
                expect(
                    CheckEntryStalenessParseSchema.safeParse({
                        entry_id: 1,
                        workspace_id: 'test-ws',
                        project_number: 5,
                        include_invalidated: true,
                        include_downstream_impact: true,
                        transitions_only: true,
                    }).success
                ).toBe(true)

                expect(ListDeletedEntriesStrictSchema.safeParse({ workspaceId: 'test-ws' }).success).toBe(false)
                expect(ListDeletedEntriesStrictSchema.safeParse({ projectNumber: 5 }).success).toBe(false)
                expect(
                    ListDeletedEntriesStrictSchema.safeParse({ workspace_id: 'test-ws', project_number: 5 }).success
                ).toBe(true)
            })
        })

        it('keeps aliases accepted and conflicts rejected when agentHealing is true', () => {
            requestContextStorage.run({ agentHealing: true }, () => {
                expect(GitHistoryOptionsSchema.safeParse({ repo_name: 'r', workspaceId: 'ws' }).success).toBe(true)
                expect(GitUnreleasedOptionsSchema.safeParse({ max_count: 5, repo_name: 'r' }).success).toBe(true)
                expect(GitUnreleasedOptionsSchema.safeParse({ maxCount: 2, limit: 5 }).success).toBe(false)
                expect(CheckEntryStalenessParseSchema.safeParse({ entryId: 1, workspaceId: 'test-ws' }).success).toBe(true)
                expect(ListDeletedEntriesStrictSchema.safeParse({ workspaceId: 'test-ws', projectNumber: 5 }).success).toBe(true)
            })
        })
    })

    describe('.dockerignore runtime artifact parity with .gitignore', () => {
        it('excludes runtime backup, audit, WAL, secret, and test-server entries from Docker build context', () => {
            const lines = new Set(
                readFileSync(resolve(process.cwd(), '.dockerignore'), 'utf8')
                    .split(/\r?\n/)
                    .map((line) => line.trim())
                    .filter((line) => line.length > 0 && !line.startsWith('#'))
            )
            for (const required of ['backups/', 'mcp-audit.jsonl', '*.db-shm', '*.db-wal', 'secrets.env', 'test-server/']) {
                expect(lines.has(required), `.dockerignore missing ${required}`).toBe(true)
            }
        })
    })
})
