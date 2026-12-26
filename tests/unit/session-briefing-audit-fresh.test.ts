import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { sanitizeAuditEntryForEgress } from '../../src/audit/audit-resource.js'
import { extractAuditScopeFromPromptArgs } from '../../src/audit/audit-query-helpers.js'
import { extractRawPromptAuditScope } from '../../src/audit/audit-prompt-codemode-scope.js'
import { notInTagCteSql } from '../../src/database/sqlite-adapter/graph-pivots-signals.js'
import { DEFAULT_BRIEFING_CONFIG } from '../../src/handlers/resources/briefing-config.js'
import { loadActivePr } from '../../src/handlers/resources/core/briefing/github-section-settle.js'
import { stripMarkdownLinksOutsideBackticks } from '../../src/handlers/resources/core/briefing/preview-markdown-helpers.js'
import { resolveBriefingScope } from '../../src/handlers/resources/core/briefing/scope-resolver.js'
import { buildBriefingSystemSummary } from '../../src/handlers/resources/core/briefing/system-section.js'
import { rulesResource } from '../../src/handlers/resources/core/utilities.js'
import { peelZodType } from '../../src/handlers/resources/help-schema-params.js'
import { getProjectTools } from '../../src/handlers/tools/admin/project-tools.js'
import { DOMAIN_PATH_MATCHERS } from '../../src/handlers/tools/audit-trust-builtin-matchers.js'
import { readLooseGitHeadOidAsync } from '../../src/handlers/tools/audit-trust-git-helpers.js'
import { inspectProtectedNetworkDiskScope } from '../../src/utils/config-manager-persist.js'
import { logger } from '../../src/utils/logger.js'
import { resolveEffectiveProjectRegistry } from '../../src/utils/workspace-resolver.js'
import { isAutonomousShimBlockedByFilter } from '../../src/handlers/tools/dummy-filter-helpers.js'
import { handleSubscribeRequest } from '../../src/server/mcp-server/tool-registration/resource-read-errors.js'
import { mapResourceReadError } from '../../src/server/resource-query-registration.js'
import { ValidationError } from '../../src/types/errors.js'
import { deriveEffectiveConfig } from '../../src/utils/config-manager-deriver.js'
import { createInitialConfigState } from '../../src/utils/config-manager-layers.js'
import { reduceFileReload } from '../../src/utils/config-manager-reducer.js'
import {
    planRuntimeUpdate,
    reduceExternalDiskWrite,
} from '../../src/utils/config-manager-update-reducer.js'
import { ConfigManager } from '../../src/utils/config-manager.js'
import { ConfigResolver } from '../../src/utils/config-resolver.js'
import { requestContextStorage } from '../../src/utils/request-context.js'
import { parseToolFilter } from '../../src/filtering/tool-filter.js'

describe('Session briefing fresh audit regressions', () => {
    it('blocks codemodeInternalFullAccess false -> true escalation on reload (H2)', () => {
        const state = createInitialConfigState(
            {
                briefingConfig: { ...DEFAULT_BRIEFING_CONFIG },
                codemodeInternalFullAccess: false,
            },
            { codemodeInternalFullAccess: false }
        )
        const res = reduceFileReload(state, { codemodeInternalFullAccess: true }, [])
        expect(res.nextState.disk.codemodeInternalFullAccess).toBe(false)
        expect(res.warnings.some((w) => w.message.includes('escalation'))).toBe(true)
        expect(deriveEffectiveConfig(res.nextState).dynamicConfig.codemodeInternalFullAccess).toBe(false)
    })

    it('clears stale toolFilterConfigOverride when disk toolFilter is deleted (H3)', () => {
        const state = createInitialConfigState(
            {
                briefingConfig: { ...DEFAULT_BRIEFING_CONFIG },
                toolFilterConfig: parseToolFilter('-admin'),
            },
            { toolFilter: '-admin' }
        )
        const res = reduceFileReload(state, {}, [])
        const derived = deriveEffectiveConfig(res.nextState)
        expect(derived.dynamicConfig.toolFilterConfig).toBeNull()
    })

    it('validates pairStoredScope against active registry when projectRegistry is omitted (M2)', () => {
        const cm = new ConfigManager({
            briefingConfig: {
                ...DEFAULT_BRIEFING_CONFIG,
                projectRegistry: { alpha: { path: 'C:\\repo\\alpha', project_number: 1 } },
            },
        })
        expect(() => {
            cm.updateConfig({
                briefingConfig: {
                    ...DEFAULT_BRIEFING_CONFIG,
                    defaultWorkspaceId: 'alpha',
                    defaultProjectNumber: 99,
                },
            })
        }).toThrow(/project_number|mismatch|conflict|alpha/i)
    })

    it('keeps stripMarkdownLinksOutsideBackticks linear on repeated unclosed links (M5)', () => {
        const payload = '[a]('.repeat(4000)
        const start = performance.now()
        const out = stripMarkdownLinksOutsideBackticks(payload)
        expect(out).toBe(payload)
        expect(performance.now() - start).toBeLessThan(1000)
    })

    it('rejects decoy project_number on unregistered and wildcard optimize-journal project (M6)', () => {
        const reqCtx = {
            ephemeralSessionProject: { workspaceId: 'tenant-a', projectNumber: 5 },
        } as never
        const unreg = extractAuditScopeFromPromptArgs(
            'optimize-journal',
            { project: 'unregistered-ws', project_number: 19 },
            reqCtx
        )
        expect(unreg).toEqual({})

        const wildcard = extractAuditScopeFromPromptArgs(
            'optimize-journal',
            { project: '*', project_number: 19 },
            reqCtx
        )
        expect(wildcard).toEqual({})
    })

    it('scrubs host paths in mapResourceReadError mapped branches (M7)', () => {
        expect(() => {
            mapResourceReadError(new ValidationError('Invalid path C:\\Users\\alice\\app\\secret.db'))
        }).toThrow(/<sanitized_path>/)
        expect(() => {
            mapResourceReadError(new ValidationError('Invalid path /home/alice/repo/config.json'))
        }).toThrow(/<sanitized_path>/)
    })

    it('enforces closed allowlist on notInTagCteSql (L3)', () => {
        expect(notInTagCteSql('m', 'noise_tags')).toContain('FROM noise_tags ct')
        expect(() => {
            notInTagCteSql('m; DROP TABLE x' as never, 'noise_tags')
        }).toThrow(/Disallowed tag CTE identifier/)
    })

    it('does not shadow hot-reloaded projectRegistry edits after briefing update (F1)', () => {
        const initialReg = { alpha: { path: 'C:\\repo\\alpha', project_number: 1 } }
        const state = createInitialConfigState(
            { briefingConfig: { ...DEFAULT_BRIEFING_CONFIG, projectRegistry: initialReg } },
            { projectRegistry: initialReg }
        )
        const updated = planRuntimeUpdate(
            state,
            {
                briefingConfig: {
                    ...DEFAULT_BRIEFING_CONFIG,
                    commitCount: 9,
                    projectRegistry: initialReg,
                },
            },
            false
        )
        expect(updated.fallbackInMemoryState.runtime.runtimeVisibleRegistry).toBeUndefined()

        const withOverride = {
            ...updated.fallbackInMemoryState,
            runtime: {
                ...updated.fallbackInMemoryState.runtime,
                runtimeVisibleRegistry: initialReg,
            },
        }
        const reloaded = reduceFileReload(withOverride, {
            projectRegistry: { beta: { path: 'C:\\repo\\beta', project_number: 2 } },
        })
        expect(reloaded.nextState.runtime.runtimeVisibleRegistry).toBeUndefined()
        expect(deriveEffectiveConfig(reloaded.nextState).visibleProjectRegistry).toHaveProperty('beta')
        expect(deriveEffectiveConfig(reloaded.nextState).visibleProjectRegistry).not.toHaveProperty('alpha')
    })

    it('blocks restricted out-of-sandbox slug in resolveExplicitBriefingTarget over network transport (F2)', () => {
        const res = resolveBriefingScope(
            {
                runtime: { networkTransport: true },
                isRestrictedNetworkProjectSlug: (slug: string) => slug === 'secret-repo',
            } as never,
            { ...DEFAULT_BRIEFING_CONFIG, projectRegistry: {} },
            'secret-repo',
            { pinSession: false }
        )
        expect(res.unresolvedRepo).toBe('secret-repo')
        expect(res.activeWorkspaceId).toBeUndefined()
    })

    it('scrubs host filesystem paths from audit egress entries (F3)', () => {
        const entry = sanitizeAuditEntryForEgress({
            timestamp: '2026-12-25T00:00:00.000Z',
            tool: 'read_resource',
            success: false,
            error: "ENOENT: open 'C:\\Users\\alice\\secret\\db.sqlite' and /var/lib/app/secrets.db",
            args: { path: 'C:\\Users\\alice\\private.txt' },
        } as never)
        expect(entry.error).toContain('&lt;sanitized_path&gt;')
        expect(entry.error).not.toContain('alice')
        expect(entry.error).not.toContain('/var/lib/app/secrets.db')
    })

    it('fails closed on sessionless subscribe under ALS RequestContext.networkTransport (F4)', () => {
        expect(() => {
            requestContextStorage.run({ networkTransport: true }, () => {
                handleSubscribeRequest(
                    {} as never,
                    {
                        runtime: { networkTransport: false },
                        configManager: { getConfig: () => ({ briefingConfig: { ...DEFAULT_BRIEFING_CONFIG } }) },
                    } as never,
                    { transport: 'stdio', statelessHttp: false } as never,
                    'memory://health',
                    {}
                )
            })
        }).toThrow(/active stateful MCP session/i)
    })

    it('treats config-file null as unset in ConfigResolver.resolve (F7)', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mj-f7-'))
        const cfgPath = path.join(tmpDir, 'config.json')
        try {
            fs.writeFileSync(cfgPath, JSON.stringify({ auditLog: null }), 'utf8')
            const resolver = new ConfigResolver(
                { getOptionValueSource: () => 'default' } as never,
                { auditLog: undefined },
                cfgPath,
                { skipEnvFiles: true, env: {} }
            )
            const val = resolver.resolve('auditLog', undefined, (raw) => {
                if (typeof raw !== 'string') throw new Error(`expected string, got ${typeof raw}`)
                return raw
            })
            expect(val).toBeUndefined()
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true })
        }
    })

    it('ignores closed/merged PRs when selecting active PR for local branch (F10)', async () => {
        const pr = await loadActivePr(
            {} as never,
            'owner',
            'repo',
            [{ number: 12, state: 'MERGED', headRef: 'feat/x', title: 'Old' } as never],
            'feat/x',
            { includeCopilot: false, includeCi: false }
        )
        expect(pr).toBeUndefined()
    })

    it('blocks get_prompt shims when specific prompt name is excluded by filter (O1)', () => {
        const blocked = isAutonomousShimBlockedByFilter(
            'get_prompt',
            'optimize-journal',
            parseToolFilter('-optimize-journal')
        )
        expect(blocked).toBe(true)
    })

    it('preserves initialConfig.rawToolFilter when explicitCliEnvBaseline omits rawToolFilter and disk has none (M1)', () => {
        const state = createInitialConfigState(
            {
                briefingConfig: { ...DEFAULT_BRIEFING_CONFIG },
                rawToolFilter: '-admin',
                toolFilterConfig: parseToolFilter('-admin'),
            },
            {},
            { defaultWorkspaceId: 'alpha' }
        )
        expect(state.cliEnv.rawToolFilter).toBe('-admin')
        expect(deriveEffectiveConfig(state).dynamicConfig.rawToolFilter).toBe('-admin')
    })

    it('rejects over-length and control-character workspace IDs pre-trim in inspectProtectedNetworkDiskScope (L1)', () => {
        const overLen = inspectProtectedNetworkDiskScope(
            { defaultWorkspaceId: `  ${'a'.repeat(300)}  ` },
            ['C:\\allowed']
        )
        expect(overLen.diskWs).toBeUndefined()

        const ctrlChar = inspectProtectedNetworkDiskScope(
            { defaultWorkspaceId: 'alpha\x00' },
            ['C:\\allowed']
        )
        expect(ctrlChar.diskWs).toBeUndefined()
    })

    it('suppresses duplicate scope-pairing warnings during speculative reload probes (L2)', () => {
        const warnSpy = vi.spyOn(logger, 'warning').mockImplementation(() => {})
        try {
            const reg = { alpha: { path: 'C:\\repo\\alpha', project_number: 1 } }
            const state = createInitialConfigState(
                { briefingConfig: { ...DEFAULT_BRIEFING_CONFIG, projectRegistry: reg } },
                { projectRegistry: reg }
            )
            reduceFileReload(state, {
                projectRegistry: reg,
                defaultWorkspaceId: 'alpha',
                defaultProjectNumber: 99,
            })
            const pairingWarnings = warnSpy.mock.calls.filter((call) =>
                String(call[0]).includes('Failed to pair derived default scope')
            )
            expect(pairingWarnings.length).toBe(0)
        } finally {
            warnSpy.mockRestore()
        }
    })

    it('filters network registry with explicit empty allowedIoRoots and returns null-proto copied maps (L4)', () => {
        const raw = { alpha: { path: 'C:\\repo\\alpha', project_number: 1 } }
        const filtered = resolveEffectiveProjectRegistry(raw, { networkTransport: true }, [])
        expect(filtered).toBeDefined()
        expect(Object.keys(filtered ?? {})).toEqual([])
        expect(Object.getPrototypeOf(filtered)).toBeNull()
        const copied = resolveEffectiveProjectRegistry(
            undefined,
            { networkTransport: false, dbScopeConfig: { projectRegistry: raw } } as never,
            undefined
        )
        expect(copied).toBeDefined()
        expect(Object.getPrototypeOf(copied)).toBeNull()
        expect(copied?.['alpha']).toEqual(raw.alpha)
    })

    it('guards ZOD_TYPE_DISPLAY lookups against prototype keys in peelZodType (L7)', () => {
        const res = peelZodType({ typeName: 'toString' })
        expect(typeof res.typeName).toBe('string')
        expect(res.typeName).toBe('tostring')
        const ctorRes = peelZodType({ typeName: 'constructor' })
        expect(typeof ctorRes.typeName).toBe('string')
        expect(ctorRes.typeName).toBe('constructor')
    })

    it('rejects relative RULES_FILE_PATH on network transports even inside allowedIoRoots (L8)', async () => {
        const cwd = process.cwd()
        const prevEnv = process.env['RULES_FILE_PATH']
        delete process.env['RULES_FILE_PATH']
        try {
            await expect(
                rulesResource.handler('memory://rules', {
                    runtime: { networkTransport: true },
                    briefingConfig: {
                        ...DEFAULT_BRIEFING_CONFIG,
                        rulesFilePath: 'README.md',
                        allowedIoRoots: [cwd],
                    },
                } as never)
            ).rejects.toThrow(/failed path safety validation/i)
        } finally {
            if (prevEnv === undefined) delete process.env['RULES_FILE_PATH']
            else process.env['RULES_FILE_PATH'] = prevEnv
        }
    })

    it('keeps CLI/env registry entries tombstoned across reloadFromFile after external update (A2a-M)', () => {
        const cliReg = { 'proj-a': { path: 'C:\\old-cli-path', project_number: 5 } }
        const updatedReg = { 'proj-a': { path: 'C:\\new-disk-path', project_number: 5 } }
        const state = createInitialConfigState(
            { briefingConfig: { ...DEFAULT_BRIEFING_CONFIG, projectRegistry: cliReg } },
            { projectRegistry: cliReg },
            { projectRegistry: cliReg }
        )
        const afterExternal = reduceExternalDiskWrite(state, {
            diskConfig: { projectRegistry: updatedReg },
            visibleRegistry: updatedReg,
            change: { from: 'proj-a', to: 'proj-a', previousProjectNumber: 5, projectNumber: 5 },
        })
        expect(afterExternal.runtime.omittedVisibleCliKeys.has('proj-a')).toBe(true)
        const reloaded = reduceFileReload(afterExternal, { projectRegistry: updatedReg })
        expect(deriveEffectiveConfig(reloaded.nextState).visibleProjectRegistry?.['proj-a']?.path).toBe(
            'C:\\new-disk-path'
        )
    })

    it('re-arms fs.watch in rewatchAfterRename even when watcher was undefined (A2a-L)', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mj-rewatch-'))
        const cfgPath = path.join(tmpDir, 'config.json')
        try {
            const cm = new ConfigManager(
                { briefingConfig: { ...DEFAULT_BRIEFING_CONFIG } },
                cfgPath
            )
            fs.writeFileSync(cfgPath, JSON.stringify({ briefingCommits: 5 }), 'utf8')
            const internal = cm as unknown as {
                watcher: fs.FSWatcher | undefined
                rewatchAfterRename: () => void
            }
            expect(internal.watcher).toBeUndefined()
            internal.rewatchAfterRename()
            expect(internal.watcher).toBeDefined()
            cm.close()
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true })
        }
    })

    it('resolves allowedIoRoots dynamically in getProjectTools instead of capturing ALS state (A2b-L)', async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mj-proj-tools-'))
        const repoDir = path.join(tmpDir, 'repo')
        fs.mkdirSync(repoDir, { recursive: true })
        const cfgPath = path.join(tmpDir, 'config.json')
        const cm = new ConfigManager(
            { briefingConfig: { ...DEFAULT_BRIEFING_CONFIG } },
            cfgPath
        )
        try {
            const ctx = {
                config: {
                    runtime: { networkTransport: false, configManager: cm },
                    allowedIoRoots: [tmpDir],
                },
                db: {},
            } as never
            const tools = requestContextStorage.run({ networkTransport: true }, () => getProjectTools(ctx))
            const registerTool = tools.find((t) => t.name === 'register_project')
            if (registerTool === undefined) throw new Error('register_project missing')
            const res = (await registerTool.handler({
                name: 'dyn-proj',
                absolute_path: repoDir,
                project_number: 42,
            })) as { success: boolean }
            expect(res.success).toBe(true)
            const persisted = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as {
                projectRegistry?: Record<string, { project_number?: number }>
            }
            expect(persisted.projectRegistry?.['dyn-proj']?.project_number).toBe(42)
        } finally {
            cm.close()
            fs.rmSync(tmpDir, { recursive: true, force: true })
        }
    })

    it('forwards runtime to buildBriefingSystemSummary network CWD suppression outside ALS (A3b-L)', async () => {
        const summary = await buildBriefingSystemSummary(
            { ...DEFAULT_BRIEFING_CONFIG, commitCount: 0 },
            null,
            undefined,
            0,
            'test-ws',
            { lite: true, runtime: { networkTransport: true } as never }
        )
        expect(summary.hasLocalRepo).toBe(false)
        expect(summary.codeMapPath).toBeNull()
    })

    it('matches audit-runs-helpers.ts in audit-trust-audit builtin matcher (B1a-M)', () => {
        const matcher = DOMAIN_PATH_MATCHERS['audit-trust-audit']
        if (matcher === undefined) throw new Error('audit-trust-audit matcher missing')
        expect(matcher('src/database/sqlite-adapter/audit-runs-helpers.ts')).toBe(true)
        expect(matcher('src/database/sqlite-adapter/audit-runs.ts')).toBe(true)
    })

    it('shadows packed-refs when a loose symbolic branch ref exists (B1a-L)', async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mj-loose-ref-'))
        const gitDir = path.join(tmpDir, '.git')
        const headsDir = path.join(gitDir, 'refs', 'heads')
        try {
            fs.mkdirSync(headsDir, { recursive: true })
            fs.writeFileSync(path.join(gitDir, 'HEAD'), 'ref: refs/heads/main\n', 'utf8')
            fs.writeFileSync(path.join(headsDir, 'main'), 'ref: refs/heads/other\n', 'utf8')
            fs.writeFileSync(
                path.join(gitDir, 'packed-refs'),
                `${'a'.repeat(40)} refs/heads/main\n`,
                'utf8'
            )
            const oid = await readLooseGitHeadOidAsync(tmpDir)
            expect(oid).toBe('')
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true })
        }
    })

    it('accepts wildcard optimize-journal project without workspace_id (D2a-L)', () => {
        const raw = extractRawPromptAuditScope('optimize-journal', { project: '*' })
        expect(raw).toEqual({ explicitWildcardWorkspace: true, suppressSessionFallback: true })
    })
})
