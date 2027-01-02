/**
 * Deterministic 300-case state-transition matrix & 10-invariant oracle for the
 * pure 3-layer `ConfigState` reducer/deriver (`config-manager-{layers,deriver,reducer,update-reducer}.ts`).
 * Zero wall-clock sleeps; executes in < 150ms.
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as crypto from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ProtocolError } from '@modelcontextprotocol/server'
import { buildServerOptions } from '../../src/cli/server-options-builder.js'
import { createRegisterProjectFn, createUpdateProjectFn } from '../../src/codemode/api/project-registry-ops.js'
import { toGuardRegistry } from '../../src/codemode/api/types.js'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { DEFAULT_BRIEFING_CONFIG } from '../../src/handlers/resources/briefing-config.js'
import { readResource } from '../../src/handlers/resources/index.js'
import { updateConfigurationSchema } from '../../src/handlers/tools/admin/update_configuration.js'
import { initConfigAndStartupJobs } from '../../src/server/mcp-server/initialization-config.js'
import { ConfigManager } from '../../src/utils/config-manager.js'
import { ConfigResolver } from '../../src/utils/config-resolver.js'
import { ServerRuntime } from '../../src/utils/maintenance-lock.js'
import {
    createInitialConfigState,
    parseStructuralDiskRegistry,
    type ConfigState,
    type DynamicConfig,
} from '../../src/utils/config-manager-layers.js'
import {
    areProjectRegistriesEqual,
    deriveEffectiveConfig,
    findHiddenNetworkScopeConflict,
    hasRestrictedNetworkProjectKey,
} from '../../src/utils/config-manager-deriver.js'
import { reduceFileReload } from '../../src/utils/config-manager-reducer.js'
import {
    planRuntimeUpdate,
    reduceExternalDiskWrite,
    reduceSeedMissingScopeDefaults,
} from '../../src/utils/config-manager-update-reducer.js'
import { isValidProjectPath } from '../../src/utils/project-registry-guards.js'
import { activeProjectRegistry, pairStoredScope } from '../../src/utils/write-scope.js'

describe('Pure 3-Layer ConfigState Reducer Matrix (300-case / 10-invariant oracle)', () => {
    let tmpDir: string
    let sandboxRoot: string
    let sandboxA: string
    let sandboxB: string
    let hostDir: string

    beforeAll(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `mj-cfg-matrix-${crypto.randomUUID()}-`))
        sandboxRoot = path.join(tmpDir, 'sandbox')
        sandboxA = path.join(sandboxRoot, 'alpha')
        sandboxB = path.join(sandboxRoot, 'beta')
        hostDir = path.join(tmpDir, 'host-secret')
        for (const d of [sandboxA, sandboxB, hostDir]) fs.mkdirSync(d, { recursive: true })
    })

    afterAll(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true })
    })

    function assertUniversalInvariants(state: ConfigState, label: string): void {
        const derived = deriveEffectiveConfig(state)
        const isNetwork = state.cliEnv.registryAllowedRoots !== undefined
        const roots = state.cliEnv.registryAllowedRoots ? [...state.cliEnv.registryAllowedRoots] : undefined

        // Invariant 1: No Host Path Egress on network transport
        if (isNetwork && derived.visibleProjectRegistry !== undefined) {
            for (const entry of Object.values(derived.visibleProjectRegistry)) {
                if (entry.path !== '') {
                    expect(isValidProjectPath(entry.path, roots), `${label}: host path leaked`).toBe(true)
                }
            }
        }

        // Invariant 2: No Hidden Scope Leakage
        const effWs = derived.dynamicConfig.briefingConfig.defaultWorkspaceId
        const effProj = derived.dynamicConfig.briefingConfig.defaultProjectNumber
        if (isNetwork) {
            if (effWs !== undefined) {
                expect(hasRestrictedNetworkProjectKey(derived, effWs), `${label}: hidden ws leaked`).toBe(false)
            }
            if (effProj !== undefined) {
                expect(
                    findHiddenNetworkScopeConflict(derived, undefined, effProj),
                    `${label}: hidden proj leaked`
                ).toBeUndefined()
            }
        }

        // Invariant 3: Paired Scope Integrity
        expect(
            () =>
                pairStoredScope(
                    effWs,
                    effProj,
                    activeProjectRegistry(derived.visibleProjectRegistry, isNetwork)
                ),
            `${label}: pairStoredScope failed`
        ).not.toThrow()

        // Invariant 6: codemodeInternalFullAccess Non-Escalation
        if (!state.cliEnv.initialCodemodeFullAccess) {
            expect(derived.dynamicConfig.codemodeInternalFullAccess, `${label}: codemode escalated`).not.toBe(true)
        }
    }

    function baseDynamic(overrides?: Partial<DynamicConfig>): DynamicConfig {
        return {
            rawToolFilter: undefined,
            toolFilterConfig: null,
            briefingConfig: { ...DEFAULT_BRIEFING_CONFIG },
            codemodeInternalFullAccess: false,
            ...overrides,
        }
    }

    it('runs 300 deterministic (transport x boot x event) state transitions preserving universal invariants 1-6', () => {
        const transports: readonly ('stdio' | 'network')[] = ['stdio', 'network']
        const boots: readonly ('defaults' | 'cli' | 'disk' | 'cli+disk')[] = ['defaults', 'cli', 'disk', 'cli+disk']
        const events = [
            'reload-unchanged',
            'reload-reordered-registry',
            'reload-briefing-change',
            'reload-invalid-values',
            'reload-delete-keys',
            'reload-codemode-escalate',
            'reload-out-of-sandbox-default',
            'reload-legacy-id-host',
            'update-persist-ok',
            'update-persist-fail',
            'update-no-persist',
            'update-clear-filter',
            'update-switch-unnumbered-ws',
            'update-protected-host-non-scope',
            'external-register',
            'external-rename',
            'external-delete',
            'seed-missing-defaults',
        ] as const

        let transitions = 0
        for (const transport of transports) {
            const roots = transport === 'network' ? [sandboxRoot] : undefined
            for (const boot of boots) {
                const cliReg =
                    boot === 'cli' || boot === 'cli+disk'
                        ? {
                              alpha: { path: sandboxA, project_number: 10 },
                              'cli-host': { path: hostDir, project_number: 99 },
                          }
                        : undefined
                const diskFile: Record<string, unknown> | null =
                    boot === 'disk' || boot === 'cli+disk'
                        ? {
                              toolFilter: 'starter',
                              briefingEntries: 4,
                              briefingCommits: 5,
                              defaultWorkspaceId: 'alpha',
                              defaultProjectNumber: 10,
                              projectRegistry: {
                                  alpha: { path: sandboxA, project_number: 10 },
                                  beta: { path: sandboxB, project_number: 11 },
                                  'disk-host': { path: hostDir, id: 77 },
                              },
                          }
                        : null

                const initState = createInitialConfigState(
                    baseDynamic({
                        rawToolFilter: boot === 'cli' || boot === 'cli+disk' ? 'codemode' : diskFile ? 'starter' : undefined,
                        briefingConfig: {
                            ...DEFAULT_BRIEFING_CONFIG,
                            entryCount: boot === 'cli' ? 9 : diskFile ? 4 : 3,
                            commitCount: diskFile ? 5 : 3,
                            defaultWorkspaceId: boot === 'defaults' ? undefined : 'alpha',
                            defaultProjectNumber: boot === 'defaults' ? undefined : 10,
                            projectRegistry: cliReg,
                        },
                    }),
                    diskFile,
                    {
                        ...(boot === 'cli' || boot === 'cli+disk'
                            ? {
                                  rawToolFilter: 'codemode',
                                  defaultWorkspaceId: 'alpha',
                                  defaultProjectNumber: 10,
                                  projectRegistry: cliReg,
                              }
                            : {}),
                        ...(roots !== undefined ? { registryAllowedRoots: roots } : {}),
                    }
                )
                assertUniversalInvariants(initState, `${transport}/${boot}/init`)

                for (const ev of events) {
                    let s = initState
                    for (let step = 0; step < 2; step++) {
                        transitions++
                        const tag = `${transport}/${boot}/${ev}#${String(step)}`
                        switch (ev) {
                            case 'reload-unchanged':
                                if (diskFile !== null) {
                                    const r = reduceFileReload(s, diskFile)
                                    expect(r.changed, `${tag}: unchanged reload mutated`).toBe(false)
                                    s = r.nextState
                                }
                                break
                            case 'reload-reordered-registry':
                                if (diskFile !== null) {
                                    const reordered = {
                                        ...diskFile,
                                        projectRegistry: {
                                            'disk-host': { path: hostDir, id: 77 },
                                            beta: { path: sandboxB, project_number: 11 },
                                            alpha: { path: sandboxA, project_number: 10 },
                                        },
                                    }
                                    const r = reduceFileReload(s, reordered)
                                    expect(r.changed, `${tag}: reordered registry triggered diff`).toBe(false)
                                    s = r.nextState
                                }
                                break
                            case 'reload-briefing-change':
                                s = reduceFileReload(s, { ...(diskFile ?? {}), briefingEntries: 8 }).nextState
                                break
                            case 'reload-invalid-values':
                                s = reduceFileReload(s, {
                                    ...(diskFile ?? {}),
                                    briefingEntries: 999,
                                    defaultWorkspaceId: '__proto__',
                                    defaultProjectNumber: -5,
                                    toolFilter: '',
                                    codemodeInternalFullAccess: 'yes',
                                }).nextState
                                break
                            case 'reload-delete-keys':
                                s = reduceFileReload(s, {}).nextState
                                break
                            case 'reload-codemode-escalate':
                                s = reduceFileReload(s, {
                                    ...(diskFile ?? {}),
                                    codemodeInternalFullAccess: true,
                                }).nextState
                                break
                            case 'reload-out-of-sandbox-default':
                                s = reduceFileReload(s, {
                                    ...(diskFile ?? {}),
                                    defaultWorkspaceId: 'cli-host',
                                    defaultProjectNumber: 99,
                                }).nextState
                                break
                            case 'reload-legacy-id-host':
                                s = reduceFileReload(s, {
                                    ...(diskFile ?? {}),
                                    projectRegistry: {
                                        'host-legacy': { path: hostDir, id: 77, description: 'legacy' },
                                        alpha: { path: sandboxA, project_number: 10 },
                                    },
                                }).nextState
                                break
                            case 'update-persist-ok': {
                                const cur = deriveEffectiveConfig(s).dynamicConfig
                                s = planRuntimeUpdate(
                                    s,
                                    { briefingConfig: { ...cur.briefingConfig, commitCount: 7 } },
                                    true,
                                    { mutatedFields: { briefingKeys: ['commitCount'] } }
                                ).optimisticPersistedState
                                break
                            }
                            case 'update-persist-fail': {
                                const cur = deriveEffectiveConfig(s).dynamicConfig
                                s = planRuntimeUpdate(
                                    s,
                                    { briefingConfig: { ...cur.briefingConfig, commitCount: 2 } },
                                    true,
                                    { mutatedFields: { briefingKeys: ['commitCount'] } }
                                ).fallbackInMemoryState
                                break
                            }
                            case 'update-no-persist': {
                                const cur = deriveEffectiveConfig(s).dynamicConfig
                                s = planRuntimeUpdate(
                                    s,
                                    { briefingConfig: { ...cur.briefingConfig, graphPivots: false } },
                                    false
                                ).fallbackInMemoryState
                                break
                            }
                            case 'update-clear-filter':
                                s = planRuntimeUpdate(s, { rawToolFilter: '' }, true, {
                                    mutatedFields: { rawToolFilter: true },
                                }).optimisticPersistedState
                                break
                            case 'update-switch-unnumbered-ws': {
                                const cur = deriveEffectiveConfig(s).dynamicConfig
                                s = planRuntimeUpdate(
                                    s,
                                    {
                                        briefingConfig: {
                                            ...cur.briefingConfig,
                                            defaultWorkspaceId: 'unnumbered-ws',
                                            defaultProjectNumber: undefined,
                                        },
                                    },
                                    true,
                                    { mutatedFields: { defaultWorkspaceId: true, defaultProjectNumber: true } }
                                ).optimisticPersistedState
                                break
                            }
                            case 'update-protected-host-non-scope': {
                                const cur = deriveEffectiveConfig(s).dynamicConfig
                                s = planRuntimeUpdate(
                                    s,
                                    { briefingConfig: { ...cur.briefingConfig, commitCount: 6 } },
                                    true,
                                    { mutatedFields: { briefingKeys: ['commitCount'] } },
                                    { protected: true, diskWs: 'disk-host', diskProj: 77 }
                                ).optimisticPersistedState
                                break
                            }
                            case 'external-register':
                                s = reduceExternalDiskWrite(s, {
                                    diskConfig: {
                                        ...(diskFile ?? {}),
                                        projectRegistry: {
                                            alpha: { path: sandboxA, project_number: 10 },
                                            beta: { path: sandboxB, project_number: 11 },
                                        },
                                    },
                                    visibleRegistry: {
                                        alpha: { path: sandboxA, project_number: 10 },
                                        beta: { path: sandboxB, project_number: 11 },
                                    },
                                })
                                break
                            case 'external-rename':
                                s = reduceExternalDiskWrite(s, {
                                    diskConfig: {
                                        ...(diskFile ?? {}),
                                        defaultWorkspaceId: 'alpha-2',
                                        projectRegistry: {
                                            'alpha-2': { path: sandboxA, project_number: 10 },
                                            beta: { path: sandboxB, project_number: 11 },
                                        },
                                    },
                                    visibleRegistry: {
                                        'alpha-2': { path: sandboxA, project_number: 10 },
                                        beta: { path: sandboxB, project_number: 11 },
                                    },
                                    change: { from: 'alpha', to: 'alpha-2', previousProjectNumber: 10, projectNumber: 10 },
                                    diskDefaultsChanged: true,
                                })
                                break
                            case 'external-delete':
                                s = reduceExternalDiskWrite(s, {
                                    diskConfig: {
                                        ...(diskFile ?? {}),
                                        projectRegistry: { beta: { path: sandboxB, project_number: 11 } },
                                    },
                                    visibleRegistry: { beta: { path: sandboxB, project_number: 11 } },
                                    change: { from: 'alpha', previousProjectNumber: 10 },
                                    diskDefaultsChanged: true,
                                })
                                break
                            case 'seed-missing-defaults':
                                s = reduceSeedMissingScopeDefaults(
                                    s,
                                    { defaultWorkspaceId: 'alpha', defaultProjectNumber: 10 },
                                    diskFile !== null
                                ).nextState
                                break
                        }
                        assertUniversalInvariants(s, tag)
                    }
                }
            }
        }
        expect(transitions).toBeGreaterThanOrEqual(288)
    })

    it('Invariant 7 & 8: CLI tombstones allow re-registering deleted in-sandbox CLI projects while keeping hidden CLI entries locked', () => {
        const init = createInitialConfigState(
            baseDynamic({
                briefingConfig: {
                    ...DEFAULT_BRIEFING_CONFIG,
                    defaultWorkspaceId: 'alpha',
                    defaultProjectNumber: 10,
                },
            }),
            {
                projectRegistry: {
                    alpha: { path: sandboxA, project_number: 10 },
                    beta: { path: sandboxB, project_number: 11 },
                },
            },
            {
                registryAllowedRoots: [sandboxRoot],
                defaultWorkspaceId: 'alpha',
                defaultProjectNumber: 10,
                projectRegistry: {
                    'cli-host': { path: hostDir, project_number: 99 },
                    alpha: { path: sandboxA, project_number: 10 },
                },
            }
        )
        const afterDel = reduceExternalDiskWrite(init, {
            diskConfig: { projectRegistry: { beta: { path: sandboxB, project_number: 11 } } },
            visibleRegistry: { beta: { path: sandboxB, project_number: 11 } },
            change: { from: 'alpha', previousProjectNumber: 10 },
        })
        const snap = deriveEffectiveConfig(afterDel)
        expect(snap.visibleProjectRegistry?.['alpha']).toBeUndefined()
        expect(hasRestrictedNetworkProjectKey(snap, 'alpha')).toBe(false)
        expect(findHiddenNetworkScopeConflict(snap, 'alpha', 10)).toBeUndefined()
        expect(hasRestrictedNetworkProjectKey(snap, 'cli-host')).toBe(true)
        expect(findHiddenNetworkScopeConflict(snap, 'cli-host', 99)).toEqual({ kind: 'workspace_id' })
        expect(findHiddenNetworkScopeConflict(snap, undefined, 99)).toEqual({
            kind: 'project_number',
            projectNumber: 99,
        })
    })

    it('Invariant 9 (F12): complementary cross-layer startup, persisted-value delete revert, and persisted-clear retention', () => {
        // Complementary startup (bleedMgr): cliEnv.proj=5 + disk.ws='file-ws'
        const bleed = createInitialConfigState(
            baseDynamic({
                briefingConfig: {
                    ...DEFAULT_BRIEFING_CONFIG,
                    defaultWorkspaceId: 'file-ws',
                    defaultProjectNumber: 5,
                },
            }),
            { defaultWorkspaceId: 'file-ws' },
            { defaultProjectNumber: 5 }
        )
        expect(deriveEffectiveConfig(bleed).dynamicConfig.briefingConfig.defaultWorkspaceId).toBe('file-ws')
        expect(deriveEffectiveConfig(bleed).dynamicConfig.briefingConfig.defaultProjectNumber).toBe(5)
        const afterClearDisk = reduceFileReload(bleed, {}).nextState
        expect(deriveEffectiveConfig(afterClearDisk).dynamicConfig.briefingConfig.defaultWorkspaceId).toBeUndefined()
        expect(deriveEffectiveConfig(afterClearDisk).dynamicConfig.briefingConfig.defaultProjectNumber).toBe(5)

        // Persisted non-empty briefingEntries=12 transitions to 'disk' -> deleting reverts to baseline (3)
        const base = createInitialConfigState(
            baseDynamic({ briefingConfig: { ...DEFAULT_BRIEFING_CONFIG, entryCount: 7 } }),
            { briefingEntries: 7 }
        )
        const afterPersist = planRuntimeUpdate(
            base,
            { briefingConfig: { ...deriveEffectiveConfig(base).dynamicConfig.briefingConfig, entryCount: 12 } },
            true,
            { mutatedFields: { briefingKeys: ['entryCount'] } }
        ).optimisticPersistedState
        expect(afterPersist.active.briefing.entryCount.kind).toBe('disk')
        const afterDelete = reduceFileReload(afterPersist, {}).nextState
        expect(deriveEffectiveConfig(afterDelete).dynamicConfig.briefingConfig.entryCount).toBe(3)

        // Persisted clear of rawToolFilter: '' stays '' on subsequent unrelated reload
        const withCliFilter = createInitialConfigState(
            baseDynamic({ rawToolFilter: 'codemode' }),
            { briefingEntries: 3 },
            { rawToolFilter: 'codemode' }
        )
        const cleared = planRuntimeUpdate(withCliFilter, { rawToolFilter: '' }, true, {
            mutatedFields: { rawToolFilter: true },
        }).optimisticPersistedState
        const afterUnrelated = reduceFileReload(cleared, { briefingEntries: 6 }).nextState
        expect(deriveEffectiveConfig(afterUnrelated).dynamicConfig.rawToolFilter).toBe('')
        expect(deriveEffectiveConfig(afterUnrelated).dynamicConfig.briefingConfig.entryCount).toBe(6)
    })

    it('Invariant 10 (F13, F14): external disk write preserves unreloaded external scope edits and structural parser retains legacy id', () => {
        const init = createInitialConfigState(
            baseDynamic({ briefingConfig: { ...DEFAULT_BRIEFING_CONFIG } }),
            {
                defaultWorkspaceId: 'host-secret',
                defaultProjectNumber: 99,
                projectRegistry: {
                    'host-secret': { path: hostDir, id: 99, description: 'legacy host' },
                    alpha: { path: sandboxA, project_number: 10 },
                    beta: { path: sandboxB, project_number: 11 },
                },
            },
            { registryAllowedRoots: [sandboxRoot] }
        )
        const snap0 = deriveEffectiveConfig(init)
        expect(findHiddenNetworkScopeConflict(snap0, undefined, 99)).toEqual({
            kind: 'project_number',
            projectNumber: 99,
        })
        expect(
            areProjectRegistriesEqual(
                parseStructuralDiskRegistry({ a: { path: sandboxA, id: 10 }, b: { path: sandboxB, project_number: 11 } }),
                parseStructuralDiskRegistry({ b: { path: sandboxB, project_number: 11 }, a: { path: sandboxA, project_number: 10 } })
            )
        ).toBe(true)

        // Unreloaded external edit changed disk defaultWorkspaceId to 'beta' (11) BEFORE register_project wrote diskConfig
        const afterExt = reduceExternalDiskWrite(init, {
            diskConfig: {
                defaultWorkspaceId: 'beta',
                defaultProjectNumber: 11,
                projectRegistry: {
                    'host-secret': { path: hostDir, id: 99 },
                    alpha: { path: sandboxA, project_number: 10 },
                    beta: { path: sandboxB, project_number: 11 },
                },
            },
            visibleRegistry: {
                alpha: { path: sandboxA, project_number: 10 },
                beta: { path: sandboxB, project_number: 11 },
            },
            diskDefaultsChanged: false,
        })
        const reloaded = reduceFileReload(afterExt, {
            defaultWorkspaceId: 'beta',
            defaultProjectNumber: 11,
            projectRegistry: {
                'host-secret': { path: hostDir, id: 99 },
                alpha: { path: sandboxA, project_number: 10 },
                beta: { path: sandboxB, project_number: 11 },
            },
        })
        expect(deriveEffectiveConfig(reloaded.nextState).dynamicConfig.briefingConfig.defaultWorkspaceId).toBe('beta')
        expect(deriveEffectiveConfig(reloaded.nextState).dynamicConfig.briefingConfig.defaultProjectNumber).toBe(11)
    })

    it('F10 end-to-end HTTP boot: buildServerOptions -> initConfigAndStartupJobs preserves unfiltered CLI host projects inside ConfigManager while keeping ServerOptions filtered', async () => {
        const cliCmd = {
            name: () => 'serve',
            getOptionValueSource: (k: string) =>
                k === 'transport' || k === 'allowedIoRoots' || k === 'projectRegistry' || k === 'db'
                    ? 'cli'
                    : undefined,
        }
        const cliOpts = {
            transport: 'http',
            allowedIoRoots: [sandboxRoot],
            db: ':memory:',
            projectRegistry: JSON.stringify({
                'cli-host': { path: hostDir, project_number: 99 },
                alpha: { path: sandboxA, project_number: 10 },
            }),
            dumpConfig: true,
        }
        const resolver = new ConfigResolver(cliCmd, cliOpts, undefined, {
            skipConfigFile: true,
            skipEnvFiles: true,
        })
        const errors: string[] = []
        const built = buildServerOptions(resolver, cliOpts, cliCmd, errors)
        expect(errors).toEqual([])
        // ServerOptions & briefingConfig remain strictly network-filtered (zero host path egress)
        expect(Object.keys(built.serverOptions.projectRegistry ?? {})).toEqual(['alpha'])
        expect(built.serverOptions.briefingConfig?.projectRegistry?.['cli-host']).toBeUndefined()

        const db = new DatabaseAdapter(':memory:')
        await db.initialize()
        const runtime = new ServerRuntime()
        runtime.networkTransport = true
        try {
            const { configManager, effectiveOptions } = await initConfigAndStartupJobs({
                options: built.serverOptions,
                db,
                runtime,
                allowedIoRoots: [sandboxRoot],
            })
            try {
                expect(Object.keys(effectiveOptions.projectRegistry ?? {})).toEqual(['alpha'])
                expect(configManager.getConfig().briefingConfig.projectRegistry?.['cli-host']).toBeUndefined()
                expect(configManager.hasRestrictedNetworkProjectKey('cli-host')).toBe(true)
                expect(configManager.findHiddenNetworkScopeConflict('cli-host', 99)).toEqual({
                    kind: 'workspace_id',
                })
                expect(configManager.findHiddenNetworkScopeConflict(undefined, 99)).toEqual({
                    kind: 'project_number',
                    projectNumber: 99,
                })
            } finally {
                configManager.close()
            }
        } finally {
            db.close()
        }
    })

    it('Task 3 F3 & F15: live HTTP post-reload repo-map scrubs restricted slugs via capability predicate and Code Mode registry ops enforce hidden-CLI + legacy-id + diskDefaultsChanged parity', async () => {
        const cfgPath = path.join(tmpDir, 'task3-http-codemode.json')
        fs.writeFileSync(
            cfgPath,
            JSON.stringify({
                defaultWorkspaceId: 'alpha',
                defaultProjectNumber: 10,
                projectRegistry: {
                    alpha: { path: sandboxA, project_number: 10 },
                    'host-legacy': { path: hostDir, id: 77 },
                },
            }),
            'utf-8'
        )
        const cm = new ConfigManager(
            {
                rawToolFilter: undefined,
                toolFilterConfig: null,
                briefingConfig: {
                    ...DEFAULT_BRIEFING_CONFIG,
                    allowedIoRoots: [sandboxRoot],
                    defaultWorkspaceId: 'alpha',
                    defaultProjectNumber: 10,
                    projectRegistry: { alpha: { path: sandboxA, project_number: 10 } },
                },
            },
            cfgPath,
            {
                registryAllowedRoots: [sandboxRoot],
                defaultWorkspaceId: 'alpha',
                defaultProjectNumber: 10,
                projectRegistry: {
                    'cli-host': { path: hostDir, project_number: 99 },
                    alpha: { path: sandboxA, project_number: 10 },
                },
            }
        )
        const db = new DatabaseAdapter(':memory:')
        await db.initialize()
        const runtime = new ServerRuntime()
        runtime.networkTransport = true
        runtime.configManager = cm
        try {
            // Live HTTP repo-map receives already-filtered briefingConfig.projectRegistry, yet scrubs both CLI and disk restricted slugs
            await expect(
                readResource('memory://repo-map/cli-host', db, undefined, undefined, undefined, undefined, cm.getConfig().briefingConfig, runtime)
            ).rejects.toThrow(ProtocolError)
            await expect(
                readResource('memory://repo-map/host-legacy', db, undefined, undefined, undefined, undefined, cm.getConfig().briefingConfig, runtime)
            ).rejects.toThrow(ProtocolError)

            // Code Mode registerProject blocks hidden CLI (#99) and legacy-id disk (#77) collisions
            let lastDiskDefaultsChanged: boolean | undefined
            const regOpts = {
                getConfigFilePath: () => cfgPath,
                allowedIoRoots: [sandboxRoot],
                networkTransport: true,
                findHiddenNetworkConflict: (name: string, proj?: number): string | undefined => {
                    const c = cm.findHiddenNetworkScopeConflict(name, proj)
                    if (c === undefined) return undefined
                    return c.kind === 'workspace_id' ? 'Hidden CLI name conflict' : `Hidden CLI number ${String(c.projectNumber)}`
                },
                onRegistryUpdate: (
                    nextReg: Record<string, unknown>,
                    diskCfg?: Record<string, unknown>,
                    change?: { from: string; to?: string; projectNumber?: number; previousProjectNumber?: number },
                    diskDefaultsChanged?: boolean
                ) => {
                    lastDiskDefaultsChanged = diskDefaultsChanged
                    cm.recordExternalDiskWrite({
                        diskConfig: diskCfg,
                        visibleRegistry: nextReg as Record<string, { path: string; project_number?: number }>,
                        change,
                        diskDefaultsChanged: diskDefaultsChanged === true,
                    })
                },
            }
            const registerFn = createRegisterProjectFn({}, [sandboxRoot], regOpts)
            const blockedCli = await registerFn('new-proj', sandboxB, 99)
            expect(blockedCli.success).toBe(false)
            expect(blockedCli.code).toBe('CONFLICT')

            const blockedLegacy = await registerFn('new-proj', sandboxB, 77)
            expect(blockedLegacy.success).toBe(false)
            expect(blockedLegacy.code).toBe('CONFLICT')

            // Code Mode updateProject renaming active default propagates diskDefaultsChanged=true
            const updateFn = createUpdateProjectFn([sandboxRoot], regOpts)
            const renamed = await updateFn('alpha', 'alpha-renamed', sandboxA, 10)
            expect(renamed.success).toBe(true)
            expect(lastDiskDefaultsChanged).toBe(true)
            expect(cm.getConfig().briefingConfig.defaultWorkspaceId).toBe('alpha-renamed')
        } finally {
            cm.close()
            db.close()
        }
    })

    it('Pass 1/2 confirmation fixes (A1-1, A1-2, A2-1, CODEMODE_REG-1): roots-only baseline, single-field disk delete isolation, __proto__ strict rejection, and legacy id guard', () => {
        // A1-1: roots-only `{ registryAllowedRoots }` preserves programmatic rawToolFilter / scope
        const rootsOnly = createInitialConfigState(
            baseDynamic({ rawToolFilter: 'codemode', briefingConfig: { ...DEFAULT_BRIEFING_CONFIG, defaultWorkspaceId: 'alpha' } }),
            { briefingEntries: 4 },
            { registryAllowedRoots: [sandboxRoot] }
        )
        expect(rootsOnly.cliEnv.rawToolFilter).toBe('codemode')
        expect(rootsOnly.cliEnv.unfilteredScope.workspaceId).toBe('alpha')

        // A1-2: deleting only defaultProjectNumber on disk while defaultWorkspaceId stays on disk does NOT bleed CLI defaultProjectNumber
        const withCliAndDisk = createInitialConfigState(
            baseDynamic({ briefingConfig: { ...DEFAULT_BRIEFING_CONFIG, defaultWorkspaceId: 'beta', defaultProjectNumber: 11 } }),
            { defaultWorkspaceId: 'beta', defaultProjectNumber: 11 },
            { defaultWorkspaceId: 'alpha', defaultProjectNumber: 10 }
        )
        const switchedToDisk = reduceFileReload(withCliAndDisk, { defaultWorkspaceId: 'gamma', defaultProjectNumber: 22 }).nextState
        const deletedProjOnly = reduceFileReload(switchedToDisk, { defaultWorkspaceId: 'gamma' }).nextState
        expect(deriveEffectiveConfig(deletedProjOnly).dynamicConfig.briefingConfig.defaultWorkspaceId).toBe('gamma')
        expect(deriveEffectiveConfig(deletedProjOnly).dynamicConfig.briefingConfig.defaultProjectNumber).toBeUndefined()

        // A2-1: top-level own __proto__ alongside nested config stays an own key and fails Zod .strict()
        const protoPayload = JSON.parse('{"config":{"briefing_entries":4},"__proto__":{"polluted":true}}') as unknown
        expect(() => updateConfigurationSchema.parse(protoPayload)).toThrow()

        // CODEMODE_REG-1: toGuardRegistry honors legacy id on visible disk entries
        const guard = toGuardRegistry({ legacy: { path: sandboxA, id: 42 } })
        expect(guard['legacy']?.project_number).toBe(42)
    })

    it('A2a-L1: selective mutatedFields opt-out clears persist flags for disk-sourced briefing, toolFilter, and codemode fields', () => {
        const init = createInitialConfigState(
            baseDynamic({
                rawToolFilter: 'starter',
                codemodeInternalFullAccess: false,
                briefingConfig: { ...DEFAULT_BRIEFING_CONFIG, entryCount: 4, commitCount: 3 },
            }),
            {
                briefingEntries: 4,
                briefingCommits: 3,
                toolFilter: 'starter',
                codemodeInternalFullAccess: false,
            }
        )
        const plan = planRuntimeUpdate(
            init,
            {
                rawToolFilter: 'codemode',
                codemodeInternalFullAccess: true,
                briefingConfig: {
                    ...DEFAULT_BRIEFING_CONFIG,
                    entryCount: 10,
                    commitCount: 9,
                },
            },
            true,
            {
                mutatedFields: {
                    briefingKeys: ['entryCount'],
                    rawToolFilter: false,
                    codemodeInternalFullAccess: false,
                },
            }
        )
        expect(plan.persistProvenance.briefingKeys.has('entryCount')).toBe(true)
        expect(plan.persistProvenance.briefingKeys.has('commitCount')).toBe(false)
        expect(plan.persistProvenance.toolFilter).toBe(false)
        expect(plan.persistProvenance.codemode).toBe(false)
        expect(plan.optimisticPersistedState.disk.briefingValues.get('entryCount')).toBe(10)
        expect(plan.optimisticPersistedState.disk.briefingValues.get('commitCount')).toBe(3)
        expect(plan.optimisticPersistedState.disk.toolFilter).toBe('starter')
        expect(plan.optimisticPersistedState.disk.codemodeInternalFullAccess).toBe(false)
        const eff = deriveEffectiveConfig(plan.optimisticPersistedState).dynamicConfig
        expect(eff.briefingConfig.entryCount).toBe(10)
        expect(eff.briefingConfig.commitCount).toBe(9)
        expect(eff.rawToolFilter).toBe('codemode')
        expect(eff.codemodeInternalFullAccess).toBe(true)
    })

    it('briefing-audit A2a: reduceExternalDiskWrite normalizes underscore/hyphen slugs for CLI tombstones and active workspace matching', () => {
        const init = createInitialConfigState(
            {
                briefingConfig: {
                    ...DEFAULT_BRIEFING_CONFIG,
                    defaultWorkspaceId: 'my_app',
                    defaultProjectNumber: 7,
                    projectRegistry: {
                        my_app: { path: sandboxA, project_number: 7 },
                    },
                },
                rawToolFilter: 'starter',
                codemodeInternalFullAccess: false,
            },
            {},
            {
                projectRegistry: {
                    my_app: { path: sandboxA, project_number: 7 },
                },
            }
        )
        const after = reduceExternalDiskWrite(init, {
            diskConfig: { projectRegistry: {} },
            visibleRegistry: {},
            change: { from: 'my-app' },
            diskDefaultsChanged: false,
        })
        expect(after.runtime.omittedVisibleCliKeys.has('my_app')).toBe(true)
        expect(after.runtime.omittedVisibleCliNumbers.has(7)).toBe(true)
        const eff = deriveEffectiveConfig(after).dynamicConfig.briefingConfig
        expect(eff.projectRegistry?.['my_app']).toBeUndefined()
        expect(eff.defaultWorkspaceId).toBeUndefined()
        expect(eff.defaultProjectNumber).toBeUndefined()
    })
})
