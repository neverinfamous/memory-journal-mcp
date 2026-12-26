/**
 * [INTENT] Pure runtime-update planner (`planRuntimeUpdate`), external disk-write
 * reducer (`reduceExternalDiskWrite`), and startup scope seeding reducer for `ConfigManager`.
 */

import type { ProjectRegistryEntry } from '../types/index.js'
import {
    BRIEFING_CONFIG_KEY_MAP,
    parseFileDefaultProjectNumber,
    parseStructuralDiskRegistry,
    readFileDefaultProjectEntry,
    readFileDefaultWorkspaceEntry,
    sanitizeValidWorkspaceString,
    type BriefingConfigurableKey,
    type ConfigCliEnvBaseline,
    type ConfigState,
    type DynamicConfig,
    type FieldSource,
    type MutatedConfigFields,
    type ScopeActiveSource,
    type UpdateConfigOptions,
} from './config-manager-layers.js'
import { areProjectRegistriesEqual, deriveEffectiveConfig } from './config-manager-deriver.js'
import { filterRegistryForNetworkTransport } from './project-registry-guards.js'

export interface PersistProvenanceFlags {
    toolFilter: boolean
    codemode: boolean
    defaultWorkspaceId: boolean
    defaultProjectNumber: boolean
    briefingKeys: ReadonlySet<BriefingConfigurableKey>
}

export interface ProtectedNetworkDiskScopeInfo {
    protected: boolean
    diskWs: string | undefined
    diskProj: number | undefined
}

export interface ExternalRegistryKeyChange {
    from: string
    to?: string | undefined
    previousProjectNumber?: number | undefined
    projectNumber?: number | null | undefined
}

export interface ExternalDiskWriteParams {
    diskConfig?: Record<string, unknown> | undefined
    visibleRegistry: Record<string, ProjectRegistryEntry>
    change?: ExternalRegistryKeyChange | undefined
    diskDefaultsChanged?: boolean | undefined
    protectedDiskScope?: ProtectedNetworkDiskScopeInfo | undefined
}

export interface RuntimeUpdatePlan {
    readonly optimisticPersistedState: ConfigState
    readonly fallbackInMemoryState: ConfigState
    readonly persistProvenance: PersistProvenanceFlags
}

function collectMutatedFieldFlags(
    prevConfig: DynamicConfig,
    patch: Partial<DynamicConfig>,
    options?: UpdateConfigOptions
): MutatedConfigFields {
    if (options?.mutatedFields !== undefined) return options.mutatedFields
    const briefingKeys: BriefingConfigurableKey[] = []
    if (patch.briefingConfig !== undefined) {
        for (const { target } of Object.values(BRIEFING_CONFIG_KEY_MAP)) {
            if (patch.briefingConfig[target] !== prevConfig.briefingConfig[target]) {
                briefingKeys.push(target)
            }
        }
    }
    return {
        ...('rawToolFilter' in patch ? { rawToolFilter: true } : {}),
        ...('codemodeInternalFullAccess' in patch &&
        patch.codemodeInternalFullAccess !== prevConfig.codemodeInternalFullAccess
            ? { codemodeInternalFullAccess: true }
            : {}),
        ...(patch.briefingConfig !== undefined &&
        patch.briefingConfig.defaultWorkspaceId !== prevConfig.briefingConfig.defaultWorkspaceId
            ? { defaultWorkspaceId: true }
            : {}),
        ...(patch.briefingConfig !== undefined &&
        patch.briefingConfig.defaultProjectNumber !== prevConfig.briefingConfig.defaultProjectNumber
            ? { defaultProjectNumber: true }
            : {}),
        ...(briefingKeys.length > 0 ? { briefingKeys } : {}),
    }
}

function planBriefingUpdates(
    state: ConfigState,
    prevCfg: DynamicConfig,
    patch: Partial<DynamicConfig>,
    persist: boolean,
    mutated: MutatedConfigFields
): {
    fallbackActive: Record<BriefingConfigurableKey, FieldSource<number | boolean>>
    optimisticActive: Record<BriefingConfigurableKey, FieldSource<number | boolean>>
    optimisticDisk: Map<BriefingConfigurableKey, number | boolean>
    persistKeys: Set<BriefingConfigurableKey>
} {
    const fallbackActive = { ...state.active.briefing }
    const optimisticActive = { ...state.active.briefing }
    const optimisticDisk = new Map(state.disk.briefingValues)
    const persistKeys = new Set<BriefingConfigurableKey>()
    for (const { target } of Object.values(BRIEFING_CONFIG_KEY_MAP)) {
        if (state.active.briefing[target].kind === 'disk') persistKeys.add(target)
    }
    const mutatedSet = new Set(mutated.briefingKeys ?? [])
    if (patch.briefingConfig !== undefined) {
        for (const { target } of Object.values(BRIEFING_CONFIG_KEY_MAP)) {
            const nextVal = patch.briefingConfig[target]
            const changed = mutatedSet.has(target) || nextVal !== prevCfg.briefingConfig[target]
            if (!changed || nextVal === undefined) continue
            fallbackActive[target] = { kind: 'runtime', value: nextVal }
            if (persist && (mutatedSet.size === 0 || mutatedSet.has(target))) {
                optimisticDisk.set(target, nextVal)
                optimisticActive[target] = { kind: 'disk' }
                persistKeys.add(target)
            } else {
                optimisticActive[target] = { kind: 'runtime', value: nextVal }
            }
        }
    }
    return { fallbackActive, optimisticActive, optimisticDisk, persistKeys }
}

function planScopeUpdates(
    state: ConfigState,
    prevCfg: DynamicConfig,
    patch: Partial<DynamicConfig>,
    persist: boolean,
    mutated: MutatedConfigFields,
    options?: UpdateConfigOptions,
    protectedDiskScope?: ProtectedNetworkDiskScopeInfo
): {
    fallbackScope: ScopeActiveSource
    optimisticScope: ScopeActiveSource
    optimisticDiskScope: ConfigState['disk']['rawScope']
    persistWs: boolean
    persistProj: boolean
} {
    const explicitScopeTouch =
        patch.briefingConfig !== undefined &&
        (mutated.defaultWorkspaceId === true ||
            mutated.defaultProjectNumber === true ||
            options?.preserveInMemoryScope === true ||
            patch.briefingConfig.defaultWorkspaceId !== prevCfg.briefingConfig.defaultWorkspaceId ||
            patch.briefingConfig.defaultProjectNumber !== prevCfg.briefingConfig.defaultProjectNumber)

    let fallbackScope: ScopeActiveSource = state.active.scope
    let optimisticScope: ScopeActiveSource = state.active.scope
    let optimisticDiskScope = state.disk.rawScope
    let persistWs = state.active.scope.ws.kind === 'disk'
    let persistProj = state.active.scope.proj.kind === 'disk'

    if (explicitScopeTouch && patch.briefingConfig !== undefined) {
        const nextWs = patch.briefingConfig.defaultWorkspaceId
        const nextProj = patch.briefingConfig.defaultProjectNumber
        // [INVARIANT] Runtime scope mutations always transition (ws, proj) atomically together.
        fallbackScope = {
            ws: { kind: 'runtime', value: nextWs },
            proj: { kind: 'runtime', value: nextProj },
        }
        const allowPersistScope =
            persist &&
            options?.preserveInMemoryScope !== true &&
            mutated.defaultWorkspaceId !== false &&
            mutated.defaultProjectNumber !== false &&
            protectedDiskScope?.protected !== true
        if (allowPersistScope) {
            persistWs = true
            persistProj = true
            optimisticDiskScope = { workspaceId: nextWs, projectNumber: nextProj }
            optimisticScope = {
                ws: nextWs !== undefined ? { kind: 'disk' } : { kind: 'runtime', value: undefined },
                proj: nextProj !== undefined ? { kind: 'disk' } : { kind: 'runtime', value: undefined },
            }
        } else {
            persistWs = false
            persistProj = false
            optimisticScope = fallbackScope
        }
    }

    if (protectedDiskScope?.protected === true) {
        optimisticDiskScope = {
            workspaceId: protectedDiskScope.diskWs,
            projectNumber: protectedDiskScope.diskProj,
        }
        persistWs = false
        persistProj = false
        if (!explicitScopeTouch) {
            optimisticScope = {
                ws: state.active.scope.ws.kind === 'disk' ? { kind: 'baseline' } : state.active.scope.ws,
                proj: state.active.scope.proj.kind === 'disk' ? { kind: 'baseline' } : state.active.scope.proj,
            }
        }
    }
    return { fallbackScope, optimisticScope, optimisticDiskScope, persistWs, persistProj }
}

function planToolFilterAndCodemode(
    state: ConfigState,
    patch: Partial<DynamicConfig>,
    persist: boolean,
    mutated: MutatedConfigFields
): {
    fallbackToolFilter: FieldSource<string | undefined>
    optimisticToolFilter: FieldSource<string | undefined>
    optimisticDiskToolFilter: string | undefined
    persistToolFilter: boolean
    fallbackCodemode: FieldSource<boolean | undefined>
    optimisticCodemode: FieldSource<boolean | undefined>
    optimisticDiskCodemode: boolean | undefined
    persistCodemode: boolean
} {
    let fallbackToolFilter = state.active.toolFilter
    let optimisticToolFilter = state.active.toolFilter
    let optimisticDiskToolFilter = state.disk.toolFilter
    let persistToolFilter = state.active.toolFilter.kind === 'disk'
    if ('rawToolFilter' in patch) {
        const nextFilter = patch.rawToolFilter
        const hasNonEmpty = nextFilter !== undefined && nextFilter.trim() !== ''
        fallbackToolFilter = { kind: 'runtime', value: nextFilter }
        if (persist && mutated.rawToolFilter !== false) {
            persistToolFilter = true
            optimisticDiskToolFilter = hasNonEmpty ? nextFilter : undefined
            optimisticToolFilter = hasNonEmpty ? { kind: 'disk' } : { kind: 'runtime', value: nextFilter }
        } else {
            optimisticToolFilter = fallbackToolFilter
        }
    }
    let fallbackCodemode = state.active.codemode
    let optimisticCodemode = state.active.codemode
    let optimisticDiskCodemode = state.disk.codemodeInternalFullAccess
    let persistCodemode = state.active.codemode.kind === 'disk'
    if ('codemodeInternalFullAccess' in patch) {
        const nextCm = patch.codemodeInternalFullAccess
        fallbackCodemode = { kind: 'runtime', value: nextCm }
        if (persist && mutated.codemodeInternalFullAccess === true && nextCm !== undefined) {
            persistCodemode = true
            optimisticDiskCodemode = nextCm
            optimisticCodemode = { kind: 'disk' }
        } else {
            optimisticCodemode = fallbackCodemode
        }
    }
    return {
        fallbackToolFilter,
        optimisticToolFilter,
        optimisticDiskToolFilter,
        persistToolFilter,
        fallbackCodemode,
        optimisticCodemode,
        optimisticDiskCodemode,
        persistCodemode,
    }
}

/** Pure transactional planner for `ConfigManager.updateConfig(...)`. */
export function planRuntimeUpdate(
    state: ConfigState,
    patch: Partial<DynamicConfig>,
    persist: boolean,
    options?: UpdateConfigOptions,
    protectedDiskScope?: ProtectedNetworkDiskScopeInfo
): RuntimeUpdatePlan {
    const prevCfg = deriveEffectiveConfig(state).dynamicConfig
    const mutated = collectMutatedFieldFlags(prevCfg, patch, options)
    const briefing = planBriefingUpdates(state, prevCfg, patch, persist, mutated)
    const scope = planScopeUpdates(state, prevCfg, patch, persist, mutated, options, protectedDiskScope)
    const scalars = planToolFilterAndCodemode(state, patch, persist, mutated)
    const nextRuntime = {
        ...state.runtime,
        runtimeVisibleRegistry:
            patch.briefingConfig !== undefined &&
            Object.hasOwn(patch.briefingConfig, 'projectRegistry') &&
            !areProjectRegistriesEqual(
                patch.briefingConfig.projectRegistry,
                prevCfg.briefingConfig.projectRegistry
            )
                ? patch.briefingConfig.projectRegistry
                : state.runtime.runtimeVisibleRegistry,
        toolFilterConfigOverride:
            'toolFilterConfig' in patch
                ? patch.toolFilterConfig
                : 'rawToolFilter' in patch
                  ? null
                  : state.runtime.toolFilterConfigOverride,
    }
    return {
        optimisticPersistedState: {
            cliEnv: state.cliEnv,
            disk: {
                ...state.disk,
                toolFilter: scalars.optimisticDiskToolFilter,
                codemodeInternalFullAccess: scalars.optimisticDiskCodemode,
                briefingValues: briefing.optimisticDisk,
                rawScope: scope.optimisticDiskScope,
            },
            runtime: nextRuntime,
            active: {
                toolFilter: scalars.optimisticToolFilter,
                codemode: scalars.optimisticCodemode,
                briefing: briefing.optimisticActive,
                scope: scope.optimisticScope,
            },
        },
        fallbackInMemoryState: {
            cliEnv: state.cliEnv,
            disk: state.disk,
            runtime: nextRuntime,
            active: {
                toolFilter: scalars.fallbackToolFilter,
                codemode: scalars.fallbackCodemode,
                briefing: briefing.fallbackActive,
                scope: scope.fallbackScope,
            },
        },
        persistProvenance: {
            toolFilter: scalars.persistToolFilter,
            codemode: scalars.persistCodemode,
            defaultWorkspaceId: scope.persistWs,
            defaultProjectNumber: scope.persistProj,
            briefingKeys: briefing.persistKeys,
        },
    }
}

function updateCliTombstones(
    state: ConfigState,
    params: ExternalDiskWriteParams
): { omittedKeys: Set<string>; omittedNums: Set<number> } {
    const omittedKeys = new Set(state.runtime.omittedVisibleCliKeys)
    const omittedNums = new Set(state.runtime.omittedVisibleCliNumbers)
    const isNetwork = state.cliEnv.registryAllowedRoots !== undefined
    if (params.change !== undefined && state.cliEnv.unfilteredProjectRegistry !== undefined) {
        const visibleCli = isNetwork
            ? (filterRegistryForNetworkTransport(
                  state.cliEnv.unfilteredProjectRegistry,
                  true,
                  state.cliEnv.registryAllowedRoots
              ) ?? {})
            : state.cliEnv.unfilteredProjectRegistry
        const fromLower = params.change.from.trim().toLowerCase()
        for (const k of Object.keys(visibleCli)) {
            if (k.trim().toLowerCase() === fromLower) {
                omittedKeys.add(fromLower)
                const num = visibleCli[k]?.project_number ?? state.cliEnv.unfilteredProjectRegistry[k]?.id
                if (typeof num === 'number') omittedNums.add(num)
            }
        }
    }
    return { omittedKeys, omittedNums }
}

function applyExternalScopeChange(
    curScope: ScopeActiveSource,
    curWs: string | undefined,
    curProj: number | undefined,
    change: ExternalRegistryKeyChange | undefined
): ScopeActiveSource {
    if (change === undefined) return curScope
    const matchesWs = curWs?.trim().toLowerCase() === change.from.trim().toLowerCase()
    const matchesProj = change.previousProjectNumber !== undefined && curProj === change.previousProjectNumber
    if (!matchesWs && !matchesProj) return curScope
    if (change.to !== undefined) {
        const updatedWs = matchesWs ? change.to : curWs
        const updatedProj =
            typeof change.projectNumber === 'number'
                ? change.projectNumber
                : change.projectNumber === null
                  ? undefined
                  : curProj
        return {
            ws: { kind: 'runtime', value: updatedWs },
            proj: { kind: 'runtime', value: updatedProj },
        }
    }
    return {
        ws: { kind: 'runtime', value: matchesWs ? undefined : curWs },
        proj: { kind: 'runtime', value: undefined },
    }
}

/** Pure reducer for external `project-tools` / Code Mode `config.json` registry writes. */
export function reduceExternalDiskWrite(state: ConfigState, params: ExternalDiskWriteParams): ConfigState {
    const prevBc = deriveEffectiveConfig(state).dynamicConfig.briefingConfig
    const nextDiskReg =
        params.diskConfig !== undefined
            ? Object.hasOwn(params.diskConfig, 'projectRegistry')
                ? parseStructuralDiskRegistry(params.diskConfig['projectRegistry'])
                : undefined
            : state.disk.unfilteredProjectRegistry
    const { omittedKeys, omittedNums } = updateCliTombstones(state, params)
    let nextActiveScope = applyExternalScopeChange(
        state.active.scope,
        prevBc.defaultWorkspaceId,
        prevBc.defaultProjectNumber,
        params.change
    )

    let nextDiskRawScope = state.disk.rawScope
    if (params.protectedDiskScope?.protected === true) {
        nextDiskRawScope = {
            workspaceId: params.protectedDiskScope.diskWs,
            projectNumber: params.protectedDiskScope.diskProj,
        }
        nextActiveScope = {
            ws: nextActiveScope.ws.kind === 'disk' ? { kind: 'baseline' } : nextActiveScope.ws,
            proj: nextActiveScope.proj.kind === 'disk' ? { kind: 'baseline' } : nextActiveScope.proj,
        }
    } else if (params.diskConfig !== undefined) {
        const diskWs = sanitizeValidWorkspaceString(readFileDefaultWorkspaceEntry(params.diskConfig).value)
        const diskProj = parseFileDefaultProjectNumber(readFileDefaultProjectEntry(params.diskConfig).value)
        const afterBc = deriveEffectiveConfig({
            ...state,
            disk: { ...state.disk, unfilteredProjectRegistry: nextDiskReg },
            runtime: {
                ...state.runtime,
                runtimeVisibleRegistry: params.visibleRegistry,
                omittedVisibleCliKeys: omittedKeys,
                omittedVisibleCliNumbers: omittedNums,
            },
            active: { ...state.active, scope: nextActiveScope },
        }).dynamicConfig.briefingConfig
        // [INVARIANT] Advance diskLayer.rawScope only on self-caused defaults change or exact match with
        // effective memory so unreloaded external disk edits still trigger reloadFromFile().
        nextDiskRawScope = {
            workspaceId:
                params.diskDefaultsChanged === true || diskWs === afterBc.defaultWorkspaceId
                    ? diskWs
                    : state.disk.rawScope.workspaceId,
            projectNumber:
                params.diskDefaultsChanged === true || diskProj === afterBc.defaultProjectNumber
                    ? diskProj
                    : state.disk.rawScope.projectNumber,
        }
    }

    return {
        cliEnv: state.cliEnv,
        disk: { ...state.disk, unfilteredProjectRegistry: nextDiskReg, rawScope: nextDiskRawScope },
        runtime: {
            ...state.runtime,
            runtimeVisibleRegistry: params.visibleRegistry,
            omittedVisibleCliKeys: omittedKeys,
            omittedVisibleCliNumbers: omittedNums,
        },
        active: { ...state.active, scope: nextActiveScope },
    }
}

/** Pure reducer for `ConfigManager.seedMissingScopeDefaults(...)`. */
export function reduceSeedMissingScopeDefaults(
    state: ConfigState,
    defaults: ConfigCliEnvBaseline,
    hasConfigFile: boolean
): { nextState: ConfigState; changed: boolean } {
    const nextRoots = state.cliEnv.registryAllowedRoots ?? defaults.registryAllowedRoots
    const rootsChanged = nextRoots !== state.cliEnv.registryAllowedRoots
    if (hasConfigFile) {
        if (!rootsChanged) return { nextState: state, changed: false }
        return {
            nextState: { ...state, cliEnv: { ...state.cliEnv, registryAllowedRoots: nextRoots } },
            changed: true,
        }
    }
    const validWs = sanitizeValidWorkspaceString(defaults.defaultWorkspaceId)
    const nextCliWs = state.cliEnv.unfilteredScope.workspaceId ?? validWs
    const nextCliProj = state.cliEnv.unfilteredScope.projectNumber ?? defaults.defaultProjectNumber
    const nextCliReg = state.cliEnv.unfilteredProjectRegistry ?? defaults.projectRegistry
    const changed =
        rootsChanged ||
        nextCliWs !== state.cliEnv.unfilteredScope.workspaceId ||
        nextCliProj !== state.cliEnv.unfilteredScope.projectNumber ||
        nextCliReg !== state.cliEnv.unfilteredProjectRegistry
    if (!changed) return { nextState: state, changed: false }
    return {
        nextState: {
            ...state,
            cliEnv: {
                ...state.cliEnv,
                registryAllowedRoots: nextRoots,
                unfilteredScope: { workspaceId: nextCliWs, projectNumber: nextCliProj },
                unfilteredProjectRegistry: nextCliReg,
            },
        },
        changed: true,
    }
}
