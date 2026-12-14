/**
 * [INTENT] Pure memoized `deriveEffectiveConfig(state)` selector, structural
 * `areProjectRegistriesEqual` comparator, and zero-egress restricted-registry
 * capability queries for `ConfigManager`.
 */

import { parseToolFilter } from '../filtering/tool-filter.js'
import { DEFAULT_BRIEFING_CONFIG, type BriefingConfig } from '../handlers/resources/briefing-config.js'
import type { ProjectRegistryEntry } from '../types/index.js'
import {
    BRIEFING_CONFIG_KEY_MAP,
    type BriefingConfigurableKey,
    type ConfigState,
    type DynamicConfig,
    type FieldSource,
    type ScopePair,
    type StructuralRegistryEntry,
} from './config-manager-layers.js'
import {
    filterRegistryForNetworkTransport,
    findCaseInsensitiveKeyConflict,
    findProjectNumberConflict,
    mergeLiveAndDiskRegistry,
    stripRemovedNetworkDefaultScope,
} from './project-registry-guards.js'
import { createNullProtoRecord } from './type-guards.js'
import { activeProjectRegistry, pairStoredScope } from './write-scope.js'

const PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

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

function areStringArraysEqual(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
    if (a === b) return true
    if (a === undefined || b === undefined) return false
    if (a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) {
        if (a[i] !== b[i]) return false
    }
    return true
}

/**
 * Deterministic structural comparison over own non-prototype keys (`path`, `project_number ?? id`,
 * `description`, `audit_profile`) without `JSON.stringify` allocation or key-order sensitivity.
 */
export function areProjectRegistriesEqual(
    a: Readonly<Record<string, StructuralRegistryEntry>> | undefined,
    b: Readonly<Record<string, StructuralRegistryEntry>> | undefined
): boolean {
    if (a === b) return true
    if (a === undefined || b === undefined) return false
    let aCount = 0
    for (const k in a) {
        if (!Object.hasOwn(a, k) || PROTO_KEYS.has(k)) continue
        aCount++
        if (!Object.hasOwn(b, k)) return false
        const va = a[k]
        const vb = b[k]
        if (va === vb) continue
        if (va === undefined || vb === undefined) return false
        if (va.path !== vb.path) return false
        if (resolveEntryNum(va) !== resolveEntryNum(vb)) return false
        if (va.description !== vb.description) return false
        if (!areStringArraysEqual(va.audit_profile, vb.audit_profile)) return false
    }
    let bCount = 0
    for (const k in b) {
        if (Object.hasOwn(b, k) && !PROTO_KEYS.has(k)) bCount++
    }
    return aCount === bCount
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
    let acc: Record<string, StructuralRegistryEntry> = first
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
    isNetwork: boolean
): ScopePair {
    const strippedCli = isNetwork
        ? stripRemovedNetworkDefaultScope(
              unfilteredMerged,
              visibleReg,
              state.cliEnv.unfilteredScope.workspaceId,
              state.cliEnv.unfilteredScope.projectNumber
          )
        : {
              defaultWorkspaceId: state.cliEnv.unfilteredScope.workspaceId,
              defaultProjectNumber: state.cliEnv.unfilteredScope.projectNumber,
          }
    const strippedDisk = isNetwork
        ? stripRemovedNetworkDefaultScope(
              unfilteredMerged,
              visibleReg,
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
        ? stripRemovedNetworkDefaultScope(unfilteredMerged, visibleReg, rawWs, rawProj)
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
    } catch {
        return {
            workspaceId: strippedCandidate.defaultWorkspaceId,
            projectNumber: strippedCandidate.defaultProjectNumber,
        }
    }
}

/** Pure selector computing effective `DynamicConfig`, visible registry, and private hidden network registry. */
export function deriveEffectiveConfig(state: ConfigState): DerivedConfigSnapshot {
    const roots = state.cliEnv.registryAllowedRoots
    const isNetwork = roots !== undefined
    const unfilteredMergedRegistry = mergeRegistryLayers(state, isNetwork)
    const visibleProjectRegistry = isNetwork
        ? filterRegistryForNetworkTransport(unfilteredMergedRegistry, true, roots)
        : unfilteredMergedRegistry
    const hiddenNetworkRegistry = buildHiddenRegistry(unfilteredMergedRegistry, visibleProjectRegistry, isNetwork)

    const rawToolFilter = resolveScalarSource(
        state.active.toolFilter,
        state.cliEnv.rawToolFilter,
        state.disk.toolFilter
    )
    const trimmedFilter = rawToolFilter?.trim()
    const toolFilterConfig =
        trimmedFilter !== undefined && trimmedFilter !== ''
            ? state.runtime.toolFilterConfigOverride !== undefined &&
              state.runtime.toolFilterConfigOverride?.raw === trimmedFilter
                ? state.runtime.toolFilterConfigOverride
                : parseToolFilter(trimmedFilter)
            : null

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

    const scope = resolveEffectiveScopePair(state, unfilteredMergedRegistry, visibleProjectRegistry, isNetwork)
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
        findCaseInsensitiveKeyConflict(snapshot.hiddenNetworkRegistry, trimmed) !== undefined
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
        if (findProjectNumberConflict(hidden, projectNumber, []) !== undefined) {
            return { kind: 'project_number', projectNumber }
        }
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

export type BriefingKeyCheck = BriefingConfigurableKey
