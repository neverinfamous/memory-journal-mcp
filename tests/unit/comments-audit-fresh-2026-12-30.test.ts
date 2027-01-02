import { describe, expect, it, vi } from 'vitest'
import { resolveEffectiveSandboxTimeout } from '../../src/codemode/worker-sandbox-helpers.js'
import { scanQuotedLiteral } from '../../src/codemode/security-stripper-escapes.js'
import { recoverFromContextField } from '../../src/handlers/tools/codemode/context-payload-recovery.js'
import { isOffsetInNonCodeSpan, buildNonCodeSpans } from '../../src/handlers/tools/codemode/code-healer-rewrites.js'
import { preprocessTeamSortByOnly } from '../../src/handlers/tools/team/schemas/search-preprocessors.js'
import { preprocessSortByOnly } from '../../src/handlers/tools/core/read-schemas.js'
import { getTeamExportTools } from '../../src/handlers/tools/team/export-tools.js'
import { ERROR_CATEGORIES } from '../../src/types/error-types.js'
import { ErrorFieldsMixin } from '../../src/utils/errors/error-response-fields.js'
import { requestContextStorage } from '../../src/utils/request-context.js'
import { IssuesManager } from '../../src/github/github-integration/issues.js'
import { filterDeletableIds } from '../../src/handlers/tools/team/admin-tools/batch-delete-helpers.js'
import { getTeamCoreTools } from '../../src/handlers/tools/team/core-tools.js'
import { checkCodemodeTagScopeParity, checkStandardTestWsProjectNumber } from '../../test-server/scripts/validate-tools-scope.mjs'
import type { ToolContext } from '../../src/types/index.js'

describe('comments audit fresh regression tests (2026-12-30)', () => {
    it('resolveEffectiveSandboxTimeout falls back to 30000 on non-finite or non-positive defaultMs', () => {
        expect(resolveEffectiveSandboxTimeout(undefined, Number.NaN)).toBe(30000)
        expect(resolveEffectiveSandboxTimeout(undefined, 0)).toBe(30000)
        expect(resolveEffectiveSandboxTimeout(undefined, -500)).toBe(30000)
        expect(resolveEffectiveSandboxTimeout(undefined, Number.POSITIVE_INFINITY)).toBe(30000)
        expect(resolveEffectiveSandboxTimeout(5000, Number.NaN)).toBe(5000)
    })

    it('scanQuotedLiteral ignores >256 leading whitespace chars before escaped sensitive token', () => {
        const leadingWs = ' '.repeat(300)
        const src = `${leadingWs}\\x63onstructor'`
        const res = scanQuotedLiteral(src, 0, "'")
        expect(res.content).toBe('constructor')
        expect(res.sensitive).toBe(true)
    })

    it('recoverFromContextField validates nested control flags before code/script early returns', () => {
        expect(() =>
            recoverFromContextField({ code: 'return 1', readonly: false }, { readonly: true })
        ).toThrow(/readonly/i)
        expect(() =>
            recoverFromContextField({ script: 'return 1', dry_run: true }, { dryRun: false })
        ).toThrow(/dry/i)
    })

    it('recoverFromContextField enforces 50 KiB cap on synthesized structured record code', () => {
        const oversizedContent = 'x'.repeat(60 * 1024)
        const res = recoverFromContextField({
            action: 'create',
            content: oversizedContent,
        })
        expect(res).toBeDefined()
        expect(typeof res === 'object' && res !== null && 'earlyReturn' in res).toBe(true)
        if (typeof res === 'object' && res !== null && 'earlyReturn' in res) {
            expect(res.earlyReturn['code']).toBe('VALIDATION_ERROR')
            expect(String(res.earlyReturn['error'])).toMatch(/51200/)
        }
    })

    it('code-healer-rewrites syncs delimiter token state across string and regex literals before newlines', () => {
        const src = `const a = 'hello'\nconst b = /foo/\nconst c = 1`
        const spans = buildNonCodeSpans(src)
        expect(isOffsetInNonCodeSpan(spans, src.indexOf('hello'))).toBe(true)
        expect(isOffsetInNonCodeSpan(spans, src.indexOf('foo'))).toBe(true)
        expect(isOffsetInNonCodeSpan(spans, src.indexOf('const b'))).toBe(false)
        expect(isOffsetInNonCodeSpan(spans, src.indexOf('const c'))).toBe(false)
    })

    it('preprocessTeamSortByOnly and preprocessSortByOnly promote unambiguous sort aliases and preserve conflicts fail-closed', () => {
        const directionOnly = { sort: 'asc', order: 'desc', limit: 10 }
        expect(preprocessTeamSortByOnly(directionOnly)).toBe(directionOnly)
        expect(preprocessSortByOnly(directionOnly)).toBe(directionOnly)

        expect(preprocessTeamSortByOnly({ order_by: 'date', limit: 10 })).toEqual({
            sort_by: 'timestamp',
            limit: 10,
        })
        expect(preprocessTeamSortByOnly({ sort: 'relevance', limit: 10 })).toEqual({
            sort_by: 'importance',
            limit: 10,
        })
        expect(preprocessTeamSortByOnly({ sortBy: 'blended', limit: 10 })).toEqual({
            sort_by: 'blended',
            limit: 10,
        })
        expect(preprocessSortByOnly({ order_by: 'date', limit: 10 })).toEqual({
            sort_by: 'timestamp',
            limit: 10,
        })

        const aliasConflict = { order_by: 'timestamp', sort: 'importance', limit: 10 }
        expect(preprocessTeamSortByOnly(aliasConflict)).toBe(aliasConflict)
        expect(preprocessSortByOnly(aliasConflict)).toBe(aliasConflict)

        const canonicalConflict = { sort_by: 'timestamp', order_by: 'importance', limit: 10 }
        expect(preprocessTeamSortByOnly(canonicalConflict)).toBe(canonicalConflict)
        expect(preprocessSortByOnly(canonicalConflict)).toBe(canonicalConflict)

        const noHealInput = { order_by: 'date', limit: 10 }
        requestContextStorage.run({ agentHealing: false }, () => {
            expect(preprocessTeamSortByOnly(noHealInput)).toBe(noHealInput)
            expect(preprocessSortByOnly(noHealInput)).toBe(noHealInput)
        })
    })

    it('ERROR_CATEGORIES drives ErrorFieldsMixin description while keeping legacy strings accepted', () => {
        const desc = ErrorFieldsMixin.shape.category.description ?? ''
        for (const cat of ERROR_CATEGORIES) {
            expect(desc).toContain(cat)
        }
        expect(ErrorFieldsMixin.parse({ category: 'auth' })).toEqual({ category: 'auth' })
    })

    it('team_export_entries passes exact limit to searchByDateRange without defensive over-fetching', async () => {
        const searchByDateRange = vi.fn().mockReturnValue({ entries: [], nextCursor: undefined })
        const ctx = {
            db: {} as ToolContext['db'],
            teamDb: {
                searchByDateRange,
                getAuthorsForEntries: vi.fn().mockReturnValue(new Map()),
            } as unknown as ToolContext['teamDb'],
            config: {
                projectRegistry: {
                    'my-repo': { path: '/repo', project_number: 5 },
                },
            },
        } as unknown as ToolContext
        const tool = getTeamExportTools(ctx).find((t) => t.name === 'team_export_entries')
        expect(tool).toBeDefined()
        const res = (await tool!.handler({
            workspace_id: 'my-repo',
            project_number: 5,
            entry_type: 'technical_note',
            limit: 7,
        })) as Record<string, unknown>
        expect(res['success']).toBe(true)
        expect(searchByDateRange).toHaveBeenCalledTimes(1)
        const opts = searchByDateRange.mock.calls[0]?.[2] as { limit?: number; entryType?: string }
        expect(opts.limit).toBe(7)
        expect(opts.entryType).toBe('technical_note')
    })

    it('IssuesManager.getIssues does not cache exhaustive=true when truncating a partial page at cappedLimit', async () => {
        const cache = new Map<string, unknown>()
        const listForRepo = vi.fn().mockResolvedValue({
            data: Array.from({ length: 50 }, (_, idx) => ({
                number: idx + 1,
                title: `Issue ${String(idx + 1)}`,
                html_url: `https://github.com/org/repo/issues/${String(idx + 1)}`,
                state: 'open',
                milestone: null,
            })),
        })
        const manager = new IssuesManager({
            octokit: { issues: { listForRepo } },
            getCached: (key: string) => cache.get(key) ?? null,
            setCache: (key: string, val: unknown) => {
                cache.set(key, val)
            },
        } as unknown as ConstructorParameters<typeof IssuesManager>[0])

        const first = await manager.getIssues('org', 'repo', 'open', 20)
        expect(first).toHaveLength(20)
        const cachedEntry = cache.get('issues:org:repo:open') as { exhaustive?: boolean } | undefined
        expect(cachedEntry?.exhaustive).toBe(false)

        const second = await manager.getIssues('org', 'repo', 'open', 50)
        expect(second).toHaveLength(50)
        expect(listForRepo).toHaveBeenCalledTimes(2)
    })

    it('team_get_recent accepts undefined params without throwing a Zod object-expected error', async () => {
        const searchEntries = vi.fn().mockReturnValue({ entries: [], nextCursor: undefined })
        const ctx = {
            db: {} as ToolContext['db'],
            teamDb: {
                searchEntries,
                getAuthorsForEntries: vi.fn().mockReturnValue(new Map()),
            } as unknown as ToolContext['teamDb'],
            config: {
                defaultWorkspaceId: 'my-repo',
                defaultProjectNumber: 5,
                projectRegistry: {
                    'my-repo': { path: '/repo', project_number: 5 },
                },
            },
        } as unknown as ToolContext
        const tool = getTeamCoreTools(ctx).find((t) => t.name === 'team_get_recent')
        expect(tool).toBeDefined()
        const result = (await tool!.handler(undefined)) as Record<string, unknown>
        expect(result).toMatchObject({ success: true, entries: [] })
        expect(searchEntries).toHaveBeenCalledTimes(1)
    })

    it('filterDeletableIds allows orphaned-project legacy entries when context matches registered workspace', () => {
        const entry = {
            id: 42,
            workspaceId: 'my-repo',
            projectNumber: 99,
        }
        const teamDb = {
            isTeamRbacActive: () => false,
            getEntriesByIds: () => new Map([[42, entry]]),
            getAuthorsForEntries: () => new Map([[42, 'alice']]),
        } as unknown as Parameters<typeof filterDeletableIds>[0]
        const context = {
            config: {
                projectRegistry: {
                    'my-repo': { path: '/repo', project_number: 5 },
                },
            },
        } as unknown as ToolContext

        const withCtx = filterDeletableIds(teamDb, {
            context,
            entryIds: [42],
            wsId: 'my-repo',
            projectNumber: 5,
            currentUser: 'alice',
            callerRole: 'admin',
        })
        expect('validIds' in withCtx && withCtx.validIds).toEqual([42])

        const withoutCtx = filterDeletableIds(teamDb, {
            entryIds: [42],
            wsId: 'my-repo',
            projectNumber: 5,
            currentUser: 'alice',
            callerRole: 'admin',
        })
        expect('notFound' in withoutCtx && withoutCtx.notFound).toEqual([42])
    })

    it('checkStandardTestWsProjectNumber scans Command column in 4-column markdown tables', () => {
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
        try {
            const trackFiles = new Map([
                [
                    'standard',
                    [
                        {
                            file: 'test-sample.md',
                            content: [
                                '| # | Test | Command | Expected |',
                                '|---|------|---------|----------|',
                                '| 1 | create | `create_entry({ workspace_id: "test-ws", content: "hi" })` | ok |',
                            ].join('\n'),
                        },
                    ],
                ],
            ])
            const extractParenBody = (text: string, openIdx: number): string | null => {
                const closeIdx = text.indexOf(')', openIdx)
                return closeIdx === -1 ? null : text.slice(openIdx + 1, closeIdx)
            }
            expect(checkStandardTestWsProjectNumber(trackFiles, extractParenBody)).toBe(false)
            expect(errorSpy).toHaveBeenCalled()
        } finally {
            errorSpy.mockRestore()
        }
    })

    it('checkCodemodeTagScopeParity scopes outer mj_execute_code hint to enclosing section', () => {
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
        try {
            const trackFiles = new Map([
                [
                    'codemode',
                    [
                        {
                            file: 'test-cm-sample.md',
                            content: [
                                '### Section 1',
                                'Execute with `mj_execute_code` workspace_id: "test-ws"',
                                '```javascript',
                                'await mj.core.createEntry({ workspace_id: "test-ws", project_number: 999, content: "ok" })',
                                'await mj.admin.mergeTags({ source_tag: "a", target_tag: "b" })',
                                '```',
                                '',
                                '### Section 2',
                                '```javascript',
                                'await mj.core.createEntry({ workspace_id: "test-ws", project_number: 999, content: "ok" })',
                                'await mj.admin.mergeTags({ source_tag: "a", target_tag: "b" /* workspace_id: "test-ws" */ })',
                                '```',
                            ].join('\n'),
                        },
                    ],
                ],
            ])
            const extractParenBody = (text: string, openIdx: number): string | null => {
                const closeIdx = text.indexOf(')', openIdx)
                return closeIdx === -1 ? null : text.slice(openIdx + 1, closeIdx)
            }
            expect(checkCodemodeTagScopeParity(trackFiles, extractParenBody)).toBe(false)
            expect(errorSpy).toHaveBeenCalledTimes(1)
            const reported = errorSpy.mock.calls[0]?.[1] as string[] | undefined
            expect(reported).toEqual(['codemode/test-cm-sample.md:11'])
        } finally {
            errorSpy.mockRestore()
        }
    })
})
