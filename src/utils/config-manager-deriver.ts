/**
 * [INTENT] Pure `deriveEffectiveConfig(state)` selector (computes fresh snapshots per call),
 * re-exported `areProjectRegistriesEqual` comparator, and zero-egress restricted-registry
 * capability queries for `ConfigManager`.
 */

import { parseToolFilter } from '../filtering/tool-filter.js'
import { logger } from './logger.js'
import { DEFAULT_BRIEFING_CONFIG, type BriefingConfig } from '../handlers/resources/briefing-config.js'
import type { ProjectRegistryEntry } from '../types/index.js'
import {
    areProjectRegistriesEqual,
    BRIEFING_CONFIG_KEY_MAP,
    type ConfigState,
    type DynamicConfig,
    type FieldSource,
    type ScopePair,
    type StructuralRegistryEntry,
} from './config-manager-layers.js'

export { areProjectRegistriesEqual }
import {
    applyRemovedNetworkScopeIndex,
    buildRemovedNetworkScopeIndex,
    deepFreezeProjectRegistry,
    filterRegistryForNetworkTransport,
    findSlugEquivalentKeyConflict,
    mergeLiveAndDiskRegistry,
} from './project-registry-guards.js'
import { createNullProtoRecord, PROTOTYPE_POLLUTION_KEYS } from './type-guards.js'
import { activeProjectRegistry, pairStoredScope } from './write-scope.js'

const PROTO_KEYS = PROTOTYPE_POLLUTION_KEYS

export interface DerivedConfigSnapshot {
    readonly dynamicConfig: DynamicConfig
    readonly visibleProjectRegistry: Record<string, ProjectRegistryEntry> | undefined
    readonly hiddenNetworkRegistry: Record<string, StructuralRegistryEntry>
    readonly unfilteredMergedRegistry: Record<string, StructuralRegistryEntry> | undefined
}

export interface HiddenNetworkScopeConflict {
    readonly kind: 'workspace_id' | 'project_number'
    readonly projectNumber?: number | undefined
}

function resolveEntryNum(entry: StructuralRegistryEntry): number | undefined {
    if (typeof entry.project_number === 'number') return entry.project_number
    return typeof entry.id === 'number' ? entry.id : undefined
}

function omitKeysAndNumbers(
    registry: Readonly<Record<string, StructuralRegistryEntry>>,
    omittedLowerKeys: ReadonlySet<string>,
    omittedNumbers: ReadonlySet<number>
): Record<string, StructuralRegistryEntry> {
    const out = createNullProtoRecord<StructuralRegistryEntry>()
    for (const key in registry) {
        if (!Object.hasOwn(registry, key) || PROTO_KEYS.has(key)) continue
        if (omittedLowerKeys.has(key.trim().toLowerCase())) continue
        const val = registry[key]
        if (val === undefined) continue
        const num = resolveEntryNum(val)
        if (num !== undefined && omittedNumbers.has(num)) continue
        out[key] = val
    }
    return out
}

function partitionCliRegistry(
    cliReg: Readonly<Record<string, StructuralRegistryEntry>> | undefined,
    isNetwork: boolean,
    roots: readonly string[] | undefined,
    omittedLowerKeys: ReadonlySet<string>,
    omittedNumbers: ReadonlySet<number>
): {
    survivingVisibleCli: Record<string, StructuralRegistryEntry> | undefined
    hiddenCli: Record<string, StructuralRegistryEntry> | undefined
} {
    if (cliReg === undefined) return { survivingVisibleCli: undefined, hiddenCli: undefined }
    if (!isNetwork) {
        return {
            survivingVisibleCli: omitKeysAndNumbers(cliReg, omittedLowerKeys, omittedNumbers),
            hiddenCli: undefined,
        }
    }
    const visibleCli = filterRegistryForNetworkTransport(cliReg, true, roots) ?? {}
    const visibleKeySet = new Set(Object.keys(visibleCli).map((k) => k.trim().toLowerCase()))
    const hiddenCli = createNullProtoRecord<StructuralRegistryEntry>()
    let hasHidden = false
    for (const key in cliReg) {
        if (!Object.hasOwn(cliReg, key) || PROTO_KEYS.has(key)) continue
        if (visibleKeySet.has(key.trim().toLowerCase())) continue
        const val = cliReg[key]
        if (val !== undefined) {
            hiddenCli[key] = val
            hasHidden = true
        }
    }
    return {
        survivingVisibleCli: omitKeysAndNumbers(visibleCli, omittedLowerKeys, omittedNumbers),
        hiddenCli: hasHidden ? hiddenCli : undefined,
    }
}

// [INVARIANT] Layer precedence: runtimeVisibleRegistry > survivingVisibleCli > disk > hiddenCli; keeping hiddenCli below disk prevents out-of-sandbox CLI entries from shadowing in-sandbox entries while retaining them for conflict detection.
function mergeRegistryLayers(
    state: ConfigState,
    isNetwork: boolean
): Record<string, StructuralRegistryEntry> | undefined {
    const { survivingVisibleCli, hiddenCli } = partitionCliRegistry(
        state.cliEnv.unfilteredProjectRegistry,
        isNetwork,
        state.cliEnv.registryAllowedRoots,
        state.runtime.omittedVisibleCliKeys,
        state.runtime.omittedVisibleCliNumbers
    )
    const layers = [
        state.runtime.runtimeVisibleRegistry,
        survivingVisibleCli,
        state.disk.unfilteredProjectRegistry,
        hiddenCli,
    ].filter((r): r is Record<string, StructuralRegistryEntry> => r !== undefined)
    const first = layers[0]
    if (first === undefined) return undefined
    let acc: Record<string, StructuralRegistryEntry> =
        layers.length === 1 && first === state.runtime.runtimeVisibleRegistry
            ? mergeLiveAndDiskRegistry(first, createNullProtoRecord<StructuralRegistryEntry>())
            : first
    for (let i = 1; i < layers.length; i++) {
        const nextLayer = layers[i]
        if (nextLayer !== undefined) {
            acc = mergeLiveAndDiskRegistry(acc, nextLayer)
        }
    }
    return acc
}

function buildHiddenRegistry(
    unfiltered: Record<string, StructuralRegistryEntry> | undefined,
    visible: Record<string, StructuralRegistryEntry> | undefined,
    isNetwork: boolean
): Record<string, StructuralRegistryEntry> {
    if (!isNetwork || unfiltered === undefined) return createNullProtoRecord<StructuralRegistryEntry>()
    const visibleLower = new Set(Object.keys(visible ?? {}).map((k) => k.trim().toLowerCase()))
    const hidden = createNullProtoRecord<StructuralRegistryEntry>()
    for (const key in unfiltered) {
        if (!Object.hasOwn(unfiltered, key) || PROTO_KEYS.has(key)) continue
        if (visibleLower.has(key.trim().toLowerCase())) continue
        const val = unfiltered[key]
        if (val !== undefined) hidden[key] = val
    }
    return hidden
}

function resolveScalarSource<T>(source: FieldSource<T>, baselineVal: T, diskVal: T): T | undefined {
    if (source.kind === 'runtime') return source.value
    if (source.kind === 'cleared') return undefined
    if (source.kind === 'disk') return diskVal
    return baselineVal
}

function resolveEffectiveScopePair(
    state: ConfigState,
    unfilteredMerged: Record<string, StructuralRegistryEntry> | undefined,
    visibleReg: Record<string, ProjectRegistryEntry> | undefined,
    isNetwork: boolean,
    suppressScopeWarning = false
): ScopePair {
    const removedScopeIndex =
        isNetwork && unfilteredMerged !== undefined
            ? buildRemovedNetworkScopeIndex(unfilteredMerged, visibleReg)
            : undefined
    const strippedCli = isNetwork
        ? applyRemovedNetworkScopeIndex(
              removedScopeIndex,
              state.cliEnv.unfilteredScope.workspaceId,
              state.cliEnv.unfilteredScope.projectNumber
          )
        : {
              defaultWorkspaceId: state.cliEnv.unfilteredScope.workspaceId,
              defaultProjectNumber: state.cliEnv.unfilteredScope.projectNumber,
          }
    const strippedDisk = isNetwork
        ? applyRemovedNetworkScopeIndex(
              removedScopeIndex,
              state.disk.rawScope.workspaceId,
              state.disk.rawScope.projectNumber
          )
        : {
              defaultWorkspaceId: state.disk.rawScope.workspaceId,
              defaultProjectNumber: state.disk.rawScope.projectNumber,
          }
    const rawWs = resolveScalarSource(
        state.active.scope.ws,
        strippedCli.defaultWorkspaceId,
        strippedDisk.defaultWorkspaceId
    )
    const rawProj = resolveScalarSource(
        state.active.scope.proj,
        strippedCli.defaultProjectNumber,
        strippedDisk.defaultProjectNumber
    )
    const strippedCandidate = isNetwork
        ? applyRemovedNetworkScopeIndex(removedScopeIndex, rawWs, rawProj)
        : { defaultWorkspaceId: rawWs, defaultProjectNumber: rawProj }
    try {
        const paired = pairStoredScope(
            strippedCandidate.defaultWorkspaceId,
            strippedCandidate.defaultProjectNumber,
            activeProjectRegistry(visibleReg, isNetwork)
        )
        return {
            workspaceId: paired.workspaceId,
            projectNumber: typeof paired.projectNumber === 'number' ? paired.projectNumber : undefined,
        }
    } catch (err: unknown) {
        if (!suppressScopeWarning) {
            logger.warning('Failed to pair derived default scope; retaining unvalidated candidate', {
                module: 'ConfigManager',
                error: err instanceof Error ? err.message : String(err),
            })
        }
        return {
            workspaceId: strippedCandidate.defaultWorkspaceId,
            projectNumber: strippedCandidate.defaultProjectNumber,
        }
    }
}

/** Pure selector computing effective `DynamicConfig`, visible registry, and private hidden network registry. */
export function deriveEffectiveConfig(
    state: ConfigState,
    options?: { suppressScopeWarning?: boolean }
): DerivedConfigSnapshot {
    const roots = state.cliEnv.registryAllowedRoots
    const isNetwork = roots !== undefined
    const unfilteredMergedRegistry = mergeRegistryLayers(state, isNetwork)
    const rawVisibleRegistry = isNetwork
        ? filterRegistryForNetworkTransport(unfilteredMergedRegistry, true, roots)
        : unfilteredMergedRegistry
    const visibleProjectRegistry =
        rawVisibleRegistry !== undefined
            ? deepFreezeProjectRegistry(rawVisibleRegistry)
            : rawVisibleRegistry
    const hiddenNetworkRegistry = buildHiddenRegistry(unfilteredMergedRegistry, visibleProjectRegistry, isNetwork)

    const rawToolFilter = resolveScalarSource(
        state.active.toolFilter,
        state.cliEnv.rawToolFilter,
        state.disk.toolFilter
    )
    const trimmedFilter = rawToolFilter?.trim()
    // [INVARIANT] Reuse toolFilterConfigOverride when .raw matches (WeakMap identity) and keep omitted undefined distinct from cleared null.
    const toolFilterConfig =
        trimmedFilter !== undefined && trimmedFilter !== ''
            ? state.runtime.toolFilterConfigOverride !== undefined &&
              state.runtime.toolFilterConfigOverride?.raw === trimmedFilter
                ? state.runtime.toolFilterConfigOverride
                : parseToolFilter(trimmedFilter)
            : state.runtime.toolFilterConfigOverride !== undefined &&
                state.runtime.toolFilterConfigOverride !== null &&
                state.runtime.toolFilterConfigOverride.raw.trim() !== ''
              ? null
              : state.runtime.toolFilterConfigOverride

    const codemodeInternalFullAccess = resolveScalarSource(
        state.active.codemode,
        state.cliEnv.codemodeInternalFullAccess,
        state.disk.codemodeInternalFullAccess
    )

    const briefingValues: Record<string, number | boolean> = {}
    for (const { target } of Object.values(BRIEFING_CONFIG_KEY_MAP)) {
        const baselineVal = state.cliEnv.briefingBaseline[target]
        const diskVal = state.disk.briefingValues.get(target) ?? baselineVal
        const resolved = resolveScalarSource(state.active.briefing[target], baselineVal, diskVal)
        briefingValues[target] = resolved ?? baselineVal
    }

    const scope = resolveEffectiveScopePair(
        state,
        unfilteredMergedRegistry,
        visibleProjectRegistry,
        isNetwork,
        options?.suppressScopeWarning === true
    )
    const briefingConfig: BriefingConfig = {
        ...DEFAULT_BRIEFING_CONFIG,
        ...state.runtime.baseBriefingExtras,
        ...(briefingValues as Partial<BriefingConfig>),
        ...(visibleProjectRegistry !== undefined ? { projectRegistry: visibleProjectRegistry } : {}),
        ...(scope.workspaceId !== undefined ? { defaultWorkspaceId: scope.workspaceId } : {}),
        ...(scope.projectNumber !== undefined ? { defaultProjectNumber: scope.projectNumber } : {}),
    }

    const dynamicConfig: DynamicConfig = {
        rawToolFilter,
        toolFilterConfig,
        briefingConfig,
        ...(codemodeInternalFullAccess !== undefined ? { codemodeInternalFullAccess } : {}),
    }

    return {
        dynamicConfig,
        visibleProjectRegistry,
        hiddenNetworkRegistry,
        unfilteredMergedRegistry,
    }
}

/** Zero-egress boolean capability query: true when `slug` matches a hidden out-of-sandbox network project. */
export function hasRestrictedNetworkProjectKey(
    snapshot: DerivedConfigSnapshot,
    slug: string
): boolean {
    const trimmed = slug.trim()
    if (trimmed === '') return false
    return (
        Object.hasOwn(snapshot.hiddenNetworkRegistry, trimmed) ||
        findSlugEquivalentKeyConflict(snapshot.hiddenNetworkRegistry, trimmed) !== undefined
    )
}

/** Zero-egress conflict query against hidden out-of-sandbox host projects (supporting legacy `id`). */
export function findHiddenNetworkScopeConflict(
    snapshot: DerivedConfigSnapshot,
    workspaceId?: string,
    projectNumber?: number | null
): HiddenNetworkScopeConflict | undefined {
    const hidden = snapshot.hiddenNetworkRegistry
    if (workspaceId !== undefined && hasRestrictedNetworkProjectKey(snapshot, workspaceId)) {
        return { kind: 'workspace_id' }
    }
    if (typeof projectNumber === 'number' && Number.isSafeInteger(projectNumber) && projectNumber > 0) {
        for (const key in hidden) {
            if (!Object.hasOwn(hidden, key) || PROTO_KEYS.has(key)) continue
            const entry = hidden[key]
            if (entry !== undefined && resolveEntryNum(entry) === projectNumber) {
                return { kind: 'project_number', projectNumber }
            }
        }
    }
    return undefined
}
