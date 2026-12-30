import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server'
import { describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { extractRawPromptAuditScope } from '../../src/audit/audit-prompt-codemode-scope.js'
import { validateProjectRegistryObject } from '../../src/cli/server-options-parsers.js'
import { discoverDefaultConfigPath } from '../../src/cli/commands/audit-trust-env.js'
import { queryAuditRunsFromPayload } from '../../src/cli/commands/audit-trust-query.js'
import { parseStdinAuditTrustRequest } from '../../src/cli/commands/audit-trust-stdin.js'
import { resolveStagedAuditTrustInProcess } from '../../src/cli/commands/audit-trust.js'
import {
    DEFAULT_BRIEFING_CONFIG,
    parseAllowedResourceQuery,
    type ResourceContext,
} from '../../src/handlers/resources/shared.js'
import {
    handleReadResource,
    tryHandleResourceUriFallback,
} from '../../src/handlers/tools/core/dummy-healing/mcp-fallbacks.js'
import { selectLatestBriefingEntries } from '../../src/handlers/resources/core/briefing/context-section.js'
import { resolveBriefingScope } from '../../src/handlers/resources/core/briefing/scope-resolver.js'
import { resolveCachedOrLiveDigest } from '../../src/handlers/resources/core/briefing/insights-section.js'
import {
    getCached,
    setCached,
    type TtlCacheEntry,
} from '../../src/handlers/resources/core/briefing/system-section-parsers.js'
import { readLocalCheckAsync } from '../../src/handlers/resources/core/briefing/system-section-helpers.js'
import { collectStaleVectorUpgradeNotice } from '../../src/handlers/resources/core/briefing/vector-notice.js'
import { instructionsResource } from '../../src/handlers/resources/core/instructions.js'
import { rulesResource } from '../../src/handlers/resources/core/utilities.js'
import { skillsResource } from '../../src/handlers/resources/core/utilities-skills.js'
import { buildRepoMapResourceMarkdown } from '../../src/handlers/resources/repo-map/index.js'
import { shouldRedactNetworkProjectPaths } from '../../src/handlers/tools/admin/project-registry-merge.js'
import { ConfigManager } from '../../src/utils/config-manager.js'
import { deriveEffectiveConfig } from '../../src/utils/config-manager-deriver.js'
import {
    createInitialConfigState,
    parseStructuralDiskRegistry,
} from '../../src/utils/config-manager-layers.js'
import {
    resolveReloadedCodemode,
    resolveReloadedToolFilter,
} from '../../src/utils/config-manager-helpers.js'
import { requestContextStorage } from '../../src/utils/request-context.js'
import {
    resolveEffectiveProjectRegistry,
    sanitizeScopeConfigForNetwork,
} from '../../src/utils/workspace-resolver.js'
import { ValidationError } from '../../src/types/errors.js'
import type { JournalEntry } from '../../src/types/index.js'

function createTempDir(prefix: string): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

describe('session-briefing audit round 41 regressions', () => {
    it('H1/L6: resolveBriefingScope sanitizes out-of-sandbox defaultWorkspaceId/defaultProjectNumber', () => {
        const allowed = path.resolve(os.tmpdir(), 'mj-allowed-root')
        const blocked = path.resolve(os.tmpdir(), 'mj-blocked-root')
        const config = {
            ...DEFAULT_BRIEFING_CONFIG,
            allowedIoRoots: [allowed],
            defaultWorkspaceId: 'blocked',
            defaultProjectNumber: 5,
            projectRegistry: {
                allowed: { path: path.join(allowed, 'a'), project_number: 1 },
                blocked: { path: path.join(blocked, 'b'), project_number: 5 },
            },
        }
        const ctx = {
            briefingConfig: config,
            runtime: { networkTransport: false },
        } as unknown as ResourceContext

        const res = requestContextStorage.run({ networkTransport: true }, () =>
            resolveBriefingScope(ctx, config, 'blocked', { pinSession: false })
        )
        expect(res.unresolvedRepo).toBe('blocked')
        expect(res.activeProjectNumber).toBeUndefined()
    })

    it('M2: workspace-resolver falls back to runtime.dbScopeConfig.allowedIoRoots', () => {
        const allowed = path.resolve(os.tmpdir(), 'mj-safe-ws')
        const blocked = path.resolve(os.tmpdir(), 'mj-outside-ws')
        const rawRegistry = Object.freeze({
            safe: Object.freeze({ path: path.join(allowed, 'repo'), project_number: 1 }),
            outside: Object.freeze({ path: path.join(blocked, 'repo'), project_number: 2 }),
        })
        const runtime = {
            networkTransport: true,
            dbScopeConfig: { allowedIoRoots: Object.freeze([allowed]) },
        }

        const effective = resolveEffectiveProjectRegistry(rawRegistry, runtime)
        expect(effective).toBeDefined()
        expect(Object.keys(effective ?? {})).toEqual(['safe'])

        const sanitized = sanitizeScopeConfigForNetwork(
            {
                projectRegistry: rawRegistry,
                defaultWorkspaceId: 'outside',
                defaultProjectNumber: 2,
            },
            runtime
        )
        expect(Object.keys(sanitized.projectRegistry ?? {})).toEqual(['safe'])
        expect(sanitized.defaultWorkspaceId).toBeUndefined()
        expect(sanitized.defaultProjectNumber).toBeUndefined()
    })

    it('M4: shouldRedactNetworkProjectPaths honors ALS RequestContext.networkTransport', () => {
        const result = requestContextStorage.run({ networkTransport: true }, () =>
            shouldRedactNetworkProjectPaths({ networkTransport: false })
        )
        expect(result).toBe(true)
    })

    it('M1: roots-only HTTP baseline does not promote filtered disk entries into cliEnv', () => {
        const allowed = path.resolve(os.tmpdir(), 'mj-r41-allowed')
        const blocked = path.resolve(os.tmpdir(), 'mj-r41-blocked')
        const diskFile = {
            projectRegistry: {
                allowed: { path: path.join(allowed, 'a'), project_number: 1 },
                blocked: { path: path.join(blocked, 'b'), project_number: 2 },
            },
        }
        const initialConfig = {
            briefingConfig: {
                ...DEFAULT_BRIEFING_CONFIG,
                allowedIoRoots: [allowed],
                projectRegistry: {
                    allowed: { path: path.join(allowed, 'a'), project_number: 1 },
                },
            },
            rawToolFilter: undefined,
            codemodeInternalFullAccess: false,
            configFilePath: undefined,
        }
        const state = createInitialConfigState(initialConfig, diskFile, {
            registryAllowedRoots: [allowed],
        })
        expect(state.cliEnv.unfilteredProjectRegistry).toBeUndefined()
    })

    it('L3: deriveEffectiveConfig clones single-layer runtimeVisibleRegistry without mutating caller object', () => {
        const callerRegistry: Record<string, { path: string; project_number: number }> = {
            demo: { path: path.resolve(os.tmpdir(), 'demo'), project_number: 1 },
        }
        const state = createInitialConfigState(
            {
                briefingConfig: { ...DEFAULT_BRIEFING_CONFIG },
                rawToolFilter: undefined,
                codemodeInternalFullAccess: false,
                configFilePath: undefined,
            },
            null
        )
        const nextState = {
            ...state,
            runtime: { ...state.runtime, runtimeVisibleRegistry: callerRegistry },
        }
        deriveEffectiveConfig(nextState, 'none')
        expect(Object.isFrozen(callerRegistry)).toBe(false)
    })

    it('L1: config-manager-helpers ignores inherited prototype properties', () => {
        const proto = { codemodeInternalFullAccess: true, toolFilter: '-admin' }
        const parsed = Object.create(proto) as Record<string, unknown>

        const cm = resolveReloadedCodemode(parsed, false, true, false, false)
        expect(cm.hasUpdate).toBe(false)

        const tf = resolveReloadedToolFilter(parsed, undefined, undefined, false)
        expect(tf.hasUpdate).toBe(false)
    })

    it('M5/M6: audit-trust CLI validators reject trailing-space paths before trim', async () => {
        expect(() =>
            discoverDefaultConfigPath(os.tmpdir(), {
                MEMORY_JOURNAL_CONFIG: 'memory-journal.config.json ',
            })
        ).toThrow(ValidationError)

        expect(
            parseStdinAuditTrustRequest({
                cwd: `${os.tmpdir()} `,
            })
        ).toBeNull()

        const queryRes = (await queryAuditRunsFromPayload({
            cwd: os.tmpdir(),
            config_path: 'memory-journal.config.json',
            configPath: 'memory-journal.config.json ',
        })) as { success: boolean; code?: string; error?: string }
        expect(queryRes.success).toBe(false)
        expect(queryRes.error).toContain('Unsafe config_path rejected.')

        const res = await resolveStagedAuditTrustInProcess({
            cwd: os.tmpdir(),
            configPath: 'memory-journal.config.json ',
            stagedPaths: [],
        })
        expect(res.mode).toBe('fallback')
    })

    it('M9: stripGetPromptEnvelopeKeys resists __proto__ audit-scope spoofing', () => {
        const args = JSON.parse(
            '{"name":"load-briefing","arguments":{"__proto__":{"projects":"spoofed-ws"}}}'
        ) as Record<string, unknown>
        const scope = extractRawPromptAuditScope('get_prompt', args, undefined, 'get_prompt_tool')
        expect(scope === 'conflict' ? undefined : scope?.workspaceId).not.toBe('spoofed-ws')
    })

    it('L4: readLocalCheckAsync propagates JSON parse errors instead of swallowing them', async () => {
        const dir = createTempDir('mj-r41-health-')
        try {
            const outDir = path.join(dir, '.test-output')
            fs.mkdirSync(outDir, { recursive: true })
            fs.writeFileSync(path.join(outDir, 'health-status.json'), '{not-json', 'utf8')
            await expect(readLocalCheckAsync(dir)).rejects.toThrow(SyntaxError)
        } finally {
            fs.rmSync(dir, { recursive: true, force: true })
        }
    })

    it('parseAllowedResourceQuery rejects URI fragments with InvalidParams', () => {
        let caught: unknown
        try {
            parseAllowedResourceQuery(
                'memory://github/status#frag',
                new Set<string>(),
                'memory://github/status'
            )
        } catch (err) {
            caught = err
        }
        expect(caught).toBeInstanceOf(ProtocolError)
        expect((caught as ProtocolError).code).toBe(ProtocolErrorCode.InvalidParams)
        expect((caught as ProtocolError).message).toMatch(/do not accept URI fragments/i)
    })

    it('sanitizes control characters and caps length on unsupported URI scheme fallback errors', async () => {
        const badUri = `http://example.com/\u001b[31m${'x'.repeat(600)}`
        const fallback = await tryHandleResourceUriFallback(badUri, {}, 'view_file')
        expect(fallback.handled).toBe(true)
        const fbRes = fallback.handled ? (fallback.result as { success: boolean; error: string }) : undefined
        expect(fbRes?.success).toBe(false)
        expect(fbRes?.error).not.toContain('\u001b')
        expect(fbRes?.error).not.toContain('x'.repeat(129))

        const readRes = (await handleReadResource({ uri: badUri }, 'read_resource')) as {
            success: boolean
            error: string
        }
        expect(readRes.success).toBe(false)
        expect(readRes.error).not.toContain('\u001b')
        expect(readRes.error).not.toContain('x'.repeat(129))
    })

    it('ConfigManager.updateConfig validates default scope against layered registry merge', () => {
        const mgr = new ConfigManager({
            briefingConfig: {
                ...DEFAULT_BRIEFING_CONFIG,
                projectRegistry: {
                    alpha: { path: path.resolve(os.tmpdir(), 'mj-alpha'), project_number: 1 },
                    beta: { path: path.resolve(os.tmpdir(), 'mj-beta'), project_number: 2 },
                },
            },
            rawToolFilter: undefined,
            codemodeInternalFullAccess: false,
            configFilePath: undefined,
        })
        try {
            expect(() =>
                mgr.updateConfig({
                    briefingConfig: {
                        ...DEFAULT_BRIEFING_CONFIG,
                        projectRegistry: {
                            alpha: { path: path.resolve(os.tmpdir(), 'mj-alpha'), project_number: 1 },
                        },
                        defaultWorkspaceId: 'alpha',
                        defaultProjectNumber: 2,
                    },
                })
            ).toThrow()
        } finally {
            mgr.close()
        }
    })

    it('enforces slug-equivalent key uniqueness in parseStructuralDiskRegistry and validateProjectRegistryObject', () => {
        const parsedDisk = parseStructuralDiskRegistry({
            my_proj: { path: path.resolve(os.tmpdir(), 'p1'), project_number: 1 },
            'my-proj': { path: path.resolve(os.tmpdir(), 'p2'), project_number: 2 },
        })
        expect(Object.keys(parsedDisk ?? {})).toEqual(['my_proj'])

        expect(() =>
            validateProjectRegistryObject({
                my_proj: { path: path.resolve(os.tmpdir(), 'p1'), project_number: 1 },
                'my-proj': { path: path.resolve(os.tmpdir(), 'p2'), project_number: 2 },
            })
        ).toThrow(/conflicts with/i)
    })

    it('selectLatestBriefingEntries returns [] for non-positive entryCount', () => {
        const sample = [
            {
                id: 1,
                content: 'entry',
                entryType: 'technical_note',
                timestamp: '2026-12-29T00:00:00.000Z',
                isPersonal: true,
                tags: [],
            } as unknown as JournalEntry,
        ]
        expect(selectLatestBriefingEntries(sample, new Set(), (e) => e, 0, true, true)).toEqual([])
        expect(selectLatestBriefingEntries(sample, new Set(), (e) => e, -1, true, true)).toEqual([])
    })

    it('repo-map blocks numeric #<n> targets when isRestrictedNetworkProjectSlug matches String(parsedNum)', async () => {
        const ctx = {
            briefingConfig: {
                ...DEFAULT_BRIEFING_CONFIG,
                projectRegistry: {},
            },
            runtime: { networkTransport: true },
            isRestrictedNetworkProjectSlug: (slug: string) => slug === '42',
        } as unknown as ResourceContext
        let caught: unknown
        try {
            await buildRepoMapResourceMarkdown('memory://repo-map/%2342', ctx, '#42')
        } catch (err) {
            caught = err
        }
        expect(caught).toBeInstanceOf(ProtocolError)
        expect((caught as ProtocolError).code).toBe(ProtocolErrorCode.InvalidParams)
    })

    it('ConfigManager.updateConfig validates against planned state without stale removed or hidden entries', () => {
        const mgr = new ConfigManager({
            briefingConfig: { ...DEFAULT_BRIEFING_CONFIG },
            rawToolFilter: undefined,
            codemodeInternalFullAccess: false,
            configFilePath: undefined,
        })
        try {
            mgr.updateConfig({
                briefingConfig: {
                    ...DEFAULT_BRIEFING_CONFIG,
                    projectRegistry: {
                        alpha: { path: path.resolve(os.tmpdir(), 'mj-r41-alpha'), project_number: 5 },
                    },
                },
            })
            expect(() =>
                mgr.updateConfig({
                    briefingConfig: {
                        ...DEFAULT_BRIEFING_CONFIG,
                        projectRegistry: {
                            beta: { path: path.resolve(os.tmpdir(), 'mj-r41-beta'), project_number: 9 },
                        },
                        defaultWorkspaceId: 'gamma',
                        defaultProjectNumber: 5,
                    },
                })
            ).not.toThrow()
        } finally {
            mgr.close()
        }

        const sandbox = path.resolve(os.tmpdir(), 'mj-r41-sandbox')
        const outside = path.resolve(os.tmpdir(), 'mj-r41-outside')
        const netDir = createTempDir('mj-r41-net-')
        const netCfgPath = path.join(netDir, 'config.json')
        fs.writeFileSync(
            netCfgPath,
            JSON.stringify({
                projectRegistry: {
                    host: { path: outside, project_number: 5 },
                    app: { path: path.join(sandbox, 'app'), project_number: 10 },
                },
            }),
            'utf8'
        )
        const netMgr = new ConfigManager(
            {
                briefingConfig: {
                    ...DEFAULT_BRIEFING_CONFIG,
                    allowedIoRoots: [sandbox],
                    projectRegistry: {
                        app: { path: path.join(sandbox, 'app'), project_number: 10 },
                    },
                },
                rawToolFilter: undefined,
                codemodeInternalFullAccess: false,
                configFilePath: netCfgPath,
            },
            netCfgPath,
            {
                registryAllowedRoots: [sandbox],
            }
        )
        try {
            expect(() =>
                netMgr.updateConfig({
                    briefingConfig: {
                        ...DEFAULT_BRIEFING_CONFIG,
                        defaultWorkspaceId: 'host',
                        defaultProjectNumber: 10,
                    },
                })
            ).not.toThrow()
        } finally {
            netMgr.close()
            fs.rmSync(netDir, { recursive: true, force: true })
        }
    })

    it('ConfigManager.persistToFile keeps armed debounceTimer when disk persist fails', () => {
        const dir = createTempDir('mj-r41-persist-')
        const cfgPath = path.join(dir, 'config.json')
        fs.writeFileSync(cfgPath, JSON.stringify({ briefingCommits: 5 }), 'utf8')
        const mgr = new ConfigManager(
            {
                briefingConfig: { ...DEFAULT_BRIEFING_CONFIG },
                rawToolFilter: undefined,
                codemodeInternalFullAccess: false,
                configFilePath: cfgPath,
            },
            cfgPath
        )
        try {
            const fakeTimer = setTimeout(() => undefined, 60_000)
            fakeTimer.unref()
            const internal = mgr as unknown as {
                debounceTimer?: ReturnType<typeof setTimeout>
                persistToFile: (...args: unknown[]) => string | undefined
            }
            internal.debounceTimer = fakeTimer
            // Point configFilePath at a directory so persistDynamicConfigToFile fails cleanly.
            ;(mgr as unknown as { configFilePath: string }).configFilePath = dir
            const err = internal.persistToFile(mgr.getConfig(), {})
            expect(err).toBeDefined()
            expect(internal.debounceTimer).toBe(fakeTimer)
            clearTimeout(fakeTimer)
            internal.debounceTimer = undefined
        } finally {
            mgr.close()
            fs.rmSync(dir, { recursive: true, force: true })
        }
    })

    it('cross-request TTL caches expire on backwards wall-clock skew', async () => {
        const base = 1_700_000_000_000
        const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(base)
        const dir = createTempDir('mj-r41-ttl-')
        try {
            const cache = new Map<string, TtlCacheEntry<string>>()
            setCached(cache, 'k', 'v')
            nowSpy.mockReturnValue(base - 1_000)
            expect(getCached(cache, 'k')).toEqual({ hit: false })

            const computeDigest = vi
                .fn()
                .mockReturnValueOnce({ entryCount: 1, relationshipCount: 0, periodDays: 7 })
                .mockReturnValueOnce({ entryCount: 2, relationshipCount: 0, periodDays: 7 })
            const digestCtx = {
                db: { computeDigest, getDbPath: () => ':memory:' },
                briefingConfig: { ...DEFAULT_BRIEFING_CONFIG, defaultWorkspaceId: 'ws-ttl' },
                runtime: { networkTransport: false },
            } as unknown as ResourceContext
            nowSpy.mockReturnValue(base)
            expect(resolveCachedOrLiveDigest(digestCtx, 'ws-ttl')?.snapshot.entryCount).toBe(1)
            nowSpy.mockReturnValue(base - 1_000)
            expect(resolveCachedOrLiveDigest(digestCtx, 'ws-ttl')?.snapshot.entryCount).toBe(2)

            const getStats = vi
                .fn()
                .mockReturnValueOnce({ formatVersionStale: true, rebuildInProgress: false, itemCount: 10 })
                .mockReturnValueOnce({ formatVersionStale: true, rebuildInProgress: false, itemCount: 42 })
            const vm = { isFormatVersionStale: () => true, getStats }
            const vecCtx = {
                db: { getDbPath: () => ':memory:' },
                vectorManager: vm,
                briefingConfig: { ...DEFAULT_BRIEFING_CONFIG },
            } as unknown as ResourceContext
            nowSpy.mockReturnValue(base)
            expect(collectStaleVectorUpgradeNotice(vecCtx, DEFAULT_BRIEFING_CONFIG, 'ws-ttl')?.itemCount).toBe(10)
            nowSpy.mockReturnValue(base - 1_000)
            expect(collectStaleVectorUpgradeNotice(vecCtx, DEFAULT_BRIEFING_CONFIG, 'ws-ttl')?.itemCount).toBe(42)

            const rulesFile = path.join(dir, 'rules.md')
            fs.writeFileSync(rulesFile, 'v1', 'utf8')
            const rulesCtx = {
                briefingConfig: { ...DEFAULT_BRIEFING_CONFIG, rulesFilePath: rulesFile },
                runtime: { networkTransport: false },
            } as unknown as ResourceContext
            nowSpy.mockReturnValue(base)
            expect((await rulesResource.handler('memory://rules', rulesCtx)).data).toBe('v1')
            nowSpy.mockReturnValue(base - 1_000)
            fs.writeFileSync(rulesFile, 'v2-changed', 'utf8')
            expect((await rulesResource.handler('memory://rules', rulesCtx)).data).toBe('v2-changed')

            const skillsDir = path.join(dir, 'skills')
            const skillFolder = path.join(skillsDir, 'demo-skill')
            fs.mkdirSync(skillFolder, { recursive: true })
            fs.writeFileSync(path.join(skillFolder, 'SKILL.md'), '---\nname: demo-skill\n---\nfirst', 'utf8')
            const skillsCtx = {
                briefingConfig: { ...DEFAULT_BRIEFING_CONFIG, skillsDirPath: skillsDir },
                runtime: { networkTransport: false },
            } as unknown as ResourceContext
            nowSpy.mockReturnValue(base)
            const firstSkills = await skillsResource.handler('memory://skills', skillsCtx)
            expect(JSON.stringify(firstSkills.data)).toContain('first')
            nowSpy.mockReturnValue(base - 1_000)
            fs.writeFileSync(path.join(skillFolder, 'SKILL.md'), '---\nname: demo-skill\n---\nsecond', 'utf8')
            const secondSkills = await skillsResource.handler('memory://skills', skillsCtx)
            expect(JSON.stringify(secondSkills.data)).toContain('second')
        } finally {
            nowSpy.mockRestore()
            fs.rmSync(dir, { recursive: true, force: true })
        }
    })

    it('instructionsResource sanitizes briefingConfig on network transport', async () => {
        const allowed = path.resolve(os.tmpdir(), 'mj-r41-inst-allowed')
        const outside = path.resolve(os.tmpdir(), 'mj-r41-inst-outside')
        const ctx = {
            briefingConfig: {
                ...DEFAULT_BRIEFING_CONFIG,
                allowedIoRoots: [allowed],
                defaultWorkspaceId: 'outside',
                defaultProjectNumber: 9,
                projectRegistry: {
                    allowed: { path: path.join(allowed, 'a'), project_number: 1 },
                    outside: { path: outside, project_number: 9 },
                },
            },
            runtime: { networkTransport: true, toolFilter: 'codemode' },
        } as unknown as ResourceContext
        const res = await instructionsResource.handler('memory://instructions', ctx)
        expect(typeof res.data).toBe('string')
        expect(res.data).not.toContain('outside')
    })
})
