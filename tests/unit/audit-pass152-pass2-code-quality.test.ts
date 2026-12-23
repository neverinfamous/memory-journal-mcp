import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { repoMapAction } from '../../src/cli/commands/admin-repo-map.js'
import { convertKeysToSnakeCase } from '../../src/codemode/api/key-normalizer.js'
import { applyGenericInterceptions } from '../../src/codemode/normalizers/generic-interceptions.js'
import { healAutoContext } from '../../src/codemode/normalizers/shared-utils.js'
import { WorkerSandboxPool } from '../../src/codemode/worker-sandbox-pool.js'
import { createGetReadFindInterceptor } from '../../src/codemode/worker/mj-shim-domains.js'
import { raceWithSandboxTimeout } from '../../src/codemode/worker/nested-exec-payload.js'
import { buildUnverifiedSnippet } from '../../src/handlers/prompts/optimizer-snippets.js'
import { resolveTopLevelScopeAliases } from '../../src/handlers/tools/codemode/session-alias-conflicts.js'
import { handleGrepSearch } from '../../src/handlers/tools/core/dummy-healing/fs-fallbacks.js'
import { normalizeVisualizeRelationshipsInput } from '../../src/handlers/tools/relationship-normalizers.js'
import { formatHostForUrl } from '../../src/transports/http/security.js'
import { sanitizeIssueInput } from '../../src/utils/issue-logger.js'
import { logger } from '../../src/utils/logger.js'

describe('Pass 152 Pass 2 Code-Quality Remediation', () => {
    const tempDirs: string[] = []

    afterEach(() => {
        vi.restoreAllMocks()
        for (const dir of tempDirs.splice(0)) {
            fs.rmSync(dir, { recursive: true, force: true })
        }
    })

    it('P2-M1: repoMapAction honors --dump-config when --no-anchors is passed', async () => {
        const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(((_chunk: unknown, encodingOrCb?: unknown, cb?: unknown) => {
            const done = typeof encodingOrCb === 'function' ? encodingOrCb : typeof cb === 'function' ? cb : undefined
            if (typeof done === 'function') (done as () => void)()
            return true
        }) as typeof process.stdout.write)
        const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
            throw new Error(`EXIT:${String(code ?? 0)}`)
        }) as never)
        const fakeCmd = { name: () => 'repo-map', optsWithGlobals: () => ({}) } as unknown as Parameters<typeof repoMapAction>[1]

        await expect(
            repoMapAction({ anchors: false, dumpConfig: true } as never, fakeCmd)
        ).rejects.toThrow('EXIT:0')
        expect(exitSpy).toHaveBeenCalledWith(0)
        expect(stdoutSpy).toHaveBeenCalledWith(
            expect.stringContaining('"dbPath"'),
            expect.any(Function)
        )
    })

    it('P2-M2: repoMapAction rejects conflicting --default-project on a registered --repo', async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mj-p152-repomap-'))
        tempDirs.push(tmpDir)
        const cfgPath = path.join(tmpDir, 'config.json')
        fs.writeFileSync(
            cfgPath,
            JSON.stringify({
                projectRegistry: {
                    'my-repo': { path: tmpDir, project_number: 5 },
                },
            }),
            'utf8'
        )
        const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
        const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
            throw new Error(`EXIT:${String(code ?? 0)}`)
        }) as never)
        const fakeCmd = { name: () => 'repo-map', optsWithGlobals: () => ({}) } as unknown as Parameters<typeof repoMapAction>[1]

        await expect(
            repoMapAction(
                { repo: 'my-repo', defaultProject: 99, anchors: false, config: cfgPath } as never,
                fakeCmd
            )
        ).rejects.toThrow('EXIT:1')
        expect(exitSpy).toHaveBeenCalledWith(1)
        expect(stderrSpy).toHaveBeenCalledWith(
            expect.stringContaining("Conflicting --default-project 99 for registered project 'my-repo'")
        )
    })

    it('P2-M3: resolveTopLevelScopeAliases accepts numeric project and detects numeric/name conflicts', () => {
        const registry = { 'my-repo': { project_number: 5 } }
        const ok = resolveTopLevelScopeAliases(
            { code: 'return 1', project: 5 } as never,
            registry
        )
        expect(ok).toEqual({
            workspaceInput: undefined,
            repoInput: undefined,
            projectInput: 5,
        })

        const conflict = resolveTopLevelScopeAliases(
            { code: 'return 1', project: 5, project_number: 9 } as never,
            registry
        )
        expect(conflict).toHaveProperty('errorResponse')

        const byName = resolveTopLevelScopeAliases(
            { code: 'return 1', project: 'my-repo' } as never,
            registry
        )
        expect(byName).toEqual({
            workspaceInput: undefined,
            repoInput: undefined,
            projectInput: 5,
        })
    })

    it('P2-M4: convertKeysToSnakeCase does not mutate frozen tags arrays for session summaries', () => {
        const frozenTags = Object.freeze(['audit'])
        const out = convertKeysToSnakeCase(
            {
                content: '## Accomplished\nDone\n## Unfinished / Blocked\nNone',
                tags: frozenTags,
            },
            'createEntry'
        )
        expect(frozenTags).toEqual(['audit'])
        expect(out['tags']).toEqual(['audit', 'session-summary'])
    })

    it('P2-L1: sanitizeIssueInput returns a null-prototype record', () => {
        const out = sanitizeIssueInput({ ok: 'value' }) as Record<string, unknown>
        expect(Object.getPrototypeOf(out)).toBeNull()
        expect(out['ok']).toBe('value')
    })

    it('P2-L2: formatHostForUrl brackets bare IPv6 hosts and leaves IPv4 unchanged', () => {
        expect(formatHostForUrl('::1')).toBe('[::1]')
        expect(formatHostForUrl('127.0.0.1')).toBe('127.0.0.1')
    })

    it('P2-L3: applyGenericInterceptions uses exact GITHUB_METHODS lookup instead of substring regex', () => {
        const nonGithub = applyGenericInterceptions('custom_github_helper', [
            { context: { workspace_id: 'ws-a' } },
        ])
        expect('args' in nonGithub).toBe(true)
        if ('args' in nonGithub) {
            expect((nonGithub.args[0] as Record<string, unknown>)['workspace_id']).toBe('ws-a')
        }

        const github = applyGenericInterceptions('get_github_issues', [
            { context: { workspace_id: 'ws-a' } },
        ])
        expect('args' in github).toBe(true)
        if ('args' in github) {
            expect((github.args[0] as Record<string, unknown>)['workspace_id']).toBeUndefined()
        }
    })

    it('P2-L4: raceWithSandboxTimeout calls unref() on its timeout handle', async () => {
        const unrefSpy = vi.fn()
        const realSetTimeout = globalThis.setTimeout
        vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) => {
            const handle = realSetTimeout(fn, ms)
            handle.unref = unrefSpy
            return handle
        }) as typeof setTimeout)

        const res = await raceWithSandboxTimeout(Promise.resolve(42), 5000)
        expect(res).toBe(42)
        expect(unrefSpy).toHaveBeenCalledTimes(1)
    })

    it('P2-L5: normalizeVisualizeRelationshipsInput preserves non-string q alias for downstream validation', () => {
        const out = normalizeVisualizeRelationshipsInput({ entry_id: 1, q: 123 }) as Record<
            string,
            unknown
        >
        expect(out['tags']).toEqual([123])
    })

    it('P2-L6: buildUnverifiedSnippet logs via logger.debug when getRecentEntries throws', () => {
        const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => undefined)
        const fakeDb = {
            getRecentEntries: () => {
                throw new Error('recent-fail')
            },
        }
        const out = buildUnverifiedSnippet(
            fakeDb as unknown as Parameters<typeof buildUnverifiedSnippet>[0],
            5,
            'ws',
            5
        )
        expect(out).toBe('_Could not fetch unverified entries_')
        expect(debugSpy).toHaveBeenCalledWith(
            'Failed to fetch unverified entries for snippet',
            expect.objectContaining({ error: expect.any(Error) })
        )
    })

    it('buildUnverifiedSnippet preserves audit-driven 0.25-0.89 passed trust scores and flags anomalies', () => {
        const fakeDb = {
            getRecentEntries: () => ({
                entries: [
                    {
                        id: 1,
                        entryType: 'technical_note',
                        tags: ['commit-narrative'],
                        trustScore: 0.54,
                        impactScore: 0.5,
                        validationStatus: 'passed',
                        content: 'Valid audit-driven trust entry',
                    },
                    {
                        id: 2,
                        entryType: 'technical_note',
                        tags: ['commit-narrative'],
                        trustScore: 0.0,
                        impactScore: 0.5,
                        validationStatus: 'failed',
                        content: 'Valid failed entry calibrated at 0.00',
                    },
                    {
                        id: 3,
                        entryType: 'technical_note',
                        tags: ['commit-narrative'],
                        trustScore: 0.95,
                        impactScore: 0.3,
                        validationStatus: 'none',
                        content: 'Unverified entry with validationStatus none',
                    },
                    {
                        id: 4,
                        entryType: 'technical_note',
                        tags: ['commit-narrative'],
                        trustScore: 0.1,
                        impactScore: 0.3,
                        validationStatus: 'passed',
                        content: 'Out-of-range low trust score below 0.25 baseline',
                    },
                    {
                        id: 5,
                        entryType: 'technical_note',
                        tags: ['commit-narrative'],
                        trustScore: 0.5,
                        impactScore: 0.3,
                        validationStatus: 'failed',
                        content: 'Contradictory failed validation with positive trust',
                    },
                    {
                        id: 6,
                        entryType: 'technical_note',
                        tags: ['commit-narrative'],
                        trustScore: -0.1,
                        impactScore: 0.3,
                        validationStatus: 'failed',
                        content: 'Negative failed trust anomaly',
                    },
                    {
                        id: 7,
                        entryType: 'technical_note',
                        tags: ['commit-narrative'],
                        trustScore: Number.NaN,
                        impactScore: 0.3,
                        validationStatus: 'failed',
                        content: 'NaN failed trust anomaly',
                    },
                    {
                        id: 8,
                        entryType: 'technical_note',
                        tags: null as unknown as string[],
                        trustScore: 0.9,
                        impactScore: 0.3,
                        validationStatus: 'unknown' as unknown as 'none',
                        content: null as unknown as string,
                    },
                    {
                        id: 9,
                        entryType: 'technical_note',
                        tags: ['commit-narrative', 'docs'],
                        trustScore: 0.25,
                        impactScore: 0.1,
                        validationStatus: 'none',
                        content: 'Valid docs/config commit-narrative baseline',
                    },
                    {
                        id: 10,
                        entryType: 'technical_note',
                        tags: ['commit-narrative'],
                        trustScore: 0.5,
                        impactScore: 0.3,
                        validationStatus: 'none',
                        content: 'Inflated commit-narrative with validationStatus none',
                    },
                    {
                        id: 11,
                        entryType: 'project_decision',
                        tags: ['architecture'],
                        trustScore: 0.25,
                        impactScore: 0.5,
                        validationStatus: 'none',
                        content: 'Unverified non-commit decision at 0.25 baseline',
                    },
                ],
            }),
        }
        const out = buildUnverifiedSnippet(
            fakeDb as unknown as Parameters<typeof buildUnverifiedSnippet>[0],
            15,
            'ws',
            5
        )
        expect(out).not.toContain('Valid audit-driven trust entry')
        expect(out).not.toContain('Valid failed entry calibrated at 0.00')
        expect(out).not.toContain('Valid docs/config commit-narrative baseline')
        expect(out).toContain('Unverified entry with validationStatus none')
        expect(out).toContain('Inflated commit-narrative with validationStatus none')
        expect(out).toContain('Unverified non-commit decision at 0.25 baseline')
        expect(out).toContain('Out-of-range low trust score below 0.25 baseline')
        expect(out).toContain('Contradictory failed validation with positive trust')
        expect(out).toContain('Negative failed trust anomaly')
        expect(out).toContain('NaN failed trust anomaly')
        expect(out).toContain('ID: 8 | Type: technical_note | Tags: ')
        expect(
            buildUnverifiedSnippet(
                fakeDb as unknown as Parameters<typeof buildUnverifiedSnippet>[0],
                -1,
                'ws',
                5
            )
        ).toBe('_No unverified entries found._')

        // Verify streaming 60_000 char budget truncation without slicing multi-MB joined strings
        const hugeDb = {
            getRecentEntries: () => ({
                entries: Array.from({ length: 80 }, (_, idx) => ({
                    id: idx + 100,
                    entryType: 'technical_note',
                    tags: ['commit-narrative'],
                    trustScore: 0.5,
                    impactScore: 0.3,
                    validationStatus: 'none',
                    content: 'x'.repeat(1200),
                })),
            }),
        }
        const truncatedOut = buildUnverifiedSnippet(
            hugeDb as unknown as Parameters<typeof buildUnverifiedSnippet>[0],
            80,
            'ws',
            5
        )
        expect(truncatedOut).toContain('... [additional entries truncated]')
        expect(truncatedOut.length).toBeLessThanOrEqual(60_050)
    })

    it('P3-M1: resolveTopLevelScopeAliases rejects numeric-string project conflicting with project_number', () => {
        const conflict = resolveTopLevelScopeAliases(
            { code: 'return 1', project: '5', project_number: 6 } as never,
            {}
        )
        expect(conflict).toHaveProperty('errorResponse')

        const ok = resolveTopLevelScopeAliases(
            { code: 'return 1', project: '5' } as never,
            {}
        )
        expect(ok).toEqual({
            workspaceInput: undefined,
            repoInput: undefined,
            projectInput: '5',
        })
    })

    it('P3-L1: healAutoContext copy-on-write clones caller-owned auto_context objects', () => {
        const frozen = Object.freeze({ commit_sha: 'abc123' })
        const result: Record<string, unknown> = { auto_context: frozen }
        healAutoContext(result)
        expect(frozen).toEqual({ commit_sha: 'abc123' })
        expect(result['auto_context']).toEqual({ commits: ['abc123'] })
    })

    it('P3-L2: WorkerSandboxPool.lifecycleSweep skips workers in reservedSandboxes', () => {
        const pool = new WorkerSandboxPool({ minInstances: 0, maxWorkerAgeMs: 1, idleTimeoutMs: 1 })
        try {
            const disposeSpy = vi.fn()
            const fakeWorker = {
                isDisposed: false,
                isBusy: false,
                createdAt: 0,
                lastUsedAt: 0,
                dispose: disposeSpy,
            }
            const internal = pool as unknown as {
                pool: unknown[]
                reservedSandboxes: Set<unknown>
                lifecycleSweep: () => void
            }
            internal.pool.push(fakeWorker)
            internal.reservedSandboxes.add(fakeWorker)
            internal.lifecycleSweep()
            expect(disposeSpy).not.toHaveBeenCalled()
            expect(internal.pool).toContain(fakeWorker)
        } finally {
            pool.dispose()
        }
    })

    it('P3-L3: handleGrepSearch omits undefined interpolation when search_path is absent', async () => {
        const res = (await handleGrepSearch('grep_search', { query: 'needle' })) as Record<
            string,
            unknown
        >
        expect(res['success']).toBe(false)
        expect(String(res['error'])).not.toContain("'undefined'")
        expect(String(res['error'])).toContain("No 'search_path' was provided")
    })

    it('P4-L1: healAutoContext preserves canonical commits when undefined alias keys exist', () => {
        const objResult: Record<string, unknown> = {
            auto_context: { commits: ['abc123'], commit_shas: undefined },
        }
        healAutoContext(objResult)
        expect(objResult['auto_context']).toEqual({ commits: ['abc123'] })

        const strResult: Record<string, unknown> = {
            auto_context: JSON.stringify({ commits: ['def456'], commit_sha: 'override' }),
        }
        healAutoContext(strResult)
        expect(JSON.parse(String(strResult['auto_context']))).toEqual({
            commits: ['def456'],
            commit_sha: 'override',
        })
    })

    it('P4-L2: createGetReadFindInterceptor routes { entry_id: undefined, query } to searchFn', () => {
        const getFn = vi.fn(() => 'got')
        const searchFn = vi.fn(() => 'searched')
        const interceptor = createGetReadFindInterceptor(
            { core: { getEntryById: getFn }, search: { searchEntries: searchFn } },
            {}
        )
        expect(interceptor({ entry_id: undefined, query: 'foo' })).toBe('searched')
        expect(searchFn).toHaveBeenCalledTimes(1)
        expect(getFn).not.toHaveBeenCalled()
    })
})
