/**
 * [INTENT] Pure snapshot/restore and mutation-provenance helpers for `ConfigManager`
 * transactional file persistence.
 */

import { validateProjectRegistryObject } from '../cli/server-options-parsers.js'
import {
    applyReloadedBriefingScope,
    reloadBriefingConfigKeys,
    type BriefingBaselineMap,
    type BriefingConfigurableKey,
    type ConfigCliEnvBaseline,
    type DynamicConfig,
    type LastFileScopeAndFilterValues,
    type UpdateConfigOptions,
} from './config-manager-helpers.js'
import {
    inspectProtectedNetworkDiskScope,
    type ProtectedNetworkDiskScopeInfo,
} from './config-manager-persist.js'
import {
    resolveReloadedCodemode,
    resolveReloadedToolFilter,
    type ConfigProvenanceState,
    type ReloadedBriefingScopeResult,
} from './config-manager-reload.js'

export interface ProvenanceSnapshot {
    toolFilterFromFile: boolean
    codemodeFromFile: boolean
    defaultWorkspaceIdFromFile: boolean
    defaultProjectNumberFromFile: boolean
    briefingKeysFromFile: Set<BriefingConfigurableKey>
}

/** Capture a defensive snapshot of file-origin provenance flags before persisting updates. */
export function snapshotProvenance(state: ConfigProvenanceState): ProvenanceSnapshot {
    return {
        toolFilterFromFile: state.toolFilterFromFile,
        codemodeFromFile: state.codemodeFromFile,
        defaultWorkspaceIdFromFile: state.defaultWorkspaceIdFromFile,
        defaultProjectNumberFromFile: state.defaultProjectNumberFromFile,
        briefingKeysFromFile: new Set(state.briefingKeysFromFile),
    }
}

/** Restore file-origin provenance flags when a disk persist fails after in-memory update. */
export function restoreProvenance(
    target: ConfigProvenanceState,
    snapshot: ProvenanceSnapshot
): void {
    target.toolFilterFromFile = snapshot.toolFilterFromFile
    target.codemodeFromFile = snapshot.codemodeFromFile
    target.defaultWorkspaceIdFromFile = snapshot.defaultWorkspaceIdFromFile
    target.defaultProjectNumberFromFile = snapshot.defaultProjectNumberFromFile
    target.briefingKeysFromFile.clear()
    for (const key of snapshot.briefingKeysFromFile) {
        target.briefingKeysFromFile.add(key)
    }
}

/**
 * Sync `lastFile*` tracking snapshots and `*FromFile` provenance after a successful `persistToFile()` write.
 * [INVARIANT] Keys deleted from `config.json` during a persisted clear (e.g. `tool_filter: ""` or switching
 * to an unnumbered `workspace_id`) reset `*FromFile = false` so subsequent unrelated file reloads do not
 * revert runtime state back to `cliEnvBaseline`.
 */
export function syncPersistedLastFileValues(
    nextConfig: DynamicConfig,
    provenance: ConfigProvenanceState,
    lastFileBriefingValues: Map<BriefingConfigurableKey, number | boolean>,
    lastFileNonBriefing: LastFileScopeAndFilterValues
): void {
    for (const key of provenance.briefingKeysFromFile) {
        const persistedVal = nextConfig.briefingConfig[key]
        if (persistedVal !== undefined) {
            lastFileBriefingValues.set(key, persistedVal)
        }
    }
    if (provenance.toolFilterFromFile) {
        const hasPersistedFilter =
            nextConfig.rawToolFilter !== undefined && nextConfig.rawToolFilter.trim() !== ''
        lastFileNonBriefing.toolFilter = hasPersistedFilter ? nextConfig.rawToolFilter : undefined
        provenance.toolFilterFromFile = hasPersistedFilter
    }
    if (provenance.codemodeFromFile) {
        lastFileNonBriefing.codemodeInternalFullAccess = nextConfig.codemodeInternalFullAccess
    }
    if (provenance.defaultWorkspaceIdFromFile) {
        const ws = nextConfig.briefingConfig.defaultWorkspaceId
        lastFileNonBriefing.defaultWorkspaceId = ws
        provenance.defaultWorkspaceIdFromFile = ws !== undefined
    }
    if (provenance.defaultProjectNumberFromFile) {
        const proj = nextConfig.briefingConfig.defaultProjectNumber
        lastFileNonBriefing.defaultProjectNumber = proj
        provenance.defaultProjectNumberFromFile = proj !== undefined
    }
}

/** Strip stale file-sourced scope from `bc` and reset provenance when disk switched to an out-of-sandbox host default. */
export function applyProtectedNetworkDiskScopeReset(params: {
    bc: DynamicConfig['briefingConfig']
    cliEnvBaseline: ConfigCliEnvBaseline | undefined
    lastFileNonBriefing: LastFileScopeAndFilterValues
    scopeInfo: ProtectedNetworkDiskScopeInfo
    wasWsFromFile: boolean
    wasProjFromFile: boolean
    preserveInMemoryScope?: boolean
}): { defaultWorkspaceIdFromFile: false; defaultProjectNumberFromFile: false } {
    const { bc, cliEnvBaseline, lastFileNonBriefing, scopeInfo } = params
    lastFileNonBriefing.defaultWorkspaceId = scopeInfo.diskWs
    lastFileNonBriefing.defaultProjectNumber = scopeInfo.diskProj
    if (params.preserveInMemoryScope !== true) {
        if (params.wasWsFromFile) {
            if (cliEnvBaseline?.defaultWorkspaceId !== undefined) {
                bc.defaultWorkspaceId = cliEnvBaseline.defaultWorkspaceId
            } else {
                delete bc.defaultWorkspaceId
            }
        }
        if (params.wasProjFromFile) {
            if (cliEnvBaseline?.defaultProjectNumber !== undefined) {
                bc.defaultProjectNumber = cliEnvBaseline.defaultProjectNumber
            } else {
                delete bc.defaultProjectNumber
            }
        }
    }
    return { defaultWorkspaceIdFromFile: false, defaultProjectNumberFromFile: false }
}

/** Sync `lastFileNonBriefing` disk registry and scope snapshots after an external `project-tools` file write. */
export function syncExternalDiskRegistrySnapshot(
    syncedDiskProjectRegistry: unknown,
    lastFileNonBriefing: LastFileScopeAndFilterValues,
    syncedDiskConfig?: Record<string, unknown>,
    provenance?: ConfigProvenanceState,
    cliEnvBaseline?: ConfigCliEnvBaseline,
    nextBriefingConfig?: DynamicConfig['briefingConfig'],
    syncedDiskDefaultsChanged = false
): void {
    try {
        const validated =
            syncedDiskProjectRegistry !== undefined && syncedDiskProjectRegistry !== null
                ? validateProjectRegistryObject(syncedDiskProjectRegistry)
                : undefined
        const nextJson = validated !== undefined ? JSON.stringify(validated) : undefined
        lastFileNonBriefing.projectRegistryJson = nextJson
        lastFileNonBriefing.projectRegistryFromFile = nextJson !== undefined
    } catch {
        // Keep previous lastFileNonBriefing snapshot if disk registry payload was invalid
    }
    if (syncedDiskConfig === undefined) return
    const scopeInfo = inspectProtectedNetworkDiskScope(
        syncedDiskConfig,
        cliEnvBaseline?.registryAllowedRoots,
        cliEnvBaseline?.projectRegistry
    )
    if (scopeInfo.protected) {
        if (nextBriefingConfig !== undefined) {
            applyProtectedNetworkDiskScopeReset({
                bc: nextBriefingConfig,
                cliEnvBaseline,
                lastFileNonBriefing,
                scopeInfo,
                wasWsFromFile: provenance?.defaultWorkspaceIdFromFile === true,
                wasProjFromFile: provenance?.defaultProjectNumberFromFile === true,
            })
        } else {
            lastFileNonBriefing.defaultWorkspaceId = scopeInfo.diskWs
            lastFileNonBriefing.defaultProjectNumber = scopeInfo.diskProj
        }
        if (provenance !== undefined) {
            provenance.defaultWorkspaceIdFromFile = false
            provenance.defaultProjectNumberFromFile = false
        }
        return
    }
    const prevWs = lastFileNonBriefing.defaultWorkspaceId
    const prevProj = lastFileNonBriefing.defaultProjectNumber
    const { diskWs, diskProj } = scopeInfo
    const wsMatchesMemory =
        nextBriefingConfig === undefined || diskWs === nextBriefingConfig.defaultWorkspaceId
    if (wsMatchesMemory || syncedDiskDefaultsChanged) {
        lastFileNonBriefing.defaultWorkspaceId = diskWs
        if (provenance !== undefined && wsMatchesMemory) {
            if (diskWs === undefined) provenance.defaultWorkspaceIdFromFile = false
            else if (diskWs !== prevWs && cliEnvBaseline?.defaultWorkspaceId === undefined) {
                provenance.defaultWorkspaceIdFromFile = true
            }
        }
    }
    const projMatchesMemory =
        nextBriefingConfig === undefined || diskProj === nextBriefingConfig.defaultProjectNumber
    if (projMatchesMemory || syncedDiskDefaultsChanged) {
        lastFileNonBriefing.defaultProjectNumber = diskProj
        if (provenance !== undefined && projMatchesMemory) {
            if (diskProj === undefined) provenance.defaultProjectNumberFromFile = false
            else if (diskProj !== prevProj && cliEnvBaseline?.defaultProjectNumber === undefined) {
                provenance.defaultProjectNumberFromFile = true
            }
        }
    }
}

/** Finalize post-persist / external-sync provenance and stripped network scope after `updateConfig`. */
export function finalizePostUpdateProvenance(params: {
    persist: boolean
    hasConfigFile: boolean
    persistError: string | undefined
    prevProvenance: ProvenanceSnapshot | undefined
    provenance: ConfigProvenanceState
    protectedDiskScope: ProtectedNetworkDiskScopeInfo | undefined
    nextConfig: DynamicConfig
    options: UpdateConfigOptions | undefined
    cliEnvBaseline: ConfigCliEnvBaseline
    lastFileBriefingValues: Map<BriefingConfigurableKey, number | boolean>
    lastFileNonBriefing: LastFileScopeAndFilterValues
}): DynamicConfig {
    const {
        persist,
        hasConfigFile,
        persistError,
        prevProvenance,
        provenance,
        protectedDiskScope,
        options,
        cliEnvBaseline,
        lastFileBriefingValues,
        lastFileNonBriefing,
    } = params
    let nextConfig = params.nextConfig
    if (persistError !== undefined && prevProvenance !== undefined) {
        restoreProvenance(provenance, prevProvenance)
        return nextConfig
    }
    if (persist && hasConfigFile && persistError === undefined) {
        if (protectedDiskScope !== undefined) {
            const explicitScopeMutation =
                options?.preserveInMemoryScope === true ||
                options?.mutatedFields?.defaultWorkspaceId === true ||
                options?.mutatedFields?.defaultProjectNumber === true
            const nextBc = { ...nextConfig.briefingConfig }
            applyProtectedNetworkDiskScopeReset({
                bc: nextBc,
                cliEnvBaseline,
                lastFileNonBriefing,
                scopeInfo: protectedDiskScope,
                wasWsFromFile: prevProvenance?.defaultWorkspaceIdFromFile === true,
                wasProjFromFile: prevProvenance?.defaultProjectNumberFromFile === true,
                preserveInMemoryScope: explicitScopeMutation,
            })
            nextConfig = { ...nextConfig, briefingConfig: nextBc }
            provenance.defaultWorkspaceIdFromFile = false
            provenance.defaultProjectNumberFromFile = false
        }
        syncPersistedLastFileValues(nextConfig, provenance, lastFileBriefingValues, lastFileNonBriefing)
        return nextConfig
    }
    if (!persist && options?.preserveInMemoryScope === true) {
        provenance.defaultWorkspaceIdFromFile = false
        provenance.defaultProjectNumberFromFile = false
    }
    if (
        !persist &&
        options !== undefined &&
        ('syncedDiskProjectRegistry' in options || 'syncedDiskConfig' in options)
    ) {
        const nextBc = { ...nextConfig.briefingConfig }
        syncExternalDiskRegistrySnapshot(
            options.syncedDiskProjectRegistry,
            lastFileNonBriefing,
            options.syncedDiskConfig,
            provenance,
            cliEnvBaseline,
            nextBc,
            options.syncedDiskDefaultsChanged === true
        )
        nextConfig = { ...nextConfig, briefingConfig: nextBc }
    }
    return nextConfig
}

/** Commit reloaded `lastFileNonBriefing` snapshots after `reloadFromFile` succeeds. */
export function commitReloadNonBriefingValues(
    lastFileNonBriefing: LastFileScopeAndFilterValues,
    nextLastFileToolFilter: string | undefined,
    nextLastFileCodemode: boolean | undefined,
    scopeOutcome: ReloadedBriefingScopeResult
): void {
    lastFileNonBriefing.toolFilter = nextLastFileToolFilter
    lastFileNonBriefing.codemodeInternalFullAccess = nextLastFileCodemode
    if (scopeOutcome.scopeAccepted) {
        lastFileNonBriefing.defaultWorkspaceId = scopeOutcome.nextLastFileDefaultWorkspaceId
        lastFileNonBriefing.defaultProjectNumber = scopeOutcome.nextLastFileDefaultProjectNumber
        lastFileNonBriefing.projectRegistryJson = scopeOutcome.nextLastFileProjectRegistryJson
        lastFileNonBriefing.projectRegistryFromFile = scopeOutcome.nextProjectRegistryFromFile
    }
}

export interface ComputedReloadResult {
    updates: Partial<DynamicConfig>
    nextToolFilterFromFile: boolean
    nextLastFileToolFilter: string | undefined
    nextCodemodeFromFile: boolean
    nextLastFileCodemode: boolean | undefined
    nextBriefingKeysFromFile: Set<BriefingConfigurableKey>
    nextLastFileBriefingValues: Map<BriefingConfigurableKey, number | boolean>
    scopeOutcome: ReloadedBriefingScopeResult
}

/** Compute config updates and next provenance snapshots from a parsed config file object. */
export function computeReloadUpdates(params: {
    parsed: Record<string, unknown>
    config: DynamicConfig
    cliEnvBaseline: ConfigCliEnvBaseline
    toolFilterFromFile: boolean
    initialCodemodeFullAccess: boolean
    codemodeBaseline: boolean | undefined
    codemodeFromFile: boolean
    initialBriefingBaseline: BriefingBaselineMap
    briefingKeysFromFile: ReadonlySet<BriefingConfigurableKey>
    lastFileBriefingValues: ReadonlyMap<BriefingConfigurableKey, number | boolean>
    defaultWorkspaceIdFromFile: boolean
    defaultProjectNumberFromFile: boolean
    lastFileNonBriefing: LastFileScopeAndFilterValues
}): ComputedReloadResult {
    const updates: Partial<DynamicConfig> = {}
    const filterRes = resolveReloadedToolFilter(
        params.parsed,
        params.config.rawToolFilter,
        params.cliEnvBaseline.rawToolFilter,
        params.toolFilterFromFile,
        params.lastFileNonBriefing.toolFilter,
        true
    )
    if (filterRes.hasUpdate) updates.rawToolFilter = filterRes.nextRawToolFilter

    const codemodeRes = resolveReloadedCodemode(
        params.parsed,
        params.config.codemodeInternalFullAccess,
        params.initialCodemodeFullAccess,
        params.codemodeBaseline,
        params.codemodeFromFile,
        params.lastFileNonBriefing.codemodeInternalFullAccess
    )
    if (codemodeRes.hasUpdate) updates.codemodeInternalFullAccess = codemodeRes.nextCodemode

    const bc = { ...params.config.briefingConfig }
    const nextBriefingKeysFromFile = new Set(params.briefingKeysFromFile)
    const nextLastFileBriefingValues = new Map(params.lastFileBriefingValues)
    const bcKeyChanged = reloadBriefingConfigKeys(
        params.parsed,
        bc,
        params.initialBriefingBaseline,
        nextBriefingKeysFromFile,
        nextLastFileBriefingValues
    )
    const scopeOutcome = applyReloadedBriefingScope(
        params.parsed,
        bc,
        params.cliEnvBaseline,
        {
            defaultWorkspaceIdFromFile: params.defaultWorkspaceIdFromFile,
            defaultProjectNumberFromFile: params.defaultProjectNumberFromFile,
        },
        params.lastFileNonBriefing
    )
    if (bcKeyChanged || scopeOutcome.changed) {
        updates.briefingConfig = bc
    }

    return {
        updates,
        nextToolFilterFromFile: filterRes.nextToolFilterFromFile,
        nextLastFileToolFilter: filterRes.nextLastFileToolFilter,
        nextCodemodeFromFile: codemodeRes.nextCodemodeFromFile,
        nextLastFileCodemode: codemodeRes.nextLastFileCodemode,
        nextBriefingKeysFromFile,
        nextLastFileBriefingValues,
        scopeOutcome,
    }
}
