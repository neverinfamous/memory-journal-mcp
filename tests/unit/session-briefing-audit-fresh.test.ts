import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { DEFAULT_BRIEFING_CONFIG } from '../../src/handlers/resources/briefing-config.js'
import {
    deepFreezeProjectRegistry,
    filterRegistryForNetworkTransport,
    stripRemovedNetworkDefaultScope,
} from '../../src/utils/project-registry-guards.js'
import { utf8ByteLength, truncateUtf8BytesSafe } from '../../src/utils/utf8-budget.js'
import { extractRawPromptAuditScope } from '../../src/audit/audit-prompt-codemode-scope.js'
import {
    getGraphNeighborhoodResourceDefinitions,
    getGraphResourceDefinitions,
} from '../../src/handlers/resources/graph.js'
import { getStalenessResourceDefinitions } from '../../src/handlers/resources/staleness.js'
import { formatCiDisplay } from '../../src/handlers/resources/core/briefing/user-message-sections.js'
import { handlePrompt } from '../../src/handlers/tools/core/dummy-healing/mcp-prompt-fallbacks.js'
import { parseToolFilter } from '../../src/filtering/tool-filter.js'
import { getProjectTools } from '../../src/handlers/tools/admin/project-tools.js'
import {
    createInitialConfigState,
    mergeNetworkAwareCliAndDiskRegistry,
} from '../../src/utils/config-manager-layers.js'
import { deriveEffectiveConfig } from '../../src/utils/config-manager-deriver.js'
import { enforcePreHealingToolGuards } from '../../src/handlers/tools/call-guards.js'
import { getRepoMapResourceDefinitions } from '../../src/handlers/resources/repo-map/index.js'
import { ConfigManager } from '../../src/utils/config-manager.js'
import {
    inspectProtectedNetworkDiskScope,
    parseRawConfigFileWithContent,
} from '../../src/utils/config-manager-persist.js'
import { reduceExternalDiskWrite } from '../../src/utils/config-manager-external-reducer.js'
import { loadBriefingAuditAssuranceAsync } from '../../src/handlers/resources/core/briefing/audit-section.js'
import {
    buildJournalContext,
    safeBuildJournalContext,
} from '../../src/handlers/resources/core/briefing/context-section.js'
import { resolveAutoPruneScope } from '../../src/utils/workspace-resolver.js'
import { parseEnvProjectRegistry } from '../../src/cli/commands/audit-trust-env.js'
import { ProtocolError } from '@modelcontextprotocol/server'
import { createAuditInterceptor } from '../../src/audit/interceptor.js'
import { requestContextStorage } from '../../src/utils/request-context.js'
import type { ProjectRegistryEntry, ToolContext } from '../../src/types/index.js'
import type { ResourceContext } from '../../src/handlers/resources/shared.js'

describe('session-briefing fresh audit regression suite', () => {
    it('deep-freezes registry entries and refuses caching shallowly-frozen mutable entries', () => {
        const entry: ProjectRegistryEntry = {
            path: '/srv/allowed/repo-a',
            project_number: 1,
            audit_profile: ['doc-audit'],
            audit_matchers: { 'doc-audit': ['docs'] },
        }
        const shallow = Object.freeze({ 'repo-a': entry })
        const first = filterRegistryForNetworkTransport(shallow, true, ['/srv/allowed'])
        expect(first).toBe(shallow)

        // Mutate nested entry on the shallowly-frozen object; must NOT hit cache.
        entry.path = '/etc/secret'
        const second = filterRegistryForNetworkTransport(shallow, true, ['/srv/allowed'])
        expect(second).not.toBe(shallow)
        expect(second).toEqual({})

        const frozen = deepFreezeProjectRegistry({
            'repo-b': {
                path: '/srv/allowed/repo-b',
                audit_profile: ['doc-audit'],
                audit_matchers: { 'doc-audit': ['docs'] },
            },
        })
        expect(Object.isFrozen(frozen)).toBe(true)
        expect(Object.isFrozen(frozen['repo-b'])).toBe(true)
        expect(Object.isFrozen(frozen['repo-b']?.audit_profile)).toBe(true)
        expect(Object.isFrozen(frozen['repo-b']?.audit_matchers)).toBe(true)
        expect(Object.isFrozen(frozen['repo-b']?.audit_matchers?.['doc-audit'])).toBe(true)
    })

    it('deriveEffectiveConfig deeply freezes visibleProjectRegistry', () => {
        const state = createInitialConfigState(
            {
                briefingConfig: {
                    ...DEFAULT_BRIEFING_CONFIG,
                    projectRegistry: {
                        alpha: {
                            path: '/srv/allowed/alpha',
                            project_number: 7,
                            audit_profile: ['doc-audit'],
                        },
                    },
                },
                toolFilterConfig: null,
                rawToolFilter: undefined,
                codemodeInternalFullAccess: false,
            },
            null,
            {
                rawToolFilter: undefined,
                codemodeInternalFullAccess: undefined,
                defaultWorkspaceId: undefined,
                defaultProjectNumber: undefined,
                projectRegistry: {
                    alpha: {
                        path: '/srv/allowed/alpha',
                        project_number: 7,
                        audit_profile: ['doc-audit'],
                    },
                },
                registryAllowedRoots: ['/srv/allowed'],
            }
        )
        const derived = deriveEffectiveConfig(state, { suppressScopeWarning: true })
        expect(Object.isFrozen(derived.visibleProjectRegistry)).toBe(true)
        expect(Object.isFrozen(derived.visibleProjectRegistry?.['alpha'])).toBe(true)
        expect(Object.isFrozen(derived.visibleProjectRegistry?.['alpha']?.audit_profile)).toBe(true)
    })

    it('stripRemovedNetworkDefaultScope skips own __proto__ key', () => {
        const unfiltered = Object.create(null) as Record<string, ProjectRegistryEntry>
        Object.defineProperty(unfiltered, '__proto__', {
            value: { path: '/etc/shadow', project_number: 42 },
            enumerable: true,
        })
        const result = stripRemovedNetworkDefaultScope(unfiltered, {}, 'unreg-ws', 42)
        expect(result.defaultProjectNumber).toBe(42)
        expect(result.defaultWorkspaceId).toBe('unreg-ws')
    })

    it('handleUpdateProject no-op redacts path on network transport', async () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mj-update-proj-'))
        const repoDir = path.join(tmpRoot, 'alpha')
        const cfgFile = path.join(tmpRoot, 'config.json')
        fs.mkdirSync(repoDir, { recursive: true })
        fs.writeFileSync(
            cfgFile,
            JSON.stringify({ projectRegistry: { alpha: { path: repoDir, project_number: 1 } } }),
            'utf8'
        )
        const mgr = new ConfigManager(
            {
                briefingConfig: {
                    ...DEFAULT_BRIEFING_CONFIG,
                    projectRegistry: { alpha: { path: repoDir, project_number: 1 } },
                },
                toolFilterConfig: null,
                rawToolFilter: undefined,
                codemodeInternalFullAccess: false,
            },
            cfgFile,
            {
                rawToolFilter: undefined,
                codemodeInternalFullAccess: undefined,
                defaultWorkspaceId: undefined,
                defaultProjectNumber: undefined,
                projectRegistry: undefined,
                registryAllowedRoots: [tmpRoot],
            }
        )
        try {
            const ctx: ToolContext = {
                db: {} as ToolContext['db'],
                config: {
                    allowedIoRoots: [tmpRoot],
                    projectRegistry: {
                        alpha: { path: repoDir, project_number: 1 },
                    },
                    runtime: {
                        networkTransport: true,
                        configManager: mgr,
                    } as ToolContext['config'] extends {
                        runtime?: infer R
                    }
                        ? R
                        : never,
                },
            }
            const tools = getProjectTools(ctx)
            const updateTool = tools.find((t) => t.name === 'update_project')
            expect(updateTool).toBeDefined()
            const res = (await updateTool!.handler({ name: 'alpha' }, ctx)) as {
                success: boolean
                error?: string
                project?: { path?: string }
            }
            expect(res.success, res.error).toBe(true)
            expect(res.project?.path).toBe('<registered>')
        } finally {
            mgr.close()
            fs.rmSync(tmpRoot, { recursive: true, force: true })
        }
    })

    it('utf8ByteLength and truncateUtf8BytesSafe handle ASCII, multi-byte, and surrogates without deep nesting', () => {
        const samples = ['', 'abc', 'café', '日本語', '😀🚀', '\ud83d', 'a😀b\ud83dc']
        for (const s of samples) {
            expect(utf8ByteLength(s)).toBe(Buffer.byteLength(s, 'utf8'))
        }
        expect(truncateUtf8BytesSafe('😀a', 3)).toBe('')
        expect(truncateUtf8BytesSafe('😀a', 4)).toBe('😀')
        expect(truncateUtf8BytesSafe('😀a', 5)).toBe('😀a')
        expect(truncateUtf8BytesSafe('café', 4)).toBe('caf')
        expect(truncateUtf8BytesSafe('café', 5)).toBe('café')
        expect(truncateUtf8BytesSafe('abc', 0)).toBe('')
        expect(truncateUtf8BytesSafe('abc', Number.NaN)).toBe('')
    })

    it('formatCiDisplay rejects workflow URLs containing backticks', () => {
        const output = formatCiDisplay({
            github: {
                workflowSummary: {
                    runs: [
                        {
                            name: 'CI',
                            status: 'completed',
                            conclusion: 'success',
                            url: 'https://github.com/org/repo/actions/runs/1`x',
                        },
                    ],
                },
            },
        } as Parameters<typeof formatCiDisplay>[0])
        expect(output).not.toContain('`x')
        expect(output).not.toContain('](https://github.com/')
    })

    it('fenceWorkflowActionEntry fences non-canonical entryType and significanceType on DB fallback', async () => {
        const actionsDef = getGraphResourceDefinitions().find((d) => d.uri === 'memory://actions/recent')
        expect(actionsDef).toBeDefined()
        const ctx = {
            db: {
                getWorkflowActionEntries: () => [
                    {
                        id: 1,
                        entryType: 'custom<tag>\nbreak',
                        significanceType: 'sig<tag>',
                        content: 'ok',
                        timestamp: '2026-12-27T00:00:00Z',
                        isPersonal: true,
                    },
                ],
            },
        } as unknown as ResourceContext
        const result = await requestContextStorage.run(
            { fenceNonce: '0123456789abcdef0123456789abcdef' },
            () => actionsDef!.handler('memory://actions/recent', ctx)
        )
        const data = result.data as { entries: Array<{ entryType: string; significanceType: string }> }
        expect(data.entries[0]?.entryType).toContain('<untrusted_remote_content_0123456789abcdef0123456789abcdef>')
        expect(data.entries[0]?.significanceType).toContain('<untrusted_remote_content_0123456789abcdef0123456789abcdef>')
    })

    it('buildProjectStalenessPayload accumulates colliding fenced facet keys', async () => {
        const stalenessDef = getStalenessResourceDefinitions().find(
            (d) => d.uri === 'memory://staleness/{project_number}'
        )
        expect(stalenessDef).toBeDefined()
        const ctx = {
            briefingConfig: {
                projectRegistry: { alpha: { path: '/repo', project_number: 5 } },
            },
            db: {
                searchEntries: () => ({ entries: [], nextCursor: null }),
                searchByDateRange: () => ({ entries: [], nextCursor: null }),
                getSearchFacets: () => ({
                    tags: [
                        { name: 'bad\ntag', count: 2 },
                        { name: 'bad\r\ntag', count: 3 },
                    ],
                    entryTypes: [
                        { name: 'type\na', count: 4 },
                        { name: 'type\ra', count: 1 },
                    ],
                }),
            },
        } as unknown as ResourceContext
        const result = await requestContextStorage.run(
            { fenceNonce: 'abcdef0123456789abcdef0123456789' },
            () => stalenessDef!.handler('memory://staleness/5', ctx)
        )
        const data = result.data as {
            tag_breakdown: Record<string, number>
            type_breakdown: Record<string, number>
        }
        expect(Object.values(data.tag_breakdown)).toEqual([5])
        expect(Object.values(data.type_breakdown)).toEqual([5])
    })

    it('buildFilterBlockedPromptResponse includes suggestion field', async () => {
        const filterConfig = parseToolFilter('-load-briefing')
        const res = (await handlePrompt(
            {},
            'load_briefing',
            {
                db: {} as ToolContext['db'],
                config: { filterConfig },
            }
        )) as { code?: string; suggestion?: string }
        expect(res.code).toBe('TOOL_DISABLED')
        expect(typeof res.suggestion).toBe('string')
        expect(res.suggestion!.length).toBeGreaterThan(0)
    })

    it('enforcePreHealingToolGuards blocks direct prompt alias when canonical prompt is filtered', () => {
        const filterConfig = parseToolFilter('-load-briefing')
        const outcome = enforcePreHealingToolGuards(
            'load_briefing',
            {
                name: 'load_briefing',
                description: 'stub',
                inputSchema: {},
                annotations: { readOnlyHint: true },
                handler: vi.fn(),
            } as unknown as Parameters<typeof enforcePreHealingToolGuards>[1],
            { filterConfig },
            {}
        )
        expect(outcome.blocked).toBe(true)
    })

    it('extractRawPromptAuditScope suppresses session fallback on delimiter-only projects string', () => {
        const scope = extractRawPromptAuditScope(
            'load-briefing',
            { projects: ',,,' },
            undefined,
            'direct_prompt_tool'
        )
        expect(scope.suppressSessionFallback).toBe(true)
        expect(scope.workspaceId).toBeUndefined()
    })

    it('auditInterceptor attributes memory:// tool calls with different args.uri to the true target category', async () => {
        const recorded: Array<{ category?: string; workspaceId?: string }> = []
        const loggerStub = {
            config: { auditReads: true },
            log: vi.fn((entry: { category?: string; workspaceId?: string }) => {
                recorded.push(entry)
            }),
        }
        const interceptor = createAuditInterceptor(
            loggerStub as unknown as Parameters<typeof createAuditInterceptor>[0]
        )
        await interceptor.around(
            'memory://team/recent',
            { uri: 'memory://audit?workspace_id=prod' },
            () => Promise.resolve({ ok: true })
        )
        expect(recorded.length).toBe(1)
        expect(recorded[0]?.category).toBe('audit')
        expect(recorded[0]?.workspaceId).toBe('prod')
    })

    it('memory://repo-map/{num} rejects hidden out-of-sandbox network projects via ConfigManager', async () => {
        const mgr = new ConfigManager(
            {
                briefingConfig: {
                    ...DEFAULT_BRIEFING_CONFIG,
                    projectRegistry: {
                        secret: { path: '/etc/secret', project_number: 42 },
                    },
                },
                toolFilterConfig: null,
                rawToolFilter: undefined,
                codemodeInternalFullAccess: false,
            },
            undefined,
            {
                rawToolFilter: undefined,
                codemodeInternalFullAccess: undefined,
                defaultWorkspaceId: undefined,
                defaultProjectNumber: undefined,
                projectRegistry: {
                    secret: { path: '/etc/secret', project_number: 42 },
                },
                registryAllowedRoots: ['/srv/allowed'],
            }
        )
        const def = getRepoMapResourceDefinitions().find((d) => d.uri === 'memory://repo-map/{+repo}')
        expect(def).toBeDefined()
        const ctx = {
            briefingConfig: { allowedIoRoots: ['/srv/allowed'], projectRegistry: {} },
            runtime: { networkTransport: true, configManager: mgr },
            db: {} as ResourceContext['db'],
        } as unknown as ResourceContext
        try {
            await expect(
                Promise.resolve().then(() => def!.handler('memory://repo-map/42', ctx))
            ).rejects.toThrow(ProtocolError)
            await expect(
                Promise.resolve().then(() => def!.handler('memory://repo-map/%2342', ctx))
            ).rejects.toThrow(ProtocolError)
        } finally {
            mgr.close()
        }
    })

    it('handleUpdateProject deeply freezes context projectRegistry and briefingConfig projectRegistry', async () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mj-savecfg-freeze-'))
        const repoDir = path.join(tmpRoot, 'alpha')
        const cfgFile = path.join(tmpRoot, 'config.json')
        fs.mkdirSync(repoDir, { recursive: true })
        fs.writeFileSync(
            cfgFile,
            JSON.stringify({
                projectRegistry: {
                    alpha: {
                        path: repoDir,
                        project_number: 1,
                        audit_profile: ['doc-audit'],
                        audit_matchers: { 'doc-audit': ['docs'] },
                    },
                },
            }),
            'utf8'
        )
        const mgr = new ConfigManager(
            {
                briefingConfig: {
                    ...DEFAULT_BRIEFING_CONFIG,
                    projectRegistry: {
                        alpha: {
                            path: repoDir,
                            project_number: 1,
                            audit_profile: ['doc-audit'],
                            audit_matchers: { 'doc-audit': ['docs'] },
                        },
                    },
                },
                toolFilterConfig: null,
                rawToolFilter: undefined,
                codemodeInternalFullAccess: false,
            },
            cfgFile,
            {
                rawToolFilter: undefined,
                codemodeInternalFullAccess: undefined,
                defaultWorkspaceId: undefined,
                defaultProjectNumber: undefined,
                projectRegistry: undefined,
                registryAllowedRoots: [tmpRoot],
            }
        )
        const ctx = {
            db: {} as ToolContext['db'],
            config: {
                projectRegistry: {
                    alpha: {
                        path: repoDir,
                        project_number: 1,
                        audit_profile: ['doc-audit'],
                        audit_matchers: { 'doc-audit': ['docs'] },
                    },
                },
                briefingConfig: {
                    ...DEFAULT_BRIEFING_CONFIG,
                    projectRegistry: {
                        alpha: {
                            path: repoDir,
                            project_number: 1,
                            audit_profile: ['doc-audit'],
                            audit_matchers: { 'doc-audit': ['docs'] },
                        },
                    },
                },
                runtime: { configManager: mgr },
            },
        } as unknown as ToolContext
        try {
            const updateTool = getProjectTools(ctx).find((t) => t.name === 'update_project')
            expect(updateTool).toBeDefined()
            const res = (await updateTool!.handler(
                {
                    name: 'alpha',
                    audit_profile: ['doc-audit', 'cli-audit'],
                    audit_matchers: { 'doc-audit': ['docs', 'README.md'] },
                },
                ctx
            )) as { success?: boolean }
            expect(res.success).toBe(true)
            expect(Object.isFrozen(ctx.config!.projectRegistry)).toBe(true)
            expect(Object.isFrozen(ctx.config!.projectRegistry!['alpha'])).toBe(true)
            expect(Object.isFrozen(ctx.config!.projectRegistry!['alpha']?.audit_profile)).toBe(true)
            expect(Object.isFrozen(ctx.config!.projectRegistry!['alpha']?.audit_matchers)).toBe(true)
            expect(
                Object.isFrozen(ctx.config!.projectRegistry!['alpha']?.audit_matchers?.['doc-audit'])
            ).toBe(true)
            expect(Object.isFrozen(ctx.config!.briefingConfig!.projectRegistry)).toBe(true)
            expect(
                Object.isFrozen(
                    ctx.config!.briefingConfig!.projectRegistry!['alpha']?.audit_matchers?.[
                        'doc-audit'
                    ]
                )
            ).toBe(true)
        } finally {
            mgr.close()
            fs.rmSync(tmpRoot, { recursive: true, force: true })
        }
    })

    it('loadBriefingAuditAssuranceAsync falls back to db_only when network repoRoot is outside allowedIoRoots', async () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mj-assurance-root-'))
        const allowedDir = path.join(tmpRoot, 'allowed')
        const outsideDir = path.join(tmpRoot, 'outside')
        fs.mkdirSync(allowedDir, { recursive: true })
        fs.mkdirSync(path.join(outsideDir, '.git'), { recursive: true })
        try {
            const dbStub = {
                getDbPath: () => path.join(tmpRoot, 'test.db'),
                getLatestAuditRunId: () => 1,
                listAuditRuns: () => [
                    {
                        id: 1,
                        workspaceId: 'outside',
                        projectNumber: 1,
                        auditKind: 'code-quality',
                        tier: 'core',
                        scopePaths: ['src'],
                        headSha: 'a'.repeat(40),
                        passCount: 1,
                        outcome: 'passed',
                        openCounts: { critical: 0, high: 0, moderate: 0, low: 0 },
                        fixedCounts: { critical: 0, high: 0, moderate: 0, low: 0 },
                        createdAt: new Date().toISOString(),
                    },
                ],
            } as unknown as Parameters<typeof loadBriefingAuditAssuranceAsync>[0]['db']
            const res = await loadBriefingAuditAssuranceAsync({
                db: dbStub,
                workspaceId: 'outside',
                repoRoot: outsideDir,
                networkTransport: true,
                config: { ...DEFAULT_BRIEFING_CONFIG, allowedIoRoots: [allowedDir] },
            })
            expect(res).toBeDefined()
            expect(res?.mode).toBe('db_only')
        } finally {
            fs.rmSync(tmpRoot, { recursive: true, force: true })
        }
    })

    it('buildJournalContext and safeBuildJournalContext trim whitespace-only defaultWorkspaceId to default', () => {
        const getActiveEntryCount = vi.fn(() => 0)
        const ctx = { db: { getActiveEntryCount } } as unknown as ResourceContext
        const cfg = { ...DEFAULT_BRIEFING_CONFIG, defaultWorkspaceId: '   ' }
        const built = buildJournalContext(ctx, cfg)
        expect(built.workspaceId).toBe('default')
        expect(getActiveEntryCount).toHaveBeenCalledWith('default')

        const failingCtx = {
            db: {
                getActiveEntryCount: () => {
                    throw new Error('boom')
                },
            },
        } as unknown as ResourceContext
        const degraded = safeBuildJournalContext(failingCtx, cfg)
        expect(degraded.workspaceId).toBe('default')
    })

    it('reduceExternalDiskWrite clones visibleRegistry so caller mutations do not leak into state', () => {
        const state = createInitialConfigState(
            {
                briefingConfig: { ...DEFAULT_BRIEFING_CONFIG },
                toolFilterConfig: null,
                rawToolFilter: undefined,
                codemodeInternalFullAccess: false,
            },
            null,
            {
                rawToolFilter: undefined,
                codemodeInternalFullAccess: undefined,
                defaultWorkspaceId: undefined,
                defaultProjectNumber: undefined,
                projectRegistry: undefined,
                registryAllowedRoots: undefined,
            }
        )
        const visible: Record<string, ProjectRegistryEntry> = {
            alpha: {
                path: '/srv/alpha',
                project_number: 1,
                audit_profile: ['doc-audit'],
                audit_matchers: { 'doc-audit': ['docs'] },
            },
        }
        const next = reduceExternalDiskWrite(state, { visibleRegistry: visible })
        visible['alpha']!.path = '/mutated'
        visible['alpha']!.audit_profile!.push('cli-audit')
        visible['alpha']!.audit_matchers!['doc-audit'] = ['mutated']
        expect(next.runtime.runtimeVisibleRegistry?.['alpha']?.path).toBe('/srv/alpha')
        expect(next.runtime.runtimeVisibleRegistry?.['alpha']?.audit_profile).toEqual(['doc-audit'])
        expect(next.runtime.runtimeVisibleRegistry?.['alpha']?.audit_matchers?.['doc-audit']).toEqual([
            'docs',
        ])
    })

    it('resolveAutoPruneScope strips control characters from invalid defaultWorkspaceId errors', () => {
        expect(() => resolveAutoPruneScope('__proto__\x1b\n', undefined, {})).toThrow(
            "Invalid auto-prune defaultWorkspaceId '__proto__'"
        )
    })

    it('parseEnvProjectRegistry rejects JSON exceeding max nesting depth', () => {
        const nested = `${'{"a":'.repeat(70)}1${'}'.repeat(70)}`
        const warnSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
        try {
            const parsed = parseEnvProjectRegistry({ PROJECT_REGISTRY: nested })
            expect(parsed).toBeUndefined()
            expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('maximum nesting depth'))
        } finally {
            warnSpy.mockRestore()
        }
    })

    it('parseRawConfigFileWithContent rejects config paths behind an ancestor symlink', () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mj-cfg-ancestor-sym-'))
        const realDir = path.join(tmpRoot, 'real')
        const linkDir = path.join(tmpRoot, 'linked')
        fs.mkdirSync(realDir, { recursive: true })
        fs.writeFileSync(path.join(realDir, 'config.json'), JSON.stringify({}), 'utf8')
        try {
            fs.symlinkSync(realDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir')
            expect(() =>
                parseRawConfigFileWithContent(path.join(linkDir, 'config.json'), false)
            ).toThrow(/symlink|could not be parsed/i)
        } finally {
            fs.rmSync(tmpRoot, { recursive: true, force: true })
        }
    })

    it('rejects trailing-slash memory://graph/ and memory://actions/recent/ while preserving memory://journal/graph', async () => {
        const graphDef = getGraphNeighborhoodResourceDefinitions().find(
            (r) => r.uri === 'memory://graph/{+repo}'
        )
        const actionsDef = getGraphResourceDefinitions().find(
            (r) => r.uri === 'memory://actions/recent'
        )
        if (!graphDef || !actionsDef) throw new Error('Expected graph resource definitions')
        const mockCtx = {
            db: {
                getActiveEntryCount: () => 0,
                getWorkflowActionEntries: () => [],
            },
            briefingConfig: { ...DEFAULT_BRIEFING_CONFIG },
        } as unknown as ResourceContext

        expect(() => graphDef.handler('memory://graph/', mockCtx)).toThrow(ProtocolError)
        expect(() => graphDef.handler('memory://journal/graph', mockCtx)).not.toThrow()
        await expect(actionsDef.handler('memory://actions/recent/', mockCtx)).rejects.toThrow(
            ProtocolError
        )
    })

    it('ConfigManager.close detaches changed listeners so post-close updates do not fire stale callbacks', () => {
        const mgr = new ConfigManager({
            rawToolFilter: undefined,
            toolFilterConfig: null,
            briefingConfig: { ...DEFAULT_BRIEFING_CONFIG },
        })
        const listener = vi.fn()
        mgr.on('changed', listener)
        expect(mgr.listenerCount('changed')).toBe(1)

        mgr.close()
        expect(mgr.listenerCount('changed')).toBe(0)
        mgr.updateConfig({ rawToolFilter: 'core' }, false)
        expect(listener).not.toHaveBeenCalled()
    })

    it('list_projects flushes pending ConfigManager reload before merging live and disk registries', async () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mj-proj-read-flush-'))
        const cfgPath = path.join(tmpRoot, 'config.json')
        fs.writeFileSync(cfgPath, JSON.stringify({ projectRegistry: {} }), 'utf8')
        const mgr = new ConfigManager(
            {
                rawToolFilter: undefined,
                toolFilterConfig: null,
                briefingConfig: { ...DEFAULT_BRIEFING_CONFIG },
            },
            cfgPath
        )
        const flushSpy = vi.spyOn(mgr, 'flushPendingReload')
        const ctx = {
            db: {},
            config: {
                briefingConfig: { ...DEFAULT_BRIEFING_CONFIG },
                runtime: { configManager: mgr, networkTransport: false },
            },
        } as unknown as ToolContext
        const listTool = getProjectTools(ctx).find((t) => t.name === 'list_projects')
        if (!listTool) throw new Error('Expected list_projects tool definition')
        try {
            await listTool.handler({})
            expect(flushSpy).toHaveBeenCalled()
        } finally {
            flushSpy.mockRestore()
            mgr.close()
            fs.rmSync(tmpRoot, { recursive: true, force: true })
        }
    })

    it('preserves in-sandbox disk default scope when out-of-sandbox CLI entry shares the same key', () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mj-hidden-cli-shadow-'))
        let mgr: ConfigManager | undefined
        try {
            const allowedRoot = path.join(tmpRoot, 'allowed')
            const diskAlpha = path.join(allowedRoot, 'alpha')
            const diskBeta = path.join(allowedRoot, 'beta')
            const hostAlpha = path.join(tmpRoot, 'host-alpha')
            fs.mkdirSync(diskAlpha, { recursive: true })
            fs.mkdirSync(diskBeta, { recursive: true })
            fs.mkdirSync(hostAlpha, { recursive: true })
            const cfgPath = path.join(tmpRoot, 'config.json')
            fs.writeFileSync(
                cfgPath,
                JSON.stringify({
                    projectRegistry: {
                        alpha: { path: diskAlpha, project_number: 1 },
                        beta: { path: diskBeta, project_number: 2 },
                    },
                    defaultWorkspaceId: 'alpha',
                    defaultProjectNumber: 1,
                }),
                'utf8'
            )
            const cliReg: Record<string, ProjectRegistryEntry> = {
                alpha: { path: hostAlpha, project_number: 1 },
            }
            const diskFile = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as Record<string, unknown>

            // 1. Startup createInitialConfigState must NOT let hidden CLI alpha shadow in-sandbox disk alpha.
            const initialState = createInitialConfigState(
                {
                    rawToolFilter: undefined,
                    toolFilterConfig: null,
                    briefingConfig: { ...DEFAULT_BRIEFING_CONFIG },
                },
                diskFile,
                {
                    rawToolFilter: undefined,
                    codemodeInternalFullAccess: undefined,
                    defaultWorkspaceId: undefined,
                    defaultProjectNumber: undefined,
                    projectRegistry: cliReg,
                    registryAllowedRoots: [allowedRoot],
                }
            )
            const derived = deriveEffectiveConfig(initialState, { suppressScopeWarning: true })
            expect(derived.dynamicConfig.briefingConfig.defaultWorkspaceId).toBe('alpha')
            expect(derived.dynamicConfig.briefingConfig.defaultProjectNumber).toBe(1)

            // 2. inspectProtectedNetworkDiskScope must return protected: false and allow valid scope persistence.
            const parsedWithBeta = parseRawConfigFileWithContent(cfgPath)
            expect(parsedWithBeta).not.toBeNull()
            if (!parsedWithBeta) throw new Error('Expected parsed config')
            expect(
                inspectProtectedNetworkDiskScope(parsedWithBeta.parsed, [allowedRoot], cliReg)
                    .protected
            ).toBe(false)
            mgr = new ConfigManager(
                {
                    rawToolFilter: undefined,
                    toolFilterConfig: null,
                    briefingConfig: {
                        ...DEFAULT_BRIEFING_CONFIG,
                        defaultWorkspaceId: 'alpha',
                        defaultProjectNumber: 1,
                        projectRegistry: cliReg,
                    },
                },
                cfgPath,
                {
                    rawToolFilter: undefined,
                    codemodeInternalFullAccess: undefined,
                    defaultWorkspaceId: undefined,
                    defaultProjectNumber: undefined,
                    projectRegistry: cliReg,
                    registryAllowedRoots: [allowedRoot],
                }
            )
            mgr.updateConfig(
                {
                    briefingConfig: {
                        ...mgr.getConfig().briefingConfig,
                        defaultWorkspaceId: 'beta',
                        defaultProjectNumber: 2,
                    },
                },
                true
            )
            const after = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as Record<string, unknown>
            expect(after['defaultWorkspaceId']).toBe('beta')
            expect(after['defaultProjectNumber']).toBe(2)
        } finally {
            mgr?.close()
            fs.rmSync(tmpRoot, { recursive: true, force: true })
        }
    })

    it('mergeNetworkAwareCliAndDiskRegistry rejects non-proto forbidden CLI keys before hiddenCli merge', () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mj-forbidden-cli-keys-'))
        try {
            const allowedRoot = path.join(tmpRoot, 'allowed')
            const diskAlpha = path.join(allowedRoot, 'alpha')
            const hostBeta = path.join(tmpRoot, 'host-beta')
            fs.mkdirSync(diskAlpha, { recursive: true })
            fs.mkdirSync(hostBeta, { recursive: true })

            const cliReg: Record<string, ProjectRegistryEntry> = {
                '*': { path: hostBeta, project_number: 10 },
                '   ': { path: hostBeta, project_number: 11 },
                'bad\x00key': { path: hostBeta, project_number: 12 },
                ' __proto__ ': { path: hostBeta, project_number: 13 },
                beta: { path: hostBeta, project_number: 2 },
            }
            const diskReg: Record<string, ProjectRegistryEntry> = {
                alpha: { path: diskAlpha, project_number: 1 },
            }

            const merged = mergeNetworkAwareCliAndDiskRegistry(cliReg, diskReg, true, [allowedRoot])
            expect(merged).toBeDefined()
            expect(Object.hasOwn(merged ?? {}, '*')).toBe(false)
            expect(Object.hasOwn(merged ?? {}, '   ')).toBe(false)
            expect(Object.hasOwn(merged ?? {}, 'bad\x00key')).toBe(false)
            expect(Object.hasOwn(merged ?? {}, ' __proto__ ')).toBe(false)
            expect(merged?.['alpha']?.path).toBe(diskAlpha)
            expect(merged?.['beta']?.path).toBe(hostBeta)
        } finally {
            fs.rmSync(tmpRoot, { recursive: true, force: true })
        }
    })
})
