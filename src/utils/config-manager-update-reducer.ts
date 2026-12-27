/**
 * [INTENT] Pure runtime-update planner (`planRuntimeUpdate`) for `ConfigManager`.
 * Re-exports external disk-write and startup scope-seeding reducers from `config-manager-external-reducer.ts`.
 */

import {
    BRIEFING_CONFIG_KEY_MAP,
    type BriefingConfigurableKey,
    type ConfigState,
    type DynamicConfig,
    type FieldSource,
    type MutatedConfigFields,
    type ScopeActiveSource,
    type UpdateConfigOptions,
} from './config-manager-layers.js'
import {
    areProjectRegistriesEqual,
    deriveEffectiveConfig,
} from './config-manager-deriver.js'
import type { ProjectRegistryEntry } from '../types/index.js'
import { createNullProtoRecord, PROTOTYPE_POLLUTION_KEYS } from './type-guards.js'

import type { ProtectedNetworkDiskScopeInfo } from './config-manager-external-reducer.js'
export {
    reduceExternalDiskWrite,
    reduceSeedMissingScopeDefaults,
    type ExternalDiskWriteParams,
    type ExternalRegistryKeyChange,
    type ProtectedNetworkDiskScopeInfo,
} from './config-manager-external-reducer.js'

export interface PersistProvenanceFlags {
    toolFilter: boolean
    codemode: boolean
    defaultWorkspaceId: boolean
    defaultProjectNumber: boolean
    briefingKeys: ReadonlySet<BriefingConfigurableKey>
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
            if (persist && (mutated.briefingKeys === undefined || mutatedSet.has(target))) {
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

function cloneAuditMatchers(
    matchers: ProjectRegistryEntry['audit_matchers']
): ProjectRegistryEntry['audit_matchers'] {
    if (matchers === undefined) return undefined
    const out = createNullProtoRecord<readonly string[]>()
    for (const key in matchers) {
        if (!Object.hasOwn(matchers, key) || PROTOTYPE_POLLUTION_KEYS.has(key)) continue
        const prefixes = matchers[key]
        if (prefixes !== undefined) out[key] = [...prefixes]
    }
    return out
}

function cloneProjectRegistry(
    registry: Record<string, ProjectRegistryEntry> | undefined
): Record<string, ProjectRegistryEntry> | undefined {
    if (registry === undefined) return undefined
    const copy = createNullProtoRecord<ProjectRegistryEntry>()
    for (const key in registry) {
        if (!Object.hasOwn(registry, key) || PROTOTYPE_POLLUTION_KEYS.has(key)) continue
        const entry = registry[key]
        if (entry === undefined) continue
        const auditMatchers = cloneAuditMatchers(entry.audit_matchers)
        copy[key] = {
            ...entry,
            ...(entry.audit_profile !== undefined ? { audit_profile: [...entry.audit_profile] } : {}),
            ...(auditMatchers !== undefined ? { audit_matchers: auditMatchers } : {}),
        }
    }
    return copy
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
                ? cloneProjectRegistry(patch.briefingConfig.projectRegistry)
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
