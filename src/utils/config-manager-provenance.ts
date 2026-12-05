/**
 * [INTENT] Extracted from `config-manager.ts` (file-size headroom): pure snapshot/restore
 * and mutation-provenance helpers for `ConfigManager` transactional file persistence.
 */

import type {
    BriefingConfigurableKey,
    DynamicConfig,
    LastFileScopeAndFilterValues,
} from './config-manager-helpers.js'
import type {
    ConfigProvenanceState,
    ReloadedBriefingScopeResult,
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

/** Sync `lastFile*` tracking snapshots after a successful `persistToFile()` write. */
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
        lastFileNonBriefing.toolFilter = nextConfig.rawToolFilter
    }
    if (provenance.defaultWorkspaceIdFromFile) {
        lastFileNonBriefing.defaultWorkspaceId = nextConfig.briefingConfig.defaultWorkspaceId
    }
    if (provenance.defaultProjectNumberFromFile) {
        lastFileNonBriefing.defaultProjectNumber = nextConfig.briefingConfig.defaultProjectNumber
    }
}

/** Commit reloaded `lastFileNonBriefing` snapshots after `reloadFromFile` succeeds. */
export function commitReloadNonBriefingValues(
    lastFileNonBriefing: LastFileScopeAndFilterValues,
    nextLastFileToolFilter: string | undefined,
    scopeOutcome: ReloadedBriefingScopeResult
): void {
    lastFileNonBriefing.toolFilter = nextLastFileToolFilter
    if (scopeOutcome.scopeAccepted) {
        lastFileNonBriefing.defaultWorkspaceId = scopeOutcome.nextLastFileDefaultWorkspaceId
        lastFileNonBriefing.defaultProjectNumber = scopeOutcome.nextLastFileDefaultProjectNumber
        lastFileNonBriefing.projectRegistryJson = scopeOutcome.nextLastFileProjectRegistryJson
        lastFileNonBriefing.projectRegistryFromFile = scopeOutcome.nextProjectRegistryFromFile
    }
}
